from __future__ import annotations

import hashlib
import re
from collections import defaultdict
from dataclasses import dataclass
from datetime import date, datetime

from app.core.money import parse_cents
from app.core.text import clean_merchant_raw, normalize_merchant
from app.schemas import NormalizedBankRow

_DATE_FORMATS = (
    "%Y-%m-%d",
    "%m/%d/%Y",
    "%Y/%m/%d",
    "%d %b %Y",
    "%b %d, %Y",
    "%d/%m/%Y",
)

_STMTTRN_RE = re.compile(r"<STMTTRN>(.*?)</STMTTRN>", flags=re.IGNORECASE | re.DOTALL)
_CURDEF_RE = re.compile(r"<CURDEF>\s*([A-Za-z]{3})", flags=re.IGNORECASE)


@dataclass(frozen=True)
class RawParsedRow:
    posted_date: date
    amount_cents: int
    merchant_raw: str
    currency: str = "CAD"


def compute_sha256(content: bytes) -> str:
    return hashlib.sha256(content).hexdigest()


def parse_date_flexible(raw: str) -> date:
    cleaned = raw.strip()
    for fmt in _DATE_FORMATS:
        try:
            return datetime.strptime(cleaned, fmt).date()
        except ValueError:
            continue
    raise ValueError(f"Unrecognized date format: {raw!r}")


def assign_occurrence_fingerprints(
    account_id: int,
    raw_rows: list[RawParsedRow],
) -> list[NormalizedBankRow]:
    """Deterministically sort rows and assign occurrence-indexed SHA-256#N external_tx_ids."""
    sorted_rows = sorted(
        raw_rows,
        key=lambda r: (
            r.posted_date,
            r.amount_cents,
            clean_merchant_raw(r.merchant_raw),
        ),
    )

    counts: dict[str, int] = defaultdict(int)
    results: list[NormalizedBankRow] = []

    for row in sorted_rows:
        cleaned_merchant = clean_merchant_raw(row.merchant_raw)
        fingerprint_input = (
            f"{account_id}|{row.posted_date.isoformat()}|{row.amount_cents}|{cleaned_merchant}"
        )
        base_hash = hashlib.sha256(fingerprint_input.encode("utf-8")).hexdigest()
        counts[base_hash] += 1
        external_tx_id = f"{base_hash}#{counts[base_hash]}"

        results.append(
            NormalizedBankRow(
                external_tx_id=external_tx_id,
                posted_date=row.posted_date,
                amount_cents=row.amount_cents,
                currency=row.currency.upper(),
                merchant_raw=row.merchant_raw.strip(),
                merchant_normalized=normalize_merchant(row.merchant_raw),
            )
        )

    return results


def _ofx_tag(block: str, tag: str) -> str | None:
    pattern = re.compile(
        rf"<{tag}>\s*([^<\r\n]+)",
        flags=re.IGNORECASE,
    )
    match = pattern.search(block)
    if not match:
        return None
    return match.group(1).strip()


def parse_ofx(content: bytes, default_currency: str = "CAD") -> list[NormalizedBankRow]:
    """Parse SGML or XML OFX/QFX <STMTTRN> blocks using FITID verbatim as external_tx_id."""
    try:
        text = content.decode("utf-8-sig")
    except UnicodeDecodeError:
        text = content.decode("latin-1")

    cur_match = _CURDEF_RE.search(text)
    currency = cur_match.group(1).upper() if cur_match else default_currency.upper()

    rows: list[NormalizedBankRow] = []
    for block in _STMTTRN_RE.findall(text):
        dt_raw = _ofx_tag(block, "DTPOSTED")
        amt_raw = _ofx_tag(block, "TRNAMT")
        fitid = _ofx_tag(block, "FITID")
        name = _ofx_tag(block, "NAME")
        memo = _ofx_tag(block, "MEMO")

        if not dt_raw or not amt_raw or not fitid:
            raise ValueError("OFX <STMTTRN> missing required DTPOSTED, TRNAMT, or FITID")

        digits = re.sub(r"[^0-9]", "", dt_raw)
        if len(digits) < 8:
            raise ValueError(f"Invalid OFX DTPOSTED value: {dt_raw!r}")
        posted_date = date(int(digits[0:4]), int(digits[4:6]), int(digits[6:8]))

        amount_cents = parse_cents(amt_raw)
        if amount_cents == 0:
            continue

        merchant_raw = (name or memo or "UNKNOWN").strip()
        rows.append(
            NormalizedBankRow(
                external_tx_id=fitid,
                posted_date=posted_date,
                amount_cents=amount_cents,
                currency=currency,
                merchant_raw=merchant_raw,
                merchant_normalized=normalize_merchant(merchant_raw),
            )
        )

    return rows
