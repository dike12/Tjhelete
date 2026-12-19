from __future__ import annotations

import base64
import io
import json
import logging
import re
import time
from dataclasses import dataclass
from datetime import date, datetime
from typing import Any, Protocol

import httpx
import pypdfium2 as pdfium
from PIL import Image

from app.config import Settings
from app.core.money import parse_cents
from app.schemas import LineItemInput

logger = logging.getLogger("tjhelete.receipts.extractor")

MAX_CLAIRIC_PAGES = 4


class ExtractionError(RuntimeError):
    """Raised when an upstream Vision/Extraction API call or response parse fails."""

    def __init__(self, message: str, *, status_code: int | None = None) -> None:
        super().__init__(message)
        self.status_code = status_code


def _extract_upstream_error_detail(resp: httpx.Response) -> str:
    """Safely extract a concise error summary from an upstream HTTP error response."""
    try:
        data = resp.json()
        if isinstance(data, dict):
            if "error" in data:
                err = data["error"]
                if isinstance(err, dict):
                    msg = err.get("message") or err.get("detail") or json.dumps(err)
                    code = err.get("code")
                    return f"{msg} (code={code})" if code else str(msg)
                return str(err)
            if "errors" in data and data["errors"]:
                return json.dumps(data["errors"])
            if "detail" in data:
                return str(data["detail"])
    except Exception:
        pass
    text = resp.text.strip()
    return text[:500] if text else resp.reason_phrase or "Unknown upstream error"

_LAST4_RE = re.compile(r"^\d{4,5}$")
_LAST4_EMBEDDED_RE = re.compile(r"(?<!\d)(\d{4,5})(?!\d)")
_TRAILING_AMOUNT_RE = re.compile(
    r"^(.*?)(?:\s+(?:[-—:]\s+)?((?:-\s*\$|\$\s*-|-|\$)?\d+(?:,\d{3})*(?:\.\d{1,2})?))$"
)
_ADJUSTMENT_KEYWORDS_RE = re.compile(
    r"\b(adjustments?|price\s+adj|weight\s+adj|credits?|refunds?|returns?|overcharge|uber\s*cash)\b",
    re.IGNORECASE,
)
_SUMMARY_BANNER_RE = re.compile(
    r"(savings\s+and\s+other\s+promotions|promotions?\s+applied|total\s+(?:savings|discounts?|deductions?)|you\s+saved)",
    re.IGNORECASE,
)
_PAYMENT_LINE_RE = re.compile(
    r"\b(american\s+express|amex|visa|mastercard|interac|apple\s+pay|google\s+pay|payments?)\b",
    re.IGNORECASE,
)
_PURE_PRICE_LINE_RE = re.compile(
    r"^(?:-\s*\$|\$\s*-|-|\$)\d+(?:,\d{3})*(?:\.\d{1,2})?$"
)
_SINGLETON_CHARGE_NAMES = frozenset(
    {
        "item subtotal",
        "subtotal",
        "bag fee",
        "delivery fee",
        "service fee",
        "priority fee",
        "small order fee",
        "regulatory response fee",
        "environmental fee",
        "adjustments",
        "adjustment",
        "delivery discount",
        "membership benefit",
    }
)
_TAX_LINE_NAMES = frozenset({"tax", "taxes", "hst", "gst", "pst", "qst", "sales tax"})
_TIP_LINE_NAMES = frozenset({"tip", "tips", "gratuity", "courier tip", "driver tip"})
_UBER_MERCHANT_RE = re.compile(r"here['’]s your receipt for\s+(.+?)\.?\s*$", re.IGNORECASE)
_UBER_DATE_RE = re.compile(
    r"\b((?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\.?\s+\d{1,2},\s+\d{4})\b",
    re.IGNORECASE,
)
_UBER_CARD_RE = re.compile(r"[•*·xX]{2,}\s*(\d{4,5})\b")
_UBER_BREAKDOWN_LINE_RE = re.compile(
    r"^(.*?)\s+((?:-\s*(?:CA|US)?\$|(?:CA|US)?\$\s*-|(?:CA|US)?\$|-)\d+(?:,\d{3})*\.\d{2})\s*$"
)

_CLAIRIC_STATE_PROMPT = (
    "Extract receipt fields from receipt: merchant name, purchase date, "
    "payment card last 4 or 5 digits, 3-letter currency code, subtotal (net of items, fees, "
    "and adjustments before discounts), promotional discounts, tax, tip, final total, "
    "each priced charge/fee/adjustment line, and each individual deduction/discount/promotion line separately."
)

_CLAIRIC_FIELDS: dict[str, dict[str, Any]] = {
    "merchant_name": {
        "type": "text",
        "instructions": "Store or merchant name printed on receipt (e.g. Metro on an Uber Eats order)",
    },
    "receipt_date": {
        "type": "date",
        "instructions": "Purchase or transaction date on receipt",
    },
    "card_last4": {
        "type": "text",
        "instructions": "Last 4 or 5 digits of the payment card if printed on receipt (Amex uses 5), otherwise null",
    },
    "currency": {
        "type": "text",
        "instructions": "3-letter ISO currency code such as CAD or USD (default CAD for Canadian receipts)",
    },
    "subtotal": {
        "type": "number",
        "decimals": 2,
        "instructions": (
            "Net subtotal of Item Subtotal (or purchased items) plus all fees and adjustments "
            "(such as Bag Fee, Delivery Fee, Service Fee, Priority Fee, and positive or negative Adjustments) "
            "BEFORE promotional discounts, tax, and tip"
        ),
    },
    "discount": {
        "type": "number",
        "decimals": 2,
        "instructions": (
            "Total of promotional discounts, Uber One/membership benefits, delivery discounts, "
            "and coupons as a single non-negative dollar amount, or 0 if none. "
            "Do NOT include order or weight Adjustments here."
        ),
    },
    "tax": {
        "type": "number",
        "decimals": 2,
        "instructions": "Total tax (HST, GST, PST, or sales tax) dollar amount, or 0 if none",
    },
    "tip": {
        "type": "number",
        "decimals": 2,
        "instructions": "Tip or gratuity printed on receipt, or 0 if none",
    },
    "total": {
        "type": "number",
        "decimals": 2,
        "instructions": "Final total dollar amount charged on receipt",
    },
    "line_items": {
        "type": "list",
        "items": "text",
        "instructions": (
            "Each priced charge, fee, or adjustment line on the receipt formatted as "
            "'Description | $amount' (or 'Description | -$amount' for negative adjustments such as "
            "'Adjustments | -$8.44'). Only include lines that have an explicit dollar price printed on the receipt. "
            "If individual grocery items have no printed prices (such as Uber Eats receipts), "
            "output the priced charge lines instead ('Item Subtotal | $72.78', 'Bag Fee | $0.33', "
            "'Delivery Fee | $4.49', 'Service Fee | $8.82', 'Adjustments | -$8.44'). "
            "Do not include discounts/promotions, tax, tip, or the grand total here."
        ),
    },
    "deductions": {
        "type": "list",
        "items": "text",
        "instructions": (
            "Every individual negative deduction, adjustment, credit, discount, membership benefit, "
            "delivery discount, or promotion line printed on the receipt, each as its own separate entry "
            "formatted as 'Description | -$amount' (for example 'Adjustments | -$8.44', "
            "'Delivery Discount | -$4.49', 'Membership Benefit | -$3.39', 'Promotion | -$5.00'). "
            "NEVER group or combine multiple deductions into a single 'Discount' entry, and exclude "
            "summary banners such as '$12.88 Uber One savings and other promotions applied'."
        ),
    },
}

_EXTRACTION_PROMPT = """Extract receipt data from this image and respond with a single JSON object matching this exact schema:
{
  "merchant_name": "string",
  "receipt_date": "YYYY-MM-DD",
  "card_last4": "4 or 5 digits or null",
  "currency": "3-letter ISO code like CAD or USD",
  "subtotal_cents": integer >= 0,
  "discount_cents": integer >= 0,
  "tax_cents": integer >= 0,
  "tip_cents": integer >= 0,
  "total_cents": integer > 0,
  "line_items": [
    {
      "name": "string",
      "quantity": number > 0,
      "unit_price_cents": integer,
      "total_cents": integer,
      "item_type": "item" | "tax" | "tip" | "discount" | "adjustment"
    }
  ]
}
All monetary values MUST be integer cents. Keep EVERY deduction, adjustment, credit, delivery discount, membership benefit, and promotion as its own separate line item with its printed name and negative total_cents (use item_type="adjustment" for Adjustments/credits and item_type="discount" for discounts/promos/benefits). NEVER group multiple deductions into a single "Discount" row, and exclude summary savings banners. Include tax and tip rows so the sum of line_items.total_cents equals total_cents, and subtotal_cents - discount_cents + tax_cents + tip_cents equals total_cents."""


@dataclass(frozen=True)
class ExtractedReceiptData:
    merchant_name: str
    receipt_date: date
    card_last4: str | None
    currency: str
    subtotal_cents: int
    discount_cents: int
    tax_cents: int
    tip_cents: int
    total_cents: int
    line_items: list[LineItemInput]
    raw_ocr_json: str


class ReceiptExtractor(Protocol):
    def extract(self, image_bytes: bytes, mime_type: str) -> ExtractedReceiptData: ...


def _extract_last4(raw_val: Any) -> str | None:
    if raw_val is None:
        return None
    cleaned = str(raw_val).strip()
    if _LAST4_RE.match(cleaned):
        return cleaned
    match = _LAST4_EMBEDDED_RE.search(cleaned)
    return match.group(1) if match else None


def _clairic_field_value(answers: dict[str, Any], key: str) -> Any:
    entry = answers.get(key)
    if isinstance(entry, dict):
        if "value" in entry:
            return entry["value"]
        return None
    return entry


def _dollars_to_nonneg_cents(val: Any) -> int:
    if val is None or val == "":
        return 0
    cents = parse_cents(str(val))
    return abs(cents) if cents < 0 else cents


def _looks_like_price_token(token: str) -> bool:
    """Require currency symbol or decimal point so bare quantity integers like '1' aren't parsed as $1.00."""
    cleaned = token.strip()
    return "$" in cleaned or "." in cleaned


def _normalize_sign_chars(text: str) -> str:
    return text.replace("\u2212", "-").replace("\u2013", "-")


def _infer_line_item_type(name: str, total_cents: int, *, force_deduction: bool = False) -> str:
    if _ADJUSTMENT_KEYWORDS_RE.search(name):
        return "adjustment"
    if force_deduction or total_cents < 0:
        return "discount"
    return "item"


def _parse_clairic_line_item(raw: Any, *, force_deduction: bool = False) -> LineItemInput | None:
    if isinstance(raw, dict):
        name = str(raw.get("name") or "").strip()
        if not name:
            return None
        qty = float(raw.get("quantity", 1.0))
        qty = qty if qty > 0 else 1.0
        total_raw = raw.get("total_cents")
        if total_raw is not None:
            total_cents = int(total_raw)
        elif raw.get("total") is not None:
            total_cents = parse_cents(_normalize_sign_chars(str(raw["total"])))
        else:
            return None
        if total_cents == 0:
            return None
        if force_deduction and total_cents > 0:
            total_cents = -total_cents
        raw_type = str(raw.get("item_type") or "").strip().lower()
        if raw_type in ("item", "tax", "tip", "discount", "adjustment"):
            item_type = raw_type
        else:
            item_type = _infer_line_item_type(name, total_cents, force_deduction=force_deduction)
        return LineItemInput(
            name=name,
            quantity=qty,
            unit_price_cents=int(round(total_cents / qty)) if qty > 0 else total_cents,
            total_cents=total_cents,
            item_type=item_type,  # type: ignore[arg-type]
        )

    text = _normalize_sign_chars(str(raw).strip())
    if not text:
        return None

    # Pipe-delimited format: "Description | $price" or "Description | qty | $price"
    if "|" in text:
        parts = [p.strip() for p in text.split("|")]
        if len(parts) >= 3:
            name = parts[0]
            price_token = parts[2]
            if not _looks_like_price_token(price_token):
                return None
            try:
                qty = float(parts[1])
                if qty <= 0:
                    qty = 1.0
            except ValueError:
                qty = 1.0
            try:
                total_cents = parse_cents(price_token)
            except ValueError:
                return None
            if force_deduction and total_cents > 0:
                total_cents = -total_cents
            if name and total_cents != 0:
                item_type = _infer_line_item_type(name, total_cents, force_deduction=force_deduction)
                return LineItemInput(
                    name=name,
                    quantity=qty,
                    unit_price_cents=int(round(total_cents / qty)),
                    total_cents=total_cents,
                    item_type=item_type,  # type: ignore[arg-type]
                )
        elif len(parts) == 2:
            name = parts[0]
            price_token = parts[1]
            if not _looks_like_price_token(price_token):
                return None
            try:
                total_cents = parse_cents(price_token)
            except ValueError:
                return None
            if force_deduction and total_cents > 0:
                total_cents = -total_cents
            if name and total_cents != 0:
                item_type = _infer_line_item_type(name, total_cents, force_deduction=force_deduction)
                return LineItemInput(
                    name=name,
                    quantity=1.0,
                    unit_price_cents=total_cents,
                    total_cents=total_cents,
                    item_type=item_type,  # type: ignore[arg-type]
                )

    # Fallback: "Item Name $12.50", "Delivery Discount -$4.49", or "Item Name - 12.50"
    m = _TRAILING_AMOUNT_RE.match(text)
    if m:
        name = m.group(1).strip(" -:")
        price_token = m.group(2)
        if not _looks_like_price_token(price_token):
            return None
        try:
            total_cents = parse_cents(price_token)
        except ValueError:
            return None
        if force_deduction and total_cents > 0:
            total_cents = -total_cents
        if name and total_cents != 0:
            item_type = _infer_line_item_type(name, total_cents, force_deduction=force_deduction)
            return LineItemInput(
                name=name,
                quantity=1.0,
                unit_price_cents=total_cents,
                total_cents=total_cents,
                item_type=item_type,  # type: ignore[arg-type]
            )
    return None


def _mime_to_image_format(mime_type: str) -> str:
    subtype = mime_type.split(";")[0].strip().lower().split("/")[-1]
    if subtype == "jpg":
        return "jpeg"
    if subtype in ("jpeg", "png", "webp"):
        return subtype
    return "png"


def render_pdf_to_pngs_and_text(
    pdf_bytes: bytes,
    *,
    max_pages: int = MAX_CLAIRIC_PAGES,
    scale: float = 2.0,
) -> tuple[list[bytes], str]:
    """Render PDF pages to PNG bytes and extract embedded digital text (for lossless numbers)."""
    try:
        pdf = pdfium.PdfDocument(pdf_bytes)
    except Exception as exc:
        logger.error("Failed to open PDF for rendering: %s", exc)
        raise ExtractionError(f"Failed to read PDF receipt: {exc}") from exc

    try:
        num_pages = len(pdf)
        if num_pages == 0:
            raise ExtractionError("Uploaded PDF has 0 pages.")

        if num_pages <= max_pages:
            page_indices = list(range(num_pages))
        else:
            # Keep first (max_pages - 1) pages + final page (where totals/tax/tip appear)
            page_indices = [*range(max_pages - 1), num_pages - 1]
            logger.warning(
                "PDF has %d pages (Clairic limit is %d images); rendering pages %s",
                num_pages,
                max_pages,
                [i + 1 for i in page_indices],
            )

        png_pages: list[bytes] = []
        text_chunks: list[str] = []
        for idx in page_indices:
            page = pdf[idx]
            try:
                bitmap = page.render(scale=scale)
                try:
                    pil_image = bitmap.to_pil()
                    buf = io.BytesIO()
                    pil_image.save(buf, format="PNG", optimize=True)
                    png_pages.append(buf.getvalue())
                finally:
                    bitmap.close()

                try:
                    textpage = page.get_textpage()
                    try:
                        page_text = textpage.get_text_range().strip()
                    finally:
                        textpage.close()
                    if page_text:
                        text_chunks.append(f"--- Page {idx + 1} ---\n{page_text}")
                except Exception:
                    pass
            finally:
                page.close()

        embedded_text = "\n\n".join(text_chunks)
        logger.info(
            "Rendered PDF receipt: total_pages=%d rendered_pages=%s png_sizes=%s embedded_text_chars=%d",
            num_pages,
            [i + 1 for i in page_indices],
            [len(b) for b in png_pages],
            len(embedded_text),
        )
        return png_pages, embedded_text
    except ExtractionError:
        raise
    except Exception as exc:
        logger.exception("Unexpected error rendering PDF pages")
        raise ExtractionError(f"Failed to render PDF receipt pages: {exc}") from exc
    finally:
        pdf.close()


def render_pdf_to_pngs(
    pdf_bytes: bytes,
    *,
    max_pages: int = MAX_CLAIRIC_PAGES,
    scale: float = 2.0,
) -> list[bytes]:
    png_pages, _ = render_pdf_to_pngs_and_text(pdf_bytes, max_pages=max_pages, scale=scale)
    return png_pages


def extract_pdf_text(pdf_bytes: bytes) -> str:
    """Extract embedded digital text across all PDF pages without rendering bitmaps."""
    try:
        pdf = pdfium.PdfDocument(pdf_bytes)
    except Exception:
        return ""
    try:
        chunks: list[str] = []
        for idx in range(len(pdf)):
            page = pdf[idx]
            try:
                textpage = page.get_textpage()
                try:
                    page_text = textpage.get_text_range().strip()
                finally:
                    textpage.close()
                if page_text:
                    chunks.append(f"--- Page {idx + 1} ---\n{page_text}")
            except Exception:
                pass
            finally:
                page.close()
        return "\n\n".join(chunks)
    finally:
        pdf.close()


def _parse_uber_date(text: str) -> date | None:
    for match in _UBER_DATE_RE.finditer(text):
        raw = match.group(1).replace("Sept", "Sep").replace(".", "")
        for fmt in ("%b %d, %Y", "%B %d, %Y"):
            try:
                return datetime.strptime(raw, fmt).date()
            except ValueError:
                continue
    return None


def _parse_uber_currency_token(token: str) -> tuple[int, str | None]:
    cleaned = _normalize_sign_chars(token.strip())
    detected_cur: str | None = None
    upper = cleaned.upper()
    if "CA$" in upper:
        detected_cur = "CAD"
        cleaned = re.sub(r"CA\$", "$", cleaned, flags=re.IGNORECASE)
    elif "US$" in upper:
        detected_cur = "USD"
        cleaned = re.sub(r"US\$", "$", cleaned, flags=re.IGNORECASE)
    return parse_cents(cleaned), detected_cur


def try_parse_uber_eats_pdf_text(embedded_text: str) -> ExtractedReceiptData | None:
    """Deterministically parse digital Uber Eats PDF text when penny-exact math holds."""
    if not embedded_text or not embedded_text.strip():
        return None

    lower_blob = embedded_text.lower()
    if not (
        "here's your receipt for " in lower_blob
        or "here\u2019s your receipt for " in lower_blob
        or ("uber delivery" in lower_blob and "item subtotal" in lower_blob)
        or ("uber eats" in lower_blob and "item subtotal" in lower_blob)
    ):
        return None

    raw_lines = [
        _normalize_sign_chars(ln.strip())
        for ln in embedded_text.splitlines()
        if ln.strip() and not ln.strip().startswith("--- Page ")
    ]

    merchant_name: str | None = None
    total_cents: int | None = None
    detected_currency: str | None = None
    card_last4: str | None = None
    subtotal_start_idx: int | None = None
    payments_idx: int | None = None

    for idx, line in enumerate(raw_lines):
        if merchant_name is None:
            m_merch = _UBER_MERCHANT_RE.search(line)
            if m_merch:
                raw_merch = m_merch.group(1).strip()
                # Strip trailing store branch address in parentheses e.g. "Fresh Market (123 King St. W.)"
                cleaned_merch = re.sub(r"\s*\([^)]*\)\s*$", "", raw_merch).strip()
                merchant_name = cleaned_merch or raw_merch

        if total_cents is None:
            m_line = _UBER_BREAKDOWN_LINE_RE.match(line)
            if m_line and m_line.group(1).strip().lower() == "total":
                try:
                    c, cur = _parse_uber_currency_token(m_line.group(2))
                    if c > 0:
                        total_cents = c
                        if cur:
                            detected_currency = cur
                except ValueError:
                    pass

        if subtotal_start_idx is None:
            m_line = _UBER_BREAKDOWN_LINE_RE.match(line)
            if m_line and m_line.group(1).strip().lower() in ("item subtotal", "subtotal", "order subtotal"):
                subtotal_start_idx = idx

        if payments_idx is None and line.lower() == "payments":
            payments_idx = idx

    if total_cents is None or subtotal_start_idx is None:
        return None

    end_idx = payments_idx if (payments_idx is not None and payments_idx > subtotal_start_idx) else len(raw_lines)
    breakdown_lines = raw_lines[subtotal_start_idx:end_idx]

    # Extract card last 4/5 from Payments section (or anywhere if not split)
    payment_scan = raw_lines[payments_idx:] if payments_idx is not None else raw_lines
    for line in payment_scan:
        m_card = _UBER_CARD_RE.search(line)
        if m_card:
            card_last4 = m_card.group(1)
            break

    charges_and_adj: list[LineItemInput] = []
    discounts: list[LineItemInput] = []
    taxes: list[LineItemInput] = []
    tips: list[LineItemInput] = []

    i = 0
    while i < len(breakdown_lines):
        line = breakdown_lines[i]
        m_line = _UBER_BREAKDOWN_LINE_RE.match(line)
        if m_line is None and i + 1 < len(breakdown_lines) and _PURE_PRICE_LINE_RE.match(breakdown_lines[i + 1]):
            m_line = _UBER_BREAKDOWN_LINE_RE.match(f"{line} {breakdown_lines[i + 1]}")
            if m_line is not None:
                i += 1
        i += 1
        if m_line is None:
            continue

        name = m_line.group(1).strip()
        if not name or _SUMMARY_BANNER_RE.search(name):
            continue
        try:
            cents, cur = _parse_uber_currency_token(m_line.group(2))
        except ValueError:
            continue
        if cur and detected_currency is None:
            detected_currency = cur
        if cents == 0:
            continue

        norm = re.sub(r"[^a-z\s]", "", name.lower()).strip()
        norm = re.sub(r"\s+", " ", norm)
        if norm in ("total", "grand total", "order total", "amount due"):
            continue

        if norm in _TAX_LINE_NAMES:
            taxes.append(
                LineItemInput(
                    name=name,
                    quantity=1.0,
                    unit_price_cents=cents,
                    total_cents=cents,
                    item_type="tax",
                )
            )
        elif norm in _TIP_LINE_NAMES:
            tips.append(
                LineItemInput(
                    name=name,
                    quantity=1.0,
                    unit_price_cents=cents,
                    total_cents=cents,
                    item_type="tip",
                )
            )
        else:
            item_type = _infer_line_item_type(name, cents)
            li = LineItemInput(
                name=name,
                quantity=1.0,
                unit_price_cents=cents,
                total_cents=cents,
                item_type=item_type,  # type: ignore[arg-type]
            )
            if item_type == "discount":
                discounts.append(li)
            else:
                charges_and_adj.append(li)

    line_items = [*charges_and_adj, *discounts, *taxes, *tips]
    if not line_items or sum(li.total_cents for li in line_items) != total_cents:
        return None

    subtotal_cents, discount_cents, tax_cents, tip_cents = _reconcile_summary_from_lines(
        line_items=line_items,
        subtotal_cents=0,
        discount_cents=0,
        tax_cents=0,
        tip_cents=0,
        total_cents=total_cents,
    )
    if (subtotal_cents - discount_cents + tax_cents + tip_cents) != total_cents:
        return None

    receipt_date = _parse_uber_date(embedded_text) or date.today()
    if detected_currency is None:
        detected_currency = "USD" if "united states" in lower_blob else "CAD"

    final_merchant = merchant_name or "Uber Eats"
    raw_json = json.dumps(
        {
            "parser": "uber_eats_pdf_deterministic",
            "source": "Uber Eats",
            "merchant_name": final_merchant,
            "receipt_date": receipt_date.isoformat(),
            "card_last4": card_last4,
            "currency": detected_currency,
            "subtotal_cents": subtotal_cents,
            "discount_cents": discount_cents,
            "tax_cents": tax_cents,
            "tip_cents": tip_cents,
            "total_cents": total_cents,
        }
    )

    return ExtractedReceiptData(
        merchant_name=final_merchant,
        receipt_date=receipt_date,
        card_last4=card_last4,
        currency=detected_currency,
        subtotal_cents=subtotal_cents,
        discount_cents=discount_cents,
        tax_cents=tax_cents,
        tip_cents=tip_cents,
        total_cents=total_cents,
        line_items=line_items,
        raw_ocr_json=raw_json,
    )


def try_parse_uber_eats_pdf(pdf_bytes: bytes) -> ExtractedReceiptData | None:
    """Fast-path deterministic parser for digital Uber Eats PDF receipts."""
    embedded_text = extract_pdf_text(pdf_bytes)
    return try_parse_uber_eats_pdf_text(embedded_text)


def _prepare_clairic_image_bytes(file_bytes: bytes, mime_type: str) -> tuple[str, bytes]:
    """Ensure image bytes are PNG, JPEG, or WebP (transcoding unsupported formats like GIF to PNG)."""
    ct = mime_type.split(";")[0].strip().lower()
    subtype = ct.split("/")[-1]
    if subtype in ("jpeg", "jpg"):
        return "jpeg", file_bytes
    if subtype in ("png", "webp"):
        return subtype, file_bytes

    try:
        with Image.open(io.BytesIO(file_bytes)) as img:
            buf = io.BytesIO()
            img.convert("RGB").save(buf, format="PNG", optimize=True)
            return "png", buf.getvalue()
    except Exception as exc:
        raise ExtractionError(f"Unsupported or unreadable image format ({mime_type}): {exc}") from exc


def build_openrouter_clairic_payload(
    image_bytes: bytes,
    mime_type: str,
    model: str = "cloudflare/clairic",
    reference_date: date | None = None,
) -> dict[str, Any]:
    """Build the OpenRouter /api/alpha/extractions payload for cloudflare/clairic (rendering PDFs to PNG + text)."""
    ct = mime_type.split(";")[0].strip().lower()
    assets: dict[str, dict[str, str]] = {}
    embedded_text = ""

    if ct == "application/pdf":
        png_pages, embedded_text = render_pdf_to_pngs_and_text(image_bytes)
        if len(png_pages) == 1:
            assets["receipt"] = {
                "type": "image",
                "format": "png",
                "data_base64": base64.b64encode(png_pages[0]).decode("ascii"),
            }
        else:
            for idx, page_png in enumerate(png_pages, start=1):
                assets[f"receipt_page_{idx}"] = {
                    "type": "image",
                    "format": "png",
                    "data_base64": base64.b64encode(page_png).decode("ascii"),
                }
    else:
        img_format, prepared_bytes = _prepare_clairic_image_bytes(image_bytes, ct)
        assets["receipt"] = {
            "type": "image",
            "format": img_format,
            "data_base64": base64.b64encode(prepared_bytes).decode("ascii"),
        }

    asset_refs = ", ".join(assets.keys())
    state_text = (
        f"Extract receipt fields from {asset_refs}: merchant name, purchase date, "
        "payment card last 4 or 5 digits, 3-letter currency code, subtotal (net of items, fees, "
        "and adjustments before discounts), promotional discounts, tax, tip, final total, "
        "each priced charge/fee/adjustment line, and each individual deduction/discount/promotion line separately."
    )
    if embedded_text:
        state_text = f"{state_text}\n\nExtracted PDF text:\n{embedded_text[:12000]}"

    return {
        "model": model,
        "reference_date": (reference_date or date.today()).isoformat(),
        "state": state_text,
        "assets": assets,
        "fields": _CLAIRIC_FIELDS,
    }


def build_clairic_payload(image_bytes: bytes, mime_type: str) -> dict[str, Any]:
    """Build the Cloudflare Workers AI Clairic request payload for receipt extraction."""
    ct = mime_type.split(";")[0].strip().lower()
    if ct == "application/pdf":
        png_pages = render_pdf_to_pngs(image_bytes)
        images = [
            f"data:image/png;base64,{base64.b64encode(p).decode('ascii')}"
            for p in png_pages
        ]
    else:
        img_format, prepared_bytes = _prepare_clairic_image_bytes(image_bytes, ct)
        b64 = base64.b64encode(prepared_bytes).decode("ascii")
        images = [f"data:image/{img_format};base64,{b64}"]
    return {
        "state": _CLAIRIC_STATE_PROMPT,
        "images": images,
        "fields": _CLAIRIC_FIELDS,
    }


_SUMMARY_LINE_EXACT_NAMES = frozenset(
    {
        "tip",
        "tips",
        "gratuity",
        "courier tip",
        "driver tip",
        "tax",
        "taxes",
        "hst",
        "gst",
        "pst",
        "qst",
        "sales tax",
        "discount",
        "discounts",
        "total",
        "grand total",
        "order total",
        "amount due",
        "subtotal",
        "sub total",
    }
)


def _is_redundant_summary_line(item: LineItemInput) -> bool:
    """Detect tip/tax/discount/grand-total/banner rows emitted inside line_items so they aren't double-counted."""
    if _SUMMARY_BANNER_RE.search(item.name):
        return True
    norm = re.sub(r"[^a-z\s]", "", item.name.lower()).strip()
    norm = re.sub(r"\s+", " ", norm)
    return norm in _SUMMARY_LINE_EXACT_NAMES


def _reconcile_summary_from_lines(
    *,
    line_items: list[LineItemInput],
    subtotal_cents: int,
    discount_cents: int,
    tax_cents: int,
    tip_cents: int,
    total_cents: int,
) -> tuple[int, int, int, int]:
    """When extracted line items sum exactly to total_cents, derive consistent summary fields."""
    if not line_items or sum(li.total_cents for li in line_items) != total_cents:
        return subtotal_cents, discount_cents, tax_cents, tip_cents

    derived_subtotal = sum(
        li.total_cents for li in line_items if li.item_type in ("item", "adjustment")
    )
    derived_discount = sum(
        -li.total_cents for li in line_items if li.item_type == "discount" and li.total_cents < 0
    )
    # Any positive discount row stays in subtotal so algebra holds identically
    derived_subtotal += sum(
        li.total_cents for li in line_items if li.item_type == "discount" and li.total_cents > 0
    )
    derived_tax = sum(li.total_cents for li in line_items if li.item_type == "tax")
    derived_tip = sum(li.total_cents for li in line_items if li.item_type == "tip")

    if (
        derived_subtotal >= 0
        and derived_discount >= 0
        and derived_tax >= 0
        and derived_tip >= 0
        and (derived_subtotal - derived_discount + derived_tax + derived_tip) == total_cents
    ):
        return derived_subtotal, derived_discount, derived_tax, derived_tip
    return subtotal_cents, discount_cents, tax_cents, tip_cents


def _dedupe_overshoot_items(
    items: list[LineItemInput],
    subtotal_cents: int,
) -> list[LineItemInput]:
    """Deduplicate singleton fee/adjustment duplicates unconditionally, and other duplicates on subtotal overshoot."""
    seen_singleton: set[tuple[str, int]] = set()
    cleaned: list[LineItemInput] = []
    for item in items:
        norm_name = re.sub(r"\s+", " ", item.name.strip().lower())
        key = (norm_name, item.total_cents)
        if norm_name in _SINGLETON_CHARGE_NAMES:
            if key in seen_singleton:
                continue
            seen_singleton.add(key)
        cleaned.append(item)

    if subtotal_cents <= 0:
        return cleaned
    current_sum = sum(i.total_cents for i in cleaned if i.item_type in ("item", "adjustment"))
    if current_sum <= subtotal_cents:
        return cleaned

    seen: set[tuple[str, int]] = set()
    deduped: list[LineItemInput] = []
    for item in cleaned:
        key = (item.name.strip().lower(), item.total_cents)
        if item.item_type in ("item", "adjustment") and key in seen and current_sum > subtotal_cents:
            current_sum -= item.total_cents
            continue
        seen.add(key)
        deduped.append(item)
    return deduped


def _dedupe_overshoot_deductions(
    deductions: list[LineItemInput],
    discount_cents: int,
    charge_sum_cents: int,
    tax_cents: int,
    tip_cents: int,
    total_cents: int,
) -> list[LineItemInput]:
    """Drop duplicate deduction rows when discounts exceed discount_cents or total lines undershoot total_cents."""
    # Pass 1: if discount rows alone exceed summary discount_cents, drop exact duplicate discount rows
    discount_sum = sum(
        -d.total_cents for d in deductions if d.item_type == "discount" and d.total_cents < 0
    )
    if discount_cents > 0 and discount_sum > discount_cents:
        seen_disc: set[tuple[str, int]] = set()
        pass1: list[LineItemInput] = []
        for item in deductions:
            key = (item.name.strip().lower(), item.total_cents)
            if (
                item.item_type == "discount"
                and item.total_cents < 0
                and key in seen_disc
                and discount_sum > discount_cents
            ):
                discount_sum -= -item.total_cents
                continue
            if item.item_type == "discount":
                seen_disc.add(key)
            pass1.append(item)
        deductions = pass1

    # Pass 2: if overall sum still undershoots total_cents, drop any remaining exact duplicate deductions
    current_total = charge_sum_cents + sum(d.total_cents for d in deductions) + tax_cents + tip_cents
    if current_total >= total_cents:
        return deductions

    seen: set[tuple[str, int]] = set()
    deduped: list[LineItemInput] = []
    for item in deductions:
        key = (item.name.strip().lower(), item.total_cents)
        if key in seen and current_total < total_cents:
            current_total -= item.total_cents
            continue
        seen.add(key)
        deduped.append(item)
    return deduped


def _recover_missing_line_from_pdf_text(
    line_items: list[LineItemInput],
    *,
    embedded_text: str,
    subtotal_cents: int,
    discount_cents: int,
    tax_cents: int,
    tip_cents: int,
    total_cents: int,
) -> list[LineItemInput]:
    """If a single printed PDF line (e.g. Adjustments -$8.44) explains the exact line-item gap, recover it."""
    if not embedded_text or not line_items:
        return line_items

    missing_cents = total_cents - sum(li.total_cents for li in line_items)
    if missing_cents == 0:
        return line_items

    summary_delta = total_cents - (subtotal_cents - discount_cents + tax_cents + tip_cents)
    if summary_delta not in (0, missing_cents):
        return line_items

    raw_lines = [
        _normalize_sign_chars(ln.strip())
        for ln in embedded_text.splitlines()
        if ln.strip() and not ln.strip().startswith("--- Page ")
    ]
    candidate_strings: list[str] = list(raw_lines)
    for idx in range(len(raw_lines) - 1):
        if _PURE_PRICE_LINE_RE.match(raw_lines[idx + 1]):
            candidate_strings.append(f"{raw_lines[idx]} {raw_lines[idx + 1]}")

    existing_keys = {(li.name.strip().lower(), li.total_cents) for li in line_items}
    matches: dict[tuple[str, int], LineItemInput] = {}
    for text in candidate_strings:
        parsed = _parse_clairic_line_item(text)
        if parsed is None or parsed.total_cents != missing_cents:
            continue
        if _is_redundant_summary_line(parsed) or _PAYMENT_LINE_RE.search(parsed.name):
            continue
        key = (parsed.name.strip().lower(), parsed.total_cents)
        if key in existing_keys:
            continue
        matches.setdefault(key, parsed)

    if len(matches) != 1:
        return line_items

    recovered = next(iter(matches.values()))
    # Insert right before discount / tax / tip rows so charges & adjustments stay grouped cleanly
    insert_at = len(line_items)
    for idx, li in enumerate(line_items):
        if li.item_type in ("discount", "tax", "tip"):
            insert_at = idx
            break
    return [*line_items[:insert_at], recovered, *line_items[insert_at:]]


def parse_clairic_response(
    resp_data: dict[str, Any],
    *,
    embedded_text: str = "",
) -> ExtractedReceiptData:
    """Parse Cloudflare Workers AI Clairic response (result.answers or answers) into ExtractedReceiptData."""
    raw_json = json.dumps(resp_data)
    inner = resp_data.get("result", resp_data)
    if not isinstance(inner, dict):
        raise ValueError("Unexpected Clairic response format: 'result' is not an object")
    answers = inner.get("answers", inner)
    if not isinstance(answers, dict):
        raise ValueError("Unexpected Clairic response format: 'answers' is not an object")

    merchant_raw = _clairic_field_value(answers, "merchant_name")
    merchant_name = str(merchant_raw).strip() if merchant_raw else "Unknown Merchant"

    date_raw = _clairic_field_value(answers, "receipt_date")
    if date_raw:
        receipt_date = date.fromisoformat(str(date_raw).strip()[:10])
    else:
        receipt_date = date.today()

    card_last4 = _extract_last4(_clairic_field_value(answers, "card_last4"))

    cur_raw = _clairic_field_value(answers, "currency")
    currency = str(cur_raw).strip().upper()[:3] if cur_raw else "CAD"
    if len(currency) != 3:
        currency = "CAD"

    subtotal_cents = _dollars_to_nonneg_cents(_clairic_field_value(answers, "subtotal"))
    discount_cents = _dollars_to_nonneg_cents(_clairic_field_value(answers, "discount"))
    tax_cents = _dollars_to_nonneg_cents(_clairic_field_value(answers, "tax"))
    tip_cents = _dollars_to_nonneg_cents(_clairic_field_value(answers, "tip"))
    total_raw = _clairic_field_value(answers, "total")
    total_cents = max(1, _dollars_to_nonneg_cents(total_raw))

    # If subtotal was omitted by OCR on a no-tax/no-tip receipt, default subtotal to total
    if subtotal_cents == 0 and tax_cents == 0 and tip_cents == 0 and discount_cents == 0:
        subtotal_cents = total_cents

    raw_items_val = _clairic_field_value(answers, "line_items")
    line_items: list[LineItemInput] = []
    if isinstance(raw_items_val, list):
        for raw_item in raw_items_val:
            parsed_item = _parse_clairic_line_item(raw_item)
            if parsed_item is not None and not _is_redundant_summary_line(parsed_item):
                line_items.append(parsed_item)

    # Parse individual negative deductions (adjustments, delivery discounts, membership benefits, promos)
    raw_deductions_val = _clairic_field_value(answers, "deductions")
    deduction_items: list[LineItemInput] = []
    if isinstance(raw_deductions_val, list):
        existing_keys = {(li.name.strip().lower(), li.total_cents) for li in line_items}
        for raw_ded in raw_deductions_val:
            parsed_ded = _parse_clairic_line_item(raw_ded, force_deduction=True)
            if parsed_ded is None or _is_redundant_summary_line(parsed_ded):
                continue
            ded_key = (parsed_ded.name.strip().lower(), parsed_ded.total_cents)
            if ded_key in existing_keys:
                continue
            # If line_items mistakenly captured the same adjustment with a positive sign, replace it
            flipped_key = (parsed_ded.name.strip().lower(), -parsed_ded.total_cents)
            if parsed_ded.item_type == "adjustment" and flipped_key in existing_keys:
                line_items = [
                    li for li in line_items if (li.name.strip().lower(), li.total_cents) != flipped_key
                ]
                existing_keys.discard(flipped_key)
            deduction_items.append(parsed_ded)

    # Deduplicate exact duplicates only if positive/charge sum overshoots subtotal_cents
    line_items = _dedupe_overshoot_items(line_items, subtotal_cents)
    if deduction_items:
        deduction_items = _dedupe_overshoot_deductions(
            deduction_items,
            discount_cents,
            sum(li.total_cents for li in line_items),
            tax_cents,
            tip_cents,
            total_cents,
        )
        line_items.extend(deduction_items)

    # Append balancing fallback Discount (only when no individual discount rows exist) / Tax / Tip
    if line_items:
        existing_types = {li.item_type for li in line_items}
        if discount_cents > 0 and "discount" not in existing_types:
            line_items.append(
                LineItemInput(
                    name="Discount",
                    quantity=1.0,
                    unit_price_cents=-discount_cents,
                    total_cents=-discount_cents,
                    item_type="discount",
                )
            )
        if tax_cents > 0 and "tax" not in existing_types:
            line_items.append(
                LineItemInput(
                    name="Tax",
                    quantity=1.0,
                    unit_price_cents=tax_cents,
                    total_cents=tax_cents,
                    item_type="tax",
                )
            )
        if tip_cents > 0 and "tip" not in existing_types:
            line_items.append(
                LineItemInput(
                    name="Tip",
                    quantity=1.0,
                    unit_price_cents=tip_cents,
                    total_cents=tip_cents,
                    item_type="tip",
                )
            )

    line_items = _recover_missing_line_from_pdf_text(
        line_items,
        embedded_text=embedded_text,
        subtotal_cents=subtotal_cents,
        discount_cents=discount_cents,
        tax_cents=tax_cents,
        tip_cents=tip_cents,
        total_cents=total_cents,
    )

    subtotal_cents, discount_cents, tax_cents, tip_cents = _reconcile_summary_from_lines(
        line_items=line_items,
        subtotal_cents=subtotal_cents,
        discount_cents=discount_cents,
        tax_cents=tax_cents,
        tip_cents=tip_cents,
        total_cents=total_cents,
    )

    return ExtractedReceiptData(
        merchant_name=merchant_name,
        receipt_date=receipt_date,
        card_last4=card_last4,
        currency=currency,
        subtotal_cents=subtotal_cents,
        discount_cents=discount_cents,
        tax_cents=tax_cents,
        tip_cents=tip_cents,
        total_cents=total_cents,
        line_items=line_items,
        raw_ocr_json=raw_json,
    )


class OpenRouterClairicExtractor:
    """OpenRouter Alpha Extractions API adapter for cloudflare/clairic."""

    def __init__(
        self,
        settings: Settings,
        timeout_seconds: float = 60.0,
        transport: httpx.BaseTransport | None = None,
    ) -> None:
        self._model = settings.vision_model or "cloudflare/clairic"
        self._api_key = settings.vision_api_key
        base = (settings.vision_api_base_url or "https://openrouter.ai/api/alpha/extractions").rstrip("/")
        if base.endswith("/extractions"):
            self._endpoint = base
        elif base.endswith("/api/alpha"):
            self._endpoint = f"{base}/extractions"
        else:
            self._endpoint = f"{base}/api/alpha/extractions"
        self._timeout = timeout_seconds
        self._transport = transport

    @property
    def endpoint(self) -> str:
        return self._endpoint

    def extract(self, image_bytes: bytes, mime_type: str) -> ExtractedReceiptData:
        if mime_type.split(";")[0].strip().lower() == "application/pdf":
            deterministic = try_parse_uber_eats_pdf(image_bytes)
            if deterministic is not None:
                logger.info(
                    "Parsed digital Uber Eats PDF deterministically: merchant=%r date=%s total_cents=%d line_items=%d",
                    deterministic.merchant_name,
                    deterministic.receipt_date.isoformat(),
                    deterministic.total_cents,
                    len(deterministic.line_items),
                )
                return deterministic

        if not self._api_key or self._api_key.startswith("replace-"):
            msg = (
                "OpenRouter API key is not configured. "
                "Set OPENROUTER_API_KEY (or VISION_API_KEY) in your .env file."
            )
            logger.error("OpenRouter Clairic aborted: %s", msg)
            raise ExtractionError(msg)

        payload = build_openrouter_clairic_payload(
            image_bytes=image_bytes,
            mime_type=mime_type,
            model=self._model,
        )
        assets_dict = payload["assets"]
        asset_summary = {k: f"{v['type']}/{v['format']}" for k, v in assets_dict.items()}
        headers = {
            "Authorization": f"Bearer {self._api_key}",
            "Content-Type": "application/json",
            "X-Title": "Tjhelete",
        }
        logger.info(
            "Calling OpenRouter Clairic: endpoint=%s model=%s assets=%s raw_bytes=%d",
            self._endpoint,
            self._model,
            asset_summary,
            len(image_bytes),
        )
        t0 = time.monotonic()
        try:
            with httpx.Client(timeout=self._timeout, transport=self._transport) as client:
                resp = client.post(self._endpoint, headers=headers, json=payload)
        except httpx.TimeoutException as exc:
            elapsed_ms = int((time.monotonic() - t0) * 1000)
            logger.error(
                "OpenRouter Clairic timed out after %dms (endpoint=%s): %s",
                elapsed_ms,
                self._endpoint,
                exc,
            )
            raise ExtractionError(f"OpenRouter Clairic request timed out after {elapsed_ms}ms") from exc
        except httpx.RequestError as exc:
            logger.error(
                "OpenRouter Clairic network error (endpoint=%s): %s",
                self._endpoint,
                exc,
            )
            raise ExtractionError(f"OpenRouter Clairic network error: {exc}") from exc

        elapsed_ms = int((time.monotonic() - t0) * 1000)
        if resp.is_error:
            detail = _extract_upstream_error_detail(resp)
            logger.error(
                "OpenRouter Clairic HTTP %d in %dms (endpoint=%s, model=%s): %s | raw_body=%s",
                resp.status_code,
                elapsed_ms,
                self._endpoint,
                self._model,
                detail,
                resp.text[:1000],
            )
            raise ExtractionError(
                f"OpenRouter Clairic HTTP {resp.status_code}: {detail}",
                status_code=resp.status_code,
            )

        try:
            resp_data = resp.json()
        except ValueError as exc:
            logger.error(
                "OpenRouter Clairic returned non-JSON body (HTTP %d in %dms): %s",
                resp.status_code,
                elapsed_ms,
                resp.text[:1000],
            )
            raise ExtractionError(f"OpenRouter Clairic returned invalid JSON: {exc}") from exc

        logger.debug("OpenRouter Clairic raw JSON response: %s", json.dumps(resp_data)[:2000])

        if isinstance(resp_data, dict) and "error" in resp_data:
            logger.error("OpenRouter Clairic error payload: %s", resp_data["error"])
            raise ExtractionError(f"OpenRouter Clairic error: {resp_data['error']}")

        _pdf_text_marker = "\n\nExtracted PDF text:\n"
        state_str = str(payload.get("state") or "")
        embedded_text = (
            state_str.split(_pdf_text_marker, 1)[1] if _pdf_text_marker in state_str else ""
        )

        try:
            extracted = parse_clairic_response(resp_data, embedded_text=embedded_text)
        except Exception as exc:
            logger.exception(
                "Failed to parse OpenRouter Clairic response (HTTP %d in %dms). Raw payload: %s",
                resp.status_code,
                elapsed_ms,
                json.dumps(resp_data)[:1500],
            )
            raise ExtractionError(f"Failed to parse Clairic response: {exc}") from exc

        logger.info(
            "OpenRouter Clairic succeeded in %dms: merchant=%r date=%s total_cents=%d line_items=%d",
            elapsed_ms,
            extracted.merchant_name,
            extracted.receipt_date.isoformat(),
            extracted.total_cents,
            len(extracted.line_items),
        )
        return extracted


class CloudflareClairicExtractor:
    """Cloudflare Workers AI Clairic structured extraction adapter."""

    def __init__(
        self,
        settings: Settings,
        timeout_seconds: float = 60.0,
        transport: httpx.BaseTransport | None = None,
    ) -> None:
        self._model = settings.vision_model or "@cf/cloudflare/clairic"
        self._api_token = settings.cloudflare_api_token or settings.vision_api_key
        if settings.cloudflare_account_id:
            self._endpoint = (
                f"https://api.cloudflare.com/client/v4/accounts/"
                f"{settings.cloudflare_account_id}/ai/run/{self._model}"
            )
        else:
            base = settings.vision_api_base_url.rstrip("/")
            if base.endswith(self._model):
                self._endpoint = base
            else:
                self._endpoint = f"{base}/{self._model}"
        self._timeout = timeout_seconds
        self._transport = transport

    @property
    def endpoint(self) -> str:
        return self._endpoint

    def extract(self, image_bytes: bytes, mime_type: str) -> ExtractedReceiptData:
        if mime_type.split(";")[0].strip().lower() == "application/pdf":
            deterministic = try_parse_uber_eats_pdf(image_bytes)
            if deterministic is not None:
                logger.info(
                    "Parsed digital Uber Eats PDF deterministically: merchant=%r date=%s total_cents=%d line_items=%d",
                    deterministic.merchant_name,
                    deterministic.receipt_date.isoformat(),
                    deterministic.total_cents,
                    len(deterministic.line_items),
                )
                return deterministic

        if not self._api_token or self._api_token.startswith("replace-"):
            msg = (
                "Cloudflare API token is not configured. "
                "Set CLOUDFLARE_API_TOKEN in your .env file."
            )
            logger.error("Cloudflare Clairic aborted: %s", msg)
            raise ExtractionError(msg)

        payload = build_clairic_payload(image_bytes, mime_type)
        headers = {
            "Authorization": f"Bearer {self._api_token}",
            "Content-Type": "application/json",
        }
        logger.info(
            "Calling Cloudflare Clairic: endpoint=%s model=%s mime=%s raw_bytes=%d",
            self._endpoint,
            self._model,
            mime_type,
            len(image_bytes),
        )
        t0 = time.monotonic()
        try:
            with httpx.Client(timeout=self._timeout, transport=self._transport) as client:
                resp = client.post(self._endpoint, headers=headers, json=payload)
        except httpx.RequestError as exc:
            logger.error("Cloudflare Clairic network error (endpoint=%s): %s", self._endpoint, exc)
            raise ExtractionError(f"Cloudflare Clairic network error: {exc}") from exc

        elapsed_ms = int((time.monotonic() - t0) * 1000)
        if resp.is_error:
            detail = _extract_upstream_error_detail(resp)
            logger.error(
                "Cloudflare Clairic HTTP %d in %dms (endpoint=%s): %s | raw_body=%s",
                resp.status_code,
                elapsed_ms,
                self._endpoint,
                detail,
                resp.text[:1000],
            )
            raise ExtractionError(
                f"Cloudflare Clairic HTTP {resp.status_code}: {detail}",
                status_code=resp.status_code,
            )

        resp_data = resp.json()
        if isinstance(resp_data, dict) and resp_data.get("success") is False:
            errors = resp_data.get("errors") or []
            logger.error("Cloudflare Clairic error payload: %s", errors)
            raise ExtractionError(f"Cloudflare Clairic error: {errors}")

        _pdf_text_marker = "\n\nExtracted PDF text:\n"
        state_str = str(payload.get("state") or "")
        embedded_text = (
            state_str.split(_pdf_text_marker, 1)[1] if _pdf_text_marker in state_str else ""
        )

        try:
            extracted = parse_clairic_response(resp_data, embedded_text=embedded_text)
        except Exception as exc:
            logger.exception(
                "Failed to parse Cloudflare Clairic response. Raw payload: %s",
                json.dumps(resp_data)[:1500],
            )
            raise ExtractionError(f"Failed to parse Clairic response: {exc}") from exc

        logger.info(
            "Cloudflare Clairic succeeded in %dms: merchant=%r date=%s total_cents=%d line_items=%d",
            elapsed_ms,
            extracted.merchant_name,
            extracted.receipt_date.isoformat(),
            extracted.total_cents,
            len(extracted.line_items),
        )
        return extracted


def _parse_ocr_payload(payload: dict[str, Any], raw_json: str) -> ExtractedReceiptData:
    merchant_name = str(payload.get("merchant_name") or "Unknown Merchant").strip()
    date_str = str(payload.get("receipt_date") or date.today().isoformat()).strip()
    receipt_date = date.fromisoformat(date_str[:10])
    card_last4 = _extract_last4(payload.get("card_last4"))

    currency = str(payload.get("currency") or "CAD").strip().upper()[:3]
    if len(currency) != 3:
        currency = "CAD"

    subtotal_cents = max(0, int(payload.get("subtotal_cents", 0)))
    discount_cents = max(0, int(payload.get("discount_cents", 0)))
    tax_cents = max(0, int(payload.get("tax_cents", 0)))
    tip_cents = max(0, int(payload.get("tip_cents", 0)))
    total_cents = max(1, int(payload.get("total_cents", 1)))

    raw_items = payload.get("line_items") or []
    line_items: list[LineItemInput] = []
    for item in raw_items:
        if not isinstance(item, dict):
            continue
        name = str(item.get("name") or "").strip()
        if not name:
            continue
        qty = float(item.get("quantity", 1.0))
        if qty <= 0:
            qty = 1.0
        item_type = str(item.get("item_type") or "item")
        if item_type not in ("item", "tax", "tip", "discount", "adjustment"):
            item_type = "item"
        line_items.append(
            LineItemInput(
                name=name,
                quantity=qty,
                unit_price_cents=int(item.get("unit_price_cents", item.get("total_cents", 0))),
                total_cents=int(item.get("total_cents", 0)),
                item_type=item_type,  # type: ignore[arg-type]
            )
        )

    subtotal_cents, discount_cents, tax_cents, tip_cents = _reconcile_summary_from_lines(
        line_items=line_items,
        subtotal_cents=subtotal_cents,
        discount_cents=discount_cents,
        tax_cents=tax_cents,
        tip_cents=tip_cents,
        total_cents=total_cents,
    )

    return ExtractedReceiptData(
        merchant_name=merchant_name,
        receipt_date=receipt_date,
        card_last4=card_last4,
        currency=currency,
        subtotal_cents=subtotal_cents,
        discount_cents=discount_cents,
        tax_cents=tax_cents,
        tip_cents=tip_cents,
        total_cents=total_cents,
        line_items=line_items,
        raw_ocr_json=raw_json,
    )


class OpenAIVisionExtractor:
    """OpenAI-compatible Vision HTTP adapter configured via Settings."""

    def __init__(self, settings: Settings, timeout_seconds: float = 60.0) -> None:
        self._base_url = settings.vision_api_base_url.rstrip("/")
        self._api_key = settings.vision_api_key
        self._model = settings.vision_model
        self._timeout = timeout_seconds

    def extract(self, image_bytes: bytes, mime_type: str) -> ExtractedReceiptData:
        b64 = base64.b64encode(image_bytes).decode("ascii")
        data_uri = f"data:{mime_type};base64,{b64}"

        body = {
            "model": self._model,
            "response_format": {"type": "json_object"},
            "messages": [
                {
                    "role": "user",
                    "content": [
                        {"type": "text", "text": _EXTRACTION_PROMPT},
                        {"type": "image_url", "image_url": {"url": data_uri}},
                    ],
                }
            ],
        }
        headers = {
            "Authorization": f"Bearer {self._api_key}",
            "Content-Type": "application/json",
        }

        with httpx.Client(timeout=self._timeout) as client:
            resp = client.post(
                f"{self._base_url}/chat/completions",
                headers=headers,
                json=body,
            )
            resp.raise_for_status()
            resp_data = resp.json()

        content = resp_data["choices"][0]["message"]["content"]
        parsed = json.loads(content)
        return _parse_ocr_payload(parsed, raw_json=content)


def build_default_extractor(settings: Settings) -> ReceiptExtractor:
    """Select OpenRouter Clairic by default, Cloudflare Workers AI Clairic if configured, or OpenAI-compatible."""
    base_lower = settings.vision_api_base_url.lower()
    model_lower = settings.vision_model.lower()

    if settings.cloudflare_account_id and "openrouter" not in base_lower:
        return CloudflareClairicExtractor(settings)
    if "clairic" in model_lower or "openrouter" in base_lower:
        return OpenRouterClairicExtractor(settings)
    return OpenAIVisionExtractor(settings)
