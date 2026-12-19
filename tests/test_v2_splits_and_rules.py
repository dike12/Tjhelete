from __future__ import annotations

import json
from datetime import date
from pathlib import Path

from fastapi.testclient import TestClient

from app.config import Settings
from app.db import open_connection
from app.main import create_app
from app.receipts.extractor import ExtractedReceiptData
from app.schemas import LineItemInput
from tests.conftest import assert_zbb_invariants


class SingleReceiptExtractor:
    def __init__(self, data: ExtractedReceiptData) -> None:
        self._data = data

    def extract(self, image_bytes: bytes, mime_type: str) -> ExtractedReceiptData:
        return self._data


def _setup_categories(client: TestClient) -> dict[str, int]:
    grp = client.post(
        "/api/category-groups",
        json={"name": "Living", "plan_section": "expenses", "sort_order": 1},
    ).json()
    groceries = client.post(
        "/api/categories",
        json={"group_id": grp["id"], "name": "Groceries", "sort_order": 1},
    ).json()
    household = client.post(
        "/api/categories",
        json={"group_id": grp["id"], "name": "Household", "sort_order": 2},
    ).json()
    transit = client.post(
        "/api/categories",
        json={"group_id": grp["id"], "name": "Transit", "sort_order": 3},
    ).json()
    dining = client.post(
        "/api/categories",
        json={"group_id": grp["id"], "name": "Dining Out", "sort_order": 4},
    ).json()
    return {
        "groceries": groceries["id"],
        "household": household["id"],
        "transit": transit["id"],
        "dining": dining["id"],
    }


def test_multi_category_splits_validation_envelope_activity_and_clear(
    client: TestClient,
    db_path: Path,
) -> None:
    cheq = client.post(
        "/api/accounts",
        json={"name": "CIBC Chequing", "institution": "cibc", "account_type": "chequing"},
    ).json()
    cats = _setup_categories(client)

    client.post(
        f"/api/accounts/{cheq['id']}/opening-balance",
        json={"amount_cents": 100000, "cutover_date": "2026-11-27"},
    )
    client.put(f"/api/budget/2026-12/assignments/{cats['groceries']}", json={"assigned_cents": 50000})
    client.put(f"/api/budget/2026-12/assignments/{cats['household']}", json={"assigned_cents": 20000})

    tx = client.post(
        "/api/transactions",
        json={
            "account_id": cheq["id"],
            "amount_cents": -10000,
            "tx_type": "expense",
            "merchant_raw": "Walmart Supercentre",
            "occurred_date": "2026-12-03",
            "category_id": cats["groceries"],
        },
    ).json()["transaction"]

    # Split sum mismatch -> 422
    r_bad_sum = client.put(
        f"/api/transactions/{tx['id']}/splits",
        json={
            "splits": [
                {"category_id": cats["groceries"], "amount_cents": -6000},
                {"category_id": cats["household"], "amount_cents": -3000},
            ]
        },
    )
    assert r_bad_sum.status_code == 422

    # Sign mismatch -> 422
    r_bad_sign = client.put(
        f"/api/transactions/{tx['id']}/splits",
        json={
            "splits": [
                {"category_id": cats["groceries"], "amount_cents": -12000},
                {"category_id": cats["household"], "amount_cents": 2000},
            ]
        },
    )
    assert r_bad_sign.status_code == 422

    # Valid split: -$75 Groceries, -$25 Household -> clears category_id and updates both envelopes
    r_ok = client.put(
        f"/api/transactions/{tx['id']}/splits",
        json={
            "splits": [
                {"category_id": cats["groceries"], "amount_cents": -7500, "notes": "Food"},
                {"category_id": cats["household"], "amount_cents": -2500, "notes": "Paper towels"},
            ]
        },
    )
    assert r_ok.status_code == 200
    body = r_ok.json()
    assert body["category_id"] is None
    assert len(body["splits"]) == 2

    budget = client.get("/api/budget/2026-12").json()
    envs = {e["category_id"]: e for e in budget["envelopes"]}
    assert envs[cats["groceries"]]["activity_cents"] == -7500
    assert envs[cats["household"]]["activity_cents"] == -2500
    assert budget["uncategorized_count"] == 0

    with open_connection(db_path) as conn:
        assert_zbb_invariants(conn, "2026-12")

    # Delete splits -> transaction becomes uncategorized cleanly
    r_del = client.delete(f"/api/transactions/{tx['id']}/splits")
    assert r_del.status_code == 200
    assert r_del.json()["splits"] == []

    with open_connection(db_path) as conn:
        assert_zbb_invariants(conn, "2026-12")


def test_receipt_proportional_split_largest_remainder_exact_to_the_penny(
    settings: Settings,
    db_path: Path,
) -> None:
    # Uber Eats receipt:
    # Groceries items ($40.00), Household item ($10.00), Delivery/Service Fee ($4.99),
    # Discount (-$3.00), HST ($6.50), Tip ($5.00) -> Total = $63.49 (6349 cents)
    receipt_data = ExtractedReceiptData(
        merchant_name="Uber Eats - Metro",
        receipt_date=date(2026, 12, 6),
        card_last4="1004",
        currency="CAD",
        subtotal_cents=5499,  # 4000 + 1000 + 499
        discount_cents=300,
        tax_cents=650,
        tip_cents=500,
        total_cents=6349,
        line_items=[
            LineItemInput(name="Produce & Meat", quantity=1, unit_price_cents=4000, total_cents=4000, item_type="item"),
            LineItemInput(name="Laundry Detergent", quantity=1, unit_price_cents=1000, total_cents=1000, item_type="item"),
            LineItemInput(name="Delivery & Service Fee", quantity=1, unit_price_cents=499, total_cents=499, item_type="item"),
            LineItemInput(name="Uber One Promo", quantity=1, unit_price_cents=-300, total_cents=-300, item_type="discount"),
            LineItemInput(name="HST", quantity=1, unit_price_cents=650, total_cents=650, item_type="tax"),
            LineItemInput(name="Courier Tip", quantity=1, unit_price_cents=500, total_cents=500, item_type="tip"),
        ],
        raw_ocr_json=json.dumps({"uber": True}),
    )
    app = create_app(settings=settings, receipt_extractor=SingleReceiptExtractor(receipt_data))

    with TestClient(app) as client:
        amex = client.post(
            "/api/accounts",
            json={
                "name": "Amex Cobalt",
                "institution": "amex",
                "account_type": "credit",
                "card_last4": "1004",
            },
        ).json()
        cheq = client.post(
            "/api/accounts",
            json={"name": "CIBC Chequing", "institution": "cibc", "account_type": "chequing"},
        ).json()
        cats = _setup_categories(client)

        client.post(
            f"/api/accounts/{cheq['id']}/opening-balance",
            json={"amount_cents": 100000, "cutover_date": "2026-11-27"},
        )
        client.put(f"/api/budget/2026-12/assignments/{cats['groceries']}", json={"assigned_cents": 6000})
        client.put(f"/api/budget/2026-12/assignments/{cats['household']}", json={"assigned_cents": 2000})

        ext = client.post(
            "/api/receipts/extract",
            files={"file": ("uber.pdf", b"%PDF-1.4\nFAKE", "application/pdf")},
        ).json()
        tx = client.post(
            "/api/receipts/confirm",
            json={
                "image_sha256": ext["image_sha256"],
                "image_path": ext["image_path"],
                "account_id": amex["id"],
                "merchant_name": ext["merchant_name"],
                "receipt_date": ext["receipt_date"],
                "card_last4": ext["card_last4"],
                "currency": ext["currency"],
                "subtotal_cents": ext["subtotal_cents"],
                "discount_cents": ext["discount_cents"],
                "tax_cents": ext["tax_cents"],
                "tip_cents": ext["tip_cents"],
                "total_cents": ext["total_cents"],
                "line_items": ext["line_items"],
                "raw_ocr_json": ext["raw_ocr_json"],
            },
        ).json()

        items_by_name = {li["name"]: li["id"] for li in tx["line_items"]}

        # Map Groceries ($40.00 = 80%) and Household ($10.00 = 20%);
        # Delivery/Service Fee + Discount + HST + Tip distribute proportionally!
        r_split = client.post(
            f"/api/transactions/{tx['id']}/splits/from-receipt",
            json={
                "item_category_map": {
                    str(items_by_name["Produce & Meat"]): cats["groceries"],
                    str(items_by_name["Laundry Detergent"]): cats["household"],
                }
            },
        )
        assert r_split.status_code == 200
        split_tx = r_split.json()
        assert split_tx["category_id"] is None
        by_cat = {s["category_id"]: s["amount_cents"] for s in split_tx["splits"]}
        # 6349 * 80% = 5079.2 -> -5079; 6349 * 20% = 1269.8 -> -1270; sum = -6349 exact!
        assert by_cat[cats["groceries"]] == -5079
        assert by_cat[cats["household"]] == -1270
        assert sum(by_cat.values()) == -6349

        with open_connection(db_path) as conn:
            assert_zbb_invariants(conn, "2026-12")


def test_deterministic_payee_rules_auto_categorize_without_overwriting_merged_local(
    client: TestClient,
    db_path: Path,
) -> None:
    amex = client.post(
        "/api/accounts",
        json={"name": "Amex Cobalt", "institution": "amex", "account_type": "credit"},
    ).json()
    cats = _setup_categories(client)

    # Create payee rules
    r1 = client.post(
        "/api/payee-rules",
        json={"match_type": "prefix", "pattern": "PRESTO", "category_id": cats["transit"], "priority": 10},
    )
    assert r1.status_code == 201
    r2 = client.post(
        "/api/payee-rules",
        json={"match_type": "contains", "pattern": "EATS", "category_id": cats["groceries"], "priority": 20},
    )
    assert r2.status_code == 201

    assert len(client.get("/api/payee-rules").json()) == 2

    # Pre-existing local receipt/manual entry for Uber Eats explicitly categorized as Dining Out
    local_tx = client.post(
        "/api/transactions",
        json={
            "account_id": amex["id"],
            "amount_cents": -3500,
            "tx_type": "expense",
            "merchant_raw": "Uber Eats",
            "occurred_date": "2026-12-05",
            "category_id": cats["dining"],
        },
    ).json()["transaction"]

    # Statement has:
    # - Dec 5 UBER *EATS ($35.00) -> auto-merges into local_tx (must KEEP Dining Out!)
    # - Dec 6 PRESTO FARE ($3.30) -> net-new, auto-categorized to Transit!
    # - Dec 7 UBER *EATS ($52.70) -> net-new, auto-categorized to Groceries!
    csv_data = (
        "Date,Description,Amount\n"
        "2026-12-05,UBER *EATS TORONTO ON,35.00\n"
        "2026-12-06,PRESTO FARE TORONTO ON,3.30\n"
        "2026-12-07,UBER *EATS TORONTO ON,52.70\n"
    ).encode("utf-8")
    r_up = client.post(
        f"/api/accounts/{amex['id']}/statements",
        files={"file": ("amex_rules.csv", csv_data, "text/csv")},
    )
    assert r_up.status_code == 201
    assert r_up.json()["rows_merged"] == 1
    assert r_up.json()["rows_inserted"] == 2

    # Merged local row preserved its manual Dining Out category
    merged = client.get(f"/api/transactions/{local_tx['id']}").json()
    assert merged["reconciliation_status"] == "reconciled"
    assert merged["category_id"] == cats["dining"]

    # Net-new rows auto-categorized deterministically
    txs = client.get("/api/transactions", params={"cycle": "2026-12"}).json()["transactions"]
    presto = next(t for t in txs if "PRESTO" in t["merchant_raw"])
    uber_new = next(t for t in txs if t["amount_cents"] == -5270)
    assert presto["category_id"] == cats["transit"]
    assert presto["category"] == "Transit"
    assert uber_new["category_id"] == cats["groceries"]
    assert uber_new["category"] == "Groceries"

    # Delete a payee rule
    r_del = client.delete(f"/api/payee-rules/{r1.json()['id']}")
    assert r_del.status_code == 204
    assert len(client.get("/api/payee-rules").json()) == 1

    with open_connection(db_path) as conn:
        assert_zbb_invariants(conn, "2026-12")
