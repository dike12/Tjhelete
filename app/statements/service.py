from __future__ import annotations

import csv
import io
import logging
import re
import sqlite3
from dataclasses import dataclass
from datetime import date, datetime
from pathlib import Path
from typing import Callable

from fastapi import HTTPException, status

logger = logging.getLogger("tjhelete.statements.service")

from app.config import Settings
from app.core.cycle import cycle_key_for_date
from app.db import immediate_transaction
from app.ledger.service import build_transaction_response
from app.schemas import (
    FileFormat,
    NormalizedBankRow,
    StatementUploadSummary,
    TransactionResponse,
)
from app.statements.amex import parse_amex_csv, parse_amex_ofx
from app.statements.base import compute_sha256, parse_ofx
from app.statements.canadian import parse_generic_csv, parse_scotia_csv, parse_td_csv
from app.statements.cibc import parse_cibc_csv, parse_cibc_ofx

POST_RECEIPT_TIP_NAME = "Post-receipt tip (from statement)"


@dataclass
class IngestionOutcome:
    inserted: int = 0
    merged: int = 0
    queued: int = 0
    skipped: int = 0
    refunds_linked: int = 0
    transfers_paired: int = 0


# Hooks populated in Phase 3 by reconciliation module
RowIngestionHandler = Callable[
    [sqlite3.Connection, sqlite3.Row, int, NormalizedBankRow, IngestionOutcome],
    None,
]
PostRollbackHook = Callable[[sqlite3.Connection], None]

_row_ingestion_handler: RowIngestionHandler | None = None
_post_rollback_hook: PostRollbackHook | None = None


def set_row_ingestion_handler(handler: RowIngestionHandler | None) -> None:
    global _row_ingestion_handler
    _row_ingestion_handler = handler


def set_post_rollback_hook(hook: PostRollbackHook | None) -> None:
    global _post_rollback_hook
    _post_rollback_hook = hook


def _detect_format(filename: str) -> FileFormat:
    suffix = Path(filename).suffix.lower().lstrip(".")
    if suffix == "csv":
        return "csv"
    if suffix == "ofx":
        return "ofx"
    if suffix == "qfx":
        return "qfx"
    raise HTTPException(
        status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
        detail=f"Unsupported statement format '.{suffix}'. Expected .csv, .ofx, or .qfx.",
    )


def _parse_statement(
    institution: str,
    file_format: FileFormat,
    content: bytes,
    account_id: int,
    currency: str,
) -> list[NormalizedBankRow]:
    try:
        if file_format in ("ofx", "qfx"):
            if institution == "cibc":
                return parse_cibc_ofx(content, currency=currency)
            if institution == "amex":
                return parse_amex_ofx(content, currency=currency)
            return parse_ofx(content, default_currency=currency)

        if institution == "amex":
            return parse_amex_csv(content, account_id=account_id, currency=currency)
        if institution == "scotia":
            return parse_scotia_csv(content, account_id=account_id, currency=currency)
        if institution == "td":
            return parse_td_csv(content, account_id=account_id, currency=currency)
        if institution == "cibc":
            return parse_cibc_csv(content, account_id=account_id, currency=currency)
        return parse_generic_csv(content, account_id=account_id, currency=currency)
    except ValueError as exc:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail=f"Failed to parse statement: {exc}",
        ) from exc


def default_ingest_row(
    conn: sqlite3.Connection,
    account: sqlite3.Row,
    upload_id: int,
    row: NormalizedBankRow,
    outcome: IngestionOutcome,
) -> None:
    """Phase 2 default ingestion: insert net-new bank row as cleared_bank."""
    if row.amount_cents < 0:
        tx_type = "expense"
    elif account["account_type"] == "credit":
        tx_type = "refund"
    else:
        tx_type = "income"

    conn.execute(
        """
        INSERT INTO transactions (
            account_id, upload_id, external_tx_id,
            amount_cents, currency, tx_type,
            merchant_raw, bank_merchant_raw, merchant_normalized,
            posted_date, cycle_key, cycle_key_locked,
            source, reconciliation_status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'statement_upload', 'cleared_bank')
        """,
        (
            int(account["id"]),
            upload_id,
            row.external_tx_id,
            row.amount_cents,
            row.currency,
            tx_type,
            row.merchant_raw,
            row.merchant_raw,
            row.merchant_normalized,
            row.posted_date.isoformat(),
            cycle_key_for_date(row.posted_date),
        ),
    )
    outcome.inserted += 1


def upload_statement(
    conn: sqlite3.Connection,
    settings: Settings,
    account_id: int,
    filename: str,
    content: bytes,
) -> StatementUploadSummary:
    if len(content) > settings.max_upload_bytes:
        raise HTTPException(
            status_code=status.HTTP_413_CONTENT_TOO_LARGE,
            detail=f"Statement file exceeds {settings.max_upload_bytes // (1024 * 1024)} MB limit.",
        )

    account = conn.execute(
        "SELECT * FROM accounts WHERE id = ?",
        (account_id,),
    ).fetchone()
    if account is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Account {account_id} not found",
        )

    file_format = _detect_format(filename)
    file_sha256 = compute_sha256(content)

    dup = conn.execute(
        "SELECT id FROM statement_uploads WHERE account_id = ? AND file_sha256 = ?",
        (account_id, file_sha256),
    ).fetchone()
    if dup is not None:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"Statement file already uploaded for account {account_id} (upload_id={dup['id']}).",
        )

    rows = _parse_statement(
        institution=account["institution"],
        file_format=file_format,
        content=content,
        account_id=account_id,
        currency=account["currency"],
    )

    settings.statements_dir.mkdir(parents=True, exist_ok=True)
    archive_path = settings.statements_dir / f"{file_sha256}.{file_format}"
    if not archive_path.exists():
        archive_path.write_bytes(content)

    min_date = min((r.posted_date for r in rows), default=None)
    max_date = max((r.posted_date for r in rows), default=None)
    outcome = IngestionOutcome()
    handler = _row_ingestion_handler or default_ingest_row

    try:
        with immediate_transaction(conn):
            cur = conn.execute(
                """
                INSERT INTO statement_uploads (
                    account_id, filename, file_format, file_sha256, storage_path,
                    statement_min_date, statement_max_date,
                    rows_total, rows_inserted, rows_merged, rows_queued, rows_skipped
                ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, 0, 0, 0)
                """,
                (
                    account_id,
                    filename,
                    file_format,
                    file_sha256,
                    str(archive_path),
                    min_date.isoformat() if min_date else None,
                    max_date.isoformat() if max_date else None,
                ),
            )
            upload_id = int(cur.lastrowid) if cur.lastrowid is not None else 0

            cutover_date = (
                date.fromisoformat(account["cutover_date"])
                if "cutover_date" in account.keys() and account["cutover_date"] is not None
                else None
            )

            for row in rows:
                # Stage 1: Cutover date fence (never skip by uploaded_at; only posted_date <= cutover_date)
                if cutover_date is not None and row.posted_date <= cutover_date:
                    outcome.skipped += 1
                    continue

                exists_tx = conn.execute(
                    "SELECT 1 FROM transactions WHERE account_id = ? AND external_tx_id = ?",
                    (account_id, row.external_tx_id),
                ).fetchone()
                exists_queue = conn.execute(
                    """
                    SELECT 1 FROM reconciliation_queue
                    WHERE account_id = ? AND external_tx_id = ? AND status = 'pending'
                    """,
                    (account_id, row.external_tx_id),
                ).fetchone()
                if exists_tx is not None or exists_queue is not None:
                    outcome.skipped += 1
                    continue

                handler(conn, account, upload_id, row, outcome)

            rows_total = (
                outcome.inserted + outcome.merged + outcome.queued + outcome.skipped
            )
            conn.execute(
                """
                UPDATE statement_uploads
                SET rows_total = ?, rows_inserted = ?, rows_merged = ?,
                    rows_queued = ?, rows_skipped = ?
                WHERE id = ?
                """,
                (
                    rows_total,
                    outcome.inserted,
                    outcome.merged,
                    outcome.queued,
                    outcome.skipped,
                    upload_id,
                ),
            )
    except sqlite3.IntegrityError as exc:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"Statement upload conflict: {exc}",
        ) from exc

    upload_row = conn.execute(
        "SELECT * FROM statement_uploads WHERE id = ?",
        (upload_id,),
    ).fetchone()
    assert upload_row is not None
    logger.info(
        "Statement uploaded: upload_id=%d account_id=%d file=%r format=%s "
        "total=%d inserted=%d merged=%d queued=%d skipped=%d refunds=%d transfers=%d",
        upload_id,
        account_id,
        filename,
        file_format,
        int(upload_row["rows_total"]),
        outcome.inserted,
        outcome.merged,
        outcome.queued,
        outcome.skipped,
        outcome.refunds_linked,
        outcome.transfers_paired,
    )
    return _build_upload_summary(
        upload_row,
        refunds_linked=outcome.refunds_linked,
        transfers_paired=outcome.transfers_paired,
    )


def _build_upload_summary(
    row: sqlite3.Row,
    refunds_linked: int = 0,
    transfers_paired: int = 0,
) -> StatementUploadSummary:
    return StatementUploadSummary(
        upload_id=int(row["id"]),
        account_id=int(row["account_id"]),
        filename=row["filename"],
        file_format=row["file_format"],
        uploaded_at=datetime.fromisoformat(row["uploaded_at"]),
        statement_min_date=(
            date.fromisoformat(row["statement_min_date"])
            if row["statement_min_date"]
            else None
        ),
        statement_max_date=(
            date.fromisoformat(row["statement_max_date"])
            if row["statement_max_date"]
            else None
        ),
        rows_total=int(row["rows_total"]),
        rows_inserted=int(row["rows_inserted"]),
        rows_merged=int(row["rows_merged"]),
        rows_queued=int(row["rows_queued"]),
        rows_skipped=int(row["rows_skipped"]),
        refunds_linked=refunds_linked,
        transfers_paired=transfers_paired,
    )


def list_statements(conn: sqlite3.Connection) -> list[StatementUploadSummary]:
    rows = conn.execute(
        "SELECT * FROM statement_uploads ORDER BY uploaded_at DESC, id DESC"
    ).fetchall()
    return [_build_upload_summary(r) for r in rows]


def list_statement_transactions(
    conn: sqlite3.Connection,
    upload_id: int,
) -> list[TransactionResponse]:
    exists = conn.execute(
        "SELECT id FROM statement_uploads WHERE id = ?",
        (upload_id,),
    ).fetchone()
    if exists is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Statement upload {upload_id} not found",
        )

    rows = conn.execute(
        """
        SELECT * FROM transactions
        WHERE upload_id = ?
        ORDER BY COALESCE(posted_date, effective_date) DESC, id DESC
        """,
        (upload_id,),
    ).fetchall()
    return [build_transaction_response(conn, r) for r in rows]


_SAFE_FILENAME_RE = re.compile(r"[^A-Za-z0-9._-]+")


def _sanitize_download_filename(raw_name: str, fallback: str) -> str:
    base = Path(raw_name).name.strip()
    cleaned = _SAFE_FILENAME_RE.sub("_", base).strip("._")
    return cleaned if cleaned else fallback


def get_statement_download(
    conn: sqlite3.Connection,
    settings: Settings,
    upload_id: int,
) -> tuple[Path, str, str]:
    row = conn.execute(
        """
        SELECT id, filename, file_format, file_sha256, storage_path
        FROM statement_uploads
        WHERE id = ?
        """,
        (upload_id,),
    ).fetchone()
    if row is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Statement upload {upload_id} not found",
        )

    statements_root = settings.statements_dir.resolve()
    candidates = [
        Path(str(row["storage_path"])),
        settings.statements_dir / f"{row['file_sha256']}.{row['file_format']}",
    ]
    resolved_path: Path | None = None
    for candidate in candidates:
        try:
            resolved = candidate.resolve()
            resolved.relative_to(statements_root)
        except ValueError:
            continue
        if resolved.is_file():
            resolved_path = resolved
            break

    if resolved_path is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Archived statement file for upload {upload_id} was not found on disk.",
        )

    file_format = str(row["file_format"]).lower()
    media_type_map = {
        "csv": "text/csv; charset=utf-8",
        "ofx": "application/x-ofx",
        "qfx": "application/vnd.intu.qfx",
    }
    media_type = media_type_map.get(file_format, "application/octet-stream")
    safe_name = _sanitize_download_filename(
        str(row["filename"]),
        f"statement_{upload_id}.{file_format}",
    )
    return resolved_path, safe_name, media_type


def export_statement_transactions_csv(
    conn: sqlite3.Connection,
    upload_id: int,
) -> tuple[str, str]:
    upload = conn.execute(
        """
        SELECT su.id, su.filename, a.name AS account_name
        FROM statement_uploads su
        JOIN accounts a ON a.id = su.account_id
        WHERE su.id = ?
        """,
        (upload_id,),
    ).fetchone()
    if upload is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Statement upload {upload_id} not found",
        )

    txs = list_statement_transactions(conn, upload_id)
    account_name = str(upload["account_name"])

    buf = io.StringIO()
    writer = csv.writer(buf)
    writer.writerow(
        [
            "effective_date",
            "posted_date",
            "cycle_key",
            "account",
            "merchant",
            "bank_descriptor",
            "tx_type",
            "category",
            "reconciliation_status",
            "amount",
            "currency",
            "notes",
        ]
    )
    for tx in txs:
        if tx.splits:
            cat_label = " | ".join(
                f"{s.category_name} ({s.amount_cents / 100:.2f})" for s in tx.splits
            )
        else:
            cat_label = tx.category or ""
        writer.writerow(
            [
                tx.effective_date.isoformat(),
                tx.posted_date.isoformat() if tx.posted_date else "",
                tx.cycle_key,
                account_name,
                tx.merchant_raw,
                tx.bank_merchant_raw or "",
                tx.tx_type,
                cat_label,
                tx.reconciliation_status,
                f"{tx.amount_cents / 100:.2f}",
                tx.currency,
                tx.notes or "",
            ]
        )

    stem = Path(str(upload["filename"])).stem
    safe_stem = _sanitize_download_filename(stem, f"statement_{upload_id}")
    return buf.getvalue(), f"{safe_stem}_transactions.csv"


def rollback_statement(
    conn: sqlite3.Connection,
    settings: Settings,
    upload_id: int,
) -> None:
    upload_row = conn.execute(
        "SELECT * FROM statement_uploads WHERE id = ?",
        (upload_id,),
    ).fetchone()
    if upload_row is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Statement upload {upload_id} not found",
        )

    storage_path = upload_row["storage_path"]

    with immediate_transaction(conn):
        # 1. Revert upload_merge_audit rows in reverse ID order
        audits = conn.execute(
            """
            SELECT * FROM upload_merge_audit
            WHERE upload_id = ?
            ORDER BY id DESC
            """,
            (upload_id,),
        ).fetchall()

        for audit in audits:
            tx_id = int(audit["transaction_id"])
            if audit["audit_kind"] == "local_merge":
                if audit["added_line_item_id"] is not None:
                    conn.execute(
                        "DELETE FROM transaction_line_items WHERE id = ?",
                        (int(audit["added_line_item_id"]),),
                    )
                receipt_cur_row = conn.execute(
                    "SELECT currency FROM receipts WHERE transaction_id = ?",
                    (tx_id,),
                ).fetchone()
                if receipt_cur_row is not None:
                    conn.execute(
                        """
                        UPDATE transactions
                        SET amount_cents = ?,
                            original_amount_cents = ?,
                            amount_variance_cents = ?,
                            bank_merchant_raw = ?,
                            account_id = ?,
                            tx_type = ?,
                            related_tx_id = ?,
                            reconciliation_status = ?,
                            currency = ?,
                            posted_date = NULL,
                            external_tx_id = NULL,
                            upload_id = NULL,
                            updated_at = datetime('now')
                        WHERE id = ?
                        """,
                        (
                            int(audit["prev_amount_cents"]),
                            audit["prev_original_amount_cents"],
                            int(audit["prev_amount_variance_cents"]),
                            audit["prev_bank_merchant_raw"],
                            audit["prev_account_id"],
                            audit["prev_tx_type"],
                            audit["prev_related_tx_id"],
                            audit["prev_reconciliation_status"],
                            receipt_cur_row["currency"],
                            tx_id,
                        ),
                    )
                else:
                    conn.execute(
                        """
                        UPDATE transactions
                        SET amount_cents = ?,
                            original_amount_cents = ?,
                            amount_variance_cents = ?,
                            bank_merchant_raw = ?,
                            account_id = ?,
                            tx_type = ?,
                            related_tx_id = ?,
                            reconciliation_status = ?,
                            posted_date = NULL,
                            external_tx_id = NULL,
                            upload_id = NULL,
                            updated_at = datetime('now')
                        WHERE id = ?
                        """,
                        (
                            int(audit["prev_amount_cents"]),
                            audit["prev_original_amount_cents"],
                            int(audit["prev_amount_variance_cents"]),
                            audit["prev_bank_merchant_raw"],
                            audit["prev_account_id"],
                            audit["prev_tx_type"],
                            audit["prev_related_tx_id"],
                            audit["prev_reconciliation_status"],
                            tx_id,
                        ),
                    )
            elif audit["audit_kind"] == "cross_account_pair":
                conn.execute(
                    """
                    UPDATE transactions
                    SET tx_type = ?,
                        related_tx_id = ?,
                        updated_at = datetime('now')
                    WHERE id = ?
                    """,
                    (
                        audit["prev_tx_type"],
                        audit["prev_related_tx_id"],
                        tx_id,
                    ),
                )

        # 2. Preserve statement-first receipts attached to transactions from this upload
        stmt_first_receipts = conn.execute(
            """
            SELECT t.id AS tx_id, t.occurred_date, t.cycle_key_locked,
                   r.total_cents, r.receipt_date
            FROM transactions t
            JOIN receipts r ON r.transaction_id = t.id
            WHERE t.upload_id = ?
            """,
            (upload_id,),
        ).fetchall()

        for row in stmt_first_receipts:
            tx_id = int(row["tx_id"])
            occurred_str = row["occurred_date"] or row["receipt_date"]
            new_cycle = cycle_key_for_date(date.fromisoformat(occurred_str))
            conn.execute(
                """
                DELETE FROM transaction_line_items
                WHERE transaction_id = ?
                  AND (
                      (item_type = 'tip' AND name = ?)
                      OR (item_type = 'adjustment' AND name = 'Statement settlement adjustment')
                  )
                """,
                (tx_id, POST_RECEIPT_TIP_NAME),
            )
            if int(row["cycle_key_locked"]) == 0:
                conn.execute(
                    """
                    UPDATE transactions
                    SET source = 'receipt_ocr',
                        reconciliation_status = 'unmatched_local',
                        posted_date = NULL,
                        external_tx_id = NULL,
                        upload_id = NULL,
                        bank_merchant_raw = NULL,
                        amount_cents = ?,
                        original_amount_cents = NULL,
                        amount_variance_cents = 0,
                        occurred_date = ?,
                        cycle_key = ?,
                        updated_at = datetime('now')
                    WHERE id = ?
                    """,
                    (-int(row["total_cents"]), occurred_str, new_cycle, tx_id),
                )
            else:
                conn.execute(
                    """
                    UPDATE transactions
                    SET source = 'receipt_ocr',
                        reconciliation_status = 'unmatched_local',
                        posted_date = NULL,
                        external_tx_id = NULL,
                        upload_id = NULL,
                        bank_merchant_raw = NULL,
                        amount_cents = ?,
                        original_amount_cents = NULL,
                        amount_variance_cents = 0,
                        occurred_date = ?,
                        updated_at = datetime('now')
                    WHERE id = ?
                    """,
                    (-int(row["total_cents"]), occurred_str, tx_id),
                )

        # 3. Delete remaining net-new bank rows from this upload
        conn.execute("DELETE FROM transactions WHERE upload_id = ?", (upload_id,))

        # 4. Delete upload audit row (cascades upload_merge_audit & reconciliation_queue)
        conn.execute("DELETE FROM statement_uploads WHERE id = ?", (upload_id,))

        # 5. Re-evaluate remaining pending queue items (Phase 3 hook)
        if _post_rollback_hook is not None:
            _post_rollback_hook(conn)

        remaining_refs = conn.execute(
            "SELECT COUNT(*) AS cnt FROM statement_uploads WHERE storage_path = ?",
            (storage_path,),
        ).fetchone()
        should_delete_file = remaining_refs is not None and int(remaining_refs["cnt"]) == 0

    if should_delete_file and storage_path:
        path = Path(storage_path)
        if path.exists():
            try:
                path.unlink()
            except OSError:
                pass
    logger.info(
        "Rolled back statement upload_id=%d (reverted_audits=%d preserved_receipts=%d)",
        upload_id,
        len(audits),
        len(stmt_first_receipts),
    )
