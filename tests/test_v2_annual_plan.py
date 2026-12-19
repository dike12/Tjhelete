from __future__ import annotations

from pathlib import Path

from fastapi.testclient import TestClient

from app.db import open_connection
from tests.conftest import assert_zbb_invariants


def _setup_budget_structure(client: TestClient) -> dict[str, int]:
    """Create standard accounts, category groups, categories, and income streams."""
    cheq = client.post(
        "/api/accounts",
        json={"name": "CIBC Chequing", "institution": "cibc", "account_type": "chequing"},
    ).json()["id"]
    amex = client.post(
        "/api/accounts",
        json={
            "name": "Amex Cobalt",
            "institution": "amex",
            "account_type": "credit",
            "card_last4": "1004",
        },
    ).json()["id"]

    # Category groups
    grp_exp = client.post(
        "/api/category-groups",
        json={"name": "Living Expenses", "plan_section": "expenses", "sort_order": 1},
    ).json()["id"]
    grp_sav = client.post(
        "/api/category-groups",
        json={"name": "Savings & Sinking Funds", "plan_section": "savings", "sort_order": 2},
    ).json()["id"]

    # Categories
    cat_rent = client.post(
        "/api/categories",
        json={"group_id": grp_exp, "name": "Rent", "rollover_policy": "sweep", "sort_order": 1},
    ).json()["id"]
    cat_groc = client.post(
        "/api/categories",
        json={"group_id": grp_exp, "name": "Groceries", "rollover_policy": "sweep", "sort_order": 2},
    ).json()["id"]
    cat_tfsa = client.post(
        "/api/categories",
        json={"group_id": grp_sav, "name": "TFSA", "rollover_policy": "accumulate", "sort_order": 1},
    ).json()["id"]

    # Income stream
    inc_salary = client.post(
        "/api/income-streams",
        json={"name": "Salary", "sort_order": 1},
    ).json()["id"]

    return {
        "cheq": cheq,
        "amex": amex,
        "grp_exp": grp_exp,
        "grp_sav": grp_sav,
        "rent": cat_rent,
        "groceries": cat_groc,
        "tfsa": cat_tfsa,
        "salary": inc_salary,
    }


def test_annual_plan_lagged_bridge_fill_forward_and_blueprint_math(
    client: TestClient,
    db_path: Path,
) -> None:
    """Layer 9.1–9.3: 1-cycle lagged income bridge, Jan fallback, fill forward, and blueprint footer."""
    ids = _setup_budget_structure(client)

    # Record actual prior-December (2026-12) income of $4,400.00 (no 2026-12 income_plans row yet)
    r_inc = client.post(
        "/api/transactions",
        json={
            "account_id": ids["cheq"],
            "amount_cents": 440_000,
            "tx_type": "income",
            "merchant_raw": "ACME PAYROLL",
            "occurred_date": "2026-12-15",
        },
    )
    assert r_inc.status_code == 201

    # Fill forward 2027-01..2027-12 planned Salary at $4,400.00
    r_fill_inc = client.put(
        "/api/plan/cells",
        json={
            "section": "income",
            "row_id": ids["salary"],
            "cycle_key": "2027-01",
            "planned_cents": 440_000,
            "fill_forward_through_month": 12,
        },
    )
    assert r_fill_inc.status_code == 200
    plan = r_fill_inc.json()
    assert plan["year"] == 2027
    assert plan["cycle_keys"] == [f"2027-{m:02d}" for m in range(1, 13)]
    # Jan pulls actual 2026-12 income ($4,400) because 2026-12 has no plan row
    assert plan["available_to_plan"] == [440_000] * 12

    # Raise 2027-05 planned income from $4,400 to $5,600 (single month, no fill forward)
    r_raise = client.put(
        "/api/plan/cells",
        json={
            "section": "income",
            "row_id": ids["salary"],
            "cycle_key": "2027-05",
            "planned_cents": 560_000,
        },
    )
    assert r_raise.status_code == 200
    plan = r_raise.json()
    # Index 4 = 2027-05 (May), Index 5 = 2027-06 (June)
    assert plan["total_income_plan"][4] == 560_000
    assert plan["available_to_plan"][4] == 440_000  # May still uses April's $4,400
    assert plan["available_to_plan"][5] == 560_000  # June immediately gets May's $5,600
    assert plan["available_to_plan"][6] == 440_000  # July returns to June's $4,400

    # Set Rent to $2,000 for Jan..Dec, then Fill Forward $2,200 from Sep..Dec
    r_rent_jan = client.put(
        "/api/plan/cells",
        json={
            "section": "category",
            "row_id": ids["rent"],
            "cycle_key": "2027-01",
            "planned_cents": 200_000,
            "fill_forward_through_month": 12,
        },
    )
    assert r_rent_jan.status_code == 200

    r_rent_sep = client.put(
        "/api/plan/cells",
        json={
            "section": "category",
            "row_id": ids["rent"],
            "cycle_key": "2027-09",
            "planned_cents": 220_000,
            "fill_forward_through_month": 12,
        },
    )
    assert r_rent_sep.status_code == 200
    plan = r_rent_sep.json()
    rent_row = next(r for r in plan["expense_rows"] if r["row_id"] == ids["rent"])
    assert rent_row["plan_by_month"][:8] == [200_000] * 8  # Jan..Aug untouched
    assert rent_row["plan_by_month"][8:] == [220_000] * 4  # Sep..Dec updated

    # Add Groceries ($1,500/mo) and TFSA ($1,000/mo) across all 12 months
    client.put(
        "/api/plan/cells",
        json={
            "section": "category",
            "row_id": ids["groceries"],
            "cycle_key": "2027-01",
            "planned_cents": 150_000,
            "fill_forward_through_month": 12,
        },
    )
    r_tfsa = client.put(
        "/api/plan/cells",
        json={
            "section": "category",
            "row_id": ids["tfsa"],
            "cycle_key": "2027-01",
            "planned_cents": 100_000,
            "fill_forward_through_month": 12,
        },
    )
    assert r_tfsa.status_code == 200
    plan = r_tfsa.json()

    # Verify exact zero-based blueprint math across all 12 months (including negative shortfall!)
    for m in range(12):
        expected_unalloc = (
            plan["available_to_plan"][m]
            - plan["total_expenses_plan"][m]
            - plan["total_savings_plan"][m]
        )
        assert plan["unallocated_plan"][m] == expected_unalloc

    # Jan..May: $4,400 - $3,500 - $1,000 = -$100 shortfall
    assert plan["unallocated_plan"][0] == -10_000
    # June: $5,600 - $3,500 - $1,000 = +$1,100 surplus
    assert plan["unallocated_plan"][5] == 110_000
    # Sep..Dec: $4,400 - $3,700 - $1,000 = -$300 shortfall
    assert plan["unallocated_plan"][8] == -30_000

    # Verify explicit 2026-12 income_plan overrides the actual-income fallback for Jan 2027
    r_dec_plan = client.put(
        "/api/plan/cells",
        json={
            "section": "income",
            "row_id": ids["salary"],
            "cycle_key": "2026-12",
            "planned_cents": 480_000,
        },
    )
    assert r_dec_plan.status_code == 200
    plan_2027 = client.get("/api/plan/2027").json()
    assert plan_2027["available_to_plan"][0] == 480_000

    # Plan Non-Interference: mutating plans must NOT touch live budget RTA / envelopes / reserves
    live_before = client.get("/api/budget/2027-01").json()
    assert live_before["ready_to_assign_cents"] == 440_000
    assert live_before["total_assigned_cents"] == 0

    conn = open_connection(db_path)
    try:
        assert_zbb_invariants(conn, "2027-01")
    finally:
        conn.close()


def test_annual_plan_actual_delta_and_fund_from_plan(
    client: TestClient,
    db_path: Path,
) -> None:
    """Layer 9.4–9.5: Live actuals (with splits & refunds), deltas, YTD summary, and Fund from Plan."""
    ids = _setup_budget_structure(client)

    # Prior cycle (2026-12) ACTUAL income is $4,200.00 (lower than planned $4,400.00!)
    client.post(
        "/api/transactions",
        json={
            "account_id": ids["cheq"],
            "amount_cents": 420_000,
            "tx_type": "income",
            "merchant_raw": "Employer Payroll",
            "occurred_date": "2026-12-10",
        },
    )

    # Plan for 2027-01: Rent $2,000, Groceries $600, TFSA $1,800 (total $4,400 planned)
    client.put(
        "/api/plan/cells",
        json={"section": "income", "row_id": ids["salary"], "cycle_key": "2027-01", "planned_cents": 440_000},
    )
    client.put(
        "/api/plan/cells",
        json={"section": "category", "row_id": ids["rent"], "cycle_key": "2027-01", "planned_cents": 200_000},
    )
    client.put(
        "/api/plan/cells",
        json={"section": "category", "row_id": ids["groceries"], "cycle_key": "2027-01", "planned_cents": 60_000},
    )
    client.put(
        "/api/plan/cells",
        json={"section": "category", "row_id": ids["tfsa"], "cycle_key": "2027-01", "planned_cents": 180_000},
    )

    # Before Fund from Plan: live RTA is $4,200.00, total assigned is $0
    pre = client.get("/api/budget/2027-01").json()
    assert pre["ready_to_assign_cents"] == 420_000
    assert pre["total_assigned_cents"] == 0

    # Fund 2027-01 directly from the Annual Plan!
    r_fund = client.post("/api/budget/2027-01/fund-from-plan")
    assert r_fund.status_code == 200
    funded = r_fund.json()

    # Live RTA must expose the EXACT -$200.00 real-cash shortfall ($4,200 actual - $4,400 funded)
    assert funded["total_assigned_cents"] == 440_000
    assert funded["ready_to_assign_cents"] == -20_000
    assert any(ev["event_type"] == "fund_from_plan" for ev in funded["recent_events"])

    # Record 2027-01 actuals:
    # 1. Income earned in 2027-01: $4,500.00
    client.post(
        "/api/transactions",
        json={
            "account_id": ids["cheq"],
            "amount_cents": 450_000,
            "tx_type": "income",
            "merchant_raw": "Employer Payroll",
            "occurred_date": "2027-01-15",
        },
    )
    # 2. Split expense on Amex: -$2,500.00 split into Rent (-$2,000) and Groceries (-$500)
    tx_split = client.post(
        "/api/transactions",
        json={
            "account_id": ids["amex"],
            "amount_cents": -250_000,
            "tx_type": "expense",
            "merchant_raw": "Combined Bill",
            "occurred_date": "2027-01-05",
        },
    ).json()["transaction"]["id"]
    r_sp = client.put(
        f"/api/transactions/{tx_split}/splits",
        json={
            "splits": [
                {"category_id": ids["rent"], "amount_cents": -200_000},
                {"category_id": ids["groceries"], "amount_cents": -50_000},
            ]
        },
    )
    assert r_sp.status_code == 200

    # 3. Direct Groceries expense (-$200) + Groceries refund (+$50) -> net Groceries actual = $650
    client.post(
        "/api/transactions",
        json={
            "account_id": ids["amex"],
            "amount_cents": -20_000,
            "tx_type": "expense",
            "merchant_raw": "Metro",
            "occurred_date": "2027-01-10",
            "category_id": ids["groceries"],
        },
    )
    client.post(
        "/api/transactions",
        json={
            "account_id": ids["amex"],
            "amount_cents": 5_000,
            "tx_type": "refund",
            "merchant_raw": "Metro Refund",
            "occurred_date": "2027-01-12",
            "category_id": ids["groceries"],
        },
    )

    plan = client.get("/api/plan/2027").json()
    rent_row = next(r for r in plan["expense_rows"] if r["row_id"] == ids["rent"])
    groc_row = next(r for r in plan["expense_rows"] if r["row_id"] == ids["groceries"])
    tfsa_row = next(r for r in plan["savings_rows"] if r["row_id"] == ids["tfsa"])
    inc_row = next(r for r in plan["income_rows"] if r["row_id"] == ids["salary"])

    # Verify Jan actuals & deltas (actual - plan)
    assert inc_row["actual_by_month"][0] == 450_000
    assert inc_row["delta_by_month"][0] == 10_000  # +$100 above plan

    assert rent_row["actual_by_month"][0] == 200_000
    assert rent_row["delta_by_month"][0] == 0

    assert groc_row["actual_by_month"][0] == 65_000  # $500 split + $200 expense - $50 refund
    assert groc_row["delta_by_month"][0] == 5_000  # +$50 over plan

    assert tfsa_row["actual_by_month"][0] == 180_000  # savings allocation funded
    assert tfsa_row["delta_by_month"][0] == 0

    assert plan["total_income_actual"][0] == 450_000
    assert plan["available_actual"][0] == 420_000  # actual 2026-12 income
    assert plan["total_expenses_actual"][0] == 265_000
    assert plan["total_savings_actual"][0] == 180_000
    assert plan["unallocated_actual"][0] == 420_000 - 265_000 - 180_000

    # Future months with no data remain None
    assert plan["total_income_actual"][1] is None
    assert groc_row["actual_by_month"][1] is None
    assert groc_row["delta_by_month"][1] is None

    # PerformanceSummary aggregates YTD completed/active months (just Jan 2027 here)
    perf = plan["performance_summary"]
    assert perf["completed_months"] == 1
    assert perf["income_actual_cents"] == 450_000
    assert perf["income_plan_cents"] == 440_000
    assert perf["expenses_actual_cents"] == 265_000
    assert perf["expenses_plan_cents"] == 260_000
    assert perf["savings_actual_cents"] == 180_000
    assert perf["savings_plan_cents"] == 180_000

    conn = open_connection(db_path)
    try:
        assert_zbb_invariants(conn, "2027-01")
    finally:
        conn.close()
