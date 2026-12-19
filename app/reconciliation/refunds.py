from __future__ import annotations

import re
import sqlite3
from datetime import date, timedelta

from app.core.text import clean_merchant_raw, merchant_similarity

_TRANSFER_PATTERNS = (
    re.compile(r"\bPAYMENT\s+RECEIVED\b"),
    re.compile(r"\bPAYMENT\b.*\bTHANK\s+YOU\b"),
    re.compile(r"\bAMEX\s+BILL\s+PAY(?:MENT)?\b"),
    re.compile(r"\bBILL\s+PAY(?:MENT)?\b"),
    re.compile(r"\bPRE-?AUTHORIZED\s+DEBIT\b.*\b(?:AMEX|AMERICAN\s+EXPRESS)\b"),
    re.compile(r"\bCIBC\s+VISA\b"),
    re.compile(r"\bTRANSFER\s+TO\b"),
    re.compile(r"\bTRANSFER\s+FROM\b"),
    re.compile(r"\b(?:SELF|INTERNAL)\s+E-?TRANSFER\b"),
    re.compile(r"\bE-?TRANSFER\s+(?:SELF|INTERNAL|TO\s+SELF)\b"),
    re.compile(r"\bPC\s+TRANSFER\b"),
    re.compile(r"\bMB[-\s]+TRANSFER\b"),
    re.compile(r"\bCUSTOMER\s+TRANSFER\b"),
    re.compile(r"\bINTERNET\s+TRANSFER\b"),
    re.compile(r"\bONLINE\s+TRANSFER\b"),
    re.compile(r"\bACCOUNT\s+TRANSFER\b"),
    re.compile(r"\bFUNDS\s+TRANSFER\b"),
    re.compile(r"\bTFR[-\s]+(?:TO|FR|FROM)\b"),
    re.compile(r"\bPTS\s+(?:TO|FR|FROM)\b"),
)

_ETRANSFER_HINT_PATTERNS = (
    re.compile(r"\bINTERAC\b"),
    re.compile(r"\bE-?TRANSFER\b"),
    re.compile(r"\bE-?TFR\b"),
    re.compile(r"\bTRANSFER\b"),
    re.compile(r"\bTFR\b"),
    re.compile(r"\bXFER\b"),
    re.compile(r"\bPTS\s+(?:TO|FR|FROM)\b"),
)

_PAYROLL_PATTERNS = (
    re.compile(r"\bPAYROLL\b"),
    re.compile(r"\bSALARY\b"),
    re.compile(r"\bDIRECT\s+DEPOSIT\b"),
)


def is_transfer_descriptor(merchant_raw: str) -> bool:
    cleaned = clean_merchant_raw(merchant_raw)
    return any(p.search(cleaned) for p in _TRANSFER_PATTERNS)


def has_transfer_or_etransfer_hint(merchant_raw: str) -> bool:
    cleaned = clean_merchant_raw(merchant_raw)
    return any(p.search(cleaned) for p in _ETRANSFER_HINT_PATTERNS)


def is_payroll_descriptor(merchant_raw: str) -> bool:
    cleaned = clean_merchant_raw(merchant_raw)
    return any(p.search(cleaned) for p in _PAYROLL_PATTERNS)


def find_matching_refund_parent(
    conn: sqlite3.Connection,
    *,
    account_id: int,
    account_type: str,
    posted_date: date,
    refund_amount_cents: int,
    merchant_raw: str,
    merchant_normalized: str,
) -> sqlite3.Row | None:
    """Find a prior expense on the same account within 60 days matching a post-settlement refund."""
    if refund_amount_cents <= 0:
        return None
    if account_type in ("chequing", "savings") and (
        is_payroll_descriptor(merchant_raw)
        or has_transfer_or_etransfer_hint(merchant_raw)
    ):
        return None

    win_start = (posted_date - timedelta(days=60)).isoformat()
    win_end = posted_date.isoformat()

    rows = conn.execute(
        """
        SELECT * FROM transactions
        WHERE account_id = ?
          AND tx_type = 'expense'
          AND reconciliation_status != 'voided'
          AND effective_date BETWEEN ? AND ?
          AND ABS(amount_cents) >= ?
        ORDER BY effective_date DESC, id DESC
        """,
        (account_id, win_start, win_end, refund_amount_cents),
    ).fetchall()

    best_row: sqlite3.Row | None = None
    best_key: tuple[float, int, str, int] | None = None

    for row in rows:
        sim = merchant_similarity(merchant_normalized, row["merchant_normalized"])
        if sim < 0.75:
            continue
        exact_amt = 1 if abs(int(row["amount_cents"])) == refund_amount_cents else 0
        key = (sim, exact_amt, str(row["effective_date"]), int(row["id"]))
        if best_key is None or key > best_key:
            best_key = key
            best_row = row

    return best_row
