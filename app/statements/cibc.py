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


def _is_header_row(row: list[str]) -> bool:
    if not row:
        return False
    first = row[0].strip().lower()
    if first in ("date", "transaction date", "posted date"):
        return True
    try:
        parse_date_flexible(row[0])
        return False
    except ValueError:
        return True


def parse_cibc_csv(
    content: bytes,
    account_id: int,
    currency: str = "CAD",
) -> list[NormalizedBankRow]:
    """Parse CIBC 4-column or 5-column CSV (headerless or with optional header row)."""
    text = content.decode("utf-8-sig")
    reader = csv.reader(io.StringIO(text))

    raw_rows: list[RawParsedRow] = []
    first_non_empty = True

    for row in reader:
        if not row or all(not cell.strip() for cell in row):
            continue

        if first_non_empty:
            first_non_empty = False
            if _is_header_row(row):
                continue

        if len(row) < 4:
            raise ValueError(f"CIBC CSV row must have at least 4 columns, got {len(row)}: {row!r}")

        posted_date = parse_date_flexible(row[0])
        merchant_raw = row[1].strip()
        debit_str = row[2].strip()
        credit_str = row[3].strip()

        if not merchant_raw:
            raise ValueError(f"CIBC CSV row missing description: {row!r}")

        if debit_str and credit_str:
            debit_cents = abs(parse_cents(debit_str))
            credit_cents = abs(parse_cents(credit_str))
            amount_cents = credit_cents - debit_cents
        elif debit_str:
            amount_cents = -abs(parse_cents(debit_str))
        elif credit_str:
            amount_cents = abs(parse_cents(credit_str))
        else:
            continue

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


def parse_cibc_ofx(content: bytes, currency: str = "CAD") -> list[NormalizedBankRow]:
    return parse_ofx(content, default_currency=currency)
