from __future__ import annotations

import sqlite3
from datetime import date, timedelta

from app.reconciliation.refunds import (
    has_transfer_or_etransfer_hint,
    is_payroll_descriptor,
)


def find_cross_account_transfer_partner(
    conn: sqlite3.Connection,
    *,
    account_id: int,
    account_type: str,
    posted_date: date,
    amount_cents: int,
    tx_type: str,
    merchant_raw: str = "",
) -> sqlite3.Row | None:
    """Find an unpaired opposite-sign transaction on another account within +/-5 days."""
    if merchant_raw and is_payroll_descriptor(merchant_raw):
        return None

    win_start = (posted_date - timedelta(days=5)).isoformat()
    win_end = (posted_date + timedelta(days=5)).isoformat()

    rows = conn.execute(
        """
        SELECT t.*, a.account_type AS other_account_type
        FROM transactions t
        JOIN accounts a ON a.id = t.account_id
        WHERE t.account_id != ?
          AND t.related_tx_id IS NULL
          AND t.reconciliation_status IN ('cleared_bank', 'reconciled')
          AND t.posted_date BETWEEN ? AND ?
          AND t.amount_cents = ?
        ORDER BY ABS(julianday(t.posted_date) - julianday(?)) ASC, t.id ASC
        """,
        (account_id, win_start, win_end, -amount_cents, posted_date.isoformat()),
    ).fetchall()

    incoming_has_hint = bool(merchant_raw and has_transfer_or_etransfer_hint(merchant_raw))

    for partner in rows:
        partner_merchant = str(partner["merchant_raw"])
        if is_payroll_descriptor(partner_merchant):
            continue

        other_type = str(partner["other_account_type"])
        either_is_transfer = tx_type == "transfer" or partner["tx_type"] == "transfer"
        liquid_to_credit = (
            (account_type in ("chequing", "savings") and amount_cents < 0 and other_type == "credit")
            or (account_type == "credit" and amount_cents > 0 and other_type in ("chequing", "savings"))
        )
        liquid_to_liquid = (
            account_type in ("chequing", "savings") and other_type in ("chequing", "savings")
        )
        either_has_hint = incoming_has_hint or has_transfer_or_etransfer_hint(partner_merchant)
        chequing_and_savings = {account_type, other_type} == {"chequing", "savings"}

        if either_is_transfer or liquid_to_credit or (liquid_to_liquid and (either_has_hint or chequing_and_savings)):
            return partner

    return None


def pair_cross_account_transfer(
    conn: sqlite3.Connection,
    *,
    upload_id: int,
    new_tx_id: int,
    partner_row: sqlite3.Row,
) -> None:
    """Snapshot the existing other-account row for rollback and mutually link both as transfers."""
    partner_id = int(partner_row["id"])
    conn.execute(
        """
        INSERT INTO upload_merge_audit (
            upload_id, audit_kind, transaction_id,
            prev_amount_cents, prev_original_amount_cents, prev_amount_variance_cents,
            prev_bank_merchant_raw, prev_account_id, prev_tx_type, prev_related_tx_id,
            prev_reconciliation_status, added_line_item_id
        ) VALUES (?, 'cross_account_pair', ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
        """,
        (
            upload_id,
            partner_id,
            int(partner_row["amount_cents"]),
            partner_row["original_amount_cents"],
            int(partner_row["amount_variance_cents"]),
            partner_row["bank_merchant_raw"],
            partner_row["account_id"],
            partner_row["tx_type"],
            partner_row["related_tx_id"],
            partner_row["reconciliation_status"],
        ),
    )

    conn.execute(
        """
        UPDATE transactions
        SET tx_type = 'transfer', related_tx_id = ?, updated_at = datetime('now')
        WHERE id = ?
        """,
        (partner_id, new_tx_id),
    )
    conn.execute(
        """
        UPDATE transactions
        SET tx_type = 'transfer', related_tx_id = ?, updated_at = datetime('now')
        WHERE id = ?
        """,
        (new_tx_id, partner_id),
    )
