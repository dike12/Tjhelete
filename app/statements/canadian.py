from __future__ import annotations

import csv
import io

from app.core.money import parse_cents
from app.schemas import NormalizedBankRow
from app.statements.base import (
    RawParsedRow,
    assign_occurrence_fingerprints,
    parse_date_flexible,
)
from app.statements.cibc import parse_cibc_csv


def _try_parse_date(val: str) -> bool:
    try:
        parse_date_flexible(val)
        return True
    except ValueError:
        return False


def _try_parse_cents(val: str) -> int | None:
    cleaned = val.strip()
    if not cleaned:
        return None
    try:
        return parse_cents(cleaned)
    except ValueError:
        return None


def parse_scotia_csv(
    content: bytes,
    account_id: int,
    currency: str = "CAD",
) -> list[NormalizedBankRow]:
    """Parse Scotiabank Canada CSV exports (both modern headered and classic 3-column formats)."""
    text = content.decode("utf-8-sig")
    rows = [
        r for r in csv.reader(io.StringIO(text))
        if r and any(cell.strip() for cell in r)
    ]
    if not rows:
        return []

    first = rows[0]
    lowered = [c.strip().lower() for c in first]

    has_header = not _try_parse_date(first[0]) and any(
        any(tok in col for tok in ("date", "description", "amount", "debit", "credit"))
        for col in lowered
    )

    raw_rows: list[RawParsedRow] = []

    if has_header:
        date_idx = next((i for i, c in enumerate(lowered) if "date" in c), 0)
        desc_idx = next(
            (i for i, c in enumerate(lowered) if c == "description" or "merchant" in c or ("desc" in c and "sub" not in c)),
            1,
        )
        subdesc_idx = next((i for i, c in enumerate(lowered) if "sub" in c and "desc" in c), None)
        status_idx = next((i for i, c in enumerate(lowered) if "status" in c), None)
        tx_type_idx = next((i for i, c in enumerate(lowered) if "type" in c), None)
        amt_idx = next((i for i, c in enumerate(lowered) if "amount" in c), None)
        debit_idx = next(
            (i for i, c in enumerate(lowered) if any(k in c for k in ("debit", "outflow", "withdraw"))),
            None,
        )
        credit_idx = next(
            (i for i, c in enumerate(lowered) if any(k in c for k in ("credit", "inflow", "deposit"))),
            None,
        )

        for row in rows[1:]:
            if len(row) <= max(date_idx, desc_idx):
                continue
            if status_idx is not None and len(row) > status_idx:
                if row[status_idx].strip().lower() == "pending":
                    continue

            posted_date = parse_date_flexible(row[date_idx])
            desc = row[desc_idx].strip()
            if subdesc_idx is not None and len(row) > subdesc_idx:
                sub = row[subdesc_idx].strip()
                if sub and sub.lower() not in desc.lower():
                    desc = f"{desc} {sub}".strip() if desc else sub
            if not desc:
                continue

            amount_cents: int
            if amt_idx is not None and len(row) > amt_idx and row[amt_idx].strip():
                parsed = parse_cents(row[amt_idx])
                if tx_type_idx is not None and len(row) > tx_type_idx:
                    tt = row[tx_type_idx].strip().lower()
                    if tt == "debit" and parsed > 0:
                        parsed = -parsed
                    elif tt == "credit" and parsed < 0:
                        parsed = -parsed
                amount_cents = parsed
            elif debit_idx is not None or credit_idx is not None:
                debit_str = row[debit_idx].strip() if (debit_idx is not None and len(row) > debit_idx) else ""
                credit_str = row[credit_idx].strip() if (credit_idx is not None and len(row) > credit_idx) else ""
                if debit_str:
                    amount_cents = -abs(parse_cents(debit_str))
                elif credit_str:
                    amount_cents = abs(parse_cents(credit_str))
                else:
                    continue
            else:
                continue

            if amount_cents == 0:
                continue

            raw_rows.append(
                RawParsedRow(
                    posted_date=posted_date,
                    amount_cents=amount_cents,
                    merchant_raw=desc,
                    currency=currency,
                )
            )
        return assign_occurrence_fingerprints(account_id, raw_rows)

    # Headerless Scotiabank CSV:
    # Classic 3-col: Date, Amount, Description (or Date, Description, Amount)
    # 4/5-col Debit/Credit fallback -> delegate to debit/credit parser
    if len(first) >= 4:
        return parse_cibc_csv(content, account_id=account_id, currency=currency)

    if len(first) < 3:
        raise ValueError(f"Scotiabank CSV row has too few columns: {first!r}")

    col1_is_amt = _try_parse_cents(first[1]) is not None
    amt_idx = 1 if col1_is_amt else 2
    desc_idx = 2 if col1_is_amt else 1

    for row in rows:
        if len(row) < 3:
            raise ValueError(f"Scotiabank CSV row missing columns: {row!r}")
        posted_date = parse_date_flexible(row[0])
        merchant_raw = row[desc_idx].strip()
        if not merchant_raw:
            continue
        amount_cents = parse_cents(row[amt_idx])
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


def parse_td_csv(
    content: bytes,
    account_id: int,
    currency: str = "CAD",
) -> list[NormalizedBankRow]:
    """Parse TD Canada Trust CSV exports (headerless or headered Date, Description, Outflow, Inflow, Balance)."""
    text = content.decode("utf-8-sig")
    rows = [
        r for r in csv.reader(io.StringIO(text))
        if r and any(cell.strip() for cell in r)
    ]
    if not rows:
        return []

    first = rows[0]
    lowered = [c.strip().lower() for c in first]
    has_header = not _try_parse_date(first[0]) and any(
        any(tok in col for tok in ("date", "description", "debit", "credit", "outflow", "inflow", "withdraw", "deposit", "amount"))
        for col in lowered
    )

    if has_header:
        return parse_scotia_csv(content, account_id=account_id, currency=currency)

    # Headerless TD CSV: Date, Description, Outflow (Debit), Inflow (Credit)[, Balance]
    if len(first) >= 4:
        return parse_cibc_csv(content, account_id=account_id, currency=currency)

    return parse_scotia_csv(content, account_id=account_id, currency=currency)


def parse_generic_csv(
    content: bytes,
    account_id: int,
    currency: str = "CAD",
) -> list[NormalizedBankRow]:
    """Auto-detecting CSV parser for 'other' institutions (supports headered, 3-col signed, and 4/5-col debit/credit)."""
    return parse_scotia_csv(content, account_id=account_id, currency=currency)
