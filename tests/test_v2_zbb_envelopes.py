from __future__ import annotations

from pathlib import Path

from fastapi.testclient import TestClient

from app.db import open_connection
from tests.conftest import assert_zbb_invariants


def _seed_groups_and_categories(client: TestClient) -> dict[str, int]:
    g_living = client.post(
        "/api/category-groups",
        json={"name": "Living", "plan_section": "expenses", "sort_order": 1},
    ).json()
    g_savings = client.post(
        "/api/category-groups",
        json={"name": "Savings", "plan_section": "savings", "sort_order": 2},
    ).json()

    groceries = client.post(
        "/api/categories",
        json={
            "group_id": g_living["id"],
            "name": "Groceries",
            "rollover_policy": "sweep",
            "target_type": "refill",
            "target_cents": 55000,
            "sort_order": 1,
        },
    ).json()
    dining = client.post(
        "/api/categories",
        json={
            "group_id": g_living["id"],
            "name": "Dining Out",
            "rollover_policy": "sweep",
            "target_type": "fixed",
            "target_cents": 15000,
            "sort_order": 2,
        },
    ).json()
    tfsa = client.post(
        "/api/categories",
        json={
            "group_id": g_savings["id"],
            "name": "TFSA / Investing",
            "rollover_policy": "accumulate",
            "target_type": "fixed",
            "target_cents": 50000,
            "sort_order": 1,
        },
    ).json()
    travel = client.post(
        "/api/categories",
        json={
            "group_id": g_savings["id"],
            "name": "Summer Trip",
            "rollover_policy": "accumulate",
            "target_type": "by_date",
            "target_cents": 100000,
            "target_date": "2027-02-20",
            "sort_order": 2,
        },
    ).json()
    return {
        "g_living": g_living["id"],
        "g_savings": g_savings["id"],
        "groceries": groceries["id"],
        "dining": dining["id"],
        "tfsa": tfsa["id"],
        "travel": travel["id"],
    }


def test_lagged_income_holding_and_rta_unlock(
    client: TestClient,
    db_path: Path,
) -> None:
    cheq = client.post(
        "/api/accounts",
        json={"name": "CIBC Chequing", "institution": "cibc", "account_type": "chequing"},
    ).json()
    _seed_groups_and_categories(client)

    # Income earned in 2026-11 ($4,400) -> sits in 2026-11 holding, unlocks in 2026-12 RTA!
    client.post(
        "/api/transactions",
        json={
            "account_id": cheq["id"],
            "amount_cents": 440000,
            "tx_type": "income",
            "merchant_raw": "Payroll Nov",
            "occurred_date": "2026-11-15",
            "is_cash_final": True,
        },
    )
    # Income earned in 2026-12 ($2,200) -> sits in 2026-12 holding, unlocks in 2027-01 RTA!
    client.post(
        "/api/transactions",
        json={
            "account_id": cheq["id"],
            "amount_cents": 220000,
            "tx_type": "income",
            "merchant_raw": "Payroll Dec",
            "occurred_date": "2026-12-05",
            "is_cash_final": True,
        },
    )

    b_nov = client.get("/api/budget/2026-11").json()
    assert b_nov["ready_to_assign_cents"] == 0
    assert b_nov["next_cycle_holding_cents"] == 440000

    b_dec = client.get("/api/budget/2026-12").json()
    assert b_dec["source_income_cycle_key"] == "2026-11"
    assert b_dec["prior_cycle_actual_income_cents"] == 440000
    assert b_dec["ready_to_assign_cents"] == 440000
    assert b_dec["next_cycle_holding_cents"] == 220000

    b_jan = client.get("/api/budget/2027-01").json()
    assert b_jan["source_income_cycle_key"] == "2026-12"
    assert b_jan["prior_cycle_actual_income_cents"] == 220000
    assert b_jan["ready_to_assign_cents"] == 660000
    assert b_jan["next_cycle_holding_cents"] == 0

    with open_connection(db_path) as conn:
        for ck in ("2026-11", "2026-12", "2027-01"):
            assert_zbb_invariants(conn, ck)


def test_envelope_move_card_reserve_self_healing_and_card_payment(
    client: TestClient,
    db_path: Path,
) -> None:
    cheq = client.post(
        "/api/accounts",
        json={"name": "CIBC Chequing", "institution": "cibc", "account_type": "chequing"},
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
    ids = _seed_groups_and_categories(client)

    # Starting balances: Chequing +$2,000, Amex -$950 pre-existing debt
    client.post(
        f"/api/accounts/{cheq['id']}/opening-balance",
        json={"amount_cents": 200000, "cutover_date": "2026-11-27"},
    )
    client.post(
        f"/api/accounts/{amex['id']}/opening-balance",
        json={"amount_cents": -95000, "cutover_date": "2026-11-27"},
    )

    # Day-1: Assign $950 to Amex card reserve to cover pre-existing debt
    r_res = client.put(
        f"/api/budget/2026-12/card-reserves/{amex['id']}",
        json={"assigned_cents": 95000},
    )
    assert r_res.status_code == 200
    amex_res = r_res.json()["card_reserves"][0]
    assert amex_res["reserve_available_cents"] == 95000
    assert amex_res["shortfall_cents"] == 0
    assert r_res.json()["ready_to_assign_cents"] == 105000

    # Assign $550 to Groceries and $150 to Dining Out
    client.put(f"/api/budget/2026-12/assignments/{ids['groceries']}", json={"assigned_cents": 55000})
    client.put(f"/api/budget/2026-12/assignments/{ids['dining']}", json={"assigned_cents": 15000})

    # Spend $588.60 on Amex in Groceries -> $38.60 uncovered credit overspend!
    client.post(
        "/api/transactions",
        json={
            "account_id": amex["id"],
            "amount_cents": -58860,
            "tx_type": "expense",
            "merchant_raw": "Metro",
            "occurred_date": "2026-12-03",
            "category_id": ids["groceries"],
        },
    )

    b_over = client.get("/api/budget/2026-12").json()
    groc_env = next(e for e in b_over["envelopes"] if e["category_id"] == ids["groceries"])
    assert groc_env["available_cents"] == -3860
    assert groc_env["uncovered_credit_overspent_cents"] == 3860
    amex_over = b_over["card_reserves"][0]
    assert amex_over["working_balance_cents"] == -153860  # -95000 - 58860
    assert amex_over["reserve_available_cents"] == 150000  # 95000 + 55000 funded
    assert amex_over["shortfall_cents"] == 3860
    rta_before_move = b_over["ready_to_assign_cents"]

    with open_connection(db_path) as conn:
        assert_zbb_invariants(conn, "2026-12")

    # Move $38.60 from Dining Out -> Groceries
    r_move = client.post(
        "/api/budget/2026-12/move",
        json={
            "from_category_id": ids["dining"],
            "to_category_id": ids["groceries"],
            "amount_cents": 3860,
        },
    )
    assert r_move.status_code == 200
    b_healed = r_move.json()
    assert b_healed["ready_to_assign_cents"] == rta_before_move  # RTA unchanged!
    groc_healed = next(e for e in b_healed["envelopes"] if e["category_id"] == ids["groceries"])
    dining_healed = next(e for e in b_healed["envelopes"] if e["category_id"] == ids["dining"])
    assert groc_healed["available_cents"] == 0
    assert groc_healed["uncovered_credit_overspent_cents"] == 0
    assert dining_healed["available_cents"] == 11140
    assert b_healed["card_reserves"][0]["reserve_available_cents"] == 153860
    assert b_healed["card_reserves"][0]["shortfall_cents"] == 0
    assert any(ev["event_type"] == "move" for ev in b_healed["recent_events"])

    with open_connection(db_path) as conn:
        assert_zbb_invariants(conn, "2026-12")

    # Paired credit card payment transfer ($588.60 Chequing -> Amex)
    amex_pay_csv = b"Date,Description,Amount\n2026-12-08,PAYMENT RECEIVED - THANK YOU,-588.60\n"
    cheq_pay_csv = b"2026-12-09,INTERNET BILL PAYMENT AMEX,588.60,\n"
    r_up1 = client.post(
        f"/api/accounts/{amex['id']}/statements",
        files={"file": ("amex_pay.csv", amex_pay_csv, "text/csv")},
    )
    assert r_up1.status_code == 201
    r_up2 = client.post(
        f"/api/accounts/{cheq['id']}/statements",
        files={"file": ("cheq_pay.csv", cheq_pay_csv, "text/csv")},
    )
    assert r_up2.status_code == 201
    assert r_up2.json()["transfers_paired"] == 1

    b_paid = client.get("/api/budget/2026-12").json()
    amex_paid = b_paid["card_reserves"][0]
    assert amex_paid["working_balance_cents"] == -95000
    assert amex_paid["reserve_available_cents"] == 95000
    assert amex_paid["shortfall_cents"] == 0

    with open_connection(db_path) as conn:
        assert_zbb_invariants(conn, "2026-12")


def test_rollovers_cash_overspending_closeout_sweep_targets_and_autofill(
    client: TestClient,
    db_path: Path,
) -> None:
    cheq = client.post(
        "/api/accounts",
        json={"name": "CIBC Chequing", "institution": "cibc", "account_type": "chequing"},
    ).json()
    ids = _seed_groups_and_categories(client)

    client.post(
        f"/api/accounts/{cheq['id']}/opening-balance",
        json={"amount_cents": 300000, "cutover_date": "2026-11-27"},
    )

    # Check targets & autofill(mode='underfunded') in 2026-12:
    # Groceries (refill 55000): needed 55000
    # Dining (fixed 15000): needed 15000
    # TFSA (fixed 50000): needed 50000
    # Summer Trip (by_date 2027-02-20 -> cycle 2027-02; Dec, Jan, Feb = 3 cycles -> ceil(100000/3) = 33334)
    r_auto = client.post("/api/budget/2026-12/autofill", json={"mode": "underfunded"})
    assert r_auto.status_code == 200
    b_dec = r_auto.json()
    envs_dec = {e["category_id"]: e for e in b_dec["envelopes"]}
    assert envs_dec[ids["groceries"]]["assigned_cents"] == 55000
    assert envs_dec[ids["dining"]]["assigned_cents"] == 15000
    assert envs_dec[ids["tfsa"]]["assigned_cents"] == 50000
    assert envs_dec[ids["travel"]]["assigned_cents"] == 33334
    assert b_dec["total_underfunded_cents"] == 0

    # Spend $400 on Chequing in Groceries (leaves +$150 positive sweepable leftover)
    client.post(
        "/api/transactions",
        json={
            "account_id": cheq["id"],
            "amount_cents": -40000,
            "tx_type": "expense",
            "merchant_raw": "Farm Boy",
            "occurred_date": "2026-12-05",
            "category_id": ids["groceries"],
        },
    )
    # Overspend cash in Dining Out ($200 spent vs $150 assigned -> -$50 cash overspending!)
    client.post(
        "/api/transactions",
        json={
            "account_id": cheq["id"],
            "amount_cents": -20000,
            "tx_type": "expense",
            "merchant_raw": "Steakhouse",
            "occurred_date": "2026-12-10",
            "category_id": ids["dining"],
        },
    )

    with open_connection(db_path) as conn:
        assert_zbb_invariants(conn, "2026-12")

    # Sweep positive sweep-policy leftover ($150 from Groceries) into TFSA
    r_sweep = client.post(
        "/api/budget/2026-12/sweep",
        json={"destination_category_id": ids["tfsa"]},
    )
    assert r_sweep.status_code == 200
    b_swept = r_sweep.json()
    envs_swept = {e["category_id"]: e for e in b_swept["envelopes"]}
    assert envs_swept[ids["groceries"]]["available_cents"] == 0
    assert envs_swept[ids["tfsa"]]["available_cents"] == 65000  # 50000 + 15000 swept!
    assert any(ev["event_type"] == "closeout_sweep" for ev in b_swept["recent_events"])

    # Transition to 2027-01:
    # - TFSA & Travel accumulate rollover (65000 and 33334)
    # - Dining Out resets to 0 rollover AND deducts $50 (5000) cash overspending from 2027-01 RTA!
    b_jan = client.get("/api/budget/2027-01").json()
    envs_jan = {e["category_id"]: e for e in b_jan["envelopes"]}
    assert envs_jan[ids["tfsa"]]["rollover_in_cents"] == 65000
    assert envs_jan[ids["travel"]]["rollover_in_cents"] == 33334
    assert envs_jan[ids["dining"]]["rollover_in_cents"] == 0
    assert b_jan["ready_to_assign_cents"] == b_swept["ready_to_assign_cents"] - 5000
    # Travel remaining gap = 100000 - 33334 = 66666 over 2 cycles (Jan, Feb) -> needed = 33333!
    assert envs_jan[ids["travel"]]["needed_cents"] == 33333
    # Groceries refill target with 0 rollover -> needed = 55000; TFSA fixed target -> needed = 50000
    assert envs_jan[ids["groceries"]]["needed_cents"] == 55000
    assert envs_jan[ids["tfsa"]]["needed_cents"] == 50000

    with open_connection(db_path) as conn:
        assert_zbb_invariants(conn, "2026-12")
        assert_zbb_invariants(conn, "2027-01")

    # Copy last cycle assignments into 2027-01, then clear
    r_copy = client.post("/api/budget/2027-01/autofill", json={"mode": "copy_last_cycle"})
    assert r_copy.status_code == 200
    envs_copied = {e["category_id"]: e for e in r_copy.json()["envelopes"]}
    assert envs_copied[ids["dining"]]["assigned_cents"] == 15000

    r_clear = client.post("/api/budget/2027-01/clear")
    assert r_clear.status_code == 200
    assert r_clear.json()["total_assigned_cents"] == 0

    with open_connection(db_path) as conn:
        assert_zbb_invariants(conn, "2027-01")


def test_category_group_rename_and_delete(client: TestClient, db_path: Path) -> None:
    """Category groups can be renamed (409 on duplicate) and deleted when empty (409 if non-empty)."""
    g1 = client.post(
        "/api/category-groups",
        json={"name": "RENT", "plan_section": "expenses", "sort_order": 1},
    ).json()
    g2 = client.post(
        "/api/category-groups",
        json={"name": "Savings", "plan_section": "savings", "sort_order": 2},
    ).json()

    # Rename RENT -> Fixed Bills
    r_rename = client.patch(
        f"/api/category-groups/{g1['id']}",
        json={"name": "Fixed Bills"},
    )
    assert r_rename.status_code == 200
    assert r_rename.json()["name"] == "Fixed Bills"
    assert r_rename.json()["plan_section"] == "expenses"

    # Duplicate rename rejected with 409
    r_dup = client.patch(
        f"/api/category-groups/{g1['id']}",
        json={"name": "Savings"},
    )
    assert r_dup.status_code == 409

    # Add category inside Fixed Bills -> delete must be blocked with 409
    cat = client.post(
        "/api/categories",
        json={"group_id": g1["id"], "name": "Rent"},
    ).json()
    r_del_nonempty = client.delete(f"/api/category-groups/{g1['id']}")
    assert r_del_nonempty.status_code == 409

    # Move category to g2, then delete now-empty g1 -> 204
    r_move_cat = client.patch(f"/api/categories/{cat['id']}", json={"group_id": g2["id"]})
    assert r_move_cat.status_code == 200

    r_del_empty = client.delete(f"/api/category-groups/{g1['id']}")
    assert r_del_empty.status_code == 204

    remaining_ids = [g["id"] for g in client.get("/api/category-groups").json()]
    assert g1["id"] not in remaining_ids
    assert g2["id"] in remaining_ids

    with open_connection(db_path) as conn:
        assert_zbb_invariants(conn, "2026-12")



def test_category_rename_and_delete(client: TestClient, db_path: Path) -> None:
    """Categories can be renamed/moved and deleted safely while preserving ZBB conservation."""
    cheq = client.post(
        "/api/accounts",
        json={"name": "CIBC Chequing", "institution": "cibc", "account_type": "chequing"},
    ).json()["id"]
    client.post(
        f"/api/accounts/{cheq}/opening-balance",
        json={"amount_cents": 100_000, "cutover_date": "2026-11-27"},
    )
    g1 = client.post(
        "/api/category-groups",
        json={"name": "Bills", "plan_section": "expenses"},
    ).json()["id"]
    c1 = client.post(
        "/api/categories",
        json={"group_id": g1, "name": "Old Rent"},
    ).json()["id"]
    c2 = client.post(
        "/api/categories",
        json={"group_id": g1, "name": "Utilities"},
    ).json()["id"]

    # Rename Old Rent -> Rent
    r_patch = client.patch(
        f"/api/categories/{c1}",
        json={"name": "Rent", "rollover_policy": "accumulate"},
    )
    assert r_patch.status_code == 200
    assert r_patch.json()["name"] == "Rent"
    assert r_patch.json()["rollover_policy"] == "accumulate"

    # Assign $400 to Rent and create a direct expense in Rent
    client.put(f"/api/budget/2026-12/assignments/{c1}", json={"assigned_cents": 40_000})
    tx_direct = client.post(
        "/api/transactions",
        json={
            "account_id": cheq,
            "amount_cents": -10_000,
            "tx_type": "expense",
            "merchant_raw": "Landlord",
            "occurred_date": "2026-12-01",
            "category_id": c1,
        },
    ).json()["transaction"]["id"]

    # Create a split tx referencing c2 -> deleting c2 must return 409
    tx_split = client.post(
        "/api/transactions",
        json={
            "account_id": cheq,
            "amount_cents": -5_000,
            "tx_type": "expense",
            "merchant_raw": "Split Bill",
            "occurred_date": "2026-12-02",
        },
    ).json()["transaction"]["id"]
    client.put(
        f"/api/transactions/{tx_split}/splits",
        json={
            "splits": [
                {"category_id": c1, "amount_cents": -3_000},
                {"category_id": c2, "amount_cents": -2_000},
            ]
        },
    )
    assert client.delete(f"/api/categories/{c2}").status_code == 409

    # Clear splits, then delete c1 -> succeeds (204), releases $400 back to RTA, uncategorizes tx_direct
    assert client.delete(f"/api/transactions/{tx_split}/splits").status_code == 200
    assert client.delete(f"/api/categories/{c1}").status_code == 204

    direct_after = client.get(f"/api/transactions/{tx_direct}").json()
    assert direct_after["category_id"] is None
    assert direct_after["category"] is None

    budget_after = client.get("/api/budget/2026-12").json()
    assert budget_after["ready_to_assign_cents"] == 100_000
    assert all(e["category_id"] != c1 for e in budget_after["envelopes"])

    with open_connection(db_path) as conn:
        assert_zbb_invariants(conn, "2026-12")
