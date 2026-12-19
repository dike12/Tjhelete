from __future__ import annotations

from datetime import date, timedelta
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app.core.cycle import cycle_bounds, cycle_key_for_date
from app.core.money import parse_cents
from app.core.text import jaro_winkler, merchant_similarity, normalize_merchant, token_jaccard
from app.db import open_connection
from tests.conftest import assert_ledger_invariants


@pytest.mark.parametrize(
    ("d", "expected"),
    [
        (date(2026, 11, 27), "2026-11"),
        (date(2026, 11, 28), "2026-12"),
        (date(2026, 12, 1), "2026-12"),
        (date(2026, 12, 27), "2026-12"),
        (date(2026, 12, 28), "2027-01"),
        (date(2027, 1, 27), "2027-01"),
        (date(2028, 2, 27), "2028-02"),
        (date(2028, 2, 28), "2028-03"),
        (date(2028, 2, 29), "2028-03"),
        (date(2028, 3, 27), "2028-03"),
    ],
)
def test_cycle_key_boundaries(d: date, expected: str) -> None:
    assert cycle_key_for_date(d) == expected


@pytest.mark.parametrize(
    ("cycle_key", "expected_bounds"),
    [
        ("2026-12", (date(2026, 11, 28), date(2026, 12, 27))),
        ("2027-01", (date(2026, 12, 28), date(2027, 1, 27))),
        ("2028-03", (date(2028, 2, 28), date(2028, 3, 27))),
        ("2026-01", (date(2025, 12, 28), date(2026, 1, 27))),
    ],
)
def test_cycle_bounds(cycle_key: str, expected_bounds: tuple[date, date]) -> None:
    assert cycle_bounds(cycle_key) == expected_bounds


def test_parse_cents_exact() -> None:
    assert parse_cents("32.50") == 3250
    assert parse_cents("$1,234.56") == 123456
    assert parse_cents("-850.00") == -85000
    assert parse_cents("($19.99)") == -1999
    assert parse_cents("0.10") == 10
    assert parse_cents("14.15") == 1415


def test_merchant_normalization_and_similarity() -> None:
    assert normalize_merchant("SQ *BISTRO 42 TORONTO ON") == "BISTRO 42"
    assert normalize_merchant("TIM HORTONS #112 TORONTO") == "TIM HORTONS"
    assert normalize_merchant("  tst*  The Poke Box   North York ON  ") == "THE POKE BOX"
    assert normalize_merchant("PAYPAL *SPOTIFY ON CA") == "SPOTIFY"
    assert normalize_merchant("AMZN MKTP CA*1234 CANADA") == "CA*1234"
    assert jaro_winkler("BISTRO 42", "BISTRO 42") == pytest.approx(1.0)
    assert token_jaccard("THE POKE BOX", "POKE BOX") > 0.6
    assert merchant_similarity("SQ *BISTRO 42 TORONTO ON", "Bistro 42") >= 0.95


def test_accounts_crud_and_duplicate_conflict(client: TestClient, db_path: Path) -> None:
    r1 = client.post(
        "/api/accounts",
        json={
            "name": "Amex Cobalt",
            "institution": "amex",
            "account_type": "credit",
            "card_last4": "4009",
            "currency": "CAD",
        },
    )
    assert r1.status_code == 201
    acc = r1.json()
    assert acc["name"] == "Amex Cobalt"
    assert acc["card_last4"] == "4009"
    assert acc["last_uploaded_at"] is None
    assert acc["recommended_export_start_date"] is None

    # Duplicate name -> 409
    r_dup = client.post(
        "/api/accounts",
        json={
            "name": "Amex Cobalt",
            "institution": "amex",
            "account_type": "credit",
        },
    )
    assert r_dup.status_code == 409

    # List accounts
    r_list = client.get("/api/accounts")
    assert r_list.status_code == 200
    assert len(r_list.json()) == 1

    with open_connection(db_path) as conn:
        assert_ledger_invariants(conn)


def test_manual_transactions_rollups_and_patch(client: TestClient, db_path: Path) -> None:
    acc_cheq = client.post(
        "/api/accounts",
        json={"name": "CIBC Chequing", "institution": "cibc", "account_type": "chequing"},
    ).json()
    acc_cash = client.post(
        "/api/accounts",
        json={"name": "Cash Wallet", "institution": "cash", "account_type": "cash"},
    ).json()

    # Expense on Nov 27 -> cycle 2026-11
    r_nov = client.post(
        "/api/transactions",
        json={
            "account_id": acc_cheq["id"],
            "amount_cents": -1500,
            "tx_type": "expense",
            "merchant_raw": "Bakery",
            "occurred_date": "2026-11-27",
            "category": "Food",
        },
    )
    assert r_nov.status_code == 201
    assert r_nov.json()["created"] is True
    assert r_nov.json()["transaction"]["cycle_key"] == "2026-11"

    # Expense on Nov 28 -> cycle 2026-12
    r_exp = client.post(
        "/api/transactions",
        json={
            "account_id": acc_cheq["id"],
            "amount_cents": -4000,
            "tx_type": "expense",
            "merchant_raw": "Bistro 42",
            "occurred_date": "2026-11-28",
            "category": "Dining",
        },
    )
    assert r_exp.status_code == 201
    tx_exp = r_exp.json()["transaction"]
    assert tx_exp["cycle_key"] == "2026-12"
    assert tx_exp["reconciliation_status"] == "unmatched_local"

    # Cash final expense -> manual_final
    r_cash = client.post(
        "/api/transactions",
        json={
            "account_id": acc_cash["id"],
            "amount_cents": -1200,
            "tx_type": "expense",
            "merchant_raw": "Taco Stand",
            "occurred_date": "2026-12-02",
            "is_cash_final": True,
        },
    )
    assert r_cash.status_code == 201
    assert r_cash.json()["transaction"]["reconciliation_status"] == "manual_final"

    # Refund + Income + Transfer in 2026-12
    client.post(
        "/api/transactions",
        json={
            "account_id": acc_cheq["id"],
            "amount_cents": 1000,
            "tx_type": "refund",
            "merchant_raw": "Bistro 42",
            "occurred_date": "2026-12-03",
        },
    )
    client.post(
        "/api/transactions",
        json={
            "account_id": acc_cheq["id"],
            "amount_cents": 320000,
            "tx_type": "income",
            "merchant_raw": "Payroll Acme",
            "occurred_date": "2026-12-01",
        },
    )
    client.post(
        "/api/transactions",
        json={
            "account_id": acc_cheq["id"],
            "amount_cents": -50000,
            "tx_type": "transfer",
            "merchant_raw": "Amex Payment",
            "occurred_date": "2026-12-04",
        },
    )

    # Stale unmatched_local entry (> 14 days old) in 2026-12 or earlier
    stale_date = date.today() - timedelta(days=20)
    stale_cycle = cycle_key_for_date(stale_date)
    r_stale = client.post(
        "/api/transactions",
        json={
            "account_id": acc_cheq["id"],
            "amount_cents": -900,
            "tx_type": "expense",
            "merchant_raw": "Old Hold",
            "occurred_date": stale_date.isoformat(),
        },
    )
    assert r_stale.status_code == 201
    stale_tx = r_stale.json()["transaction"]
    assert stale_tx["is_stale"] is True

    # Check 2026-12 ledger rollups
    ledger_12 = client.get("/api/transactions", params={"cycle": "2026-12"}).json()
    s12 = ledger_12["summary"]
    assert s12["cycle_key"] == "2026-12"
    assert s12["cycle_start_date"] == "2026-11-28"
    assert s12["cycle_end_date"] == "2026-12-27"
    # Net spend: -4000 (Bistro) -1200 (Cash) +1000 (Refund) = -4200
    # (If stale_date happened to land in 2026-12, account for it dynamically)
    expected_spend = -4200 + (-900 if stale_cycle == "2026-12" else 0)
    assert s12["net_spend_cents"] == expected_spend
    assert s12["earned_income_cents"] == 320000
    assert s12["transfers_net_cents"] == -50000
    assert len(s12["account_coverage"]) == 2

    # Check stale count in stale_cycle
    ledger_stale = client.get("/api/transactions", params={"cycle": stale_cycle}).json()
    assert ledger_stale["summary"]["stale_unmatched_count"] >= 1

    # Void the stale tx -> excluded from rollups and stale count
    r_void = client.patch(
        f"/api/transactions/{stale_tx['id']}",
        json={"reconciliation_status": "voided"},
    )
    assert r_void.status_code == 200
    assert r_void.json()["reconciliation_status"] == "voided"
    assert r_void.json()["is_stale"] is False

    ledger_12_after = client.get("/api/transactions", params={"cycle": "2026-12"}).json()
    assert ledger_12_after["summary"]["net_spend_cents"] == -4200

    # Lock cycle_key via PATCH
    r_lock = client.patch(
        f"/api/transactions/{tx_exp['id']}",
        json={"cycle_key": "2026-11", "category": "Restaurants", "notes": "Moved back"},
    )
    assert r_lock.status_code == 200
    patched = r_lock.json()
    assert patched["cycle_key"] == "2026-11"
    assert patched["cycle_key_locked"] is True
    assert patched["category"] == "Restaurants"
    assert patched["notes"] == "Moved back"

    # Get single transaction
    r_get = client.get(f"/api/transactions/{tx_exp['id']}")
    assert r_get.status_code == 200
    assert r_get.json()["id"] == tx_exp["id"]

    # Search filter
    r_search = client.get(
        "/api/transactions",
        params={"cycle": "2026-12", "search": "taco"},
    )
    assert r_search.status_code == 200
    assert len(r_search.json()["transactions"]) == 1
    assert r_search.json()["transactions"][0]["merchant_raw"] == "Taco Stand"

    with open_connection(db_path) as conn:
        assert_ledger_invariants(conn)


def test_cycle_lock_and_unlock_restores_natural_cycle(
    client: TestClient,
    db_path: Path,
) -> None:
    acc = client.post(
        "/api/accounts",
        json={"name": "Scotia Main", "institution": "scotia", "account_type": "chequing"},
    ).json()

    tx = client.post(
        "/api/transactions",
        json={
            "account_id": acc["id"],
            "amount_cents": -180000,
            "tx_type": "expense",
            "merchant_raw": "Rent Payment",
            "occurred_date": "2026-12-01",
        },
    ).json()["transaction"]
    assert tx["cycle_key"] == "2026-12"
    assert tx["cycle_key_locked"] is False

    # Lock to 2027-01
    r_lock = client.patch(f"/api/transactions/{tx['id']}", json={"cycle_key": "2027-01"})
    assert r_lock.status_code == 200
    assert r_lock.json()["cycle_key"] == "2027-01"
    assert r_lock.json()["cycle_key_locked"] is True

    # Conflicting cycle_key + cycle_key_locked=False rejected 422
    r_bad = client.patch(
        f"/api/transactions/{tx['id']}",
        json={"cycle_key": "2027-01", "cycle_key_locked": False},
    )
    assert r_bad.status_code == 422

    # Unlock restores natural 28th-27th cycle (2026-12) and clears lock
    r_unlock = client.patch(
        f"/api/transactions/{tx['id']}",
        json={"cycle_key_locked": False},
    )
    assert r_unlock.status_code == 200
    assert r_unlock.json()["cycle_key"] == "2026-12"
    assert r_unlock.json()["cycle_key_locked"] is False

    with open_connection(db_path) as conn:
        assert_ledger_invariants(conn)
