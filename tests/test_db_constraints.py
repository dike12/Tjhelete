from __future__ import annotations

import sqlite3

import pytest


def _create_account(conn: sqlite3.Connection, name: str = "Amex Cobalt") -> int:
    cur = conn.execute(
        """
        INSERT INTO accounts (name, institution, account_type, card_last4, currency)
        VALUES (?, 'amex', 'credit', '1234', 'CAD')
        """,
        (name,),
    )
    conn.commit()
    assert cur.lastrowid is not None
    return int(cur.lastrowid)


def _create_upload(
    conn: sqlite3.Connection,
    account_id: int,
    file_sha256: str = "a" * 64,
    rows_total: int = 1,
    rows_inserted: int = 1,
) -> int:
    cur = conn.execute(
        """
        INSERT INTO statement_uploads (
            account_id, filename, file_format, file_sha256, storage_path,
            rows_total, rows_inserted, rows_merged, rows_queued, rows_skipped
        ) VALUES (?, 'stmt.csv', 'csv', ?, 'data/statements/a.csv', ?, ?, 0, 0, 0)
        """,
        (account_id, file_sha256, rows_total, rows_inserted),
    )
    conn.commit()
    assert cur.lastrowid is not None
    return int(cur.lastrowid)


def test_reject_positive_expense(db_conn: sqlite3.Connection) -> None:
    account_id = _create_account(db_conn)
    with pytest.raises(sqlite3.IntegrityError):
        db_conn.execute(
            """
            INSERT INTO transactions (
                account_id, amount_cents, tx_type, merchant_raw, merchant_normalized,
                occurred_date, cycle_key, source, reconciliation_status
            ) VALUES (?, 500, 'expense', 'Coffee', 'COFFEE',
                      '2026-12-01', '2026-12', 'manual', 'unmatched_local')
            """,
            (account_id,),
        )


def test_reject_negative_refund(db_conn: sqlite3.Connection) -> None:
    account_id = _create_account(db_conn)
    with pytest.raises(sqlite3.IntegrityError):
        db_conn.execute(
            """
            INSERT INTO transactions (
                account_id, amount_cents, tx_type, merchant_raw, merchant_normalized,
                occurred_date, cycle_key, source, reconciliation_status
            ) VALUES (?, -500, 'refund', 'Refund Store', 'REFUND STORE',
                      '2026-12-01', '2026-12', 'manual', 'unmatched_local')
            """,
            (account_id,),
        )


def test_reject_cleared_bank_missing_external_tx_id(db_conn: sqlite3.Connection) -> None:
    account_id = _create_account(db_conn)
    upload_id = _create_upload(db_conn, account_id)
    with pytest.raises(sqlite3.IntegrityError):
        db_conn.execute(
            """
            INSERT INTO transactions (
                account_id, upload_id, external_tx_id, amount_cents, tx_type,
                merchant_raw, merchant_normalized, posted_date, cycle_key,
                source, reconciliation_status
            ) VALUES (?, ?, NULL, -500, 'expense', 'Coffee', 'COFFEE',
                      '2026-12-01', '2026-12', 'statement_upload', 'cleared_bank')
            """,
            (account_id, upload_id),
        )


def test_reject_unmatched_local_with_external_tx_id(db_conn: sqlite3.Connection) -> None:
    account_id = _create_account(db_conn)
    with pytest.raises(sqlite3.IntegrityError):
        db_conn.execute(
            """
            INSERT INTO transactions (
                account_id, external_tx_id, amount_cents, tx_type,
                merchant_raw, merchant_normalized, occurred_date, cycle_key,
                source, reconciliation_status
            ) VALUES (?, 'ext-1234', -500, 'expense', 'Coffee', 'COFFEE',
                      '2026-12-01', '2026-12', 'manual', 'unmatched_local')
            """,
            (account_id,),
        )


def test_reject_broken_receipt_math(db_conn: sqlite3.Connection) -> None:
    with pytest.raises(sqlite3.IntegrityError):
        db_conn.execute(
            """
            INSERT INTO receipts (
                image_path, image_sha256, merchant_name, receipt_date,
                subtotal_cents, discount_cents, tax_cents, tip_cents, total_cents,
                raw_ocr_json
            ) VALUES (
                'data/receipts/abc.jpg', ?, 'Bistro 42', '2026-12-05',
                3500, 0, 500, 0, 4100, '{}'
            )
            """,
            ("b" * 64,),
        )


def test_reject_broken_upload_row_total(db_conn: sqlite3.Connection) -> None:
    account_id = _create_account(db_conn)
    with pytest.raises(sqlite3.IntegrityError):
        db_conn.execute(
            """
            INSERT INTO statement_uploads (
                account_id, filename, file_format, file_sha256, storage_path,
                rows_total, rows_inserted, rows_merged, rows_queued, rows_skipped
            ) VALUES (?, 'stmt.csv', 'csv', ?, 'data/statements/a.csv', 5, 2, 1, 0, 0)
            """,
            (account_id, "c" * 64),
        )


def test_reject_duplicate_account_file_sha256(db_conn: sqlite3.Connection) -> None:
    account_id = _create_account(db_conn)
    sha = "d" * 64
    _create_upload(db_conn, account_id, file_sha256=sha)
    with pytest.raises(sqlite3.IntegrityError):
        _create_upload(db_conn, account_id, file_sha256=sha)


def test_reject_duplicate_account_external_tx_id(db_conn: sqlite3.Connection) -> None:
    account_id = _create_account(db_conn)
    upload_id = _create_upload(db_conn, account_id)
    db_conn.execute(
        """
        INSERT INTO transactions (
            account_id, upload_id, external_tx_id, amount_cents, tx_type,
            merchant_raw, merchant_normalized, posted_date, cycle_key,
            source, reconciliation_status
        ) VALUES (?, ?, 'dup-ext-1', -500, 'expense', 'Coffee', 'COFFEE',
                  '2026-12-01', '2026-12', 'statement_upload', 'cleared_bank')
        """,
        (account_id, upload_id),
    )
    db_conn.commit()
    with pytest.raises(sqlite3.IntegrityError):
        db_conn.execute(
            """
            INSERT INTO transactions (
                account_id, upload_id, external_tx_id, amount_cents, tx_type,
                merchant_raw, merchant_normalized, posted_date, cycle_key,
                source, reconciliation_status
            ) VALUES (?, ?, 'dup-ext-1', -500, 'expense', 'Coffee', 'COFFEE',
                      '2026-12-01', '2026-12', 'statement_upload', 'cleared_bank')
            """,
            (account_id, upload_id),
        )


def test_reject_self_referencing_related_tx_id(db_conn: sqlite3.Connection) -> None:
    account_id = _create_account(db_conn)
    cur = db_conn.execute(
        """
        INSERT INTO transactions (
            account_id, amount_cents, tx_type, merchant_raw, merchant_normalized,
            occurred_date, cycle_key, source, reconciliation_status
        ) VALUES (?, -500, 'expense', 'Coffee', 'COFFEE',
                  '2026-12-01', '2026-12', 'manual', 'unmatched_local')
        """,
        (account_id,),
    )
    tx_id = cur.lastrowid
    db_conn.commit()
    with pytest.raises(sqlite3.IntegrityError):
        db_conn.execute(
            "UPDATE transactions SET related_tx_id = ? WHERE id = ?",
            (tx_id, tx_id),
        )


def test_account_institution_scope_and_card_last4_or_5_constraints(
    db_conn: sqlite3.Connection,
) -> None:
    # Valid: scotia/td institutions + 4-digit and 5-digit card suffixes
    db_conn.execute(
        """
        INSERT INTO accounts (name, institution, account_type, account_scope, card_last4)
        VALUES ('Scotia Cheq', 'scotia', 'chequing', 'on_budget', NULL),
               ('TD TFSA', 'td', 'savings', 'tracking', NULL),
               ('Amex 5-Digit', 'amex', 'credit', 'on_budget', '10004')
        """
    )
    db_conn.commit()

    # Reject unsupported institution
    with pytest.raises(sqlite3.IntegrityError):
        db_conn.execute(
            "INSERT INTO accounts (name, institution, account_type) VALUES ('Bad Bank', 'rbc', 'chequing')"
        )

    # Reject invalid account_scope
    with pytest.raises(sqlite3.IntegrityError):
        db_conn.execute(
            """
            INSERT INTO accounts (name, institution, account_type, account_scope)
            VALUES ('Bad Scope', 'cibc', 'chequing', 'off_budget')
            """
        )

    # Reject 3-digit and 6-digit card_last4
    for bad_suffix in ("123", "123456", "12ab"):
        with pytest.raises(sqlite3.IntegrityError):
            db_conn.execute(
                """
                INSERT INTO accounts (name, institution, account_type, card_last4)
                VALUES (?, 'amex', 'credit', ?)
                """,
                (f"Bad Card {bad_suffix}", bad_suffix),
            )


def test_v2_zbb_opening_category_split_and_plan_constraints(
    db_conn: sqlite3.Connection,
) -> None:
    account_id = _create_account(db_conn, "Scotia Main")

    # Single active opening_balance per account
    db_conn.execute(
        """
        INSERT INTO transactions (
            account_id, amount_cents, tx_type, merchant_raw, merchant_normalized,
            occurred_date, cycle_key, source, reconciliation_status
        ) VALUES (?, 100000, 'opening_balance', 'Opening Balance', 'OPENING BALANCE',
                  '2026-11-01', '2026-11', 'manual', 'manual_final')
        """,
        (account_id,),
    )
    db_conn.commit()
    with pytest.raises(sqlite3.IntegrityError):
        db_conn.execute(
            """
            INSERT INTO transactions (
                account_id, amount_cents, tx_type, merchant_raw, merchant_normalized,
                occurred_date, cycle_key, source, reconciliation_status
            ) VALUES (?, 50000, 'opening_balance', 'Opening Balance', 'OPENING BALANCE',
                      '2026-11-02', '2026-11', 'manual', 'manual_final')
            """,
            (account_id,),
        )

    # Category target_type invariants
    grp_id = db_conn.execute(
        "INSERT INTO category_groups (name, plan_section) VALUES ('Bills', 'expenses')"
    ).lastrowid
    db_conn.commit()

    # by_date without target_date rejected
    with pytest.raises(sqlite3.IntegrityError):
        db_conn.execute(
            """
            INSERT INTO categories (group_id, name, target_type, target_cents, target_date)
            VALUES (?, 'Vacation', 'by_date', 100000, NULL)
            """,
            (grp_id,),
        )

    # none with non-zero target_cents rejected
    with pytest.raises(sqlite3.IntegrityError):
        db_conn.execute(
            """
            INSERT INTO categories (group_id, name, target_type, target_cents)
            VALUES (?, 'Groceries', 'none', 50000)
            """,
            (grp_id,),
        )

    cat_id = db_conn.execute(
        "INSERT INTO categories (group_id, name) VALUES (?, 'Groceries')",
        (grp_id,),
    ).lastrowid
    tx_id = db_conn.execute(
        """
        INSERT INTO transactions (
            account_id, amount_cents, tx_type, merchant_raw, merchant_normalized,
            occurred_date, cycle_key, source, reconciliation_status
        ) VALUES (?, -5000, 'expense', 'Metro', 'METRO',
                  '2026-12-01', '2026-12', 'manual', 'unmatched_local')
        """,
        (account_id,),
    ).lastrowid
    db_conn.commit()

    # Zero-cent split rejected
    with pytest.raises(sqlite3.IntegrityError):
        db_conn.execute(
            "INSERT INTO transaction_splits (transaction_id, category_id, amount_cents) VALUES (?, ?, 0)",
            (tx_id, cat_id),
        )

    # Negative cycle_plans planned_cents rejected
    with pytest.raises(sqlite3.IntegrityError):
        db_conn.execute(
            "INSERT INTO cycle_plans (cycle_key, category_id, planned_cents) VALUES ('2026-12', ?, -100)",
            (cat_id,),
        )
