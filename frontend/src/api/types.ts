export type Institution = "cibc" | "amex" | "scotia" | "td" | "cash" | "other";
export type AccountType = "chequing" | "savings" | "credit" | "cash";
export type AccountScope = "on_budget" | "tracking";
export type TxType = "expense" | "refund" | "income" | "transfer" | "opening_balance";
export type TxSource = "manual" | "receipt_ocr" | "statement_upload";
export type ReconStatus =
  | "unmatched_local"
  | "cleared_bank"
  | "reconciled"
  | "manual_final"
  | "voided";
export type LineItemType = "item" | "tax" | "tip" | "discount" | "adjustment";
export type VarianceType =
  | "none"
  | "tip_variance"
  | "fx_variance"
  | "amount_mismatch"
  | "wrong_account"
  | "ambiguous_score";
export type FileFormat = "csv" | "ofx" | "qfx";
export type QueueStatus = "pending" | "merged" | "inserted_separate";

// --- V2 Budget & Plan Enums ---
export type PlanSection = "expenses" | "savings";
export type RolloverPolicy = "accumulate" | "sweep";
export type TargetType = "none" | "refill" | "fixed" | "by_date";
export type PayeeMatchType = "exact" | "prefix" | "contains";
export type AutofillMode = "underfunded" | "copy_last_cycle";
export type PlanViewMode = "plan" | "actual" | "delta";
export type AllocationEventType =
  | "inline_assign"
  | "move"
  | "fund_from_plan"
  | "autofund_underfunded"
  | "copy_last_cycle"
  | "closeout_sweep"
  | "card_reserve_assign"
  | "clear";

export interface AccountCreate {
  name: string;
  institution: Institution;
  account_type: AccountType;
  account_scope?: AccountScope;
  card_last4?: string | null;
  currency?: string;
  opening_balance_cents?: number | null;
  cutover_date?: string | null;
}

export interface AccountPatch {
  name?: string;
  institution?: Institution;
  account_type?: AccountType;
  account_scope?: AccountScope;
  card_last4?: string | null;
  currency?: string;
}

export interface AccountResponse {
  id: number;
  name: string;
  institution: Institution;
  account_type: AccountType;
  account_scope: AccountScope;
  card_last4: string | null;
  currency: string;
  cutover_date: string | null;
  opening_balance_cents: number | null;
  working_balance_cents: number;
  last_uploaded_at: string | null;
  statement_min_date: string | null;
  statement_max_date: string | null;
  recommended_export_start_date: string | null;
}

export interface OpeningBalanceCreate {
  amount_cents: number;
  cutover_date: string;
  notes?: string | null;
}

export interface AccountCoverage {
  account_id: number;
  name: string;
  institution: Institution;
  account_type: AccountType;
  statement_max_date: string | null;
}

export interface DuplicateCandidate {
  transaction_id: number;
  account_id: number | null;
  posted_date: string;
  amount_cents: number;
  merchant_raw: string;
  match_score: number;
  variance_type: VarianceType;
}

export interface LineItemInput {
  name: string;
  quantity: number;
  unit_price_cents: number;
  total_cents: number;
  item_type: LineItemType;
}

export interface LineItemResponse extends LineItemInput {
  id: number;
}

export interface ReceiptSummary {
  id: number;
  image_path: string;
  merchant_name: string;
  receipt_date: string;
  card_last4: string | null;
  currency: string;
  subtotal_cents: number;
  discount_cents: number;
  tax_cents: number;
  tip_cents: number;
  total_cents: number;
}

export interface ReceiptListItem {
  id: number;
  transaction_id: number;
  filename: string;
  is_pdf: boolean;
  merchant_name: string;
  receipt_date: string;
  cycle_key: string;
  account_id: number | null;
  account_name: string | null;
  card_last4: string | null;
  category: string | null;
  reconciliation_status: ReconStatus;
  currency: string;
  subtotal_cents: number;
  discount_cents: number;
  tax_cents: number;
  tip_cents: number;
  total_cents: number;
  notes: string | null;
  created_at: string;
  line_items: LineItemResponse[];
}

export interface ReceiptExtractResponse {
  image_sha256: string;
  image_path: string;
  merchant_name: string;
  receipt_date: string;
  card_last4: string | null;
  resolved_account_id: number | null;
  currency: string;
  subtotal_cents: number;
  discount_cents: number;
  tax_cents: number;
  tip_cents: number;
  total_cents: number;
  line_items: LineItemInput[];
  raw_ocr_json: string;
  math_valid: boolean;
  math_delta_cents: number;
  matched_bank_candidates: DuplicateCandidate[];
}

export interface ReceiptConfirmRequest {
  image_sha256: string;
  image_path: string;
  account_id: number | null;
  merchant_name: string;
  receipt_date: string;
  card_last4: string | null;
  currency: string;
  subtotal_cents: number;
  discount_cents: number;
  tax_cents: number;
  tip_cents: number;
  total_cents: number;
  category: string | null;
  category_id?: number | null;
  notes: string | null;
  line_items: LineItemInput[];
  raw_ocr_json: string;
  attach_to_transaction_id: number | null;
}

// --- Transaction Splits ---
export interface SplitItemInput {
  category_id: number;
  amount_cents: number;
  notes?: string | null;
}

export interface TransactionSplitsPut {
  splits: SplitItemInput[];
}

export interface ReceiptLineItemSplitRequest {
  item_category_map: Record<number, number>;
}

export interface TransactionSplitResponse {
  id: number;
  transaction_id: number;
  category_id: number;
  category_name: string;
  amount_cents: number;
  notes: string | null;
}

export interface ManualTransactionCreate {
  account_id: number | null;
  amount_cents: number;
  currency?: string;
  tx_type: TxType;
  merchant_raw: string;
  occurred_date: string;
  category?: string | null;
  category_id?: number | null;
  notes?: string | null;
  is_cash_final?: boolean;
  force_create?: boolean;
}

export interface TransactionPatch {
  category?: string | null;
  category_id?: number | null;
  notes?: string | null;
  tx_type?: TxType | null;
  cycle_key?: string | null;
  cycle_key_locked?: boolean | null;
  reconciliation_status?: "manual_final" | "voided" | null;
}

export interface RelatedTransactionSummary {
  id: number;
  account_id: number | null;
  account_name: string | null;
  merchant_raw: string;
  effective_date: string;
  cycle_key: string;
  amount_cents: number;
  currency: string;
  tx_type: TxType;
}

export interface TransactionResponse {
  id: number;
  account_id: number | null;
  upload_id: number | null;
  external_tx_id: string | null;
  amount_cents: number;
  original_amount_cents: number | null;
  amount_variance_cents: number;
  currency: string;
  tx_type: TxType;
  related_tx_id: number | null;
  related_tx: RelatedTransactionSummary | null;
  merchant_raw: string;
  bank_merchant_raw: string | null;
  merchant_normalized: string;
  category: string | null;
  category_id: number | null;
  occurred_date: string | null;
  posted_date: string | null;
  effective_date: string;
  cycle_key: string;
  cycle_key_locked: boolean;
  source: TxSource;
  reconciliation_status: ReconStatus;
  is_stale: boolean;
  notes: string | null;
  receipt: ReceiptSummary | null;
  line_items: LineItemResponse[];
  splits: TransactionSplitResponse[];
}

export interface ManualTransactionCreateResponse {
  created: boolean;
  transaction: TransactionResponse | null;
  duplicate_candidates: DuplicateCandidate[];
}

export interface StatementUploadSummary {
  upload_id: number;
  account_id: number;
  filename: string;
  file_format: FileFormat;
  uploaded_at: string;
  statement_min_date: string | null;
  statement_max_date: string | null;
  rows_total: number;
  rows_inserted: number;
  rows_merged: number;
  rows_queued: number;
  rows_skipped: number;
  refunds_linked: number;
  transfers_paired: number;
}

export interface CycleSummaryResponse {
  cycle_key: string;
  cycle_start_date: string;
  cycle_end_date: string;
  net_spend_cents: number;
  earned_income_cents: number;
  transfers_net_cents: number;
  stale_unmatched_count: number;
  pending_queue_count: number;
  account_coverage: AccountCoverage[];
}

export interface CycleLedgerResponse {
  summary: CycleSummaryResponse;
  transactions: TransactionResponse[];
}

export interface QueueItemResponse {
  id: number;
  upload_id: number;
  account_id: number;
  external_tx_id: string;
  posted_date: string;
  amount_cents: number;
  merchant_raw: string;
  candidate_tx_id: number | null;
  candidate_transaction: TransactionResponse | null;
  match_score: number;
  variance_type: VarianceType;
  match_reasons_json: string;
  status: QueueStatus;
}

export interface QueueMergeRequest {
  target_transaction_id: number;
}

// --- Category Groups, Categories & Income Streams ---
export interface CategoryGroupCreate {
  name: string;
  plan_section: PlanSection;
  sort_order?: number;
}

export interface CategoryGroupPatch {
  name?: string;
  plan_section?: PlanSection;
  sort_order?: number;
  archived?: boolean;
}

export interface CategoryGroupResponse {
  id: number;
  name: string;
  plan_section: PlanSection;
  sort_order: number;
  archived: boolean;
}

export interface CategoryCreate {
  group_id: number;
  name: string;
  rollover_policy?: RolloverPolicy;
  target_type?: TargetType;
  target_cents?: number;
  target_date?: string | null;
  sort_order?: number;
}

export interface CategoryPatch {
  group_id?: number;
  name?: string;
  rollover_policy?: RolloverPolicy;
  target_type?: TargetType;
  target_cents?: number;
  target_date?: string | null;
  sort_order?: number;
  archived?: boolean;
}

export interface CategoryResponse {
  id: number;
  group_id: number;
  name: string;
  rollover_policy: RolloverPolicy;
  target_type: TargetType;
  target_cents: number;
  target_date: string | null;
  sort_order: number;
  archived: boolean;
}

export interface IncomeStreamCreate {
  name: string;
  sort_order?: number;
}

export interface IncomeStreamResponse {
  id: number;
  name: string;
  sort_order: number;
  archived: boolean;
}

// --- Active Cycle ZBB Workspace ---
export interface EnvelopeRowResponse {
  category_id: number;
  group_id: number;
  name: string;
  rollover_policy: RolloverPolicy;
  target_type: TargetType;
  target_cents: number;
  target_date: string | null;
  rollover_in_cents: number;
  assigned_cents: number;
  activity_cents: number;
  available_cents: number;
  needed_cents: number;
  uncovered_credit_overspent_cents: number;
}

export interface CardReserveResponse {
  account_id: number;
  name: string;
  card_last4: string | null;
  working_balance_cents: number;
  assigned_cents: number;
  funded_spend_cents: number;
  payments_cents: number;
  reserve_available_cents: number;
  shortfall_cents: number;
}

export interface AllocationEventResponse {
  id: number;
  cycle_key: string;
  event_type: AllocationEventType;
  from_category_id: number | null;
  to_category_id: number | null;
  account_id: number | null;
  amount_cents: number;
  detail: string;
  created_at: string;
}

export interface BudgetCycleResponse {
  cycle_key: string;
  cycle_start_date: string;
  cycle_end_date: string;
  source_income_cycle_key: string;
  prior_cycle_actual_income_cents: number;
  opening_liquid_cash_cents: number;
  next_cycle_holding_cents: number;
  ready_to_assign_cents: number;
  total_assigned_cents: number;
  total_activity_cents: number;
  total_available_cents: number;
  total_underfunded_cents: number;
  uncategorized_count: number;
  uncategorized_cents: number;
  groups: CategoryGroupResponse[];
  envelopes: EnvelopeRowResponse[];
  card_reserves: CardReserveResponse[];
  recent_events: AllocationEventResponse[];
}

export interface AssignmentPutRequest {
  assigned_cents: number;
}

export interface EnvelopeMoveRequest {
  from_category_id: number;
  to_category_id: number;
  amount_cents: number;
}

export interface CardReserveAssignRequest {
  assigned_cents: number;
}

export interface AutofillRequest {
  mode: AutofillMode;
}

export interface SweepRequest {
  category_ids?: number[] | null;
  destination_category_id?: number | null;
}

// --- 12-Cycle Annual Plan ---
export interface PlanCellUpdateRequest {
  section: "income" | "category";
  row_id: number;
  cycle_key: string;
  planned_cents: number;
  fill_forward_through_month?: number | null;
}

export interface AnnualPlanRow {
  row_id: number;
  name: string;
  section: "income" | "expenses" | "savings";
  group_id: number | null;
  plan_by_month: number[];
  actual_by_month: Array<number | null>;
  delta_by_month: Array<number | null>;
}

export interface PerformanceSummary {
  completed_months: number;
  income_actual_cents: number;
  income_plan_cents: number;
  expenses_actual_cents: number;
  expenses_plan_cents: number;
  savings_actual_cents: number;
  savings_plan_cents: number;
}

export interface AnnualPlanResponse {
  year: number;
  cycle_keys: string[];
  performance_summary: PerformanceSummary;
  income_rows: AnnualPlanRow[];
  expense_rows: AnnualPlanRow[];
  savings_rows: AnnualPlanRow[];
  total_income_plan: number[];
  total_income_actual: Array<number | null>;
  available_to_plan: number[];
  available_actual: Array<number | null>;
  total_expenses_plan: number[];
  total_expenses_actual: Array<number | null>;
  total_savings_plan: number[];
  total_savings_actual: Array<number | null>;
  unallocated_plan: number[];
  unallocated_actual: Array<number | null>;
}

// --- Payee Auto-Categorization Rules ---
export interface PayeeRuleCreate {
  match_type: PayeeMatchType;
  pattern: string;
  category_id: number;
  priority?: number;
}

export interface PayeeRuleResponse {
  id: number;
  match_type: PayeeMatchType;
  pattern: string;
  category_id: number;
  category_name: string;
  priority: number;
}
