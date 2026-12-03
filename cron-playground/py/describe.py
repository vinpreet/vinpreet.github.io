"""Plain-English descriptions of cron expressions, for the cron playground page.

job-runner's parser (cron.py, copied unchanged next to this file) validates and
schedules; it has no describer, so this small one lives with the page. It reads the
raw field text for phrasing and falls back to the parser's resolved values.
"""

from __future__ import annotations

from cron import ALIASES, CronExpression

MONTHS = ["", "January", "February", "March", "April", "May", "June", "July", "August",
          "September", "October", "November", "December"]
DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"]
_MONTH_NAMES = {n[:3].upper(): i for i, n in enumerate(MONTHS) if n}
_DAY_NAMES = {n[:3].upper(): i for i, n in enumerate(DAYS)}


def _join(items: list[str], word: str = "and") -> str:
    items = [i for i in items if i]
    if len(items) <= 1:
        return "".join(items)
    return f"{', '.join(items[:-1])} {word} {items[-1]}"


def _ordinal(n: int) -> str:
    suffix = "th" if 10 <= n % 100 <= 20 else {1: "st", 2: "nd", 3: "rd"}.get(n % 10, "th")
    return f"{n}{suffix}"


def _num(token: str, names: dict[str, int] | None = None) -> int:
    upper = token.upper()
    if names and upper in names:
        return names[upper]
    return int(token)


def _hhmm(h: int, m: int = 0) -> str:
    return f"{h:02d}:{m:02d}"


def _is_plain_list(text: str) -> bool:
    return all(p.isdigit() for p in text.split(","))


def _every(step: int, unit: str) -> str:
    return f"every {unit}" if step == 1 else f"every {step} {unit}s"


# ------------------------------------------------------------------ time of day


def _minute_phrase(text: str) -> str:
    parts = []
    for part in text.split(","):
        base, _, step = part.partition("/")
        step_n = int(step) if step else 1
        if base == "*":
            parts.append(_every(step_n, "minute"))
        elif "-" in base:
            a, b = base.split("-")
            prefix = _every(step_n, "minute")
            parts.append(f"{prefix} from minute {int(a)} through {int(b)}")
        elif step:
            parts.append(f"every {step_n} minutes from minute {int(base)}")
        else:
            parts.append(None)  # single minute, gathered below
    singles = [str(int(p)) for p in text.split(",") if p.isdigit()]
    if singles:
        word = "minute" if len(singles) == 1 else "minutes"
        parts.append(f"at {word} {_join(singles)}")
    return _join([p for p in parts if p])


def _hour_phrase(text: str) -> str:
    if text == "*":
        return ""
    parts = []
    singles = []
    for part in text.split(","):
        base, _, step = part.partition("/")
        step_n = int(step) if step else 1
        if base == "*":
            parts.append(f"every {_ordinal(step_n)} hour" if step_n > 1 else "every hour")
        elif "-" in base:
            a, b = (int(x) for x in base.split("-"))
            if step_n == 1:
                parts.append(f"between {_hhmm(a)} and {_hhmm(b, 59)}")
            else:
                parts.append(f"every {step_n} hours from {_hhmm(a)} through {_hhmm(b)}")
        elif step:
            parts.append(f"every {step_n} hours from {_hhmm(int(base))}")
        else:
            singles.append(int(base))
    if singles:
        if len(singles) == 1:
            parts.append(f"between {_hhmm(singles[0])} and {_hhmm(singles[0], 59)}")
        else:
            parts.append("during the " + _join([_hhmm(h) for h in singles]) + " hours")
    return _join(parts)


def _time_phrase(minute: str, hour: str, cron: CronExpression) -> str:
    if minute == "*" and hour == "*":
        return "Every minute"
    if _is_plain_list(minute) and _is_plain_list(hour):
        times = [_hhmm(h, m) for h in cron.hours for m in cron.minutes]
        if len(times) <= 6:
            return "At " + _join(times)
    if _is_plain_list(minute) and hour == "*":
        mins = [str(m) for m in cron.minutes]
        word = "minute" if len(mins) == 1 else "minutes"
        return f"At {word} {_join(mins)} past every hour"
    if _is_plain_list(minute) and len(cron.minutes) == 1 and _is_plain_list(hour) is False:
        m = cron.minutes[0]
        hours = _hour_phrase(hour)
        if hours.startswith("between"):
            return f"At minute {m} past every hour, {hours}"
        if hours.startswith("every"):
            return f"At minute {m} past {hours}"
        if len(cron.hours) <= 8:
            return "At " + _join([_hhmm(h, m) for h in cron.hours])
        return f"At minute {m}, {hours}"
    first = _minute_phrase(minute)
    first = first[0].upper() + first[1:]
    hours = _hour_phrase(hour)
    if not hours:
        return first
    if hours.startswith("every") and first.lower().startswith("at minute"):
        return f"{first} past {hours}"
    return f"{first}, {hours}"


# ------------------------------------------------------------------ days and months


def _dom_phrase(text: str) -> str:
    parts, singles = [], []
    for part in text.split(","):
        upper = part.upper()
        base, _, step = part.partition("/")
        step_n = int(step) if step else 1
        if upper == "L":
            parts.append("the last day of the month")
        elif upper == "LW":
            parts.append("the last weekday of the month")
        elif base in ("*", "?"):
            parts.append(f"every {_ordinal(step_n)} day of the month" if step_n > 1 else "every day")
        elif "-" in base:
            a, b = (int(x) for x in base.split("-"))
            extra = f" (every {_ordinal(step_n)} day)" if step_n > 1 else ""
            parts.append(f"days {a} through {b} of the month{extra}")
        elif step:
            parts.append(f"every {_ordinal(step_n)} day of the month from the {_ordinal(int(base))}")
        else:
            singles.append(_ordinal(int(base)))
    if singles:
        parts.append("the " + _join(singles) + " of the month")
    return _join(parts)


def _named_range_phrase(text: str, names: dict[str, int], labels: list[str], unit: str, wrap7: bool = False) -> str:
    parts, singles = [], []

    def label(v: int) -> str:
        return labels[0 if (wrap7 and v == 7) else v]

    for part in text.split(","):
        base, _, step = part.partition("/")
        step_n = int(step) if step else 1
        if base in ("*", "?"):
            parts.append(f"every {_ordinal(step_n)} {unit}" if step_n > 1 else f"every {unit}")
        elif "-" in base:
            a, b = (_num(x, names) for x in base.split("-"))
            extra = f" (every {_ordinal(step_n)} {unit})" if step_n > 1 else ""
            parts.append(f"{label(a)} through {label(b)}{extra}")
        elif step:
            parts.append(f"every {_ordinal(step_n)} {unit} from {label(_num(base, names))}")
        else:
            singles.append(label(_num(base, names)))
    if singles:
        parts.append(_join(singles))
    return _join(parts)


def describe(expression: str, cron: CronExpression | None = None) -> str:
    """Describe an expression in one English sentence. Assumes it is valid."""
    cron = cron or CronExpression(expression)
    source = ALIASES.get(expression.strip().lower(), expression.strip())
    minute, hour, dom, month, dow = source.split()

    sentence = _time_phrase(minute, hour, cron)
    day_bits = []
    if _is_plain_list(dom) and "," not in dom and _is_plain_list(month) and "," not in month and dow in ("*", "?"):
        return f"{sentence}, on {int(dom)} {MONTHS[int(month)]}."  # e.g. @yearly
    if dom not in ("*", "?"):
        day_bits.append("on " + _dom_phrase(dom))
    if dow not in ("*", "?"):
        dow_text = _named_range_phrase(dow, _DAY_NAMES, DAYS, "day of the week", wrap7=True)
        day_bits.append(dow_text if ("through" in dow_text or dow_text.startswith("every")) else "on " + dow_text)
    # Vixie cron: when both day fields are restricted, either one matching is enough.
    both = dom[0] not in "*?" and dow[0] not in "*?"
    days = " or ".join(day_bits) if both else ", ".join(day_bits)
    if days:
        sentence += ", " + days
    elif month in ("*", "?") and sentence.startswith("At ") and ":" in sentence:
        sentence += ", every day"
    if month not in ("*", "?"):
        month_text = _named_range_phrase(month, _MONTH_NAMES, MONTHS, "month")
        if month_text.startswith("every"):
            listed = ", ".join(MONTHS[m][:3] for m in cron.months)
            sentence += f", {month_text} ({listed})"
        else:
            sentence += ", in " + month_text
    return sentence + "."
