from __future__ import annotations

import json
import logging
import sqlite3
from datetime import date

from fastapi import HTTPException, status

logger = logging.getLogger("tjhelete.reconciliation.queue")

from app.budget.categories import match_payee_rule
from app.core.cycle import cycle_key_for_date
from app.db import immediate_transaction
from app.ledger.service import build_transaction_response, get_transaction_by_id
from app.reconciliation.matcher import (
    evaluate_bank_row_against_local,
    merge_statement_into_local,
    reasons_to_json,
)
from app.reconciliation.refunds import find_matching_refund_parent, is_transfer_descriptor
from app.reconciliation.transfers import (
    find_cross_account_transfer_partner,
    pair_cross_account_transfer,
)
from app.schemas import NormalizedBankRow, QueueItemResponse, TransactionResponse
from app.statements.service import IngestionOutcome


def invalidate_queue_for_merged_tx(
    conn: sqlite3.Connection,
    merged_tx_id: int,
) -> None:
    """Re-score any pending queue items whose candidate_tx_id was just reconciled."""
    affected = conn.execute(
        """
        SELECT * FROM reconciliation_queue
        WHERE status = 'pending' AND candidate_tx_id = ?
        """,
        (merged_tx_id,),
    ).fetchall()

    for item in affected:
        account = conn.execute(
            "SELECT * FROM accounts WHERE id = ?",
            (int(item["account_id"]),),
        ).fetchone()
        if account is None:
            continue

        ev = evaluate_bank_row_against_local(
            conn,
            account=account,
            posted_date=date.fromisoformat(item["posted_date"]),
            amount_cents=int(item["amount_cents"]),
            currency=str(account["currency"]),
            merchant_normalized=str(item["merchant_normalized"]),
        )
        if ev is not None and ev.score >= 50:
            conn.execute(
                """
                UPDATE reconciliation_queue
                SET candidate_tx_id = ?, match_score = ?,
                    variance_type = ?, match_reasons_json = ?
                WHERE id = ?
                """,
                (
                    ev.candidate_tx_id,
                    ev.score,
                    ev.variance_type,
                    reasons_to_json(ev.reasons),
                    int(item["id"]),
                ),
            )
        else:
            conn.execute(
                """
                UPDATE reconciliation_queue
                SET candidate_tx_id = NULL, match_score = 0,
                    variance_type = 'none', match_reasons_json = ?
                WHERE id = ?
                """,
                (json.dumps(["previous_candidate_reconciled"]), int(item["id"])),
            )


def reevaluate_pending_queue_after_rollback(conn: sqlite3.Connection) -> None:
    """Re-score pending queue items after a rollback restores unmatched_local candidates."""
    pending = conn.execute(
        "SELECT * FROM reconciliation_queue WHERE status = 'pending'"
    ).fetchall()
    for item in pending:
        account = conn.execute(
            "SELECT * FROM accounts WHERE id = ?",
            (int(item["account_id"]),),
        ).fetchone()
        if account is None:
            continue
        ev = evaluate_bank_row_against_local(
            conn,
            account=account,
            posted_date=date.fromisoformat(item["posted_date"]),
            amount_cents=int(item["amount_cents"]),
            currency=str(account["currency"]),
            merchant_normalized=str(item["merchant_normalized"]),
        )
        if ev is not None and ev.score >= 50:
            conn.execute(
                """
                UPDATE reconciliation_queue
                SET candidate_tx_id = ?, match_score = ?,
                    variance_type = ?, match_reasons_json = ?
                WHERE id = ?
                """,
                (
                    ev.candidate_tx_id,
                    ev.score,
                    ev.variance_type,
                    reasons_to_json(ev.reasons),
                    int(item["id"]),
                ),
            )


def insert_net_new_bank_tx(
    conn: sqlite3.Connection,
    *,
    account: sqlite3.Row,
    upload_id: int,
    external_tx_id: str,
    posted_date: date,
    amount_cents: int,
    currency: str,
    merchant_raw: str,
    merchant_normalized: str,
    outcome: IngestionOutcome | None = None,
) -> int:
    """Insert a net-new cleared_bank row, applying transfer detection, pairing, and refund linking."""
    account_id = int(account["id"])
    account_type = str(account["account_type"])

    tx_type = "expense" if amount_cents < 0 else ("refund" if account_type == "credit" else "income")
    related_tx_id: int | None = None
    category: str | None = None
    category_id: int | None = None

    # 1. Transfer keyword detection
    if is_transfer_descriptor(merchant_raw):
        tx_type = "transfer"

    # 2. Check cross-account transfer partner BEFORE finalizing refund/income
    partner = find_cross_account_transfer_partner(
        conn,
        account_id=account_id,
        account_type=account_type,
        posted_date=posted_date,
        amount_cents=amount_cents,
        tx_type=tx_type,
        merchant_raw=merchant_raw,
    )

    if partner is not None:
        tx_type = "transfer"
    elif amount_cents > 0 and tx_type != "transfer":
        # 3. Post-settlement refund auto-linking
        parent = find_matching_refund_parent(
            conn,
            account_id=account_id,
            account_type=account_type,
            posted_date=posted_date,
            refund_amount_cents=amount_cents,
            merchant_raw=merchant_raw,
            merchant_normalized=merchant_normalized,
        )
        if parent is not None:
            tx_type = "refund"
            related_tx_id = int(parent["id"])
            category = parent["category"]
            if "category_id" in parent.keys() and parent["category_id"] is not None:
                category_id = int(parent["category_id"])
            if outcome is not None:
                outcome.refunds_linked += 1
        elif account_type in ("chequing", "savings"):
            tx_type = "income"
        else:
            tx_type = "refund"

    # 4. Deterministic payee auto-categorization on net-new expenses/refunds
    if tx_type in ("expense", "refund") and category_id is None:
        matched = match_payee_rule(conn, merchant_normalized)
        if matched is not None:
            category_id, matched_name = matched
            if category is None:
                category = matched_name

    cur = conn.execute(
        """
        INSERT INTO transactions (
            account_id, upload_id, external_tx_id,
            amount_cents, currency, tx_type, related_tx_id,
            merchant_raw, bank_merchant_raw, merchant_normalized, category, category_id,
            posted_date, cycle_key, cycle_key_locked,
            source, reconciliation_status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'statement_upload', 'cleared_bank')
        """,
        (
            account_id,
            upload_id,
            external_tx_id,
            amount_cents,
            currency.upper(),
            tx_type,
            related_tx_id,
            merchant_raw,
            merchant_raw,
            merchant_normalized,
            category,
            category_id,
            posted_date.isoformat(),
            cycle_key_for_date(posted_date),
        ),
    )
    new_tx_id = int(cur.lastrowid) if cur.lastrowid is not None else 0

    if partner is not None:
        pair_cross_account_transfer(
            conn,
            upload_id=upload_id,
            new_tx_id=new_tx_id,
            partner_row=partner,
        )
        if outcome is not None:
            outcome.transfers_paired += 1

    if outcome is not None:
        outcome.inserted += 1

    return new_tx_id


def reconcile_statement_row(
    conn: sqlite3.Connection,
    account: sqlite3.Row,
    upload_id: int,
    row: NormalizedBankRow,
    outcome: IngestionOutcome,
) -> None:
    """Process one non-duplicate statement row inside the upload BEGIN IMMEDIATE transaction."""
    ev = evaluate_bank_row_against_local(
        conn,
        account=account,
        posted_date=row.posted_date,
        amount_cents=row.amount_cents,
        currency=row.currency,
        merchant_normalized=row.merchant_normalized,
    )

    if ev is not None and not ev.hard_blocked and ev.score >= 80:
        merged_id = merge_statement_into_local(
            conn,
            account_id=int(account["id"]),
            upload_id=upload_id,
            external_tx_id=row.external_tx_id,
            posted_date=row.posted_date,
            bank_amount_cents=row.amount_cents,
            bank_merchant_raw=row.merchant_raw,
            bank_currency=row.currency,
            target_tx_id=ev.candidate_tx_id,
        )
        invalidate_queue_for_merged_tx(conn, merged_id)
        outcome.merged += 1
        return

    if ev is not None and (ev.hard_blocked or ev.score >= 50):
        conn.execute(
            """
            INSERT INTO reconciliation_queue (
                upload_id, account_id, external_tx_id,
                posted_date, amount_cents, merchant_raw, merchant_normalized,
                candidate_tx_id, match_score, variance_type, match_reasons_json,
                status
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')
            """,
            (
                upload_id,
                int(account["id"]),
                row.external_tx_id,
                row.posted_date.isoformat(),
                row.amount_cents,
                row.merchant_raw,
                row.merchant_normalized,
                ev.candidate_tx_id,
                ev.score,
                ev.variance_type,
                reasons_to_json(ev.reasons),
            ),
        )
        outcome.queued += 1
        return

    insert_net_new_bank_tx(
        conn,
        account=account,
        upload_id=upload_id,
        external_tx_id=row.external_tx_id,
        posted_date=row.posted_date,
        amount_cents=row.amount_cents,
        currency=row.currency,
        merchant_raw=row.merchant_raw,
        merchant_normalized=row.merchant_normalized,
        outcome=outcome,
    )


def list_pending_queue(conn: sqlite3.Connection) -> list[QueueItemResponse]:
    rows = conn.execute(
        """
        SELECT * FROM reconciliation_queue
        WHERE status = 'pending'
        ORDER BY posted_date DESC, id DESC
        """
    ).fetchall()

    items: list[QueueItemResponse] = []
    for row in rows:
        candidate_tx = None
        if row["candidate_tx_id"] is not None:
            cand_row = conn.execute(
                "SELECT * FROM transactions WHERE id = ?",
                (int(row["candidate_tx_id"]),),
            ).fetchone()
            if cand_row is not None:
                candidate_tx = build_transaction_response(conn, cand_row)

        items.append(
            QueueItemResponse(
                id=int(row["id"]),
                upload_id=int(row["upload_id"]),
                account_id=int(row["account_id"]),
                external_tx_id=row["external_tx_id"],
                posted_date=date.fromisoformat(row["posted_date"]),
                amount_cents=int(row["amount_cents"]),
                merchant_raw=row["merchant_raw"],
                candidate_tx_id=(
                    int(row["candidate_tx_id"]) if row["candidate_tx_id"] is not None else None
                ),
                candidate_transaction=candidate_tx,
                match_score=int(row["match_score"]),
                variance_type=row["variance_type"],
                match_reasons_json=row["match_reasons_json"],
                status=row["status"],
            )
        )
    return items


def merge_queue_item(
    conn: sqlite3.Connection,
    queue_id: int,
    target_transaction_id: int,
) -> TransactionResponse:
    with immediate_transaction(conn):
        q_row = conn.execute(
            "SELECT * FROM reconciliation_queue WHERE id = ?",
            (queue_id,),
        ).fetchone()
        if q_row is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"Queue item {queue_id} not found",
            )
        if q_row["status"] != "pending":
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=f"Queue item {queue_id} is already resolved ({q_row['status']})",
            )

        target = conn.execute(
            "SELECT * FROM transactions WHERE id = ?",
            (target_transaction_id,),
        ).fetchone()
        if target is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"Target transaction {target_transaction_id} not found",
            )
        if target["reconciliation_status"] != "unmatched_local":
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=(
                    f"Target transaction {target_transaction_id} has status "
                    f"'{target['reconciliation_status']}', expected 'unmatched_local'"
                ),
            )
        if (int(target["amount_cents"]) < 0) != (int(q_row["amount_cents"]) < 0):
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
                detail="Cannot merge transactions with opposite signs",
            )

        account = conn.execute(
            "SELECT * FROM accounts WHERE id = ?",
            (int(q_row["account_id"]),),
        ).fetchone()
        assert account is not None

        merge_statement_into_local(
            conn,
            account_id=int(q_row["account_id"]),
            upload_id=int(q_row["upload_id"]),
            external_tx_id=str(q_row["external_tx_id"]),
            posted_date=date.fromisoformat(q_row["posted_date"]),
            bank_amount_cents=int(q_row["amount_cents"]),
            bank_merchant_raw=str(q_row["merchant_raw"]),
            bank_currency=str(account["currency"]),
            target_tx_id=target_transaction_id,
        )

        conn.execute(
            """
            UPDATE reconciliation_queue
            SET status = 'merged',
                resolved_tx_id = ?,
                resolved_at = datetime('now')
            WHERE id = ?
            """,
            (target_transaction_id, queue_id),
        )
        invalidate_queue_for_merged_tx(conn, target_transaction_id)

    logger.info("Merged queue_id=%d into tx_id=%d", queue_id, target_transaction_id)
    return get_transaction_by_id(conn, target_transaction_id)


def insert_queue_item_separate(
    conn: sqlite3.Connection,
    queue_id: int,
) -> TransactionResponse:
    with immediate_transaction(conn):
        q_row = conn.execute(
            "SELECT * FROM reconciliation_queue WHERE id = ?",
            (queue_id,),
        ).fetchone()
        if q_row is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"Queue item {queue_id} not found",
            )
        if q_row["status"] != "pending":
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=f"Queue item {queue_id} is already resolved ({q_row['status']})",
            )

        account = conn.execute(
            "SELECT * FROM accounts WHERE id = ?",
            (int(q_row["account_id"]),),
        ).fetchone()
        assert account is not None

        new_tx_id = insert_net_new_bank_tx(
            conn,
            account=account,
            upload_id=int(q_row["upload_id"]),
            external_tx_id=str(q_row["external_tx_id"]),
            posted_date=date.fromisoformat(q_row["posted_date"]),
            amount_cents=int(q_row["amount_cents"]),
            currency=str(account["currency"]),
            merchant_raw=str(q_row["merchant_raw"]),
            merchant_normalized=str(q_row["merchant_normalized"]),
        )

        conn.execute(
            """
            UPDATE reconciliation_queue
            SET status = 'inserted_separate',
                resolved_tx_id = ?,
                resolved_at = datetime('now')
            WHERE id = ?
            """,
            (new_tx_id, queue_id),
        )

    logger.info("Inserted queue_id=%d as separate tx_id=%d", queue_id, new_tx_id)
    return get_transaction_by_id(conn, new_tx_id)
