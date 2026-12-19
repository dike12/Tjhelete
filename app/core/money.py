from __future__ import annotations

from decimal import Decimal, InvalidOperation, ROUND_HALF_UP


def parse_cents(value: str | Decimal | int) -> int:
    """Parse a currency string, Decimal, or int dollar amount into exact integer cents."""
    if isinstance(value, bool):
        raise ValueError("Boolean is not a valid monetary amount")
    if isinstance(value, int):
        return value * 100
    if isinstance(value, Decimal):
        quantized = value.quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
        return int(quantized * 100)

    cleaned = value.strip()
    if not cleaned:
        raise ValueError("Empty monetary string")

    negative = False
    if cleaned.startswith("(") and cleaned.endswith(")"):
        negative = True
        cleaned = cleaned[1:-1].strip()

    cleaned = cleaned.replace("$", "").replace(",", "").replace(" ", "")
    if cleaned.startswith("-"):
        negative = not negative
        cleaned = cleaned[1:]
    elif cleaned.startswith("+"):
        cleaned = cleaned[1:]

    try:
        dec = Decimal(cleaned)
    except InvalidOperation as exc:
        raise ValueError(f"Invalid monetary string: {value!r}") from exc

    if negative:
        dec = -dec

    quantized = dec.quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
    return int(quantized * 100)
