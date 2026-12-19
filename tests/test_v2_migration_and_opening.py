from __future__ import annotations

import sqlite3
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app.db import INIT_SQL_PATH, init_db, open_connection
from tests.conftest import assert_ledger_invariants, assert_zbb_invariants


def test_live_v1_to_v2_migration_preserves_all_v1_data_and_fks(tmp_path: Path) -> None:
    """Initialize a DB with V1 001_init.sql, populate every V1 table, then upgrade with 002_v2_zbb.sql."""
    db_file = tmp_path / "upgrade_test.db"
    conn = open_connection(db_file)
    try:
        # 1. Apply ONLY V1 001_init.sql
        conn.executescript(INIT_SQL_PATH.read_text(encoding="utf-8"))
        conn.execute("PRAGMA foreign_keys = ON")

        # Populate all 7 V1 tables
        cur_acc = conn.execute(
            "INSERT INTO accounts (name, institution, account_type, card_last4, currency) "
            "VALUES ('Amex Cobalt', 'amex', 'credit', '1004', 'CAD')"
        )
        acc_id = int(cur_acc.lastrowid)

        cur_up = conn.execute(
            """
            INSERT INTO statement_uploads (
                account_id, filename, file_format, file_sha256, storage_path,
                statement_min_date, statement_max_date,
                rows_total, rows_inserted, rows_merged, rows_queued, rows_skipped
            ) VALUES (?, 'amex.csv', 'csv', ?, 'data/statements/a.csv',
                      '2026-12-01', '2026-12-05', 2, 1, 0, 1, 0)
            """,
            (acc_id, "a" * 64),
        )
        upload_id = int(cur_up.lastrowid)

        cur_tx1 = conn.execute(
            """
            INSERT INTO transactions (
                account_id, upload_id, external_tx_id, amount_cents, currency, tx_type,
                merchant_raw, bank_merchant_raw, merchant_normalized, category,
                posted_date, cycle_key, cycle_key_locked, source, reconciliation_status
            ) VALUES (?, ?, 'ext-1', -4600, 'CAD', 'expense',
                      'Bistro 42', 'SQ *BISTRO 42', 'BISTRO 42', 'Dining',
                      '2026-12-05', '2026-12', 0, 'statement_upload', 'cleared_bank')
            """,
            (acc_id, upload_id),
        )
        tx1_id = int(cur_tx1.lastrowid)

        cur_tx2 = conn.execute(
            """
            INSERT INTO transactions (
                account_id, amount_cents, currency, tx_type,
                merchant_raw, merchant_normalized, category,
                occurred_date, cycle_key, cycle_key_locked, source, reconciliation_status
            ) VALUES (?, -4000, 'CAD', 'expense',
                      'Local Bistro', 'LOCAL BISTRO', 'Dining',
                      '2026-12-05', '2026-12', 0, 'receipt_ocr', 'unmatched_local')
            """,
            (acc_id,),
        )
        tx2_id = int(cur_tx2.lastrowid)

        conn.execute(
            """
            INSERT INTO receipts (
                transaction_id, image_path, image_sha256, merchant_name, receipt_date,
                card_last4, currency, subtotal_cents, discount_cents, tax_cents,
                tip_cents, total_cents, raw_ocr_json
            ) VALUES (?, 'data/receipts/b.jpg', ?, 'Local Bistro', '2026-12-05',
                      '1004', 'CAD', 3540, 0, 460, 0, 4000, '{}')
            """,
            (tx2_id, "b" * 64),
        )
        conn.execute(
            """
            INSERT INTO transaction_line_items (
                transaction_id, name, quantity, unit_price_cents, total_cents, item_type
            ) VALUES (?, 'Dinner', 1, 3540, 3540, 'item'),
                     (?, 'HST', 1, 460, 460, 'tax')
            """,
            (tx2_id, tx2_id),
        )
        conn.execute(
            """
            INSERT INTO reconciliation_queue (
                upload_id, account_id, external_tx_id, posted_date, amount_cents,
                merchant_raw, merchant_normalized, candidate_tx_id, match_score,
                variance_type, match_reasons_json, status
            ) VALUES (?, ?, 'ext-2', '2026-12-05', -4600,
                      'SQ *BISTRO 42', 'BISTRO 42', ?, 75, 'tip_variance', '[]', 'pending')
            """,
            (upload_id, acc_id, tx2_id),
        )
        conn.execute(
            """
            INSERT INTO upload_merge_audit (
                upload_id, audit_kind, transaction_id, prev_amount_cents,
                prev_amount_variance_cents, prev_account_id, prev_tx_type,
                prev_reconciliation_status
            ) VALUES (?, 'local_merge', ?, -4000, 0, ?, 'expense', 'unmatched_local')
            """,
            (upload_id, tx2_id, acc_id),
        )
    finally:
        conn.close()

    # 2. Run init_db (upgrades V1 -> V2 via 002_v2_zbb.sql)
    init_db(db_file)
    # Idempotent second call must also succeed cleanly
    init_db(db_file)

    with open_connection(db_file) as upgraded:
        # Foreign key check must be completely clean
        assert upgraded.execute("PRAGMA foreign_key_check").fetchall() == []
        assert_ledger_invariants(upgraded)

        # Verify schema_migrations recorded 001 through 004
        versions = [
            r["version"]
            for r in upgraded.execute("SELECT version FROM schema_migrations ORDER BY version").fetchall()
        ]
        assert versions == [
            "001_init.sql",
            "002_v2_zbb.sql",
            "003_card_last4_or_5.sql",
            "004_scotia_td_institutions.sql",
        ]

        # Verify all V1 rows survived identically + new V2 defaults applied
        acc = upgraded.execute("SELECT * FROM accounts WHERE id = ?", (acc_id,)).fetchone()
        assert acc is not None
        assert acc["name"] == "Amex Cobalt"
        assert acc["account_scope"] == "on_budget"
        assert acc["cutover_date"] is None

        assert upgraded.execute("SELECT COUNT(*) FROM statement_uploads").fetchone()[0] == 1
        assert upgraded.execute("SELECT COUNT(*) FROM transactions").fetchone()[0] == 2
        assert upgraded.execute("SELECT COUNT(*) FROM receipts").fetchone()[0] == 1
        assert upgraded.execute("SELECT COUNT(*) FROM transaction_line_items").fetchone()[0] == 2
        assert upgraded.execute("SELECT COUNT(*) FROM reconciliation_queue").fetchone()[0] == 1
        assert upgraded.execute("SELECT COUNT(*) FROM upload_merge_audit").fetchone()[0] == 1

        tx1 = upgraded.execute("SELECT * FROM transactions WHERE id = ?", (tx1_id,)).fetchone()
        assert tx1 is not None
        assert tx1["category_id"] is None
        assert tx1["amount_cents"] == -4600


def test_opening_balance_isolation_and_single_opening_guard(
    client: TestClient,
    db_path: Path,
) -> None:
    cheq = client.post(
        "/api/accounts",
        json={"name": "CIBC Chequing", "institution": "cibc", "account_type": "chequing"},
    ).json()
    hisa = client.post(
        "/api/accounts",
        json={
            "name": "CIBC HISA",
            "institution": "cibc",
            "account_type": "savings",
            "account_scope": "on_budget",
        },
    ).json()
    amex = client.post(
        "/api/accounts",
        json={
            "name": "Amex Cobalt",
            "institution": "amex",
            "account_type": "credit",
            "card_last4": "1004",
        },
    ).json()
    tfsa = client.post(
        "/api/accounts",
        json={
            "name": "Wealthsimple TFSA",
            "institution": "other",
            "account_type": "savings",
            "account_scope": "tracking",
        },
    ).json()
    assert tfsa["account_scope"] == "tracking"

    r_cheq = client.post(
        f"/api/accounts/{cheq['id']}/opening-balance",
        json={"amount_cents": 1240000, "cutover_date": "2026-11-27", "notes": "Starting chequing"},
    )
    assert r_cheq.status_code == 201
    ob_cheq = r_cheq.json()
    assert ob_cheq["tx_type"] == "opening_balance"
    assert ob_cheq["reconciliation_status"] == "manual_final"
    assert ob_cheq["source"] == "manual"
    assert ob_cheq["occurred_date"] == "2026-11-27"
    assert ob_cheq["cycle_key"] == "2026-11"

    r_hisa = client.post(
        f"/api/accounts/{hisa['id']}/opening-balance",
        json={"amount_cents": 800000, "cutover_date": "2026-11-27"},
    )
    assert r_hisa.status_code == 201

    r_amex = client.post(
        f"/api/accounts/{amex['id']}/opening-balance",
        json={"amount_cents": -95000, "cutover_date": "2026-11-27"},
    )
    assert r_amex.status_code == 201

    # Second opening balance on same account -> 409 Conflict
    r_dup = client.post(
        f"/api/accounts/{cheq['id']}/opening-balance",
        json={"amount_cents": 100000, "cutover_date": "2026-11-27"},
    )
    assert r_dup.status_code == 409

    # Raw duplicate SQL insert raises sqlite3.IntegrityError (unique partial index)
    with open_connection(db_path) as conn:
        with pytest.raises(sqlite3.IntegrityError):
            conn.execute(
                """
                INSERT INTO transactions (
                    account_id, amount_cents, tx_type, merchant_raw, merchant_normalized,
                    occurred_date, cycle_key, source, reconciliation_status
                ) VALUES (?, 5000, 'opening_balance', 'Opening Balance', 'OPENING BALANCE',
                          '2026-11-27', '2026-11', 'manual', 'manual_final')
                """,
                (cheq["id"],),
            )

    # Opening balances excluded from net_spend, earned_income, transfers_net
    ledger_nov = client.get("/api/transactions", params={"cycle": "2026-11"}).json()
    assert ledger_nov["summary"]["net_spend_cents"] == 0
    assert ledger_nov["summary"]["earned_income_cents"] == 0
    assert ledger_nov["summary"]["transfers_net_cents"] == 0

    # Account listing reports cutover_date, opening_balance_cents, and exact working_balance_cents
    accounts = {a["name"]: a for a in client.get("/api/accounts").json()}
    assert accounts["CIBC Chequing"]["cutover_date"] == "2026-11-27"
    assert accounts["CIBC Chequing"]["opening_balance_cents"] == 1240000
    assert accounts["CIBC Chequing"]["working_balance_cents"] == 1240000
    assert accounts["CIBC HISA"]["working_balance_cents"] == 800000
    assert accounts["Amex Cobalt"]["opening_balance_cents"] == -95000
    assert accounts["Amex Cobalt"]["working_balance_cents"] == -95000

    with open_connection(db_path) as conn:
        assert_ledger_invariants(conn)


def test_cutover_date_statement_fence_and_late_posting_preserved(
    client: TestClient,
    db_path: Path,
) -> None:
    amex = client.post(
        "/api/accounts",
        json={"name": "Amex Cobalt", "institution": "amex", "account_type": "credit"},
    ).json()

    client.post(
        f"/api/accounts/{amex['id']}/opening-balance",
        json={"amount_cents": -95000, "cutover_date": "2026-11-27"},
    )

    # Week 1 CSV has rows on Nov 25 (<= cutover), Nov 27 (== cutover), Nov 28 (> cutover), Dec 6 (> cutover)
    w1_csv = (
        "Date,Description,Amount\n"
        "2026-11-25,OLD PRE-CUTOVER COFFEE,5.50\n"
        "2026-11-27,CUTOVER DAY DINNER,42.00\n"
        "2026-11-28,FIRST ACTIVE CYCLE GROCERIES,65.00\n"
        "2026-12-06,REGULAR LUNCH,18.00\n"
    ).encode("utf-8")

    r1 = client.post(
        f"/api/accounts/{amex['id']}/statements",
        files={"file": ("amex_w1.csv", w1_csv, "text/csv")},
    )
    assert r1.status_code == 201
    s1 = r1.json()
    assert s1["rows_total"] == 4
    assert s1["rows_skipped"] == 2  # Nov 25 & Nov 27 skipped by cutover_date fence
    assert s1["rows_inserted"] == 2  # Nov 28 & Dec 6 inserted

    # Week 2 CSV uploaded later contains a late-posting Dec 4 charge (Dec 4 > cutover_date,
    # even though Dec 4 < Dec 6 prior max date) -> must NOT be skipped!
    w2_csv = (
        "Date,Description,Amount\n"
        "2026-12-04,LATE POSTING HOTEL,120.00\n"
        "2026-12-06,REGULAR LUNCH,18.00\n"
        "2026-12-13,WEEK 2 COFFEE,6.00\n"
    ).encode("utf-8")

    r2 = client.post(
        f"/api/accounts/{amex['id']}/statements",
        files={"file": ("amex_w2.csv", w2_csv, "text/csv")},
    )
    assert r2.status_code == 201
    s2 = r2.json()
    assert s2["rows_total"] == 3
    assert s2["rows_skipped"] == 1  # Only Dec 6 duplicate skipped
    assert s2["rows_inserted"] == 2  # Late-posting Dec 4 + Dec 13 both imported!

    # Working balance = -95000 - 6500 - 1800 - 12000 - 600 = -115900
    accounts = {a["name"]: a for a in client.get("/api/accounts").json()}
    assert accounts["Amex Cobalt"]["working_balance_cents"] == -115900

    with open_connection(db_path) as conn:
        assert_ledger_invariants(conn)


def test_switch_account_scope_between_on_budget_and_tracking(
    client: TestClient,
    db_path: Path,
) -> None:
    """Accounts can switch between on_budget and tracking dynamically with ZBB conservation intact."""
    from tests.conftest import assert_zbb_invariants

    cheq = client.post(
        "/api/accounts",
        json={"name": "CIBC Chequing", "institution": "cibc", "account_type": "chequing"},
    ).json()["id"]
    hisa = client.post(
        "/api/accounts",
        json={"name": "CIBC HISA", "institution": "cibc", "account_type": "savings"},
    ).json()["id"]
    amex = client.post(
        "/api/accounts",
        json={"name": "Amex Cobalt", "institution": "amex", "account_type": "credit", "card_last4": "1004"},
    ).json()["id"]

    client.post(f"/api/accounts/{cheq}/opening-balance", json={"amount_cents": 500_000, "cutover_date": "2026-11-27"})
    client.post(f"/api/accounts/{hisa}/opening-balance", json={"amount_cents": 800_000, "cutover_date": "2026-11-27"})
    client.post(f"/api/accounts/{amex}/opening-balance", json={"amount_cents": -50_000, "cutover_date": "2026-11-27"})

    # Initially both chequing + HISA are on-budget -> RTA = $13,000, Amex reserve tracked
    b1 = client.get("/api/budget/2026-12").json()
    assert b1["ready_to_assign_cents"] == 1_300_000
    assert len(b1["card_reserves"]) == 1

    # Switch HISA to tracking -> RTA drops to $5,000 (chequing only)
    r_track = client.patch(f"/api/accounts/{hisa}", json={"account_scope": "tracking"})
    assert r_track.status_code == 200
    assert r_track.json()["account_scope"] == "tracking"
    assert r_track.json()["working_balance_cents"] == 800_000

    b2 = client.get("/api/budget/2026-12").json()
    assert b2["ready_to_assign_cents"] == 500_000

    with open_connection(db_path) as conn:
        assert_zbb_invariants(conn, "2026-12")

    # Switch Amex to tracking -> removed from card_reserves cleanly
    assert client.patch(f"/api/accounts/{amex}", json={"account_scope": "tracking"}).status_code == 200
    b3 = client.get("/api/budget/2026-12").json()
    assert len(b3["card_reserves"]) == 0

    with open_connection(db_path) as conn:
        assert_zbb_invariants(conn, "2026-12")

    # Switch HISA back to on_budget -> RTA returns to $13,000
    r_back = client.patch(f"/api/accounts/{hisa}", json={"account_scope": "on_budget"})
    assert r_back.status_code == 200
    assert r_back.json()["account_scope"] == "on_budget"
    assert client.get("/api/budget/2026-12").json()["ready_to_assign_cents"] == 1_300_000

    with open_connection(db_path) as conn:
        assert_zbb_invariants(conn, "2026-12")



def test_edit_account_institution_and_5digit_amex_card_last4_or_5(
    client: TestClient,
    db_path: Path,
) -> None:
    """Editing an account fixes institution/name and supports 5-digit Amex card suffixes end-to-end."""
    # User accidentally created Amex as institution='cibc' with typo in name
    acc = client.post(
        "/api/accounts",
        json={
            "name": "Amex Cobaly",
            "institution": "cibc",
            "account_type": "credit",
            "card_last4": "1004",
        },
    ).json()

    # Edit account: fix name, switch institution -> amex, set 5-digit Amex card suffix
    r_edit = client.patch(
        f"/api/accounts/{acc['id']}",
        json={
            "name": "Amex Cobalt",
            "institution": "amex",
            "card_last4": "11004",
        },
    )
    assert r_edit.status_code == 200
    edited = r_edit.json()
    assert edited["name"] == "Amex Cobalt"
    assert edited["institution"] == "amex"
    assert edited["card_last4"] == "11004"

    # Uploading real Amex Canada CSV format (Date, Date Processed, Description, Amount / '28 Nov 2026') succeeds
    amex_csv = (
        "Date,Date Processed,Description,Amount\n"
        "28 Nov 2026,28 Nov 2026,MEMBERSHIP FEE INSTALLMENT,15.99\n"
        "27 Nov 2026,28 Nov 2026,UBER EATS               TORONTO,36.19\n"
    )
    r_up = client.post(
        f"/api/accounts/{acc['id']}/statements",
        files={"file": ("amex.csv", amex_csv.encode(), "text/csv")},
    )
    assert r_up.status_code == 201
    up = r_up.json()
    assert up["rows_inserted"] == 2
    assert up["statement_min_date"] == "2026-11-27"
    assert up["statement_max_date"] == "2026-11-28"

    # Verify 4-digit receipt suffix '1004' reconciles/matches 5-digit account suffix '11004'
    from app.core.text import cards_match

    assert cards_match("11004", "1004") is True
    assert cards_match("1004", "11004") is True
    assert cards_match("11004", "11004") is True
    assert cards_match("11004", "12004") is False
    assert cards_match("11004", "8821") is False

    with open_connection(db_path) as conn:
        assert_ledger_invariants(conn)


def test_create_account_with_starting_balance_and_zero_cutover_fence(
    client: TestClient,
    db_path: Path,
) -> None:
    """One-step account creation sets immutable starting balance & cutover fence (including $0.00)."""
    scotia = client.post(
        "/api/accounts",
        json={
            "name": "Scotia Chequing",
            "institution": "scotia",
            "account_type": "chequing",
            "opening_balance_cents": 100000,
            "cutover_date": "2026-12-14",
        },
    )
    assert scotia.status_code == 201
    scotia_data = scotia.json()
    assert scotia_data["cutover_date"] == "2026-12-14"
    assert scotia_data["opening_balance_cents"] == 100000
    assert scotia_data["working_balance_cents"] == 100000

    td = client.post(
        "/api/accounts",
        json={
            "name": "TD Emergency Fund",
            "institution": "td",
            "account_type": "savings",
            "opening_balance_cents": 400000,
            "cutover_date": "2026-12-14",
        },
    ).json()
    amex = client.post(
        "/api/accounts",
        json={
            "name": "Amex Cobalt",
            "institution": "amex",
            "account_type": "credit",
            "card_last4": "11004",
            "opening_balance_cents": -42000,
            "cutover_date": "2026-12-14",
        },
    ).json()
    cibc_cc = client.post(
        "/api/accounts",
        json={
            "name": "CIBC Credit",
            "institution": "cibc",
            "account_type": "credit",
            "card_last4": "8821",
            "opening_balance_cents": 0,
            "cutover_date": "2026-12-14",
        },
    ).json()
    assert cibc_cc["cutover_date"] == "2026-12-14"
    assert cibc_cc["opening_balance_cents"] == 0
    assert cibc_cc["working_balance_cents"] == 0

    # list_accounts reports exact opening balances (including $0.00) and cutover dates
    accounts_by_id = {a["id"]: a for a in client.get("/api/accounts").json()}
    assert accounts_by_id[scotia_data["id"]]["opening_balance_cents"] == 100000
    assert accounts_by_id[td["id"]]["opening_balance_cents"] == 400000
    assert accounts_by_id[amex["id"]]["opening_balance_cents"] == -42000
    assert accounts_by_id[cibc_cc["id"]]["opening_balance_cents"] == 0
    assert accounts_by_id[cibc_cc["id"]]["cutover_date"] == "2026-12-14"

    # Starting balances are immutable once set (even for $0.00 cutover account)
    for acc_id in (scotia_data["id"], cibc_cc["id"]):
        r_dup = client.post(
            f"/api/accounts/{acc_id}/opening-balance",
            json={"amount_cents": 10000, "cutover_date": "2026-12-15"},
        )
        assert r_dup.status_code == 409

    # Ready to Assign equals exact liquid starting cash ($1,000.00 + $4,000.00 = $5,000.00)
    budget = client.get("/api/budget/2026-12").json()
    assert budget["ready_to_assign_cents"] == 500000
    assert budget["next_cycle_holding_cents"] == 0
    reserves_by_acc = {r["account_id"]: r for r in budget["card_reserves"]}
    assert reserves_by_acc[amex["id"]]["working_balance_cents"] == -42000
    assert reserves_by_acc[cibc_cc["id"]]["working_balance_cents"] == 0

    # Upload historical Scotia CSV spanning 2025 -> Dec 15, 2026:
    # rows dated <= 2026-12-14 are fenced/skipped; only Dec 15 is imported!
    scotia_csv = (
        'Filter,Date,Description,Sub-description,Type of Transaction,Amount,Balance\n'
        '"","2025-09-24","deposit","Free Interac E-Transfer ","Credit","3000.00","3000.00"\n'
        '"","2026-12-10","payroll deposit","Acme Corp ","Credit","2400.00","3400.00"\n'
        '"","2026-12-14","customer transfer dr.","Mb-Transfer ","Debit","-2400.00","1000.00"\n'
        '"","2026-12-15","miscellaneous payment","COFFEE SHOP","Debit","-5.50","994.50"\n'
    ).encode("utf-8")
    r_sc = client.post(
        f"/api/accounts/{scotia_data['id']}/statements",
        files={"file": ("scotia_full.csv", scotia_csv, "text/csv")},
    )
    assert r_sc.status_code == 201
    assert r_sc.json()["rows_skipped"] == 3
    assert r_sc.json()["rows_inserted"] == 1

    # Upload CIBC Credit CSV on the $0.00 cutover account: pre-cutover row skipped, Dec 16 imported
    cibc_csv = (
        "2026-12-10,OLD DINNER,50.00,\n"
        "2026-12-16,NEW GROCERY,32.00,\n"
    ).encode("utf-8")
    r_cc = client.post(
        f"/api/accounts/{cibc_cc['id']}/statements",
        files={"file": ("cibc_cc.csv", cibc_csv, "text/csv")},
    )
    assert r_cc.status_code == 201
    assert r_cc.json()["rows_skipped"] == 1
    assert r_cc.json()["rows_inserted"] == 1

    with open_connection(db_path) as conn:
        assert_ledger_invariants(conn)
        assert_zbb_invariants(conn, "2026-12")


def test_historical_uploads_preserved_in_ledger_while_fenced_from_zbb_after_cutover(
    client: TestClient,
    db_path: Path,
) -> None:
    """
    Users can keep historical statements uploaded BEFORE setting a Starting Balance + Cutover Date:
      - Historical rows (<= cutover_date) remain 100% intact & searchable in the Ledger.
      - ZBB (Ready to Assign, Next-Cycle Holding, Card Reserves) and Working Balances ignore
        pre-cutover rows so there is zero double-counting with the Starting Balance.
      - Post-cutover rows (> cutover_date) flow normally into Working Balances and ZBB.
    """
    scotia = client.post(
        "/api/accounts",
        json={"name": "Scotia Chequing", "institution": "scotia", "account_type": "chequing"},
    ).json()
    cibc_cc = client.post(
        "/api/accounts",
        json={"name": "CIBC Credit", "institution": "cibc", "account_type": "credit"},
    ).json()

    # 1. Upload 15 months of historical statements FIRST (before setting any starting balance)
    hist_scotia_csv = (
        'Filter,Date,Description,Sub-description,Type of Transaction,Amount,Balance\n'
        '"","2025-09-24","deposit","Free Interac E-Transfer ","Credit","3000.00","3000.00"\n'
        '"","2026-11-12","payroll deposit","Acme Corp ","Credit","2400.00","2400.00"\n'
        '"","2026-11-26","payroll deposit","Acme Corp ","Credit","2400.00","2400.00"\n'
        '"","2026-12-10","payroll deposit","Acme Corp ","Credit","2400.00","3400.00"\n'
        '"","2026-12-14","customer transfer dr.","Mb-Transfer ","Debit","-2400.00","1000.00"\n'
    ).encode("utf-8")
    assert (
        client.post(
            f"/api/accounts/{scotia['id']}/statements",
            files={"file": ("scotia_hist.csv", hist_scotia_csv, "text/csv")},
        ).status_code
        == 201
    )

    hist_cibc_csv = (
        "2026-10-05,PAYMENT THANK YOU,,1200.00\n"
        "2026-11-10,PAYMENT THANK YOU,,800.00\n"
    ).encode("utf-8")
    assert (
        client.post(
            f"/api/accounts/{cibc_cc['id']}/statements",
            files={"file": ("cibc_hist.csv", hist_cibc_csv, "text/csv")},
        ).status_code
        == 201
    )

    # 2. Set Starting Balances as of 2026-12-14 WITHOUT rolling back the historical uploads!
    assert (
        client.post(
            f"/api/accounts/{scotia['id']}/opening-balance",
            json={"amount_cents": 100000, "cutover_date": "2026-12-14"},
        ).status_code
        == 201
    )
    assert (
        client.post(
            f"/api/accounts/{cibc_cc['id']}/opening-balance",
            json={"amount_cents": -25000, "cutover_date": "2026-12-14"},
        ).status_code
        == 201
    )

    # 3. Historical rows are STILL preserved and queryable in the Ledger!
    nov_txs = client.get("/api/transactions", params={"cycle": "2026-11"}).json()["transactions"]
    assert len(nov_txs) == 3  # 2 Nov payrolls + 1 Nov CIBC payment still in Ledger history
    sep25_txs = client.get("/api/transactions", params={"cycle": "2025-09"}).json()["transactions"]
    assert len(sep25_txs) == 1

    # 4. Working balances equal EXACTLY the Dec 14 starting balances (no double-counting!)
    accs = {a["id"]: a for a in client.get("/api/accounts").json()}
    assert accs[scotia["id"]]["working_balance_cents"] == 100000
    assert accs[cibc_cc["id"]]["working_balance_cents"] == -25000

    # 5. ZBB Ready to Assign == $1,000.00 (no ghost income!), CIBC Reserve == $0 (no shortfall!)
    b12 = client.get("/api/budget/2026-12").json()
    assert b12["ready_to_assign_cents"] == 100000
    assert b12["prior_cycle_actual_income_cents"] == 0
    assert b12["next_cycle_holding_cents"] == 0
    cibc_res = next(r for r in b12["card_reserves"] if r["account_id"] == cibc_cc["id"])
    assert cibc_res["reserve_available_cents"] == 0
    assert cibc_res["working_balance_cents"] == -25000

    # 6. Post-cutover Dec 24 paycheque (+$2,400.00) flows cleanly into Next-Cycle Holding & Working Balance!
    dec24_csv = (
        'Filter,Date,Description,Sub-description,Type of Transaction,Amount,Balance\n'
        '"","2026-12-24","payroll deposit","Acme Corp ","Credit","2400.00","3400.00"\n'
    ).encode("utf-8")
    assert (
        client.post(
            f"/api/accounts/{scotia['id']}/statements",
            files={"file": ("scotia_dec24.csv", dec24_csv, "text/csv")},
        ).status_code
        == 201
    )

    accs_after = {a["id"]: a for a in client.get("/api/accounts").json()}
    assert accs_after[scotia["id"]]["working_balance_cents"] == 100000 + 240000

    b12_after = client.get("/api/budget/2026-12").json()
    assert b12_after["ready_to_assign_cents"] == 100000
    assert b12_after["next_cycle_holding_cents"] == 240000

    with open_connection(db_path) as conn:
        assert_ledger_invariants(conn)
        assert_zbb_invariants(conn, "2026-12")
        assert_zbb_invariants(conn, "2027-01")
