from __future__ import annotations

import csv
import io

from app.core.money import parse_cents
from app.schemas import NormalizedBankRow
from app.statements.base import (
    RawParsedRow,
    assign_occurrence_fingerprints,
    parse_date_flexible,
    parse_ofx,
)


def _locate_columns(header: list[str]) -> tuple[int, int, int]:
    lowered = [col.strip().lower() for col in header]
    date_idx = next((i for i, c in enumerate(lowered) if "date" in c), 0)
    desc_idx = next(
        (i for i, c in enumerate(lowered) if "description" in c or "merchant" in c),
        1,
    )
    amt_idx = next((i for i, c in enumerate(lowered) if "amount" in c), 2)
    return date_idx, desc_idx, amt_idx


def parse_amex_csv(
    content: bytes,
    account_id: int,
    currency: str = "CAD",
) -> list[NormalizedBankRow]:
    """Parse Amex Canada CSV (positive charges -> negative cents, negative credits -> positive cents)."""
    text = content.decode("utf-8-sig")
    reader = csv.reader(io.StringIO(text))

    date_idx, desc_idx, amt_idx = 0, 1, 2
    raw_rows: list[RawParsedRow] = []
    first_non_empty = True

    for row in reader:
        if not row or all(not cell.strip() for cell in row):
            continue

        if first_non_empty:
            first_non_empty = False
            try:
                parse_date_flexible(row[0])
            except ValueError:
                date_idx, desc_idx, amt_idx = _locate_columns(row)
                continue

        max_idx = max(date_idx, desc_idx, amt_idx)
        if len(row) <= max_idx:
            raise ValueError(f"Amex CSV row missing expected columns: {row!r}")

        posted_date = parse_date_flexible(row[date_idx])
        merchant_raw = row[desc_idx].strip()
        amt_str = row[amt_idx].strip()

        if not merchant_raw or not amt_str:
            continue

        # Amex Canada inverts signs: positive in CSV is spend (expense < 0)
        parsed = parse_cents(amt_str)
        amount_cents = -parsed
        if amount_cents == 0:
            continue

        raw_rows.append(
            RawParsedRow(
                posted_date=posted_date,
                amount_cents=amount_cents,
                merchant_raw=merchant_raw,
                currency=currency,
            )
        )

    return assign_occurrence_fingerprints(account_id, raw_rows)


def parse_amex_ofx(content: bytes, currency: str = "CAD") -> list[NormalizedBankRow]:
    return parse_ofx(content, default_currency=currency)
