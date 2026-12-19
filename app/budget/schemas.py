from datetime import date, datetime
from typing import Literal
from pydantic import BaseModel, ConfigDict, Field, model_validator

PlanSection = Literal["expenses", "savings"]
RolloverPolicy = Literal["accumulate", "sweep"]
TargetType = Literal["none", "refill", "fixed", "by_date"]
PayeeMatchType = Literal["exact", "prefix", "contains"]
AutofillMode = Literal["underfunded", "copy_last_cycle"]
PlanViewMode = Literal["plan", "actual", "delta"]
AllocationEventType = Literal[
    "inline_assign", "move", "fund_from_plan",
    "autofund_underfunded", "copy_last_cycle",
    "closeout_sweep", "card_reserve_assign", "clear",
]


class StrictModel(BaseModel):
    model_config = ConfigDict(extra="forbid")


# --- Opening Balance Track ---
class OpeningBalanceCreate(StrictModel):
    amount_cents: int
    cutover_date: date
    notes: str | None = None

    @model_validator(mode="after")
    def non_zero(self) -> "OpeningBalanceCreate":
        if self.amount_cents == 0:
            raise ValueError("opening_balance amount_cents cannot be zero")
        return self


# --- Category Groups, Categories & Income Streams ---
class CategoryGroupCreate(StrictModel):
    name: str = Field(min_length=1)
    plan_section: PlanSection
    sort_order: int = 0


class CategoryGroupPatch(StrictModel):
    name: str | None = Field(default=None, min_length=1)
    plan_section: PlanSection | None = None
    sort_order: int | None = None
    archived: bool | None = None


class CategoryGroupResponse(StrictModel):
    id: int
    name: str
    plan_section: PlanSection
    sort_order: int
    archived: bool


class CategoryCreate(StrictModel):
    group_id: int
    name: str = Field(min_length=1)
    rollover_policy: RolloverPolicy = "sweep"
    target_type: TargetType = "none"
    target_cents: int = Field(default=0, ge=0)
    target_date: date | None = None
    sort_order: int = 0

    @model_validator(mode="after")
    def validate_target(self) -> "CategoryCreate":
        if self.target_type == "none" and (self.target_cents != 0 or self.target_date is not None):
            raise ValueError("target_type='none' requires target_cents=0 and target_date=None")
        if self.target_type in ("refill", "fixed") and self.target_date is not None:
            raise ValueError("refill/fixed targets must not set target_date")
        if self.target_type == "by_date" and (self.target_cents <= 0 or self.target_date is None):
            raise ValueError("by_date target requires target_cents > 0 and target_date")
        return self


class CategoryPatch(StrictModel):
    group_id: int | None = None
    name: str | None = Field(default=None, min_length=1)
    rollover_policy: RolloverPolicy | None = None
    target_type: TargetType | None = None
    target_cents: int | None = Field(default=None, ge=0)
    target_date: date | None = None
    sort_order: int | None = None
    archived: bool | None = None


class CategoryResponse(StrictModel):
    id: int
    group_id: int
    name: str
    rollover_policy: RolloverPolicy
    target_type: TargetType
    target_cents: int
    target_date: date | None
    sort_order: int
    archived: bool


class IncomeStreamCreate(StrictModel):
    name: str = Field(min_length=1)
    sort_order: int = 0


class IncomeStreamResponse(StrictModel):
    id: int
    name: str
    sort_order: int
    archived: bool


# --- Transaction Splits ---
class SplitItemInput(StrictModel):
    category_id: int
    amount_cents: int
    notes: str | None = None

    @model_validator(mode="after")
    def non_zero(self) -> "SplitItemInput":
        if self.amount_cents == 0:
            raise ValueError("split amount_cents cannot be zero")
        return self


class TransactionSplitsPut(StrictModel):
    splits: list[SplitItemInput] = Field(min_length=2)


class ReceiptLineItemSplitRequest(StrictModel):
    item_category_map: dict[int, int]  # line_item_id -> category_id


class TransactionSplitResponse(StrictModel):
    id: int
    transaction_id: int
    category_id: int
    category_name: str
    amount_cents: int
    notes: str | None


# --- Active Cycle ZBB Workspace ---
class EnvelopeRowResponse(StrictModel):
    category_id: int
    group_id: int
    name: str
    rollover_policy: RolloverPolicy
    target_type: TargetType
    target_cents: int
    target_date: date | None
    rollover_in_cents: int
    assigned_cents: int
    activity_cents: int
    available_cents: int
    needed_cents: int
    uncovered_credit_overspent_cents: int


class CardReserveResponse(StrictModel):
    account_id: int
    name: str
    card_last4: str | None
    working_balance_cents: int
    assigned_cents: int
    funded_spend_cents: int
    payments_cents: int
    reserve_available_cents: int
    shortfall_cents: int


class AllocationEventResponse(StrictModel):
    id: int
    cycle_key: str
    event_type: AllocationEventType
    from_category_id: int | None
    to_category_id: int | None
    account_id: int | None
    amount_cents: int
    detail: str
    created_at: datetime


class BudgetCycleResponse(StrictModel):
    cycle_key: str
    cycle_start_date: date
    cycle_end_date: date
    source_income_cycle_key: str
    prior_cycle_actual_income_cents: int
    opening_liquid_cash_cents: int
    next_cycle_holding_cents: int
    ready_to_assign_cents: int
    total_assigned_cents: int
    total_activity_cents: int
    total_available_cents: int
    total_underfunded_cents: int
    uncategorized_count: int
    uncategorized_cents: int
    groups: list[CategoryGroupResponse]
    envelopes: list[EnvelopeRowResponse]
    card_reserves: list[CardReserveResponse]
    recent_events: list[AllocationEventResponse]


class AssignmentPutRequest(StrictModel):
    assigned_cents: int


class EnvelopeMoveRequest(StrictModel):
    from_category_id: int
    to_category_id: int
    amount_cents: int = Field(gt=0)

    @model_validator(mode="after")
    def distinct_categories(self) -> "EnvelopeMoveRequest":
        if self.from_category_id == self.to_category_id:
            raise ValueError("from_category_id and to_category_id must differ")
        return self


class CardReserveAssignRequest(StrictModel):
    assigned_cents: int


class AutofillRequest(StrictModel):
    mode: AutofillMode


class SweepRequest(StrictModel):
    category_ids: list[int] | None = None  # None = all positive sweep-policy categories
    destination_category_id: int | None = None  # None = sweep back to Ready to Assign


# --- 12-Cycle Annual Plan ---
class PlanCellUpdateRequest(StrictModel):
    section: Literal["income", "category"]
    row_id: int
    cycle_key: str = Field(pattern=r"^\d{4}-\d{2}$")
    planned_cents: int = Field(ge=0)
    fill_forward_through_month: int | None = Field(default=None, ge=1, le=12)


class AnnualPlanRow(StrictModel):
    row_id: int
    name: str
    section: Literal["income", "expenses", "savings"]
    group_id: int | None = None
    plan_by_month: list[int] = Field(min_length=12, max_length=12)
    actual_by_month: list[int | None] = Field(min_length=12, max_length=12)
    delta_by_month: list[int | None] = Field(min_length=12, max_length=12)


class PerformanceSummary(StrictModel):
    completed_months: int
    income_actual_cents: int
    income_plan_cents: int
    expenses_actual_cents: int
    expenses_plan_cents: int
    savings_actual_cents: int
    savings_plan_cents: int


class AnnualPlanResponse(StrictModel):
    year: int
    cycle_keys: list[str] = Field(min_length=12, max_length=12)
    performance_summary: PerformanceSummary
    income_rows: list[AnnualPlanRow]
    expense_rows: list[AnnualPlanRow]
    savings_rows: list[AnnualPlanRow]
    total_income_plan: list[int]
    total_income_actual: list[int | None]
    available_to_plan: list[int]           # 1-cycle lagged prior-month income!
    available_actual: list[int | None]
    total_expenses_plan: list[int]
    total_expenses_actual: list[int | None]
    total_savings_plan: list[int]
    total_savings_actual: list[int | None]
    unallocated_plan: list[int]            # available_to_plan - expenses - savings
    unallocated_actual: list[int | None]


# --- Payee Auto-Categorization Rules ---
class PayeeRuleCreate(StrictModel):
    match_type: PayeeMatchType
    pattern: str = Field(min_length=1)
    category_id: int
    priority: int = 100


class PayeeRuleResponse(StrictModel):
    id: int
    match_type: PayeeMatchType
    pattern: str
    category_id: int
    category_name: str
    priority: int
