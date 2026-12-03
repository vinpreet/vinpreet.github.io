"""Glue between the cron playground page and job-runner's cron parser (runs inside Pyodide)."""

from __future__ import annotations

import calendar
import json
from datetime import UTC, date, datetime, timedelta
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError, available_timezones

from cron import ALIASES, CronError, CronExpression
from describe import describe


def timezones() -> str:
    return json.dumps(sorted(available_timezones()))


def _offset(dt: datetime) -> str:
    off = dt.utcoffset() or timedelta(0)
    sign = "+" if off >= timedelta(0) else "-"
    minutes = abs(int(off.total_seconds())) // 60
    return f"UTC{sign}{minutes // 60:02d}:{minutes % 60:02d}"


def _dst_note(cron: CronExpression, fire: datetime) -> dict | None:
    """Explain a fire time that a daylight-saving transition moved or doubled."""
    wall = fire.replace(tzinfo=None)
    if not cron.matches(wall):
        # The scheduled wall time fell in a spring-forward gap and was shifted by the gap.
        before = (fire.astimezone(UTC) - timedelta(hours=3)).astimezone(cron.tz).utcoffset()
        gap = fire.utcoffset() - before
        intended = wall - gap
        return {
            "kind": "gap",
            "label": "DST: shifted",
            "text": f"{intended:%H:%M} does not exist on this day (clocks go forward), so it fires at {wall:%H:%M}.",
        }
    other = fire.replace(fold=1 - fire.fold)
    if other.utcoffset() != fire.utcoffset():
        which = "second" if fire.fold else "first"
        rule = (
            "every-hour schedules fire in both"
            if len(cron.hours) == 24
            else "this schedule fires only on the first, so it does not run twice"
        )
        return {
            "kind": "fold",
            "label": f"DST: repeated hour ({which})",
            "text": f"{wall:%H:%M} happens twice on this day (clocks go back) and {rule}. "
            f"This is the {which} occurrence, {_offset(fire)}.",
        }
    return None


def _breakdown(cron: CronExpression, source: str) -> list[dict]:
    names = ["minute", "hour", "day-of-month", "month", "day-of-week"]
    dom = sorted(cron.days_of_month)
    dom_text = ", ".join(map(str, dom))
    extras = [
        label
        for label, on in (("last day (L)", cron.last_day_of_month), ("last weekday (LW)", cron.last_weekday_of_month))
        if on
    ]
    if extras:
        dom_text = ", ".join(filter(None, [dom_text, *extras]))
    months = [calendar.month_abbr[m] for m in cron.months]
    days = [calendar.day_abbr[(d - 1) % 7] for d in sorted(cron.days_of_week)]
    values = [
        ", ".join(map(str, cron.minutes)),
        ", ".join(map(str, cron.hours)),
        dom_text,
        ", ".join(months),
        ", ".join(days),
    ]
    counts = [len(cron.minutes), len(cron.hours), None, len(cron.months), len(cron.days_of_week)]
    full = [60, 24, None, 12, 7]
    if len(dom) == 31 and not extras:
        counts[2], full[2] = 31, 31
    out = []
    for name, text, value, n, f in zip(names, source.split(), values, counts, full, strict=True):
        out.append({"field": name, "text": text, "values": "every value" if n is not None and n == f else value})
    return out


def heat(cron: CronExpression, year: int, month: int) -> dict:
    """Fires per day for one month (wall-clock count; DST days may differ by one hour)."""
    per_day = len(cron.minutes) * len(cron.hours)
    days = calendar.monthrange(year, month)[1]
    counts = [per_day if cron.matches_date(date(year, month, d)) else 0 for d in range(1, days + 1)]
    return {
        "year": year,
        "month": month,
        "title": f"{calendar.month_name[month]} {year}",
        "first_weekday": (date(year, month, 1).weekday() + 1) % 7,  # 0 = Sunday
        "counts": counts,
        "per_day": per_day,
        "fire_days": sum(1 for c in counts if c),
    }


def evaluate(expression: str, tz_name: str, start: str = "", count: int = 10, view: str = "") -> str:
    """Validate, describe and schedule ``expression``. Returns JSON for the page."""
    try:
        tz = ZoneInfo(tz_name)
    except (ZoneInfoNotFoundError, ValueError) as exc:
        return json.dumps({"ok": False, "error": f"unknown time zone {tz_name!r}: {exc}"})
    try:
        cron = CronExpression(expression, tz=tz)
        cron.ensure_satisfiable()
    except CronError as exc:
        return json.dumps({"ok": False, "error": str(exc)})

    if start:
        after = datetime.fromisoformat(start)
        after = after.replace(tzinfo=tz) if after.tzinfo is None else after
    else:
        after = datetime.now(UTC)
    try:
        fires = cron.next_fires(after, count)
    except CronError as exc:
        return json.dumps({"ok": False, "error": str(exc)})

    source = ALIASES.get(cron.expression.lower(), cron.expression)
    if view:
        y, m = (int(x) for x in view.split("-"))
    else:
        y, m = fires[0].year, fires[0].month
    return json.dumps(
        {
            "ok": True,
            "expression": cron.expression,
            "alias_of": source if source != cron.expression else None,
            "description": describe(cron.expression, cron),
            "fields": _breakdown(cron, source),
            "after": after.astimezone(tz).isoformat(),
            "fires": [
                {
                    "iso": f.isoformat(),
                    "utc": f.astimezone(UTC).strftime("%Y-%m-%d %H:%M UTC"),
                    "epoch_ms": int(f.timestamp() * 1000),
                    "date": f.strftime("%a %d %b %Y"),
                    "time": f.strftime("%H:%M"),
                    "offset": _offset(f),
                    "day": f.strftime("%Y-%m-%d"),
                    "dst": _dst_note(cron, f),
                }
                for f in fires
            ],
            "heat": heat(cron, y, m),
        }
    )
