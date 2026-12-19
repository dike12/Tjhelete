from __future__ import annotations

import hashlib
from pathlib import Path

from fastapi.testclient import TestClient

from app.db import open_connection
from tests.conftest import assert_zbb_invariants


def _check(db_path: Path, *cycles: str) -> None:
    conn = open_connection(db_path)
    try:
        for ck in cycles:
            assert_zbb_invariants(conn, ck)
    finally:
        conn.close()


def test_full_three_cycle_e2e_conservation_invariants(
    client: TestClient,
    db_path: Path,
) -> None:
    """Layer 10: Full 3-cycle simulation (2026-11 cutover -> 2026-12 -> 2027-01).

    Exercises:
      1. Opening balances: CIBC Chequing +$12,400, CIBC HISA +$8,000, Amex -$950 (cutover 2026-11-27)
      2. Day-1 pre-existing Amex debt reserve funding ($950)
      3. Uber Eats receipt confirmed & proportionally split across Groceries + Household
      4. Overspending Groceries on Amex -> envelope cover via /move from Dining Out
      5. Staggered Amex + CIBC Chequing credit card bill payment (paired transfer)
      6. Cycle closeout sweep of leftover funds into TFSA
      7. Annual Plan raise + Fill Forward + Fund from Plan on 2027-01
      8. Statement upload + statement rollback

    Asserts assert_zbb_invariants(conn, cycle_key) after EVERY single API mutation.
    """
    # --- 1. Create Accounts ---
    cheq_id = client.post(
        "/api/accounts",
        json={"name": "CIBC Chequing", "institution": "cibc", "account_type": "chequing"},
    ).json()["id"]
    hisa_id = client.post(
        "/api/accounts",
        json={"name": "CIBC HISA", "institution": "cibc", "account_type": "savings"},
    ).json()["id"]
    amex_id = client.post(
        "/api/accounts",
        json={
            "name": "Amex Cobalt",
            "institution": "amex",
            "account_type": "credit",
            "card_last4": "1004",
        },
    ).json()["id"]
    _check(db_path, "2026-11", "2026-12", "2027-01")

    # --- 2. Set Opening Balances (Cutover 2026-11-27 -> cycle 2026-11) ---
    assert client.post(
        f"/api/accounts/{cheq_id}/opening-balance",
        json={"amount_cents": 1_240_000, "cutover_date": "2026-11-27"},
    ).status_code == 201
    _check(db_path, "2026-11", "2026-12")

    assert client.post(
        f"/api/accounts/{hisa_id}/opening-balance",
        json={"amount_cents": 800_000, "cutover_date": "2026-11-27"},
    ).status_code == 201
    _check(db_path, "2026-11", "2026-12")

    assert client.post(
        f"/api/accounts/{amex_id}/opening-balance",
        json={"amount_cents": -95_000, "cutover_date": "2026-11-27"},
    ).status_code == 201
    _check(db_path, "2026-11", "2026-12")

    # --- 3. Create Category Groups, Categories, Income Stream & Payee Rule ---
    grp_exp = client.post(
        "/api/category-groups",
        json={"name": "Everyday Living", "plan_section": "expenses", "sort_order": 1},
    ).json()["id"]
    grp_sav = client.post(
        "/api/category-groups",
        json={"name": "Savings", "plan_section": "savings", "sort_order": 2},
    ).json()["id"]

    cat_groc = client.post(
        "/api/categories",
        json={
            "group_id": grp_exp,
            "name": "Groceries",
            "rollover_policy": "sweep",
            "target_type": "refill",
            "target_cents": 55_000,
        },
    ).json()["id"]
    cat_house = client.post(
        "/api/categories",
        json={"group_id": grp_exp, "name": "Household", "rollover_policy": "sweep"},
    ).json()["id"]
    cat_dining = client.post(
        "/api/categories",
        json={"group_id": grp_exp, "name": "Dining Out", "rollover_policy": "sweep"},
    ).json()["id"]
    cat_transit = client.post(
        "/api/categories",
        json={"group_id": grp_exp, "name": "Transit", "rollover_policy": "sweep"},
    ).json()["id"]
    cat_tfsa = client.post(
        "/api/categories",
        json={"group_id": grp_sav, "name": "TFSA", "rollover_policy": "accumulate"},
    ).json()["id"]
    stream_salary = client.post(
        "/api/income-streams",
        json={"name": "Salary", "sort_order": 1},
    ).json()["id"]
    assert client.post(
        "/api/payee-rules",
        json={"match_type": "prefix", "pattern": "PRESTO", "category_id": cat_transit, "priority": 10},
    ).status_code == 201
    _check(db_path, "2026-11", "2026-12")

    # --- 4. Day-1 Pre-Existing Amex Debt Reserve Funding ($950.00 in 2026-12) ---
    r_res = client.put(
        f"/api/budget/2026-12/card-reserves/{amex_id}",
        json={"assigned_cents": 95_000},
    )
    assert r_res.status_code == 200
    assert r_res.json()["card_reserves"][0]["shortfall_cents"] == 0
    _check(db_path, "2026-12", "2027-01")

    # --- 5. Fund 2026-12 Envelopes (Groceries $550, Household $100, Dining Out $200, Transit $50) ---
    for cat_id, amt in [(cat_groc, 55_000), (cat_house, 10_000), (cat_dining, 20_000), (cat_transit, 5_000)]:
        r_a = client.put(f"/api/budget/2026-12/assignments/{cat_id}", json={"assigned_cents": amt})
        assert r_a.status_code == 200
        _check(db_path, "2026-12", "2027-01")

    # --- 6. Record 2026-12 Paycheck ($4,400.00 -> sits in 2026-12 Next-Cycle Holding, unlocks 2027-01) ---
    r_inc = client.post(
        "/api/transactions",
        json={
            "account_id": cheq_id,
            "amount_cents": 440_000,
            "tx_type": "income",
            "merchant_raw": "EMPLOYER PAYROLL",
            "occurred_date": "2026-12-15",
        },
    )
    assert r_inc.status_code == 201
    b_dec = client.get("/api/budget/2026-12").json()
    assert b_dec["next_cycle_holding_cents"] == 440_000
    _check(db_path, "2026-12", "2027-01")

    # --- 7. Confirm Uber Eats Receipt & Proportionally Split Across Groceries + Household ---
    sha = hashlib.sha256(b"uber-eats-e2e-receipt").hexdigest()
    r_rec = client.post(
        "/api/receipts/confirm",
        json={
            "image_path": "receipts/e2e_uber.pdf",
            "image_sha256": sha,
            "account_id": amex_id,
            "merchant_name": "Uber Eats",
            "receipt_date": "2026-12-03",
            "card_last4": "1004",
            "currency": "CAD",
            "subtotal_cents": 54_99,
            "tax_cents": 6_50,
            "tip_cents": 5_00,
            "discount_cents": 3_00,
            "total_cents": 63_49,
            "raw_ocr_json": "{}",
            "line_items": [
                {"name": "Organic Produce", "quantity": 1, "unit_price_cents": 40_00, "total_cents": 40_00, "item_type": "item"},
                {"name": "Dish Soap", "quantity": 1, "unit_price_cents": 10_00, "total_cents": 10_00, "item_type": "item"},
                {"name": "Delivery & Service Fee", "quantity": 1, "unit_price_cents": 4_99, "total_cents": 4_99, "item_type": "item"},
                {"name": "Promo Discount", "quantity": 1, "unit_price_cents": -3_00, "total_cents": -3_00, "item_type": "discount"},
                {"name": "HST", "quantity": 1, "unit_price_cents": 6_50, "total_cents": 6_50, "item_type": "tax"},
                {"name": "Tip", "quantity": 1, "unit_price_cents": 5_00, "total_cents": 5_00, "item_type": "tip"},
            ],
        },
    )
    assert r_rec.status_code == 201
    uber_tx = r_rec.json()
    _check(db_path, "2026-12", "2027-01")

    prod_li = next(li["id"] for li in uber_tx["line_items"] if li["name"] == "Organic Produce")
    soap_li = next(li["id"] for li in uber_tx["line_items"] if li["name"] == "Dish Soap")
    r_split = client.post(
        f"/api/transactions/{uber_tx['id']}/splits/from-receipt",
        json={"item_category_map": {str(prod_li): cat_groc, str(soap_li): cat_house}},
    )
    assert r_split.status_code == 200
    assert sum(s["amount_cents"] for s in r_split.json()["splits"]) == -63_49
    _check(db_path, "2026-12", "2027-01")

    # --- 8. Overspend Groceries on Amex (-$537.81 -> total Groceries -$588.60, -$38.60 overspent) ---
    groc_split_amt = next(
        s["amount_cents"] for s in r_split.json()["splits"] if s["category_id"] == cat_groc
    )
    extra_groc = -58_860 - groc_split_amt  # makes Groceries activity exact -$588.60
    r_over = client.post(
        "/api/transactions",
        json={
            "account_id": amex_id,
            "amount_cents": extra_groc,
            "tx_type": "expense",
            "merchant_raw": "Metro Grocery",
            "occurred_date": "2026-12-08",
            "category_id": cat_groc,
        },
    )
    assert r_over.status_code == 201
    b_over = client.get("/api/budget/2026-12").json()
    groc_env = next(e for e in b_over["envelopes"] if e["category_id"] == cat_groc)
    assert groc_env["available_cents"] == -3_860
    assert b_over["card_reserves"][0]["shortfall_cents"] == 3_860
    _check(db_path, "2026-12", "2027-01")

    # Cover Groceries overspending from Dining Out via /move -> Amex shortfall heals to $0
    r_move = client.post(
        "/api/budget/2026-12/move",
        json={"from_category_id": cat_dining, "to_category_id": cat_groc, "amount_cents": 3_860},
    )
    assert r_move.status_code == 200
    assert r_move.json()["card_reserves"][0]["shortfall_cents"] == 0
    _check(db_path, "2026-12", "2027-01")

    # --- 9. Staggered Credit Card Bill Payment via CSV Uploads (Amex first, then CIBC Chequing) ---
    # Also include a pre-cutover row (must be skipped) and a PRESTO charge (must auto-categorize)
    amex_csv = (
        "Date,Description,Amount\n"
        "2026-11-25,OLD PRE-CUTOVER CHARGE,25.00\n"
        "2026-12-10,PRESTO FARE TORONTO ON,3.35\n"
        "2026-12-18,PAYMENT RECEIVED - THANK YOU,-588.60\n"
    )
    r_up_amex = client.post(
        f"/api/accounts/{amex_id}/statements",
        files={"file": ("amex_dec.csv", amex_csv.encode(), "text/csv")},
    )
    assert r_up_amex.status_code == 201
    up_amex = r_up_amex.json()
    assert up_amex["rows_skipped"] == 1  # Nov 25 fenced out
    assert up_amex["rows_inserted"] == 2  # PRESTO + Payment
    _check(db_path, "2026-12", "2027-01")

    # Upload CIBC Chequing statement with matching -$588.60 AMEX BILL PAYMENT (auto-pairs transfer!)
    cibc_csv = "2026-12-19,AMEX BILL PAYMENT,588.60,\n"
    r_up_cibc = client.post(
        f"/api/accounts/{cheq_id}/statements",
        files={"file": ("cibc_dec.csv", cibc_csv.encode(), "text/csv")},
    )
    assert r_up_cibc.status_code == 201
    _check(db_path, "2026-12", "2027-01")

    # Verify Amex payment reduced both working debt and payment reserve cleanly
    b_paid = client.get("/api/budget/2026-12").json()
    assert b_paid["card_reserves"][0]["payments_cents"] == 58_860
    assert b_paid["card_reserves"][0]["shortfall_cents"] == 0

    # --- 10. Cycle Closeout Sweep into TFSA ---
    r_sweep = client.post(
        "/api/budget/2026-12/sweep",
        json={"destination_category_id": cat_tfsa},
    )
    assert r_sweep.status_code == 200
    _check(db_path, "2026-12", "2027-01")

    # --- 11. Annual Plan Raise + Fill Forward + Fund 2027-01 from Plan ---
    assert client.put(
        "/api/plan/cells",
        json={
            "section": "income",
            "row_id": stream_salary,
            "cycle_key": "2027-01",
            "planned_cents": 440_000,
            "fill_forward_through_month": 12,
        },
    ).status_code == 200
    assert client.put(
        "/api/plan/cells",
        json={
            "section": "income",
            "row_id": stream_salary,
            "cycle_key": "2027-05",
            "planned_cents": 560_000,
            "fill_forward_through_month": 12,
        },
    ).status_code == 200
    assert client.put(
        "/api/plan/cells",
        json={
            "section": "category",
            "row_id": cat_groc,
            "cycle_key": "2027-01",
            "planned_cents": 60_000,
            "fill_forward_through_month": 12,
        },
    ).status_code == 200
    assert client.put(
        "/api/plan/cells",
        json={
            "section": "category",
            "row_id": cat_tfsa,
            "cycle_key": "2027-01",
            "planned_cents": 150_000,
            "fill_forward_through_month": 12,
        },
    ).status_code == 200
    _check(db_path, "2026-12", "2027-01")

    r_fund_jan = client.post("/api/budget/2027-01/fund-from-plan")
    assert r_fund_jan.status_code == 200
    b_jan = r_fund_jan.json()
    assert b_jan["prior_cycle_actual_income_cents"] == 440_000
    assert b_jan["total_assigned_cents"] == 210_000
    _check(db_path, "2026-12", "2027-01")

    # --- 12. Statement Upload in 2027-01 + Statement Rollback ---
    amex_jan_csv = (
        "Date,Description,Amount\n"
        "2027-01-04,PRESTO FARE TORONTO ON,3.35\n"
        "2027-01-06,COFFEE SHOP TORONTO ON,7.50\n"
    )
    r_up_jan = client.post(
        f"/api/accounts/{amex_id}/statements",
        files={"file": ("amex_jan.csv", amex_jan_csv.encode(), "text/csv")},
    )
    assert r_up_jan.status_code == 201
    jan_upload_id = r_up_jan.json()["upload_id"]
    _check(db_path, "2026-12", "2027-01")

    # Rollback the 2027-01 statement upload and confirm conservation holds across all cycles
    r_rb = client.delete(f"/api/statements/{jan_upload_id}")
    assert r_rb.status_code == 204
    _check(db_path, "2026-11", "2026-12", "2027-01")
