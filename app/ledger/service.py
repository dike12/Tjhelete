from __future__ import annotations

import sqlite3
from datetime import date, datetime, timedelta
from typing import Callable

from fastapi import HTTPException, status

from app.budget.engine import allocate_proportional_cents
from app.budget.schemas import (
    OpeningBalanceCreate,
    ReceiptLineItemSplitRequest,
    TransactionSplitResponse,
    TransactionSplitsPut,
)
from app.core.cycle import current_cycle_key, cycle_bounds, cycle_key_for_date
from app.core.text import normalize_merchant
from app.db import immediate_transaction
from app.schemas import (
    AccountCoverage,
    AccountCreate,
    AccountPatch,
    AccountResponse,
    CycleLedgerResponse,
    CycleSummaryResponse,
    DuplicateCandidate,
    LineItemResponse,
    ManualTransactionCreate,
    ManualTransactionCreateResponse,
    ReceiptSummary,
    ReconStatus,
    RelatedTransactionSummary,
    TransactionPatch,
    TransactionResponse,
    TxType,
)

# Hook populated in Phase 3 by reconciliation/matcher.py
ReverseCandidateFinder = Callable[
    [sqlite3.Connection, int | None, date, int, str, str],
    list[DuplicateCandidate],
]
_reverse_candidate_finder: ReverseCandidateFinder | None = None


def set_reverse_candidate_finder(finder: ReverseCandidateFinder | None) -> None:
    global _reverse_candidate_finder
    _reverse_candidate_finder = finder


def _parse_date(val: str | None) -> date | None:
    return date.fromisoformat(val) if val is not None else None


def _parse_datetime(val: str | None) -> datetime | None:
    return datetime.fromisoformat(val) if val is not None else None


def list_accounts(conn: sqlite3.Connection) -> list[AccountResponse]:
    rows = conn.execute(
        """
        SELECT
            a.id,
            a.name,
            a.institution,
            a.account_type,
            a.account_scope,
            a.card_last4,
            a.currency,
            a.cutover_date,
            (
                SELECT t.amount_cents
                FROM transactions t
                WHERE t.account_id = a.id
                  AND t.tx_type = 'opening_balance'
                  AND t.reconciliation_status != 'voided'
                LIMIT 1
            ) AS opening_balance_cents,
            (
                SELECT COALESCE(SUM(t.amount_cents), 0)
                FROM transactions t
                WHERE t.account_id = a.id
                  AND t.reconciliation_status != 'voided'
                  AND (
                      a.cutover_date IS NULL
                      OR t.tx_type = 'opening_balance'
                      OR t.effective_date > a.cutover_date
                  )
            ) AS working_balance_cents,
            MAX(u.uploaded_at) AS last_uploaded_at,
            MIN(u.statement_min_date) AS statement_min_date,
            MAX(u.statement_max_date) AS statement_max_date
        FROM accounts a
        LEFT JOIN statement_uploads u ON u.account_id = a.id
        GROUP BY a.id
        ORDER BY a.id ASC
        """
    ).fetchall()

    results: list[AccountResponse] = []
    for row in rows:
        max_d = _parse_date(row["statement_max_date"])
        rec_start = max_d - timedelta(days=7) if max_d is not None else None
        cutover_d = _parse_date(row["cutover_date"])
        opening_cents = (
            int(row["opening_balance_cents"])
            if row["opening_balance_cents"] is not None
            else (0 if cutover_d is not None else None)
        )
        results.append(
            AccountResponse(
                id=int(row["id"]),
                name=row["name"],
                institution=row["institution"],
                account_type=row["account_type"],
                account_scope=row["account_scope"],
                card_last4=row["card_last4"],
                currency=row["currency"],
                cutover_date=cutover_d,
                opening_balance_cents=opening_cents,
                working_balance_cents=int(row["working_balance_cents"]),
                last_uploaded_at=_parse_datetime(row["last_uploaded_at"]),
                statement_min_date=_parse_date(row["statement_min_date"]),
                statement_max_date=max_d,
                recommended_export_start_date=rec_start,
            )
        )
    return results


def create_account(conn: sqlite3.Connection, payload: AccountCreate) -> AccountResponse:
    has_opening = (
        payload.opening_balance_cents is not None or payload.cutover_date is not None
    )
    cutover_d: date | None = (
        (payload.cutover_date or date.today()) if has_opening else None
    )
    cutover_iso = cutover_d.isoformat() if cutover_d is not None else None
    opening_cents = (
        payload.opening_balance_cents
        if payload.opening_balance_cents is not None
        else (0 if has_opening else None)
    )
    currency_upper = payload.currency.upper()

    try:
        with immediate_transaction(conn):
            cur = conn.execute(
                """
                INSERT INTO accounts (
                    name, institution, account_type, account_scope,
                    card_last4, currency, cutover_date
                )
                VALUES (?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    payload.name.strip(),
                    payload.institution,
                    payload.account_type,
                    payload.account_scope,
                    payload.card_last4,
                    currency_upper,
                    cutover_iso,
                ),
            )
            account_id = int(cur.lastrowid) if cur.lastrowid is not None else 0

            if (
                cutover_d is not None
                and cutover_iso is not None
                and opening_cents is not None
                and opening_cents != 0
            ):
                conn.execute(
                    """
                    INSERT INTO transactions (
                        account_id, amount_cents, currency, tx_type,
                        merchant_raw, merchant_normalized,
                        occurred_date, cycle_key, cycle_key_locked,
                        source, reconciliation_status, notes
                    ) VALUES (?, ?, ?, 'opening_balance', 'Opening Balance', 'OPENING BALANCE',
                              ?, ?, 0, 'manual', 'manual_final', 'Starting balance set at account creation')
                    """,
                    (
                        account_id,
                        opening_cents,
                        currency_upper,
                        cutover_iso,
                        cycle_key_for_date(cutover_d),
                    ),
                )
    except sqlite3.IntegrityError as exc:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"Account with name '{payload.name.strip()}' already exists or violates constraints.",
        ) from exc

    row = conn.execute(
        """
        SELECT id, name, institution, account_type, account_scope, card_last4, currency, cutover_date
        FROM accounts WHERE id = ?
        """,
        (account_id,),
    ).fetchone()
    assert row is not None
    return AccountResponse(
        id=int(row["id"]),
        name=row["name"],
        institution=row["institution"],
        account_type=row["account_type"],
        account_scope=row["account_scope"],
        card_last4=row["card_last4"],
        currency=row["currency"],
        cutover_date=_parse_date(row["cutover_date"]),
        opening_balance_cents=opening_cents,
        working_balance_cents=opening_cents if opening_cents is not None else 0,
    )


def patch_account(
    conn: sqlite3.Connection,
    account_id: int,
    payload: AccountPatch,
) -> AccountResponse:
    row = conn.execute(
        """
        SELECT id, name, institution, account_type, account_scope, card_last4, currency
        FROM accounts WHERE id = ?
        """,
        (account_id,),
    ).fetchone()
    if row is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Account {account_id} not found",
        )

    fields_set = payload.model_fields_set
    new_name = (
        payload.name.strip()
        if ("name" in fields_set and payload.name is not None)
        else str(row["name"])
    )
    if not new_name:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail="Account name cannot be blank.",
        )
    new_institution = (
        payload.institution
        if ("institution" in fields_set and payload.institution is not None)
        else str(row["institution"])
    )
    new_type = (
        payload.account_type
        if ("account_type" in fields_set and payload.account_type is not None)
        else str(row["account_type"])
    )
    new_scope = (
        payload.account_scope
        if ("account_scope" in fields_set and payload.account_scope is not None)
        else str(row["account_scope"])
    )
    new_card_last4 = (
        payload.card_last4
        if "card_last4" in fields_set
        else row["card_last4"]
    )
    new_currency = (
        payload.currency.strip().upper()
        if ("currency" in fields_set and payload.currency is not None)
        else str(row["currency"])
    )

    try:
        with immediate_transaction(conn):
            conn.execute(
                """
                UPDATE accounts
                SET name = ?, institution = ?, account_type = ?,
                    account_scope = ?, card_last4 = ?, currency = ?
                WHERE id = ?
                """,
                (
                    new_name,
                    new_institution,
                    new_type,
                    new_scope,
                    new_card_last4,
                    new_currency,
                    account_id,
                ),
            )
    except sqlite3.IntegrityError as exc:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"Account with name '{new_name}' already exists or violates constraints.",
        ) from exc

    for acc in list_accounts(conn):
        if acc.id == account_id:
            return acc
    raise HTTPException(
        status_code=status.HTTP_404_NOT_FOUND,
        detail=f"Account {account_id} not found",
    )


def create_opening_balance(
    conn: sqlite3.Connection,
    account_id: int,
    payload: OpeningBalanceCreate,
) -> TransactionResponse:
    account = conn.execute(
        "SELECT * FROM accounts WHERE id = ?",
        (account_id,),
    ).fetchone()
    if account is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Account {account_id} not found",
        )

    if account["cutover_date"] is not None:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"Account {account_id} already has a starting balance cutover set ({account['cutover_date']}).",
        )

    existing = conn.execute(
        """
        SELECT id FROM transactions
        WHERE account_id = ?
          AND tx_type = 'opening_balance'
          AND reconciliation_status != 'voided'
        """,
        (account_id,),
    ).fetchone()
    if existing is not None:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"Account {account_id} already has an active opening balance (tx_id={existing['id']}).",
        )

    cutover_iso = payload.cutover_date.isoformat()
    cycle_key = cycle_key_for_date(payload.cutover_date)

    try:
        with immediate_transaction(conn):
            conn.execute(
                "UPDATE accounts SET cutover_date = ? WHERE id = ?",
                (cutover_iso, account_id),
            )
            cur = conn.execute(
                """
                INSERT INTO transactions (
                    account_id, amount_cents, currency, tx_type,
                    merchant_raw, merchant_normalized,
                    occurred_date, cycle_key, cycle_key_locked,
                    source, reconciliation_status, notes
                ) VALUES (?, ?, ?, 'opening_balance', 'Opening Balance', 'OPENING BALANCE',
                          ?, ?, 0, 'manual', 'manual_final', ?)
                """,
                (
                    account_id,
                    payload.amount_cents,
                    account["currency"],
                    cutover_iso,
                    cycle_key,
                    payload.notes,
                ),
            )
            tx_id = int(cur.lastrowid) if cur.lastrowid is not None else 0
    except sqlite3.IntegrityError as exc:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"Opening balance conflict for account {account_id}: {exc}",
        ) from exc

    return get_transaction_by_id(conn, tx_id)


def get_account_coverage(conn: sqlite3.Connection) -> list[AccountCoverage]:
    rows = conn.execute(
        """
        SELECT
            a.id AS account_id,
            a.name,
            a.institution,
            a.account_type,
            MAX(u.statement_max_date) AS statement_max_date
        FROM accounts a
        LEFT JOIN statement_uploads u ON u.account_id = a.id
        GROUP BY a.id
        ORDER BY a.id ASC
        """
    ).fetchall()
    return [
        AccountCoverage(
            account_id=int(row["account_id"]),
            name=row["name"],
            institution=row["institution"],
            account_type=row["account_type"],
            statement_max_date=_parse_date(row["statement_max_date"]),
        )
        for row in rows
    ]


def build_transaction_response(
    conn: sqlite3.Connection,
    row: sqlite3.Row,
    stale_cutoff: date | None = None,
) -> TransactionResponse:
    tx_id = int(row["id"])
    cutoff = stale_cutoff or (date.today() - timedelta(days=14))

    receipt_row = conn.execute(
        """
        SELECT id, image_path, merchant_name, receipt_date, card_last4, currency,
               subtotal_cents, discount_cents, tax_cents, tip_cents, total_cents
        FROM receipts
        WHERE transaction_id = ?
        """,
        (tx_id,),
    ).fetchone()

    receipt = (
        ReceiptSummary(
            id=int(receipt_row["id"]),
            image_path=receipt_row["image_path"],
            merchant_name=receipt_row["merchant_name"],
            receipt_date=date.fromisoformat(receipt_row["receipt_date"]),
            card_last4=receipt_row["card_last4"],
            currency=receipt_row["currency"],
            subtotal_cents=int(receipt_row["subtotal_cents"]),
            discount_cents=int(receipt_row["discount_cents"]),
            tax_cents=int(receipt_row["tax_cents"]),
            tip_cents=int(receipt_row["tip_cents"]),
            total_cents=int(receipt_row["total_cents"]),
        )
        if receipt_row is not None
        else None
    )

    item_rows = conn.execute(
        """
        SELECT id, name, quantity, unit_price_cents, total_cents, item_type
        FROM transaction_line_items
        WHERE transaction_id = ?
        ORDER BY id ASC
        """,
        (tx_id,),
    ).fetchall()

    line_items = [
        LineItemResponse(
            id=int(r["id"]),
            name=r["name"],
            quantity=float(r["quantity"]),
            unit_price_cents=int(r["unit_price_cents"]),
            total_cents=int(r["total_cents"]),
            item_type=r["item_type"],
        )
        for r in item_rows
    ]

    split_rows = conn.execute(
        """
        SELECT s.id, s.transaction_id, s.category_id, c.name AS category_name,
               s.amount_cents, s.notes
        FROM transaction_splits s
        JOIN categories c ON c.id = s.category_id
        WHERE s.transaction_id = ?
        ORDER BY s.id ASC
        """,
        (tx_id,),
    ).fetchall()

    splits = [
        TransactionSplitResponse(
            id=int(sr["id"]),
            transaction_id=int(sr["transaction_id"]),
            category_id=int(sr["category_id"]),
            category_name=sr["category_name"],
            amount_cents=int(sr["amount_cents"]),
            notes=sr["notes"],
        )
        for sr in split_rows
    ]

    occurred = _parse_date(row["occurred_date"])
    posted = _parse_date(row["posted_date"])
    effective = date.fromisoformat(row["effective_date"])
    is_stale = (
        row["reconciliation_status"] == "unmatched_local"
        and occurred is not None
        and occurred <= cutoff
    )

    cat_id_val = row["category_id"] if "category_id" in row.keys() else None
    related_id = int(row["related_tx_id"]) if row["related_tx_id"] is not None else None
    related_tx: RelatedTransactionSummary | None = None
    if related_id is not None:
        rel_row = conn.execute(
            """
            SELECT
                t.id,
                t.account_id,
                a.name AS account_name,
                t.merchant_raw,
                t.effective_date,
                t.cycle_key,
                t.amount_cents,
                t.currency,
                t.tx_type
            FROM transactions t
            LEFT JOIN accounts a ON a.id = t.account_id
            WHERE t.id = ?
            """,
            (related_id,),
        ).fetchone()
        if rel_row is not None:
            related_tx = RelatedTransactionSummary(
                id=int(rel_row["id"]),
                account_id=int(rel_row["account_id"]) if rel_row["account_id"] is not None else None,
                account_name=rel_row["account_name"],
                merchant_raw=rel_row["merchant_raw"],
                effective_date=date.fromisoformat(rel_row["effective_date"]),
                cycle_key=rel_row["cycle_key"],
                amount_cents=int(rel_row["amount_cents"]),
                currency=rel_row["currency"],
                tx_type=rel_row["tx_type"],
            )

    return TransactionResponse(
        id=tx_id,
        account_id=int(row["account_id"]) if row["account_id"] is not None else None,
        upload_id=int(row["upload_id"]) if row["upload_id"] is not None else None,
        external_tx_id=row["external_tx_id"],
        amount_cents=int(row["amount_cents"]),
        original_amount_cents=(
            int(row["original_amount_cents"])
            if row["original_amount_cents"] is not None
            else None
        ),
        amount_variance_cents=int(row["amount_variance_cents"]),
        currency=row["currency"],
        tx_type=row["tx_type"],
        related_tx_id=related_id,
        related_tx=related_tx,
        merchant_raw=row["merchant_raw"],
        bank_merchant_raw=row["bank_merchant_raw"],
        merchant_normalized=row["merchant_normalized"],
        category=row["category"],
        category_id=int(cat_id_val) if cat_id_val is not None else None,
        occurred_date=occurred,
        posted_date=posted,
        effective_date=effective,
        cycle_key=row["cycle_key"],
        cycle_key_locked=bool(row["cycle_key_locked"]),
        source=row["source"],
        reconciliation_status=row["reconciliation_status"],
        is_stale=is_stale,
        notes=row["notes"],
        receipt=receipt,
        line_items=line_items,
        splits=splits,
    )


def get_transaction_by_id(conn: sqlite3.Connection, tx_id: int) -> TransactionResponse:
    row = conn.execute("SELECT * FROM transactions WHERE id = ?", (tx_id,)).fetchone()
    if row is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Transaction {tx_id} not found",
        )
    return build_transaction_response(conn, row)


def get_cycle_ledger(
    conn: sqlite3.Connection,
    cycle: str | None = None,
    account_id: int | None = None,
    recon_status: ReconStatus | None = None,
    tx_type: TxType | None = None,
    search: str | None = None,
) -> CycleLedgerResponse:
    cycle_key = cycle or current_cycle_key()
    try:
        start_date, end_date = cycle_bounds(cycle_key)
    except ValueError as exc:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail=str(exc),
        ) from exc

    stale_cutoff = date.today() - timedelta(days=14)
    stale_cutoff_iso = stale_cutoff.isoformat()

    rollup = conn.execute(
        """
        SELECT
            COALESCE(SUM(CASE WHEN tx_type IN ('expense', 'refund') THEN amount_cents ELSE 0 END), 0) AS net_spend_cents,
            COALESCE(SUM(CASE WHEN tx_type = 'income' THEN amount_cents ELSE 0 END), 0) AS earned_income_cents,
            COALESCE(SUM(CASE WHEN tx_type = 'transfer' THEN amount_cents ELSE 0 END), 0) AS transfers_net_cents,
            COALESCE(SUM(CASE
                WHEN reconciliation_status = 'unmatched_local' AND occurred_date <= ?
                THEN 1 ELSE 0
            END), 0) AS stale_unmatched_count
        FROM transactions
        WHERE cycle_key = ?
          AND reconciliation_status != 'voided'
        """,
        (stale_cutoff_iso, cycle_key),
    ).fetchone()
    assert rollup is not None

    pending_row = conn.execute(
        "SELECT COUNT(*) AS cnt FROM reconciliation_queue WHERE status = 'pending'"
    ).fetchone()
    assert pending_row is not None

    summary = CycleSummaryResponse(
        cycle_key=cycle_key,
        cycle_start_date=start_date,
        cycle_end_date=end_date,
        net_spend_cents=int(rollup["net_spend_cents"]),
        earned_income_cents=int(rollup["earned_income_cents"]),
        transfers_net_cents=int(rollup["transfers_net_cents"]),
        stale_unmatched_count=int(rollup["stale_unmatched_count"]),
        pending_queue_count=int(pending_row["cnt"]),
        account_coverage=get_account_coverage(conn),
    )

    clauses = ["cycle_key = ?"]
    params: list[object] = [cycle_key]

    if account_id is not None:
        clauses.append("account_id = ?")
        params.append(account_id)
    if recon_status is not None:
        clauses.append("reconciliation_status = ?")
        params.append(recon_status)
    if tx_type is not None:
        clauses.append("tx_type = ?")
        params.append(tx_type)
    if search is not None and search.strip():
        like = f"%{search.strip()}%"
        clauses.append(
            "(merchant_raw LIKE ? OR COALESCE(bank_merchant_raw, '') LIKE ? "
            "OR merchant_normalized LIKE ? OR COALESCE(category, '') LIKE ? "
            "OR COALESCE(notes, '') LIKE ?)"
        )
        params.extend([like, like, like, like, like])

    where_sql = " AND ".join(clauses)
    tx_rows = conn.execute(
        f"SELECT * FROM transactions WHERE {where_sql} ORDER BY effective_date DESC, id DESC",
        params,
    ).fetchall()

    transactions = [
        build_transaction_response(conn, r, stale_cutoff=stale_cutoff)
        for r in tx_rows
    ]
    return CycleLedgerResponse(summary=summary, transactions=transactions)


def create_manual_transaction(
    conn: sqlite3.Connection,
    payload: ManualTransactionCreate,
) -> ManualTransactionCreateResponse:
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

    if not payload.force_create and not payload.is_cash_final and _reverse_candidate_finder is not None:
        candidates = _reverse_candidate_finder(
            conn,
            payload.account_id,
            payload.occurred_date,
            payload.amount_cents,
            payload.merchant_raw,
            payload.currency.upper(),
        )
        strong_candidates = [c for c in candidates if c.match_score >= 60]
        if strong_candidates:
            return ManualTransactionCreateResponse(
                created=False,
                transaction=None,
                duplicate_candidates=strong_candidates,
            )

    category_name = payload.category
    category_id = payload.category_id
    if category_id is not None:
        cat_row = conn.execute(
            "SELECT id, name FROM categories WHERE id = ?",
            (category_id,),
        ).fetchone()
        if cat_row is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"Category {category_id} not found",
            )
        if category_name is None:
            category_name = str(cat_row["name"])

    recon_status: ReconStatus = "manual_final" if payload.is_cash_final else "unmatched_local"
    merchant_raw = payload.merchant_raw.strip()
    merchant_normalized = normalize_merchant(merchant_raw)
    cycle_key = cycle_key_for_date(payload.occurred_date)

    with immediate_transaction(conn):
        cur = conn.execute(
            """
            INSERT INTO transactions (
                account_id, amount_cents, currency, tx_type,
                merchant_raw, merchant_normalized, category, category_id,
                occurred_date, cycle_key, cycle_key_locked,
                source, reconciliation_status, notes
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'manual', ?, ?)
            """,
            (
                payload.account_id,
                payload.amount_cents,
                payload.currency.upper(),
                payload.tx_type,
                merchant_raw,
                merchant_normalized,
                category_name,
                category_id,
                payload.occurred_date.isoformat(),
                cycle_key,
                recon_status,
                payload.notes,
            ),
        )
        tx_id = int(cur.lastrowid) if cur.lastrowid is not None else 0

    return ManualTransactionCreateResponse(
        created=True,
        transaction=get_transaction_by_id(conn, tx_id),
        duplicate_candidates=[],
    )


def patch_transaction(
    conn: sqlite3.Connection,
    tx_id: int,
    payload: TransactionPatch,
) -> TransactionResponse:
    row = conn.execute("SELECT * FROM transactions WHERE id = ?", (tx_id,)).fetchone()
    if row is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Transaction {tx_id} not found",
        )

    updates: list[str] = []
    params: list[object] = []
    fields_set = payload.model_fields_set

    if "category" in fields_set:
        updates.append("category = ?")
        params.append(payload.category)

    if "category_id" in fields_set:
        if payload.category_id is not None:
            has_splits = conn.execute(
                "SELECT 1 FROM transaction_splits WHERE transaction_id = ? LIMIT 1",
                (tx_id,),
            ).fetchone()
            if has_splits is not None:
                raise HTTPException(
                    status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
                    detail="Cannot assign a single category_id while transaction has splits; delete splits first.",
                )
            cat_row = conn.execute(
                "SELECT id, name FROM categories WHERE id = ?",
                (payload.category_id,),
            ).fetchone()
            if cat_row is None:
                raise HTTPException(
                    status_code=status.HTTP_404_NOT_FOUND,
                    detail=f"Category {payload.category_id} not found",
                )
            updates.append("category_id = ?")
            params.append(payload.category_id)
            if "category" not in fields_set:
                updates.append("category = ?")
                params.append(str(cat_row["name"]))
        else:
            updates.append("category_id = NULL")
            if "category" not in fields_set:
                updates.append("category = NULL")

    if "notes" in fields_set:
        updates.append("notes = ?")
        params.append(payload.notes)

    if "tx_type" in fields_set and payload.tx_type is not None:
        if row["tx_type"] == "opening_balance" or payload.tx_type == "opening_balance":
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
                detail="Opening balance transaction types cannot be changed via PATCH.",
            )
        amount_cents = int(row["amount_cents"])
        if payload.tx_type == "expense" and amount_cents >= 0:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
                detail="Cannot set tx_type='expense' on a non-negative amount",
            )
        if payload.tx_type in ("refund", "income") and amount_cents <= 0:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
                detail=f"Cannot set tx_type='{payload.tx_type}' on a non-positive amount",
            )
        updates.append("tx_type = ?")
        params.append(payload.tx_type)

    if "cycle_key_locked" in fields_set and payload.cycle_key_locked is False:
        if "cycle_key" in fields_set and payload.cycle_key is not None:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
                detail="Cannot pass cycle_key together with cycle_key_locked=false.",
            )
        natural_cycle = cycle_key_for_date(date.fromisoformat(str(row["effective_date"])))
        updates.append("cycle_key = ?")
        params.append(natural_cycle)
        updates.append("cycle_key_locked = 0")
    elif "cycle_key" in fields_set and payload.cycle_key is not None:
        try:
            cycle_bounds(payload.cycle_key)
        except ValueError as exc:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
                detail=str(exc),
            ) from exc
        updates.append("cycle_key = ?")
        params.append(payload.cycle_key)
        updates.append("cycle_key_locked = 1")
    elif "cycle_key_locked" in fields_set and payload.cycle_key_locked is True:
        updates.append("cycle_key_locked = 1")

    if "reconciliation_status" in fields_set and payload.reconciliation_status is not None:
        current_status = row["reconciliation_status"]
        if current_status != "unmatched_local":
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
                detail=(
                    f"Cannot change reconciliation_status from '{current_status}' "
                    f"to '{payload.reconciliation_status}'; only 'unmatched_local' entries can be updated"
                ),
            )
        updates.append("reconciliation_status = ?")
        params.append(payload.reconciliation_status)

    if updates:
        updates.append("updated_at = datetime('now')")
        params.append(tx_id)
        with immediate_transaction(conn):
            conn.execute(
                f"UPDATE transactions SET {', '.join(updates)} WHERE id = ?",
                params,
            )

    return get_transaction_by_id(conn, tx_id)


def put_transaction_splits(
    conn: sqlite3.Connection,
    tx_id: int,
    payload: TransactionSplitsPut,
) -> TransactionResponse:
    tx = conn.execute("SELECT * FROM transactions WHERE id = ?", (tx_id,)).fetchone()
    if tx is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Transaction {tx_id} not found",
        )
    if tx["tx_type"] not in ("expense", "refund"):
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail=f"Splits are only supported on expense/refund transactions, got '{tx['tx_type']}'.",
        )

    parent_amount = int(tx["amount_cents"])
    parent_sign = 1 if parent_amount > 0 else -1

    splits_sum = 0
    for item in payload.splits:
        item_sign = 1 if item.amount_cents > 0 else -1
        if item_sign != parent_sign:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
                detail="All split amounts must share the same sign as the parent transaction.",
            )
        cat = conn.execute(
            "SELECT id FROM categories WHERE id = ?",
            (item.category_id,),
        ).fetchone()
        if cat is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"Category {item.category_id} not found",
            )
        splits_sum += item.amount_cents

    if splits_sum != parent_amount:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail=f"Splits sum ({splits_sum}) must equal parent amount_cents ({parent_amount}).",
        )

    with immediate_transaction(conn):
        conn.execute("DELETE FROM transaction_splits WHERE transaction_id = ?", (tx_id,))
        for item in payload.splits:
            conn.execute(
                """
                INSERT INTO transaction_splits (transaction_id, category_id, amount_cents, notes)
                VALUES (?, ?, ?, ?)
                """,
                (tx_id, item.category_id, item.amount_cents, item.notes),
            )
        conn.execute(
            """
            UPDATE transactions
            SET category_id = NULL, category = NULL, updated_at = datetime('now')
            WHERE id = ?
            """,
            (tx_id,),
        )

    return get_transaction_by_id(conn, tx_id)


def delete_transaction_splits(
    conn: sqlite3.Connection,
    tx_id: int,
) -> TransactionResponse:
    tx = conn.execute("SELECT id FROM transactions WHERE id = ?", (tx_id,)).fetchone()
    if tx is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Transaction {tx_id} not found",
        )
    with immediate_transaction(conn):
        conn.execute("DELETE FROM transaction_splits WHERE transaction_id = ?", (tx_id,))
        conn.execute(
            "UPDATE transactions SET updated_at = datetime('now') WHERE id = ?",
            (tx_id,),
        )
    return get_transaction_by_id(conn, tx_id)


def split_transaction_from_receipt(
    conn: sqlite3.Connection,
    tx_id: int,
    payload: ReceiptLineItemSplitRequest,
) -> TransactionResponse:
    tx = conn.execute("SELECT * FROM transactions WHERE id = ?", (tx_id,)).fetchone()
    if tx is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Transaction {tx_id} not found",
        )
    if tx["tx_type"] not in ("expense", "refund"):
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail="Receipt splitting is only supported on expense/refund transactions.",
        )

    if not payload.item_category_map:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail="item_category_map cannot be empty.",
        )

    line_item_rows = conn.execute(
        "SELECT id, item_type, total_cents FROM transaction_line_items WHERE transaction_id = ?",
        (tx_id,),
    ).fetchall()
    if not line_item_rows:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail=f"Transaction {tx_id} has no receipt line items to split.",
        )

    items_by_id = {int(r["id"]): r for r in line_item_rows}
    cat_weights_map: dict[int, int] = {}

    for raw_item_id, cat_id in payload.item_category_map.items():
        item_id = int(raw_item_id)
        if item_id not in items_by_id:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
                detail=f"Line item {item_id} does not belong to transaction {tx_id}.",
            )
        item_row = items_by_id[item_id]
        if item_row["item_type"] != "item":
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
                detail=f"Line item {item_id} has item_type='{item_row['item_type']}'; only 'item' rows can be mapped.",
            )
        cat = conn.execute("SELECT id FROM categories WHERE id = ?", (cat_id,)).fetchone()
        if cat is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"Category {cat_id} not found",
            )
        cat_weights_map[cat_id] = cat_weights_map.get(cat_id, 0) + int(item_row["total_cents"])

    if len(cat_weights_map) < 2:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail="Receipt split requires mapping items to at least 2 distinct categories.",
        )

    weights = sorted(cat_weights_map.items(), key=lambda pair: pair[0])
    parent_amount = int(tx["amount_cents"])
    allocated = allocate_proportional_cents(parent_amount, weights)

    with immediate_transaction(conn):
        conn.execute("DELETE FROM transaction_splits WHERE transaction_id = ?", (tx_id,))
        for cat_id, split_amt in allocated.items():
            conn.execute(
                """
                INSERT INTO transaction_splits (transaction_id, category_id, amount_cents, notes)
                VALUES (?, ?, ?, 'Proportional split from receipt line items')
                """,
                (tx_id, cat_id, split_amt),
            )
        conn.execute(
            """
            UPDATE transactions
            SET category_id = NULL, category = NULL, updated_at = datetime('now')
            WHERE id = ?
            """,
            (tx_id,),
        )

    return get_transaction_by_id(conn, tx_id)
