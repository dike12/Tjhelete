from __future__ import annotations

import base64
import io
import json
import logging
from datetime import date
from pathlib import Path

import httpx
import pytest
from fastapi.testclient import TestClient
from PIL import Image

from app.config import Settings
from app.db import open_connection
from app.main import create_app
from app.receipts.extractor import (
    CloudflareClairicExtractor,
    ExtractedReceiptData,
    OpenRouterClairicExtractor,
    build_default_extractor,
    parse_clairic_response,
    try_parse_uber_eats_pdf_text,
)
from app.schemas import LineItemInput
from tests.conftest import assert_ledger_invariants


class FakeReceiptExtractor:
    def __init__(self, responses: list[ExtractedReceiptData]) -> None:
        self._responses = list(responses)
        self.calls = 0
        self.received_mime_types: list[str] = []

    def extract(self, image_bytes: bytes, mime_type: str) -> ExtractedReceiptData:
        self.received_mime_types.append(mime_type)
        idx = min(self.calls, len(self._responses) - 1)
        self.calls += 1
        return self._responses[idx]


def test_extract_is_side_effect_free_resolves_card_and_serves_image(
    settings: Settings,
    db_path: Path,
) -> None:
    fake = FakeReceiptExtractor(
        [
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
                    LineItemInput(name="Pasta", quantity=1, unit_price_cents=3540, total_cents=3540, item_type="item"),
                    LineItemInput(name="HST", quantity=1, unit_price_cents=460, total_cents=460, item_type="tax"),
                ],
                raw_ocr_json=json.dumps({"merchant": "Bistro 42"}),
            )
        ]
    )
    app = create_app(settings=settings, receipt_extractor=fake)

    with TestClient(app) as client:
        amex = client.post(
            "/api/accounts",
            json={
                "name": "Amex Cobalt",
                "institution": "amex",
                "account_type": "credit",
                "card_last4": "1001",
            },
        ).json()

        img_bytes = b"\xff\xd8\xff\xe0FAKE-JPEG-BISTRO-42"
        r_ext = client.post(
            "/api/receipts/extract",
            files={"file": ("bistro.jpg", img_bytes, "image/jpeg")},
        )
        assert r_ext.status_code == 200
        ext = r_ext.json()
        assert ext["math_valid"] is True
        assert ext["math_delta_cents"] == 0
        assert ext["resolved_account_id"] == amex["id"]
        assert ext["card_last4"] == "1001"
        assert len(ext["image_sha256"]) == 64

        # Zero DB writes during /extract!
        with open_connection(db_path) as conn:
            assert conn.execute("SELECT COUNT(*) FROM receipts").fetchone()[0] == 0
            assert conn.execute("SELECT COUNT(*) FROM transactions").fetchone()[0] == 0
            assert conn.execute("SELECT COUNT(*) FROM transaction_line_items").fetchone()[0] == 0

        # Confirm receipt -> creates unmatched_local tx, receipt, and line items
        r_conf = client.post(
            "/api/receipts/confirm",
            json={
                "image_sha256": ext["image_sha256"],
                "image_path": ext["image_path"],
                "account_id": ext["resolved_account_id"],
                "merchant_name": ext["merchant_name"],
                "receipt_date": ext["receipt_date"],
                "card_last4": ext["card_last4"],
                "currency": ext["currency"],
                "subtotal_cents": ext["subtotal_cents"],
                "discount_cents": ext["discount_cents"],
                "tax_cents": ext["tax_cents"],
                "tip_cents": ext["tip_cents"],
                "total_cents": ext["total_cents"],
                "category": "Dining",
                "line_items": ext["line_items"],
                "raw_ocr_json": ext["raw_ocr_json"],
            },
        )
        assert r_conf.status_code == 201
        tx = r_conf.json()
        assert tx["reconciliation_status"] == "unmatched_local"
        assert tx["amount_cents"] == -4000
        assert tx["receipt"]["id"] is not None
        assert len(tx["line_items"]) == 2

        # Duplicate image_sha256 on /extract -> 409 Conflict
        r_dup = client.post(
            "/api/receipts/extract",
            files={"file": ("bistro_again.jpg", img_bytes, "image/jpeg")},
        )
        assert r_dup.status_code == 409

        # GET /api/receipts/{id}/image returns original bytes
        r_img = client.get(f"/api/receipts/{tx['receipt']['id']}/image")
        assert r_img.status_code == 200
        assert r_img.content == img_bytes

        with open_connection(db_path) as conn:
            assert_ledger_invariants(conn)


def test_broken_ocr_math_flagged_in_extract_and_rejected_422_at_confirm(
    settings: Settings,
    db_path: Path,
) -> None:
    fake = FakeReceiptExtractor(
        [
            ExtractedReceiptData(
                merchant_name="Broken Math Cafe",
                receipt_date=date(2026, 12, 6),
                card_last4=None,
                currency="CAD",
                subtotal_cents=1000,
                discount_cents=0,
                tax_cents=130,
                tip_cents=0,
                total_cents=1200,  # Off by 70 cents!
                line_items=[
                    LineItemInput(name="Coffee", quantity=1, unit_price_cents=1000, total_cents=1000, item_type="item"),
                    LineItemInput(name="HST", quantity=1, unit_price_cents=130, total_cents=130, item_type="tax"),
                ],
                raw_ocr_json="{}",
            )
        ]
    )
    app = create_app(settings=settings, receipt_extractor=fake)

    with TestClient(app) as client:
        r_ext = client.post(
            "/api/receipts/extract",
            files={"file": ("bad.png", b"\x89PNG-BAD-MATH", "image/png")},
        )
        assert r_ext.status_code == 200
        ext = r_ext.json()
        assert ext["math_valid"] is False
        assert ext["math_delta_cents"] == 70

        # Submitting unfixed math to /confirm -> 422
        r_conf = client.post(
            "/api/receipts/confirm",
            json={
                "image_sha256": ext["image_sha256"],
                "image_path": ext["image_path"],
                "merchant_name": ext["merchant_name"],
                "receipt_date": ext["receipt_date"],
                "currency": ext["currency"],
                "subtotal_cents": ext["subtotal_cents"],
                "discount_cents": ext["discount_cents"],
                "tax_cents": ext["tax_cents"],
                "tip_cents": ext["tip_cents"],
                "total_cents": ext["total_cents"],
                "line_items": ext["line_items"],
                "raw_ocr_json": ext["raw_ocr_json"],
            },
        )
        assert r_conf.status_code == 422

        with open_connection(db_path) as conn:
            assert conn.execute("SELECT COUNT(*) FROM receipts").fetchone()[0] == 0
            assert_ledger_invariants(conn)


def test_statement_first_receipt_shifts_cycle_across_28th_and_survives_rollback(
    settings: Settings,
    db_path: Path,
) -> None:
    fake = FakeReceiptExtractor(
        [
            ExtractedReceiptData(
                merchant_name="Rockstar Hibachi",
                receipt_date=date(2026, 11, 27),  # Cycle 2026-11!
                card_last4="1001",
                currency="CAD",
                subtotal_cents=2876,
                discount_cents=0,
                tax_cents=374,
                tip_cents=0,
                total_cents=3250,
                line_items=[
                    LineItemInput(name="Hibachi Bowl", quantity=1, unit_price_cents=2876, total_cents=2876, item_type="item"),
                    LineItemInput(name="HST", quantity=1, unit_price_cents=374, total_cents=374, item_type="tax"),
                ],
                raw_ocr_json="{}",
            )
        ]
    )
    app = create_app(settings=settings, receipt_extractor=fake)

    with TestClient(app) as client:
        amex = client.post(
            "/api/accounts",
            json={
                "name": "Amex Cobalt",
                "institution": "amex",
                "account_type": "credit",
                "card_last4": "1001",
            },
        ).json()

        # Upload statement FIRST: posted Nov 29 (lands in cycle 2026-12!)
        csv_bytes = (
            "Date,Description,Amount\n"
            "2026-11-29,ROCKSTAR HIBACHI TORONTO ON,32.50\n"
        ).encode("utf-8")
        up = client.post(
            f"/api/accounts/{amex['id']}/statements",
            files={"file": ("amex_nov.csv", csv_bytes, "text/csv")},
        ).json()

        bank_tx = client.get("/api/transactions", params={"cycle": "2026-12"}).json()["transactions"][0]
        assert bank_tx["cycle_key"] == "2026-12"
        assert bank_tx["reconciliation_status"] == "cleared_bank"

        # Extract receipt -> suggests bank_tx in matched_bank_candidates
        r_ext = client.post(
            "/api/receipts/extract",
            files={"file": ("hibachi.jpg", b"\xff\xd8HIBACHI-IMG", "image/jpeg")},
        )
        assert r_ext.status_code == 200
        ext = r_ext.json()
        assert len(ext["matched_bank_candidates"]) == 1
        assert ext["matched_bank_candidates"][0]["transaction_id"] == bank_tx["id"]

        # Confirm with attach_to_transaction_id -> reconciles & shifts cycle_key from 2026-12 to 2026-11!
        r_conf = client.post(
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
                "category": "Dining",
                "line_items": ext["line_items"],
                "raw_ocr_json": ext["raw_ocr_json"],
                "attach_to_transaction_id": bank_tx["id"],
            },
        )
        assert r_conf.status_code == 201
        reconciled = r_conf.json()
        assert reconciled["id"] == bank_tx["id"]
        assert reconciled["reconciliation_status"] == "reconciled"
        assert reconciled["occurred_date"] == "2026-11-27"
        assert reconciled["posted_date"] == "2026-11-29"
        assert reconciled["cycle_key"] == "2026-11"
        assert reconciled["merchant_raw"] == "Rockstar Hibachi"
        assert reconciled["bank_merchant_raw"] == "ROCKSTAR HIBACHI TORONTO ON"

        with open_connection(db_path) as conn:
            assert_ledger_invariants(conn)

        # Rollback statement -> receipt is PRESERVED as unmatched_local (source='receipt_ocr')!
        r_del = client.delete(f"/api/statements/{up['upload_id']}")
        assert r_del.status_code == 204

        preserved = client.get(f"/api/transactions/{bank_tx['id']}").json()
        assert preserved["reconciliation_status"] == "unmatched_local"
        assert preserved["source"] == "receipt_ocr"
        assert preserved["posted_date"] is None
        assert preserved["upload_id"] is None
        assert preserved["external_tx_id"] is None
        assert preserved["cycle_key"] == "2026-11"
        assert preserved["receipt"] is not None
        assert len(preserved["line_items"]) == 2

        with open_connection(db_path) as conn:
            assert_ledger_invariants(conn)


def test_cloudflare_clairic_extractor_payload_and_response_parsing(
    db_path: Path,
    data_dir: Path,
) -> None:
    captured_requests: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        captured_requests.append(request)
        return httpx.Response(
            200,
            json={
                "success": True,
                "errors": [],
                "messages": [],
                "result": {
                    "answers": {
                        "merchant_name": {"value": "Bistro 42", "p_null": 0.0, "confidence": 0.99},
                        "receipt_date": {"value": "2026-12-05", "p_null": 0.0, "confidence": 0.98},
                        "card_last4": {"value": "XXXX1001", "p_null": 0.01, "confidence": 0.96},
                        "currency": {"value": "CAD", "p_null": 0.0, "confidence": 0.99},
                        "subtotal": {"value": 35.40, "p_null": 0.0, "confidence": 0.99},
                        "discount": {"value": 0.00, "p_null": 0.85, "confidence": 0.90},
                        "tax": {"value": 4.60, "p_null": 0.0, "confidence": 0.99},
                        "tip": {"value": 0.00, "p_null": 0.92, "confidence": 0.95},
                        "total": {"value": 40.00, "p_null": 0.0, "confidence": 0.99},
                        "line_items": {
                            "value": [
                                "Truffle Pasta | 1 | 24.40",
                                "House Salad | 1 | 11.00",
                            ],
                            "p_null": 0.0,
                            "confidence": 0.97,
                        },
                    }
                },
            },
        )

    cf_settings = Settings(
        db_path=db_path,
        data_dir=data_dir,
        vision_api_base_url="",
        vision_api_key="",
        vision_model="@cf/cloudflare/clairic",
        cloudflare_account_id="acct-12345",
        cloudflare_api_token="cf-secret-token",
    )

    assert isinstance(build_default_extractor(cf_settings), CloudflareClairicExtractor)

    extractor = CloudflareClairicExtractor(
        cf_settings,
        transport=httpx.MockTransport(handler),
    )
    extracted = extractor.extract(b"\xff\xd8\xffFAKE-JPEG", "image/jpeg")

    assert len(captured_requests) == 1
    req = captured_requests[0]
    assert str(req.url) == (
        "https://api.cloudflare.com/client/v4/accounts/acct-12345/ai/run/@cf/cloudflare/clairic"
    )
    assert req.headers["authorization"] == "Bearer cf-secret-token"
    body = json.loads(req.content.decode("utf-8"))
    assert body["images"][0].startswith("data:image/jpeg;base64,")
    assert "merchant_name" in body["fields"]
    assert body["fields"]["line_items"]["type"] == "list"

    assert extracted.merchant_name == "Bistro 42"
    assert extracted.receipt_date == date(2026, 12, 5)
    assert extracted.card_last4 == "1001"
    assert extracted.currency == "CAD"
    assert extracted.subtotal_cents == 3540
    assert extracted.discount_cents == 0
    assert extracted.tax_cents == 460
    assert extracted.tip_cents == 0
    assert extracted.total_cents == 4000
    assert len(extracted.line_items) == 3  # 2 items + balancing Tax line
    assert sum(i.total_cents for i in extracted.line_items) == 4000


def test_openrouter_clairic_extractor_payload_and_response_parsing(
    db_path: Path,
    data_dir: Path,
) -> None:
    captured_requests: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        captured_requests.append(request)
        return httpx.Response(
            200,
            json={
                "model": "cloudflare/clairic",
                "answers": {
                    "merchant_name": {
                        "type": "text",
                        "value": "North Harbor Cafe",
                        "p_null": 0.00008,
                        "confidence": 0.98,
                        "source": "image",
                    },
                    "receipt_date": {
                        "type": "date",
                        "value": "2026-12-08",
                        "p_null": 0.0,
                        "confidence": 0.99,
                        "source": "image",
                    },
                    "card_last4": {
                        "type": "text",
                        "value": "8821",
                        "p_null": 0.01,
                        "confidence": 0.95,
                        "source": "image",
                    },
                    "currency": {"type": "text", "value": "CAD", "p_null": 0.0, "confidence": 0.99},
                    "subtotal": {"type": "number", "value": 25.70, "p_null": 0.0, "confidence": 0.99},
                    "discount": {"type": "number", "value": 0.00, "p_null": 0.95, "confidence": 0.95},
                    "tax": {"type": "number", "value": 3.34, "p_null": 0.0, "confidence": 0.99},
                    "tip": {"type": "number", "value": 0.00, "p_null": 0.96, "confidence": 0.96},
                    "total": {"type": "number", "value": 29.04, "p_null": 0.0, "confidence": 0.9995},
                    "line_items": {
                        "type": "list",
                        "value": [
                            "Latte | 2 | 11.20",
                            "Avocado Toast | 1 | 14.50",
                        ],
                        "p_null": 0.0,
                        "confidence": 0.97,
                    },
                },
            },
        )

    or_settings = Settings(
        db_path=db_path,
        data_dir=data_dir,
        vision_api_base_url="https://openrouter.ai/api/alpha/extractions",
        vision_api_key="or-test-key",
        vision_model="cloudflare/clairic",
    )

    assert isinstance(build_default_extractor(or_settings), OpenRouterClairicExtractor)

    extractor = OpenRouterClairicExtractor(
        or_settings,
        transport=httpx.MockTransport(handler),
    )
    extracted = extractor.extract(b"\x89PNG\r\nFAKE-PNG", "image/png")

    assert len(captured_requests) == 1
    req = captured_requests[0]
    assert str(req.url) == "https://openrouter.ai/api/alpha/extractions"
    assert req.headers["authorization"] == "Bearer or-test-key"
    assert req.headers["x-title"] == "Tjhelete"

    body = json.loads(req.content.decode("utf-8"))
    assert body["model"] == "cloudflare/clairic"
    assert "reference_date" in body
    assert body["assets"]["receipt"]["type"] == "image"
    assert body["assets"]["receipt"]["format"] == "png"
    assert not body["assets"]["receipt"]["data_base64"].startswith("data:")

    assert extracted.merchant_name == "North Harbor Cafe"
    assert extracted.receipt_date == date(2026, 12, 8)
    assert extracted.card_last4 == "8821"
    assert extracted.subtotal_cents == 2570
    assert extracted.tax_cents == 334
    assert extracted.total_cents == 2904
    assert len(extracted.line_items) == 3
    assert sum(i.total_cents for i in extracted.line_items) == 2904


def _make_real_pdf_bytes(num_pages: int = 1) -> bytes:
    pages = [
        Image.new("RGB", (200, 300), color=(255, 255, 255 - i * 10))
        for i in range(num_pages)
    ]
    buf = io.BytesIO()
    pages[0].save(buf, format="PDF", save_all=True, append_images=pages[1:])
    return buf.getvalue()


def test_openrouter_clairic_extractor_renders_pdf_pages_to_png_images(
    db_path: Path,
    data_dir: Path,
) -> None:
    captured_requests: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        captured_requests.append(request)
        return httpx.Response(
            200,
            json={
                "model": "cloudflare/clairic",
                "answers": {
                    "merchant_name": {"type": "text", "value": "Metro via Uber Eats", "p_null": 0.0, "confidence": 0.99},
                    "receipt_date": {"type": "date", "value": "2026-12-09", "p_null": 0.0, "confidence": 0.99},
                    "card_last4": {"type": "text", "value": "1001", "p_null": 0.0, "confidence": 0.98},
                    "currency": {"type": "text", "value": "CAD", "p_null": 0.0, "confidence": 0.99},
                    "subtotal": {"type": "number", "value": 45.00, "p_null": 0.0, "confidence": 0.99},
                    "discount": {"type": "number", "value": 5.00, "p_null": 0.0, "confidence": 0.98},
                    "tax": {"type": "number", "value": 2.60, "p_null": 0.0, "confidence": 0.99},
                    "tip": {"type": "number", "value": 4.00, "p_null": 0.0, "confidence": 0.99},
                    "total": {"type": "number", "value": 46.60, "p_null": 0.0, "confidence": 0.99},
                    "line_items": {
                        "type": "list",
                        "value": [
                            "Organic Milk | 1 | 6.00",
                            "Chicken Breast | 2 | 34.00",
                            "Service Fee | 1 | 5.00",
                        ],
                        "p_null": 0.0,
                        "confidence": 0.97,
                    },
                },
            },
        )

    or_settings = Settings(
        db_path=db_path,
        data_dir=data_dir,
        vision_api_base_url="https://openrouter.ai/api/alpha/extractions",
        vision_api_key="or-pdf-key",
        vision_model="cloudflare/clairic",
    )

    extractor = OpenRouterClairicExtractor(or_settings, transport=httpx.MockTransport(handler))
    real_pdf = _make_real_pdf_bytes(num_pages=2)
    extracted = extractor.extract(real_pdf, "application/pdf")

    assert len(captured_requests) == 1
    body = json.loads(captured_requests[0].content.decode("utf-8"))
    # Multi-page PDF rendered into PNG image assets referenced in state
    assert set(body["assets"].keys()) == {"receipt_page_1", "receipt_page_2"}
    assert "receipt_page_1" in body["state"]
    assert "receipt_page_2" in body["state"]
    for asset in body["assets"].values():
        assert asset["type"] == "image"
        assert asset["format"] == "png"
        decoded = base64.b64decode(asset["data_base64"])
        assert decoded.startswith(b"\x89PNG\r\n\x1a\n")

    # 45.00 - 5.00 + 2.60 + 4.00 = 46.60 (4660 cents)
    assert extracted.subtotal_cents == 4500
    assert extracted.discount_cents == 500
    assert extracted.tax_cents == 260
    assert extracted.tip_cents == 400
    assert extracted.total_cents == 4660
    assert sum(i.total_cents for i in extracted.line_items) == 4660


def test_pdf_receipt_extract_confirm_and_serve_application_pdf(
    settings: Settings,
    db_path: Path,
) -> None:
    fake = FakeReceiptExtractor(
        [
            ExtractedReceiptData(
                merchant_name="Uber Eats - Farm Boy",
                receipt_date=date(2026, 12, 9),
                card_last4="1001",
                currency="CAD",
                subtotal_cents=5000,
                discount_cents=500,
                tax_cents=325,
                tip_cents=500,
                total_cents=5325,
                line_items=[
                    LineItemInput(name="Produce Bundle", quantity=1, unit_price_cents=4500, total_cents=4500, item_type="item"),
                    LineItemInput(name="Delivery & Service Fee", quantity=1, unit_price_cents=500, total_cents=500, item_type="item"),
                    LineItemInput(name="Uber One Promo", quantity=1, unit_price_cents=-500, total_cents=-500, item_type="discount"),
                    LineItemInput(name="HST", quantity=1, unit_price_cents=325, total_cents=325, item_type="tax"),
                    LineItemInput(name="Courier Tip", quantity=1, unit_price_cents=500, total_cents=500, item_type="tip"),
                ],
                raw_ocr_json=json.dumps({"source": "pdf"}),
            )
        ]
    )
    app = create_app(settings=settings, receipt_extractor=fake)

    with TestClient(app) as client:
        amex = client.post(
            "/api/accounts",
            json={
                "name": "Amex Cobalt",
                "institution": "amex",
                "account_type": "credit",
                "card_last4": "1001",
            },
        ).json()

        pdf_bytes = b"%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n"
        r_ext = client.post(
            "/api/receipts/extract",
            files={"file": ("uber_eats_groceries.pdf", pdf_bytes, "application/pdf")},
        )
        assert r_ext.status_code == 200
        ext = r_ext.json()
        assert ext["image_path"].endswith(".pdf")
        assert ext["math_valid"] is True
        assert ext["resolved_account_id"] == amex["id"]
        assert fake.received_mime_types == ["application/pdf"]

        r_conf = client.post(
            "/api/receipts/confirm",
            json={
                "image_sha256": ext["image_sha256"],
                "image_path": ext["image_path"],
                "account_id": ext["resolved_account_id"],
                "merchant_name": ext["merchant_name"],
                "receipt_date": ext["receipt_date"],
                "card_last4": ext["card_last4"],
                "currency": ext["currency"],
                "subtotal_cents": ext["subtotal_cents"],
                "discount_cents": ext["discount_cents"],
                "tax_cents": ext["tax_cents"],
                "tip_cents": ext["tip_cents"],
                "total_cents": ext["total_cents"],
                "category": "Groceries",
                "line_items": ext["line_items"],
                "raw_ocr_json": ext["raw_ocr_json"],
            },
        )
        assert r_conf.status_code == 201
        tx = r_conf.json()
        assert tx["amount_cents"] == -5325

        # Serve stored PDF with application/pdf MIME type
        r_pdf = client.get(f"/api/receipts/{tx['receipt']['id']}/image")
        assert r_pdf.status_code == 200
        assert r_pdf.headers["content-type"].startswith("application/pdf")
        assert r_pdf.content == pdf_bytes

        with open_connection(db_path) as conn:
            assert_ledger_invariants(conn)


def test_openrouter_upstream_error_and_missing_key_surface_502_with_logs(
    db_path: Path,
    data_dir: Path,
    caplog: pytest.LogCaptureFixture,
) -> None:
    caplog.set_level(logging.INFO, logger="tjhelete")

    # 1. Missing API key -> 502 with actionable message (not opaque 500)
    missing_key_settings = Settings(
        db_path=db_path,
        data_dir=data_dir,
        vision_api_base_url="https://openrouter.ai/api/alpha/extractions",
        vision_api_key="",
        vision_model="cloudflare/clairic",
    )
    app_no_key = create_app(settings=missing_key_settings)
    with TestClient(app_no_key) as client:
        r = client.post(
            "/api/receipts/extract",
            files={"file": ("receipt.pdf", b"%PDF-1.4\nTEST", "application/pdf")},
        )
        assert r.status_code == 502
        assert "OPENROUTER_API_KEY" in r.json()["detail"]
        assert "x-request-id" in r.headers

    # 2. Upstream OpenRouter 400 error -> logged & surfaced in 502 detail
    def error_handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            400,
            json={"error": {"message": "Asset 'receipt' exceeds page limit", "code": 400}},
        )

    ok_settings = Settings(
        db_path=db_path,
        data_dir=data_dir,
        vision_api_base_url="https://openrouter.ai/api/alpha/extractions",
        vision_api_key="or-valid-key",
        vision_model="cloudflare/clairic",
    )
    extractor = OpenRouterClairicExtractor(ok_settings, transport=httpx.MockTransport(error_handler))
    app_upstream_err = create_app(settings=ok_settings, receipt_extractor=extractor)
    with TestClient(app_upstream_err) as client:
        r2 = client.post(
            "/api/receipts/extract",
            files={"file": ("receipt.pdf", _make_real_pdf_bytes(1), "application/pdf")},
        )
        assert r2.status_code == 502
        assert "OpenRouter Clairic HTTP 400" in r2.json()["detail"]
        assert "Asset 'receipt' exceeds page limit" in r2.json()["detail"]

    assert any("OpenRouter Clairic HTTP 400" in rec.message for rec in caplog.records)


def test_unhandled_exception_returns_correlated_json_500(
    settings: Settings,
    caplog: pytest.LogCaptureFixture,
) -> None:
    class BoomExtractor:
        def extract(self, image_bytes: bytes, mime_type: str) -> ExtractedReceiptData:
            raise KeyError("unexpected_boom")

    caplog.set_level(logging.ERROR, logger="tjhelete")
    app = create_app(settings=settings, receipt_extractor=BoomExtractor())
    with TestClient(app, raise_server_exceptions=False) as client:
        r = client.post(
            "/api/receipts/extract",
            files={"file": ("boom.jpg", b"\xff\xd8BOOM", "image/jpeg")},
        )
        assert r.status_code == 500
        req_id = r.headers["x-request-id"]
        assert f"ref: {req_id}" in r.json()["detail"]
        assert "KeyError" in r.json()["detail"]
        assert any(req_id in rec.message for rec in caplog.records)


def test_clairic_parser_handles_uber_eats_priced_charges_and_ignores_bare_quantities() -> None:
    parsed = parse_clairic_response(
        {
            "answers": {
                "merchant_name": {"value": "Metro"},
                "receipt_date": {"value": "2026-12-09"},
                "card_last4": {"value": "1004"},
                "currency": {"value": "CAD"},
                "subtotal": {"value": 56.67},
                "discount": {"value": 9.43},
                "tax": {"value": 0.46},
                "tip": {"value": 5.00},
                "total": {"value": 52.70},
                "line_items": {
                    "value": [
                        "Simply Delish Butterscotch | 1",
                        "Item Subtotal | $47.09",
                        "Adjustments | $0.61",
                        "Bag Fee | $0.33",
                        "Bag Fee | $0.33",
                        "Delivery Fee | $2.99",
                        "Service Fee | $5.65",
                        "Tip | $5.00",
                        "Tip | $5.00",
                    ]
                },
            }
        }
    )
    assert parsed.subtotal_cents == 5667
    assert parsed.discount_cents == 943
    assert parsed.tax_cents == 46
    assert parsed.tip_cents == 500
    assert parsed.total_cents == 5270
    # Unpriced bare quantity, redundant Tip rows, and duplicate overshoot Bag Fee removed;
    # 5 priced charges + Discount + Tax + Tip = 8 lines summing to 5270 exact
    assert all("Simply Delish" not in li.name for li in parsed.line_items)
    assert sum(1 for li in parsed.line_items if li.name == "Bag Fee") == 1
    assert sum(1 for li in parsed.line_items if li.item_type == "tip") == 1
    assert len(parsed.line_items) == 8
    assert sum(li.total_cents for li in parsed.line_items) == 5270


def test_clairic_parser_keeps_individual_deductions_and_adjustments_separate() -> None:
    """Real Dec 13 Metro Uber Eats receipt: keep Adjustments, Delivery Discount,
    Membership Benefit, and Promotion as separate lines instead of one grouped Discount."""
    parsed = parse_clairic_response(
        {
            "answers": {
                "merchant_name": {"value": "Metro"},
                "receipt_date": {"value": "2026-12-13"},
                "card_last4": {"value": "1004"},
                "currency": {"value": "CAD"},
                # Raw subtotal omitted -$8.44 adjustment; parser reconciles from exact line sum
                "subtotal": {"value": 86.42},
                "discount": {"value": 12.88},
                "tax": {"value": 0.71},
                "tip": {"value": 2.00},
                "total": {"value": 67.81},
                "line_items": {
                    "value": [
                        "Item Subtotal | $72.78",
                        "Bag Fee | $0.33",
                        "Delivery Fee | $4.49",
                        "Service Fee | $8.82",
                        "Adjustments -$8.44",
                    ]
                },
                "deductions": {
                    "value": [
                        "Uber One savings and other promotions applied | -$12.88",
                        "Adjustments | -$8.44",
                        "Delivery Discount | -$4.49",
                        "Membership Benefit | -$3.39",
                        "Promotion | -$5.00",
                    ]
                },
            }
        }
    )

    by_name = {li.name: (li.item_type, li.total_cents) for li in parsed.line_items}
    assert by_name["Item Subtotal"] == ("item", 7278)
    assert by_name["Bag Fee"] == ("item", 33)
    assert by_name["Delivery Fee"] == ("item", 449)
    assert by_name["Service Fee"] == ("item", 882)
    assert by_name["Adjustments"] == ("adjustment", -844)
    assert by_name["Delivery Discount"] == ("discount", -449)
    assert by_name["Membership Benefit"] == ("discount", -339)
    assert by_name["Promotion"] == ("discount", -500)
    assert by_name["Tax"] == ("tax", 71)
    assert by_name["Tip"] == ("tip", 200)

    # No grouped generic "Discount" row, no summary banner, no duplicate Adjustments
    assert "Discount" not in by_name
    assert len(parsed.line_items) == 10
    assert sum(li.total_cents for li in parsed.line_items) == 6781

    # Summary fields reconciled: 7798 - 1288 + 71 + 200 == 6781
    assert parsed.subtotal_cents == 7798
    assert parsed.discount_cents == 1288
    assert parsed.tax_cents == 71
    assert parsed.tip_cents == 200
    assert parsed.total_cents == 6781
    assert (
        parsed.subtotal_cents - parsed.discount_cents + parsed.tax_cents + parsed.tip_cents
        == parsed.total_cents
    )

    # Also reproduce exact duplicate Delivery Discount + missed Adjustments from PDF text
    parsed_dup = parse_clairic_response(
        {
            "answers": {
                "merchant_name": {"value": "metro"},
                "receipt_date": {"value": "2026-12-13"},
                "card_last4": {"value": "1004"},
                "currency": {"value": "CAD"},
                "subtotal": {"value": 77.98},
                "discount": {"value": 12.88},
                "tax": {"value": 0.71},
                "tip": {"value": 2.00},
                "total": {"value": 67.81},
                "line_items": {
                    "value": [
                        "Item Subtotal | $72.78",
                        "Bag Fee | $0.33",
                        "Delivery Fee | $4.49",
                        "Service Fee | $8.82",
                    ]
                },
                "deductions": {
                    "value": [
                        "Delivery Discount | -$4.49",
                        "Delivery Discount | -$4.49",
                        "Membership Benefit | -$3.39",
                        "Promotion | -$5.00",
                    ]
                },
            }
        },
        embedded_text=(
            "--- Page 1 ---\n"
            "Item Subtotal $72.78\n"
            "Tax $0.71\n"
            "Bag Fee $0.33\n"
            "Delivery Fee $4.49\n"
            "Service Fee $8.82\n"
            "Tip $2.00\n"
            "Adjustments -$8.44\n"
            "--- Page 2 ---\n"
            "Delivery Discount -$4.49\n"
            "Membership Benefit -$3.39\n"
            "Promotion -$5.00\n"
        ),
    )
    assert sum(1 for li in parsed_dup.line_items if li.name == "Delivery Discount") == 1
    assert any(
        li.name == "Adjustments" and li.item_type == "adjustment" and li.total_cents == -844
        for li in parsed_dup.line_items
    )
    assert len(parsed_dup.line_items) == 10
    assert sum(li.total_cents for li in parsed_dup.line_items) == 6781

    # Also handle when Clairic missed Adjustments -$8.44 in BOTH subtotal (86.42) and line_items
    parsed_both_missed = parse_clairic_response(
        {
            "answers": {
                "merchant_name": {"value": "metro"},
                "receipt_date": {"value": "2026-12-13"},
                "card_last4": {"value": "1004"},
                "currency": {"value": "CAD"},
                "subtotal": {"value": 86.42},
                "discount": {"value": 12.88},
                "tax": {"value": 0.71},
                "tip": {"value": 2.00},
                "total": {"value": 67.81},
                "line_items": {
                    "value": [
                        "Item Subtotal | $72.78",
                        "Bag Fee | $0.33",
                        "Delivery Fee | $4.49",
                        "Service Fee | $8.82",
                    ]
                },
                "deductions": {
                    "value": [
                        "Delivery Discount | -$4.49",
                        "Membership Benefit | -$3.39",
                        "Promotion | -$5.00",
                    ]
                },
            }
        },
        embedded_text=(
            "Item Subtotal $72.78\nBag Fee $0.33\nDelivery Fee $4.49\n"
            "Service Fee $8.82\nAdjustments -$8.44\n"
            "Delivery Discount -$4.49\nMembership Benefit -$3.39\nPromotion -$5.00\n"
        ),
    )
    assert parsed_both_missed.subtotal_cents == 7798
    assert parsed_both_missed.discount_cents == 1288
    assert sum(li.total_cents for li in parsed_both_missed.line_items) == 6781
    assert any(
        li.name == "Adjustments" and li.item_type == "adjustment" and li.total_cents == -844
        for li in parsed_both_missed.line_items
    )


def test_deterministic_uber_eats_pdf_parser_and_singleton_fee_dedupe() -> None:
    """3-page digital Uber Eats PDF parses deterministically to the exact penny without Vision hallucinations."""
    dec12_text = (
        "--- Page 1 ---\n"
        "Dec 12, 2026\n"
        "1:15 p.m.\n"
        "Thanks for tipping, Alex\n"
        "Here's your receipt for Fresh Market (123 King St. W.).\n"
        "Total $62.14\n"
        "$8.78\n"
        "Uber One savings and other promotions applied\n"
        "1 Liberté Plain High Protein Greek Yogurt (750 g)\n"
        "Item Subtotal $55.05\n"
        "Tax $0.52\n"
        "Adjustments $0.09\n"
        "Bag Fee $0.66\n"
        "--- Page 2 ---\n"
        "Delivery Fee $2.99\n"
        "Service Fee $6.61\n"
        "Tip $5.00\n"
        "Delivery Discount -$2.99\n"
        "Membership Benefit -$2.59\n"
        "Promotion -$3.20\n"
        "Payments\n"
        "American Express ••••1004 $62.14\n"
        "12/12/26 2:10 p.m.\n"
        "--- Page 3 ---\n"
        "Order completed Dec 12, 2026 at 2:10 p.m.\n"
    )
    parsed = try_parse_uber_eats_pdf_text(dec12_text)
    assert parsed is not None
    assert parsed.merchant_name == "Fresh Market"
    assert parsed.receipt_date == date(2026, 12, 12)
    assert parsed.card_last4 == "1004"
    assert parsed.currency == "CAD"
    assert parsed.subtotal_cents == 6540
    assert parsed.discount_cents == 878
    assert parsed.tax_cents == 52
    assert parsed.tip_cents == 500
    assert parsed.total_cents == 6214
    assert len(parsed.line_items) == 10
    assert sum(li.total_cents for li in parsed.line_items) == 6214
    assert "Uber Eats" in parsed.raw_ocr_json

    # Clairic fallback also deduplicates repeated singleton fees unconditionally
    clairic_duped = parse_clairic_response(
        {
            "answers": {
                "merchant_name": {"value": "metro"},
                "receipt_date": {"value": "2026-12-12"},
                "card_last4": {"value": "1004"},
                "currency": {"value": "CAD"},
                "subtotal": {"value": 65.40},
                "discount": {"value": 8.78},
                "tax": {"value": 0.52},
                "tip": {"value": 5.00},
                "total": {"value": 62.14},
                "line_items": {
                    "value": [
                        "Delivery Fee | $2.99",
                        "Adjustments | $0.09",
                        "Adjustments | $0.09",
                        "Bag Fee | $0.66",
                        "Service Fee | $6.61",
                        "Service Fee | $6.61",
                        "Service Fee | $6.61",
                        "Service Fee | $6.61",
                    ]
                },
            }
        }
    )
    assert sum(1 for li in clairic_duped.line_items if li.name == "Service Fee") == 1
    assert sum(1 for li in clairic_duped.line_items if li.name == "Adjustments") == 1


def test_confirm_receipt_renames_pdf_with_date_uber_eats_and_merchant_and_handles_collisions(
    settings: Settings,
    db_path: Path,
) -> None:
    sample = ExtractedReceiptData(
        merchant_name="metro",
        receipt_date=date(2026, 12, 9),
        card_last4="1004",
        currency="CAD",
        subtotal_cents=5000,
        discount_cents=0,
        tax_cents=270,
        tip_cents=0,
        total_cents=5270,
        line_items=[],
        raw_ocr_json='{"source": "Uber Eats"}',
    )
    fake = FakeReceiptExtractor([sample, sample])
    app = create_app(settings=settings, receipt_extractor=fake)
    with TestClient(app) as client:
        amex = client.post(
            "/api/accounts",
            json={
                "name": "Amex Cobalt",
                "institution": "amex",
                "account_type": "credit",
                "card_last4": "91004",
            },
        ).json()
        # Upload statement with UBER EATS charge so we test attached bank rename
        amex_csv = b"Date,Description,Amount\n2026-12-09,UBER EATS TORONTO,52.70\n"
        client.post(
            f"/api/accounts/{amex['id']}/statements",
            files={"file": ("amex.csv", amex_csv, "text/csv")},
        )
        bank_tx = client.get("/api/transactions", params={"cycle": "2026-12"}).json()[
            "transactions"
        ][0]

        pdf1 = b"%PDF-1.4\n%% order 1\n%%EOF\n"
        ext1 = client.post(
            "/api/receipts/extract",
            files={"file": ("Receipt_09Dec2026_183723.pdf", pdf1, "application/pdf")},
        ).json()
        grp = client.post(
            "/api/category-groups",
            json={"name": "Living", "plan_section": "expenses"},
        ).json()
        groceries_cat = client.post(
            "/api/categories",
            json={"group_id": grp["id"], "name": "Groceries"},
        ).json()
        tx1 = client.post(
            "/api/receipts/confirm",
            json={
                "image_sha256": ext1["image_sha256"],
                "image_path": ext1["image_path"],
                "account_id": amex["id"],
                "merchant_name": ext1["merchant_name"],
                "receipt_date": ext1["receipt_date"],
                "card_last4": ext1["card_last4"],
                "currency": ext1["currency"],
                "subtotal_cents": ext1["subtotal_cents"],
                "discount_cents": ext1["discount_cents"],
                "tax_cents": ext1["tax_cents"],
                "tip_cents": ext1["tip_cents"],
                "total_cents": ext1["total_cents"],
                "category_id": groceries_cat["id"],
                "line_items": [],
                "raw_ocr_json": ext1["raw_ocr_json"],
                "attach_to_transaction_id": bank_tx["id"],
            },
        ).json()
        assert tx1["category_id"] == groceries_cat["id"]
        assert tx1["category"] == "Groceries"

        renamed1 = Path(tx1["receipt"]["image_path"])
        assert renamed1.name == "2026-12-09 - Uber Eats - Metro.pdf"
        assert renamed1.is_file()

        r_img1 = client.get(f"/api/receipts/{tx1['receipt']['id']}/image")
        assert r_img1.status_code == 200
        assert 'filename="2026-12-09 - Uber Eats - Metro.pdf"' in r_img1.headers["content-disposition"]
        assert r_img1.content == pdf1

        # Second same-day Metro Uber Eats PDF gets (2) collision suffix without overwriting
        pdf2 = b"%PDF-1.4\n%% order 2\n%%EOF\n"
        ext2 = client.post(
            "/api/receipts/extract",
            files={"file": ("Receipt_09Dec2026_201500.pdf", pdf2, "application/pdf")},
        ).json()
        tx2 = client.post(
            "/api/receipts/confirm",
            json={
                "image_sha256": ext2["image_sha256"],
                "image_path": ext2["image_path"],
                "account_id": amex["id"],
                "merchant_name": ext2["merchant_name"],
                "receipt_date": ext2["receipt_date"],
                "card_last4": ext2["card_last4"],
                "currency": ext2["currency"],
                "subtotal_cents": ext2["subtotal_cents"],
                "discount_cents": ext2["discount_cents"],
                "tax_cents": ext2["tax_cents"],
                "tip_cents": ext2["tip_cents"],
                "total_cents": ext2["total_cents"],
                "line_items": [],
                "raw_ocr_json": ext2["raw_ocr_json"],
            },
        ).json()
        renamed2 = Path(tx2["receipt"]["image_path"])
        assert renamed2.name == "2026-12-09 - Uber Eats - Metro (2).pdf"
        assert renamed2.is_file()
        assert renamed1.read_bytes() == pdf1
        assert renamed2.read_bytes() == pdf2

        # GET /api/receipts lists both archived receipts with filenames, PDF flags, and filters
        r_list = client.get("/api/receipts")
        assert r_list.status_code == 200
        listed = r_list.json()
        assert len(listed) == 2
        assert {item["filename"] for item in listed} == {
            "2026-12-09 - Uber Eats - Metro.pdf",
            "2026-12-09 - Uber Eats - Metro (2).pdf",
        }
        assert all(item["is_pdf"] is True for item in listed)
        assert all(item["account_name"] == "Amex Cobalt" for item in listed)

        # Search filter matches filename/merchant and download=1 sets attachment disposition
        r_search = client.get("/api/receipts", params={"search": "(2).pdf"})
        assert r_search.status_code == 200
        assert [item["filename"] for item in r_search.json()] == [
            "2026-12-09 - Uber Eats - Metro (2).pdf"
        ]
        r_dl = client.get(f"/api/receipts/{tx1['receipt']['id']}/image", params={"download": "true"})
        assert r_dl.status_code == 200
        assert (
            'attachment; filename="2026-12-09 - Uber Eats - Metro.pdf"'
            in r_dl.headers["content-disposition"]
        )

        with open_connection(db_path) as conn:
            assert_ledger_invariants(conn)

