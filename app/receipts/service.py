from __future__ import annotations

import hashlib
import logging
import mimetypes
import re
import sqlite3
from datetime import date, datetime
from pathlib import Path

from fastapi import HTTPException, status

from app.config import Settings
from app.core.cycle import cycle_key_for_date
from app.core.text import cards_match, normalize_merchant
from app.db import immediate_transaction
from app.ledger.service import get_transaction_by_id
from app.receipts.extractor import ExtractionError, ReceiptExtractor

logger = logging.getLogger("tjhelete.receipts.service")
from app.reconciliation.matcher import (
    SETTLEMENT_ADJUSTMENT_NAME,
    find_reverse_bank_candidates,
)
from app.schemas import (
    LineItemResponse,
    ReceiptConfirmRequest,
    ReceiptExtractResponse,
    ReceiptListItem,
    TransactionResponse,
)
from app.statements.service import POST_RECEIPT_TIP_NAME

_ALLOWED_EXTENSIONS = {".jpg", ".jpeg", ".png", ".webp", ".heic", ".gif", ".pdf"}

_EXT_TO_MIME: dict[str, str] = {
    "jpg": "image/jpeg",
    "jpeg": "image/jpeg",
    "png": "image/png",
    "webp": "image/webp",
    "heic": "image/heic",
    "gif": "image/gif",
    "pdf": "application/pdf",
}

_UNSAFE_FILE_CHARS_RE = re.compile(r'[\\/:*?"<>|\r\n\t]+')
_MULTI_SPACE_RE = re.compile(r"\s+")
_UBER_EATS_RE = re.compile(r"\buber\s*eats?\b", re.IGNORECASE)


def _format_merchant_for_filename(merchant_raw: str) -> str:
    cleaned = _UNSAFE_FILE_CHARS_RE.sub(" ", merchant_raw).strip(" ._-")
    cleaned = _MULTI_SPACE_RE.sub(" ", cleaned)
    if not cleaned:
        return "Receipt"
    if cleaned.islower():
        cleaned = cleaned.title()
    return cleaned[:80].strip()


def _rename_receipt_file(
    *,
    current_path_str: str,
    receipt_date: date,
    merchant_raw: str,
    raw_ocr_json: str,
    notes: str | None,
    bank_merchant_raw: str | None,
) -> str:
    src = Path(current_path_str)
    if not src.is_file():
        return current_path_str

    ext = src.suffix.lower() or ".jpg"
    merchant_clean = _format_merchant_for_filename(merchant_raw)
    context_blob = " ".join(
        part for part in (bank_merchant_raw, raw_ocr_json, notes) if part
    )
    is_uber_eats = bool(_UBER_EATS_RE.search(context_blob))
    merchant_already_uber = bool(_UBER_EATS_RE.search(merchant_clean))

    date_prefix = receipt_date.isoformat()
    if is_uber_eats and not merchant_already_uber:
        base_stem = f"{date_prefix} - Uber Eats - {merchant_clean}"
    else:
        base_stem = f"{date_prefix} - {merchant_clean}"

    dest = src.parent / f"{base_stem}{ext}"
    if dest.resolve() == src.resolve():
        return str(dest)

    counter = 2
    while dest.exists():
        dest = src.parent / f"{base_stem} ({counter}){ext}"
        counter += 1

    src.rename(dest)
    return str(dest)


def _resolve_image_ext(filename: str | None, content_type: str | None) -> str:
    if filename:
        ext = Path(filename).suffix.lower()
        if ext in _ALLOWED_EXTENSIONS:
            return ext.lstrip(".")
    if content_type:
        ct = content_type.split(";")[0].strip().lower()
        if ct == "application/pdf":
            return "pdf"
        if ct in ("image/jpeg", "image/jpg"):
            return "jpg"
        if ct == "image/png":
            return "png"
        if ct == "image/webp":
            return "webp"
        guessed = mimetypes.guess_extension(ct)
        if guessed and guessed.lower() in _ALLOWED_EXTENSIONS:
            return guessed.lower().lstrip(".")
    return "jpg"


def _resolve_mime_type(ext: str, content_type: str | None) -> str:
    if ext in _EXT_TO_MIME:
        return _EXT_TO_MIME[ext]
    if content_type:
        ct = content_type.split(";")[0].strip().lower()
        if ct and ct != "application/octet-stream":
            return ct
    return mimetypes.guess_type(f"receipt.{ext}")[0] or "application/octet-stream"


def extract_receipt(
    conn: sqlite3.Connection,
    settings: Settings,
    extractor: ReceiptExtractor,
    *,
    filename: str | None,
    content: bytes,
    content_type: str | None,
) -> ReceiptExtractResponse:
    """Save content-addressed receipt image, invoke Vision LLM, validate math, zero DB writes."""
    if not content:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail="Empty image file uploaded.",
        )
    if len(content) > settings.max_upload_bytes:
        raise HTTPException(
            status_code=status.HTTP_413_CONTENT_TOO_LARGE,
            detail=f"Receipt image exceeds {settings.max_upload_bytes // (1024 * 1024)} MB limit.",
        )

    image_sha256 = hashlib.sha256(content).hexdigest()
    existing = conn.execute(
        "SELECT id FROM receipts WHERE image_sha256 = ?",
        (image_sha256,),
    ).fetchone()
    if existing is not None:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"Receipt image already exists (receipt_id={existing['id']}).",
        )

    ext = _resolve_image_ext(filename, content_type)
    mime = _resolve_mime_type(ext, content_type)

    logger.info(
        "Extracting receipt: filename=%r size_bytes=%d sha256=%s ext=%s mime=%s",
        filename,
        len(content),
        image_sha256[:12],
        ext,
        mime,
    )

    settings.receipts_dir.mkdir(parents=True, exist_ok=True)
    saved_path = settings.receipts_dir / f"{image_sha256}.{ext}"
    if not saved_path.exists():
        saved_path.write_bytes(content)

    try:
        extracted = extractor.extract(content, mime)
    except ExtractionError as exc:
        logger.error(
            "Receipt extraction failed for filename=%r sha256=%s: %s",
            filename,
            image_sha256[:12],
            exc,
        )
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail=str(exc),
        ) from exc

    # Validate receipt math (without modifying DB)
    expected_total = (
        extracted.subtotal_cents
        - extracted.discount_cents
        + extracted.tax_cents
        + extracted.tip_cents
    )
    math_delta_cents = extracted.total_cents - expected_total
    items_ok = (
        not extracted.line_items
        or sum(i.total_cents for i in extracted.line_items) == extracted.total_cents
    )
    math_valid = (math_delta_cents == 0) and items_ok

    # Resolve card_last4 -> account_id (only when unambiguous; supports 4- vs 5-digit Amex match)
    resolved_account_id: int | None = None
    if extracted.card_last4 is not None:
        all_card_accs = conn.execute(
            "SELECT id, card_last4 FROM accounts WHERE card_last4 IS NOT NULL"
        ).fetchall()
        matched_acc_ids = [
            int(r["id"])
            for r in all_card_accs
            if cards_match(r["card_last4"], extracted.card_last4)
        ]
        if len(matched_acc_ids) == 1:
            resolved_account_id = matched_acc_ids[0]

    # Statement-first matching candidates
    matched_candidates = find_reverse_bank_candidates(
        conn,
        account_id=resolved_account_id,
        occurred_date=extracted.receipt_date,
        amount_cents=-extracted.total_cents,
        merchant_raw=extracted.merchant_name,
        currency=extracted.currency,
        receipt_tip_cents=extracted.tip_cents,
        card_last4=extracted.card_last4,
    )

    return ReceiptExtractResponse(
        image_sha256=image_sha256,
        image_path=str(saved_path),
        merchant_name=extracted.merchant_name,
        receipt_date=extracted.receipt_date,
        card_last4=extracted.card_last4,
        resolved_account_id=resolved_account_id,
        currency=extracted.currency,
        subtotal_cents=extracted.subtotal_cents,
        discount_cents=extracted.discount_cents,
        tax_cents=extracted.tax_cents,
        tip_cents=extracted.tip_cents,
        total_cents=extracted.total_cents,
        line_items=extracted.line_items,
        raw_ocr_json=extracted.raw_ocr_json,
        math_valid=math_valid,
        math_delta_cents=math_delta_cents,
        matched_bank_candidates=matched_candidates,
    )


def confirm_receipt(
    conn: sqlite3.Connection,
    payload: ReceiptConfirmRequest,
) -> TransactionResponse:
    """Commit receipt + line items, either creating unmatched_local or attaching to cleared_bank."""
    with immediate_transaction(conn):
        dup = conn.execute(
            "SELECT id FROM receipts WHERE image_sha256 = ?",
            (payload.image_sha256,),
        ).fetchone()
        if dup is not None:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=f"Receipt image already confirmed (receipt_id={dup['id']}).",
            )

        merchant_raw = payload.merchant_name.strip()
        merchant_norm = normalize_merchant(merchant_raw)
        receipt_date_iso = payload.receipt_date.isoformat()

        resolved_category_id: int | None = None
        resolved_category_name: str | None = payload.category
        if payload.category_id is not None:
            cat_row = conn.execute(
                "SELECT id, name FROM categories WHERE id = ?",
                (payload.category_id,),
            ).fetchone()
            if cat_row is None:
                raise HTTPException(
                    status_code=status.HTTP_404_NOT_FOUND,
                    detail=f"Category {payload.category_id} not found",
                )
            resolved_category_id = int(cat_row["id"])
            resolved_category_name = str(cat_row["name"])
        elif payload.category is not None and payload.category.strip():
            cat_row = conn.execute(
                "SELECT id, name FROM categories WHERE lower(name) = lower(?) AND archived = 0 LIMIT 1",
                (payload.category.strip(),),
            ).fetchone()
            if cat_row is not None:
                resolved_category_id = int(cat_row["id"])
                resolved_category_name = str(cat_row["name"])
            else:
                resolved_category_name = payload.category.strip()

        if payload.attach_to_transaction_id is not None:
            target_id = payload.attach_to_transaction_id
            target = conn.execute(
                "SELECT * FROM transactions WHERE id = ?",
                (target_id,),
            ).fetchone()
            if target is None:
                raise HTTPException(
                    status_code=status.HTTP_404_NOT_FOUND,
                    detail=f"Target transaction {target_id} not found",
                )
            if target["reconciliation_status"] != "cleared_bank":
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail=(
                        f"Transaction {target_id} has status '{target['reconciliation_status']}'; "
                        "only 'cleared_bank' transactions can attach a statement-first receipt."
                    ),
                )
            existing_rec = conn.execute(
                "SELECT id FROM receipts WHERE transaction_id = ?",
                (target_id,),
            ).fetchone()
            if existing_rec is not None:
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail=f"Transaction {target_id} already has an attached receipt.",
                )
            if int(target["amount_cents"]) >= 0:
                raise HTTPException(
                    status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
                    detail="Cannot attach expense receipt to a non-negative transaction.",
                )

            bank_amount_cents = int(target["amount_cents"])
            variance = abs(bank_amount_cents) - payload.total_cents
            bank_merchant_raw = target["bank_merchant_raw"] or target["merchant_raw"]
            new_cycle_key = (
                str(target["cycle_key"])
                if int(target["cycle_key_locked"]) == 1
                else cycle_key_for_date(payload.receipt_date)
            )
            orig_amount = -payload.total_cents if variance != 0 else target["original_amount_cents"]

            conn.execute(
                """
                UPDATE transactions
                SET occurred_date = ?,
                    merchant_raw = ?,
                    bank_merchant_raw = ?,
                    merchant_normalized = ?,
                    category = COALESCE(?, category),
                    category_id = COALESCE(?, category_id),
                    notes = COALESCE(?, notes),
                    original_amount_cents = ?,
                    amount_variance_cents = ?,
                    cycle_key = ?,
                    reconciliation_status = 'reconciled',
                    updated_at = datetime('now')
                WHERE id = ?
                """,
                (
                    receipt_date_iso,
                    merchant_raw,
                    bank_merchant_raw,
                    merchant_norm,
                    resolved_category_name,
                    resolved_category_id,
                    payload.notes,
                    orig_amount,
                    variance,
                    new_cycle_key,
                    target_id,
                ),
            )

            final_image_path = _rename_receipt_file(
                current_path_str=payload.image_path,
                receipt_date=payload.receipt_date,
                merchant_raw=merchant_raw,
                raw_ocr_json=payload.raw_ocr_json,
                notes=payload.notes,
                bank_merchant_raw=str(bank_merchant_raw) if bank_merchant_raw else None,
            )

            conn.execute(
                """
                INSERT INTO receipts (
                    transaction_id, image_path, image_sha256,
                    merchant_name, receipt_date, card_last4, currency,
                    subtotal_cents, discount_cents, tax_cents, tip_cents, total_cents,
                    raw_ocr_json
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    target_id,
                    final_image_path,
                    payload.image_sha256,
                    merchant_raw,
                    receipt_date_iso,
                    payload.card_last4,
                    payload.currency.upper(),
                    payload.subtotal_cents,
                    payload.discount_cents,
                    payload.tax_cents,
                    payload.tip_cents,
                    payload.total_cents,
                    payload.raw_ocr_json,
                ),
            )

            for item in payload.line_items:
                conn.execute(
                    """
                    INSERT INTO transaction_line_items (
                        transaction_id, name, quantity, unit_price_cents, total_cents, item_type
                    ) VALUES (?, ?, ?, ?, ?, ?)
                    """,
                    (
                        target_id,
                        item.name.strip(),
                        item.quantity,
                        item.unit_price_cents,
                        item.total_cents,
                        item.item_type,
                    ),
                )

            if payload.line_items and variance != 0:
                is_fx = payload.currency.upper() != str(target["currency"]).upper()
                if variance > 0 and not is_fx:
                    conn.execute(
                        """
                        INSERT INTO transaction_line_items (
                            transaction_id, name, quantity, unit_price_cents, total_cents, item_type
                        ) VALUES (?, ?, 1, ?, ?, 'tip')
                        """,
                        (target_id, POST_RECEIPT_TIP_NAME, variance, variance),
                    )
                else:
                    conn.execute(
                        """
                        INSERT INTO transaction_line_items (
                            transaction_id, name, quantity, unit_price_cents, total_cents, item_type
                        ) VALUES (?, ?, 1, ?, ?, 'adjustment')
                        """,
                        (target_id, SETTLEMENT_ADJUSTMENT_NAME, variance, variance),
                    )

            tx_id = target_id
        else:
            if payload.account_id is not None:
                acc = conn.execute(
                    "SELECT id FROM accounts WHERE id = ?",
                    (payload.account_id,),
                ).fetchone()
                if acc is None:
                    raise HTTPException(
                        status_code=status.HTTP_404_NOT_FOUND,
                        detail=f"Account {payload.account_id} not found",
                    )

            cur = conn.execute(
                """
                INSERT INTO transactions (
                    account_id, amount_cents, currency, tx_type,
                    merchant_raw, merchant_normalized, category, category_id,
                    occurred_date, cycle_key, cycle_key_locked,
                    source, reconciliation_status, notes
                ) VALUES (?, ?, ?, 'expense', ?, ?, ?, ?, ?, ?, 0, 'receipt_ocr', 'unmatched_local', ?)
                """,
                (
                    payload.account_id,
                    -payload.total_cents,
                    payload.currency.upper(),
                    merchant_raw,
                    merchant_norm,
                    resolved_category_name,
                    resolved_category_id,
                    receipt_date_iso,
                    cycle_key_for_date(payload.receipt_date),
                    payload.notes,
                ),
            )
            tx_id = int(cur.lastrowid) if cur.lastrowid is not None else 0

            final_image_path = _rename_receipt_file(
                current_path_str=payload.image_path,
                receipt_date=payload.receipt_date,
                merchant_raw=merchant_raw,
                raw_ocr_json=payload.raw_ocr_json,
                notes=payload.notes,
                bank_merchant_raw=None,
            )

            conn.execute(
                """
                INSERT INTO receipts (
                    transaction_id, image_path, image_sha256,
                    merchant_name, receipt_date, card_last4, currency,
                    subtotal_cents, discount_cents, tax_cents, tip_cents, total_cents,
                    raw_ocr_json
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    tx_id,
                    final_image_path,
                    payload.image_sha256,
                    merchant_raw,
                    receipt_date_iso,
                    payload.card_last4,
                    payload.currency.upper(),
                    payload.subtotal_cents,
                    payload.discount_cents,
                    payload.tax_cents,
                    payload.tip_cents,
                    payload.total_cents,
                    payload.raw_ocr_json,
                ),
            )

            for item in payload.line_items:
                conn.execute(
                    """
                    INSERT INTO transaction_line_items (
                        transaction_id, name, quantity, unit_price_cents, total_cents, item_type
                    ) VALUES (?, ?, ?, ?, ?, ?)
                    """,
                    (
                        tx_id,
                        item.name.strip(),
                        item.quantity,
                        item.unit_price_cents,
                        item.total_cents,
                        item.item_type,
                    ),
                )

    logger.info(
        "Confirmed receipt: tx_id=%d attached_to=%s merchant=%r total_cents=%d line_items=%d",
        tx_id,
        payload.attach_to_transaction_id,
        payload.merchant_name.strip(),
        payload.total_cents,
        len(payload.line_items),
    )
    return get_transaction_by_id(conn, tx_id)


def list_receipts(
    conn: sqlite3.Connection,
    *,
    cycle: str | None = None,
    account_id: int | None = None,
    search: str | None = None,
) -> list[ReceiptListItem]:
    """List saved receipts joined with their transaction, account, and itemized lines."""
    clauses: list[str] = []
    params: list[object] = []

    if cycle is not None:
        clauses.append("t.cycle_key = ?")
        params.append(cycle)
    if account_id is not None:
        clauses.append("t.account_id = ?")
        params.append(account_id)

    where_sql = f"WHERE {' AND '.join(clauses)}" if clauses else ""
    rows = conn.execute(
        f"""
        SELECT
            r.id,
            r.transaction_id,
            r.image_path,
            r.merchant_name,
            r.receipt_date,
            r.card_last4,
            r.currency,
            r.subtotal_cents,
            r.discount_cents,
            r.tax_cents,
            r.tip_cents,
            r.total_cents,
            r.created_at,
            t.cycle_key,
            t.account_id,
            t.category,
            t.reconciliation_status,
            t.notes,
            t.bank_merchant_raw,
            a.name AS account_name
        FROM receipts r
        JOIN transactions t ON t.id = r.transaction_id
        LEFT JOIN accounts a ON a.id = t.account_id
        {where_sql}
        ORDER BY r.receipt_date DESC, r.id DESC
        """,
        params,
    ).fetchall()

    if not rows:
        return []

    tx_ids = [int(r["transaction_id"]) for r in rows]
    placeholders = ",".join("?" for _ in tx_ids)
    li_rows = conn.execute(
        f"""
        SELECT id, transaction_id, name, quantity, unit_price_cents, total_cents, item_type
        FROM transaction_line_items
        WHERE transaction_id IN ({placeholders})
        ORDER BY id ASC
        """,
        tx_ids,
    ).fetchall()

    items_by_tx: dict[int, list[LineItemResponse]] = {}
    for li in li_rows:
        items_by_tx.setdefault(int(li["transaction_id"]), []).append(
            LineItemResponse(
                id=int(li["id"]),
                name=str(li["name"]),
                quantity=float(li["quantity"]),
                unit_price_cents=int(li["unit_price_cents"]),
                total_cents=int(li["total_cents"]),
                item_type=str(li["item_type"]),  # type: ignore[arg-type]
            )
        )

    needle = search.strip().lower() if search and search.strip() else None
    results: list[ReceiptListItem] = []
    for r in rows:
        tx_id = int(r["transaction_id"])
        img_path = Path(str(r["image_path"]))
        filename = img_path.name
        line_items = items_by_tx.get(tx_id, [])

        if needle is not None:
            haystack = " ".join(
                part
                for part in (
                    str(r["merchant_name"] or ""),
                    filename,
                    str(r["category"] or ""),
                    str(r["notes"] or ""),
                    str(r["bank_merchant_raw"] or ""),
                    str(r["account_name"] or ""),
                    *(li.name for li in line_items),
                )
                if part
            ).lower()
            if needle not in haystack:
                continue

        results.append(
            ReceiptListItem(
                id=int(r["id"]),
                transaction_id=tx_id,
                filename=filename,
                is_pdf=img_path.suffix.lower() == ".pdf",
                merchant_name=str(r["merchant_name"]),
                receipt_date=date.fromisoformat(str(r["receipt_date"])),
                cycle_key=str(r["cycle_key"]),
                account_id=int(r["account_id"]) if r["account_id"] is not None else None,
                account_name=str(r["account_name"]) if r["account_name"] is not None else None,
                card_last4=str(r["card_last4"]) if r["card_last4"] is not None else None,
                category=str(r["category"]) if r["category"] is not None else None,
                reconciliation_status=str(r["reconciliation_status"]),  # type: ignore[arg-type]
                currency=str(r["currency"]),
                subtotal_cents=int(r["subtotal_cents"]),
                discount_cents=int(r["discount_cents"]),
                tax_cents=int(r["tax_cents"]),
                tip_cents=int(r["tip_cents"]),
                total_cents=int(r["total_cents"]),
                notes=str(r["notes"]) if r["notes"] is not None else None,
                created_at=datetime.fromisoformat(str(r["created_at"])),
                line_items=line_items,
            )
        )
    return results


def get_receipt_image_path(conn: sqlite3.Connection, receipt_id: int) -> tuple[Path, str]:
    row = conn.execute(
        "SELECT image_path FROM receipts WHERE id = ?",
        (receipt_id,),
    ).fetchone()
    if row is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Receipt {receipt_id} not found",
        )
    path = Path(row["image_path"])
    if not path.is_file():
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Receipt image file missing on disk for receipt {receipt_id}",
        )
    ext = path.suffix.lower().lstrip(".")
    mime = _EXT_TO_MIME.get(ext) or mimetypes.guess_type(path.name)[0] or "application/octet-stream"
    return path, mime
