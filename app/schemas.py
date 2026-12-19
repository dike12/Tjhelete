from datetime import date, datetime
from typing import Literal
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from app.budget.schemas import TransactionSplitResponse

Institution = Literal["cibc", "amex", "scotia", "td", "cash", "other"]
AccountType = Literal["chequing", "savings", "credit", "cash"]
AccountScope = Literal["on_budget", "tracking"]
TxType = Literal["expense", "refund", "income", "transfer", "opening_balance"]
TxSource = Literal["manual", "receipt_ocr", "statement_upload"]
ReconStatus = Literal[
    "unmatched_local", "cleared_bank", "reconciled", "manual_final", "voided"
]
LineItemType = Literal["item", "tax", "tip", "discount", "adjustment"]
VarianceType = Literal[
    "none", "tip_variance", "fx_variance",
    "amount_mismatch", "wrong_account", "ambiguous_score"
]
FileFormat = Literal["csv", "ofx", "qfx"]
QueueStatus = Literal["pending", "merged", "inserted_separate"]


class StrictModel(BaseModel):
    model_config = ConfigDict(extra="forbid")


# --- Accounts ---
class AccountCreate(StrictModel):
    name: str = Field(min_length=1)
    institution: Institution
    account_type: AccountType
    account_scope: AccountScope = "on_budget"
    card_last4: str | None = Field(default=None, pattern=r"^\d{4,5}$")
    currency: str = Field(default="CAD", min_length=3, max_length=3)
    opening_balance_cents: int | None = None
    cutover_date: date | None = None


class AccountPatch(StrictModel):
    name: str | None = Field(default=None, min_length=1)
    institution: Institution | None = None
    account_type: AccountType | None = None
    account_scope: AccountScope | None = None
    card_last4: str | None = Field(default=None, pattern=r"^\d{4,5}$")
    currency: str | None = Field(default=None, min_length=3, max_length=3)


class AccountResponse(StrictModel):
    id: int
    name: str
    institution: Institution
    account_type: AccountType
    account_scope: AccountScope = "on_budget"
    card_last4: str | None
    currency: str
    cutover_date: date | None = None
    opening_balance_cents: int | None = None
    working_balance_cents: int = 0
    last_uploaded_at: datetime | None = None
    statement_min_date: date | None = None
    statement_max_date: date | None = None
    recommended_export_start_date: date | None = None


class AccountCoverage(StrictModel):
    account_id: int
    name: str
    institution: Institution
    account_type: AccountType
    statement_max_date: date | None = None


# --- Bank Parser Output Contract ---
class NormalizedBankRow(StrictModel):
    external_tx_id: str = Field(min_length=4)
    posted_date: date
    amount_cents: int
    currency: str = Field(default="CAD", min_length=3, max_length=3)
    merchant_raw: str = Field(min_length=1)
    merchant_normalized: str = Field(min_length=1)

    @field_validator("amount_cents")
    @classmethod
    def non_zero(cls, v: int) -> int:
        if v == 0:
            raise ValueError("amount_cents cannot be zero")
        return v


# --- Duplicate & Matching Candidates ---
class DuplicateCandidate(StrictModel):
    transaction_id: int
    account_id: int | None
    posted_date: date
    amount_cents: int
    merchant_raw: str
    match_score: int
    variance_type: VarianceType


# --- Line Items & Receipts ---
class LineItemInput(StrictModel):
    name: str = Field(min_length=1)
    quantity: float = Field(default=1.0, gt=0)
    unit_price_cents: int
    total_cents: int
    item_type: LineItemType = "item"


class LineItemResponse(LineItemInput):
    id: int


class ReceiptSummary(StrictModel):
    id: int
    image_path: str
    merchant_name: str
    receipt_date: date
    card_last4: str | None
    currency: str
    subtotal_cents: int
    discount_cents: int
    tax_cents: int
    tip_cents: int
    total_cents: int


class ReceiptListItem(StrictModel):
    id: int
    transaction_id: int
    filename: str
    is_pdf: bool
    merchant_name: str
    receipt_date: date
    cycle_key: str
    account_id: int | None
    account_name: str | None
    card_last4: str | None
    category: str | None
    reconciliation_status: ReconStatus
    currency: str
    subtotal_cents: int
    discount_cents: int
    tax_cents: int
    tip_cents: int
    total_cents: int
    notes: str | None
    created_at: datetime
    line_items: list[LineItemResponse] = Field(default_factory=list)


class ReceiptExtractResponse(StrictModel):
    image_sha256: str = Field(min_length=64, max_length=64)
    image_path: str
    merchant_name: str
    receipt_date: date
    card_last4: str | None = Field(default=None, pattern=r"^\d{4,5}$")
    resolved_account_id: int | None = None
    currency: str = Field(default="CAD", min_length=3, max_length=3)
    subtotal_cents: int = Field(ge=0)
    discount_cents: int = Field(default=0, ge=0)
    tax_cents: int = Field(default=0, ge=0)
    tip_cents: int = Field(default=0, ge=0)
    total_cents: int = Field(gt=0)
    line_items: list[LineItemInput]
    raw_ocr_json: str
    math_valid: bool
    math_delta_cents: int
    matched_bank_candidates: list[DuplicateCandidate] = Field(default_factory=list)


class ReceiptConfirmRequest(StrictModel):
    image_sha256: str = Field(min_length=64, max_length=64)
    image_path: str
    account_id: int | None = None
    merchant_name: str = Field(min_length=1)
    receipt_date: date
    card_last4: str | None = Field(default=None, pattern=r"^\d{4,5}$")
    currency: str = Field(default="CAD", min_length=3, max_length=3)
    subtotal_cents: int = Field(ge=0)
    discount_cents: int = Field(default=0, ge=0)
    tax_cents: int = Field(default=0, ge=0)
    tip_cents: int = Field(default=0, ge=0)
    total_cents: int = Field(gt=0)
    category: str | None = None
    category_id: int | None = None
    notes: str | None = None
    line_items: list[LineItemInput]
    raw_ocr_json: str
    attach_to_transaction_id: int | None = None

    @model_validator(mode="after")
    def verify_receipt_math(self) -> "ReceiptConfirmRequest":
        expected = (
            self.subtotal_cents
            - self.discount_cents
            + self.tax_cents
            + self.tip_cents
        )
        if expected != self.total_cents:
            raise ValueError(
                f"Receipt math mismatch: {expected} != total_cents ({self.total_cents})"
            )
        if self.line_items:
            items_sum = sum(i.total_cents for i in self.line_items)
            if items_sum != self.total_cents:
                raise ValueError(
                    f"Line items sum ({items_sum}) != total_cents ({self.total_cents})"
                )
        return self


# --- Transactions ---
class ManualTransactionCreate(StrictModel):
    account_id: int | None = None
    amount_cents: int
    currency: str = Field(default="CAD", min_length=3, max_length=3)
    tx_type: TxType = "expense"
    merchant_raw: str = Field(min_length=1)
    occurred_date: date
    category: str | None = None
    category_id: int | None = None
    notes: str | None = None
    is_cash_final: bool = False
    force_create: bool = False

    @model_validator(mode="after")
    def verify_sign(self) -> "ManualTransactionCreate":
        if self.tx_type == "expense" and self.amount_cents >= 0:
            raise ValueError("expense amount_cents must be negative")
        if self.tx_type in ("refund", "income") and self.amount_cents <= 0:
            raise ValueError(f"{self.tx_type} amount_cents must be positive")
        if self.tx_type in ("transfer", "opening_balance") and self.amount_cents == 0:
            raise ValueError(f"{self.tx_type} amount_cents cannot be zero")
        return self


class TransactionPatch(StrictModel):
    category: str | None = None
    category_id: int | None = None
    notes: str | None = None
    tx_type: TxType | None = None
    cycle_key: str | None = Field(default=None, pattern=r"^\d{4}-\d{2}$")
    cycle_key_locked: bool | None = None
    reconciliation_status: Literal["manual_final", "voided"] | None = None


class RelatedTransactionSummary(StrictModel):
    id: int
    account_id: int | None
    account_name: str | None
    merchant_raw: str
    effective_date: date
    cycle_key: str
    amount_cents: int
    currency: str
    tx_type: TxType


class TransactionResponse(StrictModel):
    id: int
    account_id: int | None
    upload_id: int | None
    external_tx_id: str | None
    amount_cents: int
    original_amount_cents: int | None
    amount_variance_cents: int
    currency: str
    tx_type: TxType
    related_tx_id: int | None
    related_tx: RelatedTransactionSummary | None = None
    merchant_raw: str
    bank_merchant_raw: str | None
    merchant_normalized: str
    category: str | None
    category_id: int | None = None
    occurred_date: date | None
    posted_date: date | None
    effective_date: date
    cycle_key: str
    cycle_key_locked: bool
    source: TxSource
    reconciliation_status: ReconStatus
    is_stale: bool = False
    notes: str | None
    receipt: ReceiptSummary | None = None
    line_items: list[LineItemResponse] = Field(default_factory=list)
    splits: list[TransactionSplitResponse] = Field(default_factory=list)


class ManualTransactionCreateResponse(StrictModel):
    created: bool
    transaction: TransactionResponse | None = None
    duplicate_candidates: list[DuplicateCandidate] = Field(default_factory=list)


# --- Statements & Rollups ---
class StatementUploadSummary(StrictModel):
    upload_id: int
    account_id: int
    filename: str
    file_format: FileFormat
    uploaded_at: datetime
    statement_min_date: date | None
    statement_max_date: date | None
    rows_total: int
    rows_inserted: int
    rows_merged: int
    rows_queued: int
    rows_skipped: int
    refunds_linked: int = 0
    transfers_paired: int = 0


class CycleSummaryResponse(StrictModel):
    cycle_key: str
    cycle_start_date: date
    cycle_end_date: date
    net_spend_cents: int
    earned_income_cents: int
    transfers_net_cents: int
    stale_unmatched_count: int
    pending_queue_count: int
    account_coverage: list[AccountCoverage]


class CycleLedgerResponse(StrictModel):
    summary: CycleSummaryResponse
    transactions: list[TransactionResponse]


# --- Reconciliation Queue ---
class QueueItemResponse(StrictModel):
    id: int
    upload_id: int
    account_id: int
    external_tx_id: str
    posted_date: date
    amount_cents: int
    merchant_raw: str
    candidate_tx_id: int | None
    candidate_transaction: TransactionResponse | None = None
    match_score: int
    variance_type: VarianceType
    match_reasons_json: str
    status: QueueStatus


class QueueMergeRequest(StrictModel):
    target_transaction_id: int
