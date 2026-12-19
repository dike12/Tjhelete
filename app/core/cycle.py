from __future__ import annotations

import re
from datetime import date

CYCLE_KEY_RE = re.compile(r"^(\d{4})-(\d{2})$")


def cycle_key_for_date(d: date) -> str:
    """Return the 28th-to-27th cycle key (YYYY-MM) containing date d."""
    if d.day >= 28:
        if d.month == 12:
            return f"{d.year + 1:04d}-01"
        return f"{d.year:04d}-{d.month + 1:02d}"
    return f"{d.year:04d}-{d.month:02d}"


def cycle_bounds(cycle_key: str) -> tuple[date, date]:
    """Return (start_date, end_date) inclusive for a 28th-to-27th cycle key."""
    match = CYCLE_KEY_RE.match(cycle_key)
    if not match:
        raise ValueError(f"Invalid cycle_key format: {cycle_key!r}")
    year = int(match.group(1))
    month = int(match.group(2))
    if not 1 <= month <= 12:
        raise ValueError(f"Invalid month in cycle_key: {cycle_key!r}")

    if month == 1:
        start_date = date(year - 1, 12, 28)
    else:
        start_date = date(year, month - 1, 28)
    end_date = date(year, month, 27)
    return start_date, end_date


def current_cycle_key(today: date | None = None) -> str:
    return cycle_key_for_date(today or date.today())


def parse_cycle_key(cycle_key: str) -> tuple[int, int]:
    match = CYCLE_KEY_RE.match(cycle_key)
    if not match:
        raise ValueError(f"Invalid cycle_key format: {cycle_key!r}")
    year = int(match.group(1))
    month = int(match.group(2))
    if not 1 <= month <= 12:
        raise ValueError(f"Invalid month in cycle_key: {cycle_key!r}")
    return year, month


def shift_cycle_key(cycle_key: str, delta_months: int) -> str:
    year, month = parse_cycle_key(cycle_key)
    total = year * 12 + (month - 1) + delta_months
    next_year = total // 12
    next_month = (total % 12) + 1
    return f"{next_year:04d}-{next_month:02d}"


def cycle_distance_inclusive(start_cycle: str, end_cycle: str) -> int:
    sy, sm = parse_cycle_key(start_cycle)
    ey, em = parse_cycle_key(end_cycle)
    return (ey * 12 + em) - (sy * 12 + sm) + 1


def iter_cycles_inclusive(start_cycle: str, end_cycle: str) -> list[str]:
    count = cycle_distance_inclusive(start_cycle, end_cycle)
    if count <= 0:
        return []
    return [shift_cycle_key(start_cycle, i) for i in range(count)]
