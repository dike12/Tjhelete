from __future__ import annotations

import sqlite3
from datetime import date, timedelta
from pathlib import Path

from fastapi.testclient import TestClient

from app.core.cycle import cycle_key_for_date
from app.db import immediate_transaction, open_connection
from tests.conftest import assert_ledger_invariants


def _insert_receipt_tx(
    db_path: Path,
    *,
    account_id: int | None,
    merchant: str,
    receipt_date: str,
    subtotal_cents: int,
    tax_cents: int = 0,
    tip_cents: int = 0,
    discount_cents: int = 0,
    currency: str = "CAD",
    card_last4: str | None = None,
    sha_char: str = "1",
    with_line_items: bool = True,
) -> int:
    total_cents = subtotal_cents - discount_cents + tax_cents + tip_cents
    cycle_key = cycle_key_for_date(date.fromisoformat(receipt_date))
    with open_connection(db_path) as conn:
        with immediate_transaction(conn):
            cur = conn.execute(
                """
                INSERT INTO transactions (
                    account_id, amount_cents, currency, tx_type,
                    merchant_raw, merchant_normalized, category,
                    occurred_date, cycle_key, cycle_key_locked,
                    source, reconciliation_status
                ) VALUES (?, ?, ?, 'expense', ?, ?, 'Dining', ?, ?, 0, 'receipt_ocr', 'unmatched_local')
                """,
                (
                    account_id,
                    -total_cents,
                    currency,
                    merchant,
                    merchant.upper(),
                    receipt_date,
                    cycle_key,
                ),
            )
            tx_id = int(cur.lastrowid)
            conn.execute(
                """
                INSERT INTO receipts (
                    transaction_id, image_path, image_sha256,
                    merchant_name, receipt_date, card_last4, currency,
                    subtotal_cents, discount_cents, tax_cents, tip_cents, total_cents,
                    raw_ocr_json
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '{}')
                """,
                (
                    tx_id,
                    f"data/receipts/{sha_char * 64}.jpg",
                    sha_char * 64,
                    merchant,
                    receipt_date,
                    card_last4,
                    currency,
                    subtotal_cents,
                    discount_cents,
                    tax_cents,
                    tip_cents,
                    total_cents,
                ),
            )
            if with_line_items:
                conn.execute(
                    """
                    INSERT INTO transaction_line_items (
                        transaction_id, name, quantity, unit_price_cents, total_cents, item_type
                    ) VALUES (?, 'Meal', 1, ?, ?, 'item')
                    """,
                    (tx_id, subtotal_cents, subtotal_cents),
                )
                if tax_cents > 0:
                    conn.execute(
                        """
                        INSERT INTO transaction_line_items (
                            transaction_id, name, quantity, unit_price_cents, total_cents, item_type
                        ) VALUES (?, 'HST', 1, ?, ?, 'tax')
                        """,
                        (tx_id, tax_cents, tax_cents),
                    )
                if tip_cents > 0:
                    conn.execute(
                        """
                        INSERT INTO transaction_line_items (
                            transaction_id, name, quantity, unit_price_cents, total_cents, item_type
                        ) VALUES (?, 'Tip', 1, ?, ?, 'tip')
                        """,
                        (tx_id, tip_cents, tip_cents),
                    )
    return tx_id


def test_receipt_first_exact_merge_and_tip_variance_queue_merge(
    client: TestClient,
    db_path: Path,
) -> None:
    amex = client.post(
        "/api/accounts",
        json={
            "name": "Amex Cobalt",
            "institution": "amex",
            "account_type": "credit",
            "card_last4": "1001",
        },
    ).json()

    # Exact match receipt: Rockstar Hibachi on Nov 27 ($32.50), bank posts Nov 29
    tx_hibachi = _insert_receipt_tx(
        db_path,
        account_id=amex["id"],
        merchant="Rockstar Hibachi",
        receipt_date="2026-11-27",
        subtotal_cents=2876,
        tax_cents=374,
        card_last4="1001",
        sha_char="a",
    )

    # Tip variance receipt: Bistro 42 on Dec 5 ($40.00 subtotal+tax, $0 tip); bank posts $46.00 (+15% = +600 cents)
    tx_bistro = _insert_receipt_tx(
        db_path,
        account_id=amex["id"],
        merchant="Bistro 42",
        receipt_date="2026-12-05",
        subtotal_cents=3540,
        tax_cents=460,
        tip_cents=0,
        card_last4="1001",
        sha_char="b",
    )

    csv_data = (
        "Date,Description,Amount\n"
        "2026-11-29,ROCKSTAR HIBACHI TORONTO ON,32.50\n"
        "2026-12-05,SQ *BISTRO 42 TORONTO ON,46.00\n"
    ).encode("utf-8")

    r_up = client.post(
        f"/api/accounts/{amex['id']}/statements",
        files={"file": ("amex.csv", csv_data, "text/csv")},
    )
    assert r_up.status_code == 201
    summary = r_up.json()
    assert summary["rows_merged"] == 1
    assert summary["rows_queued"] == 1
    assert summary["rows_inserted"] == 0

    # Hibachi auto-merged and kept occurred_date Nov 27 & cycle 2026-11
    hibachi = client.get(f"/api/transactions/{tx_hibachi}").json()
    assert hibachi["reconciliation_status"] == "reconciled"
    assert hibachi["occurred_date"] == "2026-11-27"
    assert hibachi["posted_date"] == "2026-11-29"
    assert hibachi["cycle_key"] == "2026-11"
    assert hibachi["bank_merchant_raw"] == "ROCKSTAR HIBACHI TORONTO ON"
    assert hibachi["amount_variance_cents"] == 0

    # Bistro 42 queued with tip_variance
    queue = client.get("/api/reconciliation/queue").json()
    assert len(queue) == 1
    q_item = queue[0]
    assert q_item["variance_type"] == "tip_variance"
    assert q_item["candidate_tx_id"] == tx_bistro
    assert q_item["match_score"] == 75

    # Approve merge via queue /merge -> updates amount to -4600, original=-4000, variance=+600, appends tip item
    r_merge = client.post(
        f"/api/reconciliation/queue/{q_item['id']}/merge",
        json={"target_transaction_id": tx_bistro},
    )
    assert r_merge.status_code == 200
    merged = r_merge.json()
    assert merged["reconciliation_status"] == "reconciled"
    assert merged["amount_cents"] == -4600
    assert merged["original_amount_cents"] == -4000
    assert merged["amount_variance_cents"] == 600
    tip_items = [i for i in merged["line_items"] if i["item_type"] == "tip"]
    assert len(tip_items) == 1
    assert tip_items[0]["total_cents"] == 600

    with open_connection(db_path) as conn:
        assert_ledger_invariants(conn)

    # Rollback statement -> reverts BOTH Hibachi auto-merge and Bistro queue-merge cleanly!
    r_del = client.delete(f"/api/statements/{summary['upload_id']}")
    assert r_del.status_code == 204

    bistro_after = client.get(f"/api/transactions/{tx_bistro}").json()
    assert bistro_after["reconciliation_status"] == "unmatched_local"
    assert bistro_after["amount_cents"] == -4000
    assert bistro_after["original_amount_cents"] is None
    assert bistro_after["amount_variance_cents"] == 0
    assert bistro_after["posted_date"] is None
    assert all(i["item_type"] != "tip" for i in bistro_after["line_items"])

    with open_connection(db_path) as conn:
        assert_ledger_invariants(conn)


def test_hard_blocks_wrong_card_lower_bank_overrun_and_fx(
    client: TestClient,
    db_path: Path,
) -> None:
    amex = client.post(
        "/api/accounts",
        json={
            "name": "Amex Cobalt",
            "institution": "amex",
            "account_type": "credit",
            "card_last4": "1001",
        },
    ).json()
    cibc_cc = client.post(
        "/api/accounts",
        json={
            "name": "CIBC Dividend",
            "institution": "cibc",
            "account_type": "credit",
            "card_last4": "8821",
        },
    ).json()

    # 1. Wrong card: Receipt on CIBC (card_last4=8821), same date & exact amount appears on Amex (card_last4=1001)
    tx_wrong = _insert_receipt_tx(
        db_path,
        account_id=cibc_cc["id"],
        merchant="The Poke Box",
        receipt_date="2026-12-03",
        subtotal_cents=2450,
        card_last4="8821",
        sha_char="1",
    )

    # 2. Bank lower than receipt: Receipt $50.00, bank posts $42.00
    tx_lower = _insert_receipt_tx(
        db_path,
        account_id=amex["id"],
        merchant="Ramen Spot",
        receipt_date="2026-12-04",
        subtotal_cents=5000,
        card_last4="1001",
        sha_char="2",
    )

    # 3. Overrun > 25%: Receipt $20.00, bank posts $30.00 (+50%)
    tx_overrun = _insert_receipt_tx(
        db_path,
        account_id=amex["id"],
        merchant="Sushi Bar",
        receipt_date="2026-12-05",
        subtotal_cents=2000,
        card_last4="1001",
        sha_char="3",
    )

    # 4. FX variance: Receipt USD $10.00, bank CAD $14.15
    tx_fx = _insert_receipt_tx(
        db_path,
        account_id=amex["id"],
        merchant="GitHub Inc",
        receipt_date="2026-12-11",
        subtotal_cents=1000,
        currency="USD",
        card_last4="1001",
        sha_char="4",
    )

    csv_data = (
        "Date,Description,Amount\n"
        "2026-12-03,THE POKE BOX TORONTO ON,24.50\n"
        "2026-12-04,RAMEN SPOT TORONTO ON,42.00\n"
        "2026-12-05,SUSHI BAR TORONTO ON,30.00\n"
        "2026-12-11,GITHUB INC SAN FRANCISCO,14.15\n"
    ).encode("utf-8")

    r_up = client.post(
        f"/api/accounts/{amex['id']}/statements",
        files={"file": ("amex_blocks.csv", csv_data, "text/csv")},
    )
    assert r_up.status_code == 201
    assert r_up.json()["rows_merged"] == 0
    assert r_up.json()["rows_queued"] == 4

    queue = client.get("/api/reconciliation/queue").json()
    by_candidate = {q["candidate_tx_id"]: q for q in queue}
    assert by_candidate[tx_wrong]["variance_type"] == "wrong_account"
    assert by_candidate[tx_lower]["variance_type"] == "amount_mismatch"
    assert by_candidate[tx_overrun]["variance_type"] == "amount_mismatch"
    assert by_candidate[tx_fx]["variance_type"] == "fx_variance"

    # Insert wrong_account as separate cleared_bank transaction via queue /insert
    r_ins = client.post(f"/api/reconciliation/queue/{by_candidate[tx_wrong]['id']}/insert")
    assert r_ins.status_code == 201
    assert r_ins.json()["reconciliation_status"] == "cleared_bank"

    # Merge FX item via queue /merge -> line items balanced with adjustment item
    r_fx_merge = client.post(
        f"/api/reconciliation/queue/{by_candidate[tx_fx]['id']}/merge",
        json={"target_transaction_id": tx_fx},
    )
    assert r_fx_merge.status_code == 200
    assert r_fx_merge.json()["amount_cents"] == -1415
    assert r_fx_merge.json()["amount_variance_cents"] == 415

    with open_connection(db_path) as conn:
        assert_ledger_invariants(conn)


def test_one_to_one_same_day_twin_consumption(
    client: TestClient,
    db_path: Path,
) -> None:
    amex = client.post(
        "/api/accounts",
        json={"name": "Amex Cobalt", "institution": "amex", "account_type": "credit"},
    ).json()

    # Only ONE local $3.30 Presto tap on Dec 9
    r_local = client.post(
        "/api/transactions",
        json={
            "account_id": amex["id"],
            "amount_cents": -330,
            "tx_type": "expense",
            "merchant_raw": "Presto Fare",
            "occurred_date": "2026-12-09",
        },
    )
    assert r_local.status_code == 201

    # Statement has TWO identical $3.30 Presto taps on Dec 9
    csv_data = (
        "Date,Description,Amount\n"
        "2026-12-09,PRESTO FARE TORONTO ON,3.30\n"
        "2026-12-09,PRESTO FARE TORONTO ON,3.30\n"
    ).encode("utf-8")

    r_up = client.post(
        f"/api/accounts/{amex['id']}/statements",
        files={"file": ("twins.csv", csv_data, "text/csv")},
    )
    assert r_up.status_code == 201
    summary = r_up.json()
    # First twin auto-merges into the single local tx; second twin inserts as net-new cleared_bank
    assert summary["rows_merged"] == 1
    assert summary["rows_inserted"] == 1
    assert summary["rows_queued"] == 0

    ledger = client.get("/api/transactions", params={"cycle": "2026-12"}).json()
    statuses = sorted(t["reconciliation_status"] for t in ledger["transactions"])
    assert statuses == ["cleared_bank", "reconciled"]

    with open_connection(db_path) as conn:
        assert_ledger_invariants(conn)


def test_reverse_duplicate_guard_on_manual_post(
    client: TestClient,
    db_path: Path,
) -> None:
    amex = client.post(
        "/api/accounts",
        json={"name": "Amex Cobalt", "institution": "amex", "account_type": "credit"},
    ).json()

    csv_data = (
        "Date,Description,Amount\n"
        "2026-12-05,SQ *BISTRO 42 TORONTO ON,46.00\n"
    ).encode("utf-8")
    client.post(
        f"/api/accounts/{amex['id']}/statements",
        files={"file": ("amex.csv", csv_data, "text/csv")},
    )

    # Manual entry matching cleared_bank row with force_create=False -> 200, created=False
    r_dup = client.post(
        "/api/transactions",
        json={
            "account_id": amex["id"],
            "amount_cents": -4600,
            "tx_type": "expense",
            "merchant_raw": "Bistro 42",
            "occurred_date": "2026-12-04",
            "force_create": False,
        },
    )
    assert r_dup.status_code == 200
    body = r_dup.json()
    assert body["created"] is False
    assert body["transaction"] is None
    assert len(body["duplicate_candidates"]) == 1
    assert body["duplicate_candidates"][0]["match_score"] >= 80

    # Same payload with force_create=True -> 201, created=True
    r_force = client.post(
        "/api/transactions",
        json={
            "account_id": amex["id"],
            "amount_cents": -4600,
            "tx_type": "expense",
            "merchant_raw": "Bistro 42",
            "occurred_date": "2026-12-04",
            "force_create": True,
        },
    )
    assert r_force.status_code == 201
    assert r_force.json()["created"] is True

    with open_connection(db_path) as conn:
        assert_ledger_invariants(conn)


def test_null_account_anti_theft_and_queue_invalidation_hook(
    client: TestClient,
    db_path: Path,
) -> None:
    amex = client.post(
        "/api/accounts",
        json={"name": "Amex Cobalt", "institution": "amex", "account_type": "credit"},
    ).json()
    cibc = client.post(
        "/api/accounts",
        json={"name": "CIBC Chequing", "institution": "cibc", "account_type": "chequing"},
    ).json()

    # Unassigned (account_id=None) local receipt for "Corner Store" $25.00 on Dec 1
    tx_corner = _insert_receipt_tx(
        db_path,
        account_id=None,
        merchant="Corner Store",
        receipt_date="2026-12-01",
        subtotal_cents=2500,
        sha_char="9",
    )

    # Day 1: Amex uploads a $25.00 charge on Dec 1 from an unrelated merchant
    # Exact amount (60) + same day (25) = 85, but NULL-account anti-theft requires merchant_sim >= 0.85!
    amex_csv = (
        "Date,Description,Amount\n"
        "2026-12-01,UNKNOWN VENDOR TORONTO ON,25.00\n"
    ).encode("utf-8")
    r_amex = client.post(
        f"/api/accounts/{amex['id']}/statements",
        files={"file": ("amex_day1.csv", amex_csv, "text/csv")},
    )
    assert r_amex.status_code == 201
    assert r_amex.json()["rows_merged"] == 0
    assert r_amex.json()["rows_queued"] == 1

    # Verify Amex queued item points to tx_corner with ambiguous_score
    q_before = client.get("/api/reconciliation/queue").json()
    assert len(q_before) == 1
    assert q_before[0]["candidate_tx_id"] == tx_corner
    assert q_before[0]["variance_type"] == "ambiguous_score"

    # Corner Store is STILL unmatched_local!
    assert client.get(f"/api/transactions/{tx_corner}").json()["reconciliation_status"] == "unmatched_local"

    # Day 4: CIBC Chequing uploads the actual "CORNER STORE TORONTO ON" $25.00 charge
    cibc_csv = b"2026-12-01,CORNER STORE TORONTO ON,25.00,\n"
    r_cibc = client.post(
        f"/api/accounts/{cibc['id']}/statements",
        files={"file": ("cibc_day4.csv", cibc_csv, "text/csv")},
    )
    assert r_cibc.status_code == 201
    assert r_cibc.json()["rows_merged"] == 1

    # Corner Store is now reconciled to CIBC Chequing
    corner_after = client.get(f"/api/transactions/{tx_corner}").json()
    assert corner_after["reconciliation_status"] == "reconciled"
    assert corner_after["account_id"] == cibc["id"]

    # Queue invalidation hook cleared candidate_tx_id on Amex's pending queue row!
    q_after = client.get("/api/reconciliation/queue").json()
    assert len(q_after) == 1
    assert q_after[0]["candidate_tx_id"] is None

    with open_connection(db_path) as conn:
        assert_ledger_invariants(conn)


def test_stale_unmatched_counting_and_voiding(
    client: TestClient,
    db_path: Path,
) -> None:
    acc = client.post(
        "/api/accounts",
        json={"name": "Amex Cobalt", "institution": "amex", "account_type": "credit"},
    ).json()

    old_date = date.today() - timedelta(days=20)
    old_cycle = cycle_key_for_date(old_date)

    tx1 = client.post(
        "/api/transactions",
        json={
            "account_id": acc["id"],
            "amount_cents": -1800,
            "tx_type": "expense",
            "merchant_raw": "Hotel Hold",
            "occurred_date": old_date.isoformat(),
        },
    ).json()["transaction"]

    ledger_before = client.get("/api/transactions", params={"cycle": old_cycle}).json()
    assert ledger_before["summary"]["stale_unmatched_count"] == 1
    assert ledger_before["summary"]["net_spend_cents"] == -1800

    # Void it
    r_void = client.patch(
        f"/api/transactions/{tx1['id']}",
        json={"reconciliation_status": "voided"},
    )
    assert r_void.status_code == 200

    ledger_after = client.get("/api/transactions", params={"cycle": old_cycle}).json()
    assert ledger_after["summary"]["stale_unmatched_count"] == 0
    assert ledger_after["summary"]["net_spend_cents"] == 0

    with open_connection(db_path) as conn:
        assert_ledger_invariants(conn)
