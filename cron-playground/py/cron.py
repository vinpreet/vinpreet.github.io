"""A small, dependency-free cron expression parser.

Supports the classic five fields (minute, hour, day-of-month, month,
day-of-week) with ``*``, ranges (``1-5``), steps (``*/15``, ``10-50/20``),
lists (``1,15,30``), month and weekday names (``JAN``, ``MON-FRI``), the
``@daily``-style aliases and two day-of-month extensions:

* ``L``  - the last day of the month
* ``LW`` - the last weekday (Mon-Fri) of the month

Day matching follows Vixie cron: when *both* day-of-month and day-of-week are
restricted, a day matches if *either* field matches. A field counts as
unrestricted when it starts with ``*`` (or ``?``), so ``*/2`` in the
day-of-month field still combines with day-of-week using AND.

:meth:`CronExpression.next_fire` evaluates the schedule in wall-clock time of
the expression's time zone and handles daylight-saving transitions:

* Wall times that do not exist (spring-forward gap) are shifted forward by the
  length of the gap, so a daily ``02:30`` job still runs once, at ``03:30``.
* Wall times that occur twice (fall-back overlap) fire once, on the first
  occurrence - unless the hour field is ``*``, in which case the job fires in
  both occurrences, just like an interval job should.
"""

from __future__ import annotations

import calendar
from bisect import bisect_left
from collections.abc import Iterator
from dataclasses import dataclass
from datetime import UTC, date, datetime, timedelta, tzinfo

__all__ = ["ALIASES", "CronError", "CronExpression"]


class CronError(ValueError):
    """Raised for a malformed or unsatisfiable cron expression."""


ALIASES: dict[str, str] = {
    "@yearly": "0 0 1 1 *",
    "@annually": "0 0 1 1 *",
    "@monthly": "0 0 1 * *",
    "@weekly": "0 0 * * 0",
    "@daily": "0 0 * * *",
    "@midnight": "0 0 * * *",
    "@hourly": "0 * * * *",
}

_MONTHS = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"]
_DAYS = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"]

# How far around a candidate we look for DST-induced reordering. Real-world
# offset changes are at most a couple of hours, so three is a safe margin.
_DST_WINDOW = timedelta(hours=3)
# Give up if nothing matches within this many years (e.g. "0 0 30 2 *").
_SEARCH_YEARS = 30


@dataclass(frozen=True)
class _Field:
    name: str
    low: int
    high: int
    names: dict[str, int] | None = None
    allow_question_mark: bool = False

    @property
    def hint(self) -> str:
        if self.names:
            names = list(self.names)
            return f"expected {self.low}-{self.high} or {names[0]}-{names[-1]}"
        return f"expected {self.low}-{self.high}"


_MINUTE = _Field("minute", 0, 59)
_HOUR = _Field("hour", 0, 23)
_DOM = _Field("day-of-month", 1, 31, allow_question_mark=True)
_MONTH = _Field("month", 1, 12, {n: i for i, n in enumerate(_MONTHS, start=1)})
_DOW = _Field("day-of-week", 0, 7, {n: i for i, n in enumerate(_DAYS)}, allow_question_mark=True)
_FIELDS = (_MINUTE, _HOUR, _DOM, _MONTH, _DOW)


def _parse_value(token: str, field: _Field) -> int:
    upper = token.upper()
    if field.names and upper in field.names:
        return field.names[upper]
    if not token.isdigit():
        raise CronError(f"unknown value {token!r} ({field.hint})")
    value = int(token)
    if not field.low <= value <= field.high:
        raise CronError(f"value {value} out of range ({field.hint})")
    return value


@dataclass(frozen=True)
class _ParsedField:
    values: frozenset[int]
    wildcard: bool  # starts with '*' or '?' -> "unrestricted" for DOM/DOW rules
    last_day: bool = False
    last_weekday: bool = False


def _parse_field(text: str, field: _Field) -> _ParsedField:
    if not text:
        raise CronError("field is empty")
    values: set[int] = set()
    last_day = last_weekday = False
    wildcard = text[0] in "*?"
    for part in text.split(","):
        if not part:
            raise CronError("empty element in list")
        upper = part.upper()
        if field is _DOM and upper in ("L", "LW"):
            last_day = last_day or upper == "L"
            last_weekday = last_weekday or upper == "LW"
            continue

        base, has_step, step_text = part.partition("/")
        step = 1
        if has_step:
            if not step_text.isdigit() or int(step_text) == 0:
                raise CronError(f"step must be a positive integer, got {step_text!r}")
            step = int(step_text)

        if base == "*" or (base == "?" and field.allow_question_mark):
            low = field.low
            high = 6 if field is _DOW else field.high
        elif base == "?":
            raise CronError("'?' is only allowed in day-of-month and day-of-week")
        elif "-" in base:
            start_text, _, end_text = base.partition("-")
            low, high = _parse_value(start_text, field), _parse_value(end_text, field)
            if low > high:
                raise CronError(
                    f"range {base!r} runs backwards ({low} > {high}); "
                    "wrap-around ranges are not supported, use a list instead"
                )
        else:
            low = _parse_value(base, field)
            high = (6 if field is _DOW else field.high) if has_step else low
        values.update(range(low, high + 1, step))

    if field is _DOW:
        values = {0 if v == 7 else v for v in values}  # 7 is an alias for Sunday
    return _ParsedField(frozenset(values), wildcard, last_day, last_weekday)


def _last_weekday_of_month(year: int, month: int) -> int:
    last = calendar.monthrange(year, month)[1]
    weekday = date(year, month, last).weekday()  # Mon=0 .. Sun=6
    return last - max(0, weekday - 4)  # Sat -> Fri (-1), Sun -> Fri (-2)


class CronExpression:
    """A parsed cron schedule bound to a time zone.

    >>> from zoneinfo import ZoneInfo
    >>> cron = CronExpression("0 9 * * FRI", tz=ZoneInfo("Europe/London"))
    >>> cron.next_fire(datetime(2026, 1, 1, tzinfo=UTC)).isoformat()
    '2026-01-02T09:00:00+00:00'
    """

    def __init__(self, expression: str, tz: tzinfo = UTC) -> None:
        self.expression = expression.strip()
        self.tz = tz
        source = ALIASES.get(self.expression.lower(), self.expression)
        if source.startswith("@"):
            known = ", ".join(sorted(ALIASES))
            raise CronError(f"unknown alias {self.expression!r} (known aliases: {known})")

        parts = source.split()
        if len(parts) != 5:
            hint = " (seconds/year fields are not supported)" if len(parts) in (6, 7) else ""
            raise CronError(
                f"expected 5 fields (minute hour day-of-month month day-of-week), "
                f"got {len(parts)} in {self.expression!r}{hint}"
            )

        parsed: list[_ParsedField] = []
        for text, field in zip(parts, _FIELDS, strict=True):
            try:
                parsed.append(_parse_field(text, field))
            except CronError as exc:
                raise CronError(f"invalid {field.name} field {text!r}: {exc}") from None
        minute, hour, dom, month, dow = parsed

        self.minutes: tuple[int, ...] = tuple(sorted(minute.values))
        self.hours: tuple[int, ...] = tuple(sorted(hour.values))
        self.days_of_month: frozenset[int] = dom.values
        self.months: tuple[int, ...] = tuple(sorted(month.values))
        self.days_of_week: frozenset[int] = dow.values
        self.last_day_of_month = dom.last_day
        self.last_weekday_of_month = dom.last_weekday
        self._minute_set = minute.values
        self._hour_set = hour.values
        self._month_set = month.values
        self._dom_restricted = not dom.wildcard
        self._dow_restricted = not dow.wildcard
        self._hour_wildcard = len(self.hours) == 24

    # ------------------------------------------------------------------ matching
    def matches_date(self, day: date) -> bool:
        """Return True if ``day`` satisfies the month, day-of-month and day-of-week fields."""
        if day.month not in self._month_set:
            return False
        dom_match = (
            day.day in self.days_of_month
            or (self.last_day_of_month and day.day == calendar.monthrange(day.year, day.month)[1])
            or (
                self.last_weekday_of_month
                and day.day == _last_weekday_of_month(day.year, day.month)
            )
        )
        dow_match = (day.weekday() + 1) % 7 in self.days_of_week  # cron: Sun=0
        if self._dom_restricted and self._dow_restricted:
            return dom_match or dow_match
        return dom_match and dow_match

    def matches(self, wall: datetime) -> bool:
        """Return True if the (naive, wall-clock) datetime matches every field."""
        return (
            wall.minute in self._minute_set
            and wall.hour in self._hour_set
            and self.matches_date(wall.date())
        )

    # ---------------------------------------------------------------- searching
    def _next_wall(self, start: datetime) -> datetime:
        """Smallest naive wall-clock minute >= ``start`` that matches the expression."""
        t = start
        limit = start.year + _SEARCH_YEARS
        while t.year <= limit:
            if t.month not in self._month_set:
                i = bisect_left(self.months, t.month)
                if i == len(self.months):
                    t = datetime(t.year + 1, self.months[0], 1)
                else:
                    t = datetime(t.year, self.months[i], 1)
                continue
            if not self.matches_date(t.date()):
                t = datetime(t.year, t.month, t.day) + timedelta(days=1)
                continue
            if t.hour not in self._hour_set:
                i = bisect_left(self.hours, t.hour)
                if i == len(self.hours):
                    t = datetime(t.year, t.month, t.day) + timedelta(days=1)
                else:
                    t = t.replace(hour=self.hours[i], minute=0)
                continue
            if t.minute not in self._minute_set:
                i = bisect_left(self.minutes, t.minute)
                if i == len(self.minutes):
                    t = t.replace(minute=0) + timedelta(hours=1)
                else:
                    t = t.replace(minute=self.minutes[i])
                continue
            return t
        raise CronError(
            f"schedule {self.expression!r} never fires (no match within {_SEARCH_YEARS} years)"
        )

    def ensure_satisfiable(self) -> None:
        """Raise :class:`CronError` if the expression can never fire (e.g. Feb 30)."""
        self._next_wall(datetime(2000, 1, 1))

    def _instants(self, wall: datetime) -> list[datetime]:
        """Map a wall-clock time to the UTC instant(s) at which it should fire."""
        first = wall.replace(tzinfo=self.tz, fold=0).astimezone(UTC)
        second = wall.replace(tzinfo=self.tz, fold=1).astimezone(UTC)
        if first == second:
            return [first]
        exists = first.astimezone(self.tz).replace(tzinfo=None) == wall
        if exists:  # fall-back overlap: the wall time happens twice
            early, late = sorted((first, second))
            return [early, late] if self._hour_wildcard else [early]
        # spring-forward gap: shift forward by the gap (fold=0 uses the old offset)
        return [max(first, second)]

    def next_fire(self, after: datetime) -> datetime:
        """Return the first fire time strictly after ``after`` (an aware datetime).

        The result is expressed in the expression's time zone.
        """
        if after.tzinfo is None or after.utcoffset() is None:
            raise ValueError("next_fire() requires a timezone-aware datetime")
        after_utc = after.astimezone(UTC)
        local = after_utc.astimezone(self.tz).replace(tzinfo=None, second=0, microsecond=0)

        # Start a little early: around a fall-back transition, wall times that
        # look "earlier" can map to later instants (the second occurrence).
        wall = local - _DST_WINDOW
        best: datetime | None = None
        best_wall: datetime | None = None
        while True:
            wall = self._next_wall(wall)
            if best_wall is not None and wall > best_wall + _DST_WINDOW:
                break
            for instant in self._instants(wall):
                if instant > after_utc and (best is None or instant < best):
                    best, best_wall = instant, wall
            wall += timedelta(minutes=1)
        assert best is not None
        return best.astimezone(self.tz)

    def iter_fires(self, after: datetime) -> Iterator[datetime]:
        """Yield successive fire times after ``after``, indefinitely."""
        current = after
        while True:
            current = self.next_fire(current)
            yield current

    def next_fires(self, after: datetime, count: int) -> list[datetime]:
        """Return the next ``count`` fire times after ``after``."""
        fires = self.iter_fires(after)
        return [next(fires) for _ in range(count)]

    def __repr__(self) -> str:
        return f"CronExpression({self.expression!r}, tz={self.tz!s})"

    def __eq__(self, other: object) -> bool:
        if not isinstance(other, CronExpression):
            return NotImplemented
        return (self.expression, str(self.tz)) == (other.expression, str(other.tz))

    def __hash__(self) -> int:
        return hash((self.expression, str(self.tz)))
