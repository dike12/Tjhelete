from __future__ import annotations

import json
import sqlite3
from datetime import date
from pathlib import Path

from fastapi.testclient import TestClient

from app.config import Settings
from app.db import open_connection
from app.main import create_app
from app.receipts.extractor import ExtractedReceiptData
from app.schemas import LineItemInput
from tests.conftest import assert_ledger_invariants

FIXTURES = Path(__file__).parent / "fixtures"


class SequenceReceiptExtractor:
    def __init__(self, items: list[ExtractedReceiptData]) -> None:
        self._items = list(items)
        self._idx = 0

    def extract(self, image_bytes: bytes, mime_type: str) -> ExtractedReceiptData:
        item = self._items[self._idx]
        self._idx += 1
        return item


def _snapshot_db(conn: sqlite3.Connection) -> dict[str, list[dict[str, object]]]:
    tx_rows = [
        {k: r[k] for k in r.keys() if k != "updated_at"}
        for r in conn.execute("SELECT * FROM transactions ORDER BY id ASC").fetchall()
    ]
    receipt_rows = [
        dict(r)
        for r in conn.execute("SELECT * FROM receipts ORDER BY id ASC").fetchall()
    ]
    item_rows = [
        dict(r)
        for r in conn.execute("SELECT * FROM transaction_line_items ORDER BY id ASC").fetchall()
    ]
    queue_rows = [
        dict(r)
        for r in conn.execute("SELECT * FROM reconciliation_queue ORDER BY id ASC").fetchall()
    ]
    return {
        "transactions": tx_rows,
        "receipts": receipt_rows,
        "transaction_line_items": item_rows,
        "reconciliation_queue": queue_rows,
    }


def _extract_and_confirm(
    client: TestClient,
    *,
    filename: str,
    img_bytes: bytes,
    category: str | None = None,
    account_id_override: int | None = None,
    use_resolved_account: bool = True,
) -> dict[str, object]:
    r_ext = client.post(
        "/api/receipts/extract",
        files={"file": (filename, img_bytes, "image/jpeg")},
    )
    assert r_ext.status_code == 200
    ext = r_ext.json()
    assert ext["math_valid"] is True

    account_id = (
        ext["resolved_account_id"] if use_resolved_account else account_id_override
    )
    r_conf = client.post(
        "/api/receipts/confirm",
        json={
            "image_sha256": ext["image_sha256"],
            "image_path": ext["image_path"],
            "account_id": account_id,
            "merchant_name": ext["merchant_name"],
            "receipt_date": ext["receipt_date"],
            "card_last4": ext["card_last4"],
            "currency": ext["currency"],
            "subtotal_cents": ext["subtotal_cents"],
            "discount_cents": ext["discount_cents"],
            "tax_cents": ext["tax_cents"],
            "tip_cents": ext["tip_cents"],
            "total_cents": ext["total_cents"],
            "category": category,
            "line_items": ext["line_items"],
            "raw_ocr_json": ext["raw_ocr_json"],
        },
    )
    assert r_conf.status_code == 201
    return r_conf.json()


def test_full_multi_account_lifecycle_and_exact_week2_rollback_snapshot(
    settings: Settings,
    db_path: Path,
) -> None:
    extractor = SequenceReceiptExtractor(
        [
            # Receipt 1: Rockstar Hibachi Nov 27 ($32.50, Amex 1001) -> cycle 2026-11
            ExtractedReceiptData(
                merchant_name="Rockstar Hibachi",
                receipt_date=date(2026, 11, 27),
                card_last4="1001",
                currency="CAD",
                subtotal_cents=2876,
                discount_cents=0,
                tax_cents=374,
                tip_cents=0,
                total_cents=3250,
                line_items=[
                    LineItemInput(name="Hibachi", quantity=1, unit_price_cents=2876, total_cents=2876, item_type="item"),
                    LineItemInput(name="HST", quantity=1, unit_price_cents=374, total_cents=374, item_type="tax"),
                ],
                raw_ocr_json=json.dumps({"r": 1}),
            ),
            # Receipt 2: Bistro 42 Dec 5 ($40.00 subtotal+tax, $0 tip, Amex 1001) -> tip variance on $46.00
            ExtractedReceiptData(
                merchant_name="Bistro 42",
                receipt_date=date(2026, 12, 5),
                card_last4="1001",
                currency="CAD",
                subtotal_cents=3540,
                discount_cents=0,
                tax_cents=460,
                tip_cents=0,
                total_cents=4000,
                line_items=[
                    LineItemInput(name="Dinner", quantity=1, unit_price_cents=3540, total_cents=3540, item_type="item"),
                    LineItemInput(name="HST", quantity=1, unit_price_cents=460, total_cents=460, item_type="tax"),
                ],
                raw_ocr_json=json.dumps({"r": 2}),
            ),
            # Receipt 3: Corner Store Dec 1 ($25.00, unassigned account_id=None)
            ExtractedReceiptData(
                merchant_name="Corner Store",
                receipt_date=date(2026, 12, 1),
                card_last4=None,
                currency="CAD",
                subtotal_cents=2500,
                discount_cents=0,
                tax_cents=0,
                tip_cents=0,
                total_cents=2500,
                line_items=[
                    LineItemInput(name="Snacks", quantity=1, unit_price_cents=2500, total_cents=2500, item_type="item"),
                ],
                raw_ocr_json=json.dumps({"r": 3}),
            ),
            # Receipt 4 (pre-Week 2): Dec 6 Presto Fare ($2.90, $0 tip) -> triggers tip_variance with Dec 6 $3.30 #2
            ExtractedReceiptData(
                merchant_name="Presto Fare",
                receipt_date=date(2026, 12, 6),
                card_last4="1001",
                currency="CAD",
                subtotal_cents=290,
                discount_cents=0,
                tax_cents=0,
                tip_cents=0,
                total_cents=290,
                line_items=[
                    LineItemInput(name="Transit Base", quantity=1, unit_price_cents=290, total_cents=290, item_type="item"),
                ],
                raw_ocr_json=json.dumps({"r": 4}),
            ),
            # Receipt 5 (pre-Week 2): Dec 11 GitHub Inc USD $10.00 -> triggers fx_variance queue with CAD $14.15
            ExtractedReceiptData(
                merchant_name="GitHub Inc",
                receipt_date=date(2026, 12, 11),
                card_last4="1001",
                currency="USD",
                subtotal_cents=1000,
                discount_cents=0,
                tax_cents=0,
                tip_cents=0,
                total_cents=1000,
                line_items=[
                    LineItemInput(name="Copilot", quantity=1, unit_price_cents=1000, total_cents=1000, item_type="item"),
                ],
                raw_ocr_json=json.dumps({"r": 5}),
            ),
        ]
    )

    app = create_app(settings=settings, receipt_extractor=extractor)

    with TestClient(app) as client:
        # Create 4 accounts
        cibc_cheq = client.post(
            "/api/accounts",
            json={"name": "CIBC Chequing", "institution": "cibc", "account_type": "chequing"},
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
        amex = client.post(
            "/api/accounts",
            json={
                "name": "Amex Cobalt",
                "institution": "amex",
                "account_type": "credit",
                "card_last4": "1001",
            },
        ).json()
        cash = client.post(
            "/api/accounts",
            json={"name": "Cash Wallet", "institution": "cash", "account_type": "cash"},
        ).json()

        # Manual cash expense on Dec 2 ($12.00)
        r_cash = client.post(
            "/api/transactions",
            json={
                "account_id": cash["id"],
                "amount_cents": -1200,
                "tx_type": "expense",
                "merchant_raw": "Farmers Market",
                "occurred_date": "2026-12-02",
                "category": "Groceries",
                "is_cash_final": True,
            },
        )
        assert r_cash.status_code == 201

        # Capture Week 1 receipts
        tx_hibachi = _extract_and_confirm(
            client, filename="r1.jpg", img_bytes=b"IMG-HIBACHI", category="Dining"
        )
        tx_bistro = _extract_and_confirm(
            client, filename="r2.jpg", img_bytes=b"IMG-BISTRO", category="Dining"
        )
        tx_corner = _extract_and_confirm(
            client, filename="r3.jpg", img_bytes=b"IMG-CORNER", category="Convenience"
        )
        assert tx_hibachi["cycle_key"] == "2026-11"
        assert tx_bistro["cycle_key"] == "2026-12"
        assert tx_corner["account_id"] is None

        # Upload Week 1 statements
        r_amex_w1 = client.post(
            f"/api/accounts/{amex['id']}/statements",
            files={"file": ("amex_cobalt_week1.csv", (FIXTURES / "amex_cobalt_week1.csv").read_bytes(), "text/csv")},
        )
        assert r_amex_w1.status_code == 201
        s_amex_w1 = r_amex_w1.json()
        assert s_amex_w1["rows_total"] == 5
        assert s_amex_w1["rows_merged"] == 1   # Hibachi auto-merged
        assert s_amex_w1["rows_queued"] == 1   # Bistro tip_variance
        assert s_amex_w1["rows_inserted"] == 3  # Payment +850, Presto 3.30, Poke Box 24.50

        # Resolve Bistro tip_variance merge -> amount becomes -4600 with +600 tip item
        q_w1 = client.get("/api/reconciliation/queue").json()
        assert len(q_w1) == 1
        assert q_w1[0]["variance_type"] == "tip_variance"
        r_bistro_merge = client.post(
            f"/api/reconciliation/queue/{q_w1[0]['id']}/merge",
            json={"target_transaction_id": tx_bistro["id"]},
        )
        assert r_bistro_merge.status_code == 200
        assert r_bistro_merge.json()["amount_variance_cents"] == 600

        # Upload CIBC Chequing Week 1 -> merges Corner Store, pairs $850 transfer with Amex!
        r_cheq_w1 = client.post(
            f"/api/accounts/{cibc_cheq['id']}/statements",
            files={"file": ("cibc_chequing_week1.csv", (FIXTURES / "cibc_chequing_week1.csv").read_bytes(), "text/csv")},
        )
        assert r_cheq_w1.status_code == 201
        s_cheq_w1 = r_cheq_w1.json()
        assert s_cheq_w1["rows_merged"] == 1       # Corner Store merged
        assert s_cheq_w1["rows_inserted"] == 3     # Payroll +3200, Bill Payment -850, Tim Hortons -4.75
        assert s_cheq_w1["transfers_paired"] == 1  # Paired with Amex +850

        # Upload CIBC Credit Week 1
        r_cc_w1 = client.post(
            f"/api/accounts/{cibc_cc['id']}/statements",
            files={"file": ("cibc_credit_week1.csv", (FIXTURES / "cibc_credit_week1.csv").read_bytes(), "text/csv")},
        )
        assert r_cc_w1.status_code == 201
        assert r_cc_w1.json()["rows_inserted"] == 2  # Metro 64.20, Poke Box 24.50

        # Assert exact 2026-11 rollups (only Rockstar Hibachi Nov 27 -$32.50)
        l_nov = client.get("/api/transactions", params={"cycle": "2026-11"}).json()
        assert l_nov["summary"]["net_spend_cents"] == -3250
        assert l_nov["summary"]["earned_income_cents"] == 0
        assert l_nov["summary"]["transfers_net_cents"] == 0

        # Assert exact 2026-12 rollups:
        # Expenses: Cash -1200, Bistro -4600, Corner -2500, Presto -330, Amex Poke -2450,
        #           Tim Hortons -475, Metro -6420, CIBC Poke -2450
        # Total = -(1200 + 4600 + 2500 + 330 + 2450 + 475 + 6420 + 2450) = -20425
        # Income: Payroll +320000
        # Transfers: Amex +85000 + CIBC -85000 = 0
        l_dec = client.get("/api/transactions", params={"cycle": "2026-12"}).json()
        assert l_dec["summary"]["net_spend_cents"] == -20425
        assert l_dec["summary"]["earned_income_cents"] == 320000
        assert l_dec["summary"]["transfers_net_cents"] == 0
        assert l_dec["summary"]["pending_queue_count"] == 0

        coverage = {c["name"]: c["statement_max_date"] for c in l_dec["summary"]["account_coverage"]}
        assert coverage == {
            "CIBC Chequing": "2026-12-05",
            "CIBC Dividend": "2026-12-03",
            "Amex Cobalt": "2026-12-07",
            "Cash Wallet": None,
        }

        # --- PREPARE PRE-WEEK-2 STATE FOR LOSSLESS ROLLBACK SNAPSHOT TEST ---
        # Add Dec 6 Presto ($2.90) receipt, Dec 9 Presto ($3.30) manual tx, Dec 11 GitHub USD receipt
        tx_presto_tip = _extract_and_confirm(
            client, filename="r4.jpg", img_bytes=b"IMG-PRESTO-TIP", category="Transit"
        )
        tx_github_fx = _extract_and_confirm(
            client, filename="r5.jpg", img_bytes=b"IMG-GITHUB-FX", category="Software"
        )
        r_presto_exact = client.post(
            "/api/transactions",
            json={
                "account_id": amex["id"],
                "amount_cents": -330,
                "tx_type": "expense",
                "merchant_raw": "Presto Fare",
                "occurred_date": "2026-12-09",
                "category": "Transit",
            },
        )
        assert r_presto_exact.status_code == 201

        with open_connection(db_path) as conn:
            assert_ledger_invariants(conn)
            pre_week2_snapshot = _snapshot_db(conn)

        # Upload Week 2 overlapping Amex CSV:
        # 8 rows:
        # - Dec 5 Bistro 46.00 -> skipped
        # - Dec 6 Presto #1 3.30 -> skipped
        # - Dec 6 Presto #2 3.30 -> queued tip_variance against tx_presto_tip ($2.90)
        # - Dec 7 Poke Box 24.50 -> skipped
        # - Dec 9 Presto #1 3.30 -> auto-merged with r_presto_exact
        # - Dec 9 Presto #2 3.30 -> queued tip_variance against still-unmatched Dec 6 tx_presto_tip (3 days apart)
        # - Dec 10 Hibachi -10.00 -> inserted + auto-linked refund to Nov 27 Hibachi!
        # - Dec 11 GitHub 14.15 -> queued fx_variance against tx_github_fx
        r_amex_w2 = client.post(
            f"/api/accounts/{amex['id']}/statements",
            files={
                "file": (
                    "amex_cobalt_week2_overlap.csv",
                    (FIXTURES / "amex_cobalt_week2_overlap.csv").read_bytes(),
                    "text/csv",
                )
            },
        )
        assert r_amex_w2.status_code == 201
        s_amex_w2 = r_amex_w2.json()
        assert s_amex_w2["rows_total"] == 8
        assert s_amex_w2["rows_skipped"] == 3
        assert s_amex_w2["rows_merged"] == 1
        assert s_amex_w2["rows_queued"] == 3
        assert s_amex_w2["rows_inserted"] == 1
        assert s_amex_w2["refunds_linked"] == 1

        # Approve the Dec 6 Presto tip_variance queue merge (adds balancing tip line item
        # and triggers queue invalidation hook on Dec 9 Presto #2!)
        q_w2 = client.get("/api/reconciliation/queue").json()
        assert len(q_w2) == 3
        q_tip_dec6 = next(
            q
            for q in q_w2
            if q["candidate_tx_id"] == tx_presto_tip["id"] and q["posted_date"] == "2026-12-06"
        )
        q_tip_dec9 = next(
            q
            for q in q_w2
            if q["candidate_tx_id"] == tx_presto_tip["id"] and q["posted_date"] == "2026-12-09"
        )
        q_fx = next(q for q in q_w2 if q["candidate_tx_id"] == tx_github_fx["id"])
        assert q_tip_dec6["variance_type"] == "tip_variance"
        assert q_fx["variance_type"] == "fx_variance"

        r_tip_merge = client.post(
            f"/api/reconciliation/queue/{q_tip_dec6['id']}/merge",
            json={"target_transaction_id": tx_presto_tip["id"]},
        )
        assert r_tip_merge.status_code == 200
        assert r_tip_merge.json()["amount_variance_cents"] == 40

        # Verify queue invalidation cleared candidate_tx_id on Dec 9 Presto #2, then insert it separately
        q_after_merge = client.get("/api/reconciliation/queue").json()
        dec9_item = next(q for q in q_after_merge if q["id"] == q_tip_dec9["id"])
        assert dec9_item["candidate_tx_id"] is None
        r_dec9_insert = client.post(f"/api/reconciliation/queue/{q_tip_dec9['id']}/insert")
        assert r_dec9_insert.status_code == 201

        with open_connection(db_path) as conn:
            assert_ledger_invariants(conn)

        # ROLLBACK Week 2 -> must restore EXACT row-for-row pre-Week-2 snapshot!
        r_rollback = client.delete(f"/api/statements/{s_amex_w2['upload_id']}")
        assert r_rollback.status_code == 204

        with open_connection(db_path) as conn:
            assert_ledger_invariants(conn)
            post_rollback_snapshot = _snapshot_db(conn)

        assert post_rollback_snapshot == pre_week2_snapshot
