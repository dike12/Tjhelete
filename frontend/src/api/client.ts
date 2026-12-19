import type {
  AccountCreate,
  AccountPatch,
  AccountResponse,
  AnnualPlanResponse,
  AssignmentPutRequest,
  AutofillRequest,
  BudgetCycleResponse,
  CardReserveAssignRequest,
  CategoryCreate,
  CategoryGroupCreate,
  CategoryGroupPatch,
  CategoryGroupResponse,
  CategoryPatch,
  CategoryResponse,
  CycleLedgerResponse,
  EnvelopeMoveRequest,
  IncomeStreamCreate,
  IncomeStreamResponse,
  ManualTransactionCreate,
  ManualTransactionCreateResponse,
  OpeningBalanceCreate,
  PayeeRuleCreate,
  PayeeRuleResponse,
  PlanCellUpdateRequest,
  QueueItemResponse,
  QueueMergeRequest,
  ReceiptConfirmRequest,
  ReceiptExtractResponse,
  ReceiptLineItemSplitRequest,
  ReceiptListItem,
  ReconStatus,
  StatementUploadSummary,
  SweepRequest,
  TransactionPatch,
  TransactionResponse,
  TransactionSplitsPut,
  TxType,
} from "./types";

interface ValidationErrorItem {
  loc?: Array<string | number>;
  msg?: string;
}

interface FastAPIErrorBody {
  detail?: string | ValidationErrorItem[];
}

export class ApiError extends Error {
  public readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

async function parseErrorMessage(resp: Response): Promise<string> {
  try {
    const data = (await resp.json()) as FastAPIErrorBody;
    if (typeof data.detail === "string") {
      return data.detail;
    }
    if (Array.isArray(data.detail)) {
      return data.detail
        .map((item) => {
          const path = item.loc ? item.loc.slice(1).join(".") : "";
          return path ? `${path}: ${item.msg ?? "Invalid value"}` : (item.msg ?? "Validation error");
        })
        .join("; ");
    }
  } catch {
    // Fallback to HTTP status text
  }
  return `Request failed (${resp.status} ${resp.statusText})`;
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const resp = await fetch(url, init);
  if (!resp.ok) {
    const message = await parseErrorMessage(resp);
    throw new ApiError(resp.status, message);
  }
  if (resp.status === 204) {
    return undefined as unknown as T;
  }
  return (await resp.json()) as T;
}

export interface TransactionFilters {
  cycle?: string;
  account_id?: number;
  status?: ReconStatus;
  tx_type?: TxType;
  search?: string;
}

export const api = {
  // Accounts & Opening Balances
  listAccounts(): Promise<AccountResponse[]> {
    return requestJson<AccountResponse[]>("/api/accounts");
  },

  createAccount(payload: AccountCreate): Promise<AccountResponse> {
    return requestJson<AccountResponse>("/api/accounts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  },

  patchAccount(accountId: number, payload: AccountPatch): Promise<AccountResponse> {
    return requestJson<AccountResponse>(`/api/accounts/${accountId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  },

  createOpeningBalance(
    accountId: number,
    payload: OpeningBalanceCreate,
  ): Promise<TransactionResponse> {
    return requestJson<TransactionResponse>(`/api/accounts/${accountId}/opening-balance`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  },

  // Transactions & Splits
  listTransactions(filters: TransactionFilters = {}): Promise<CycleLedgerResponse> {
    const params = new URLSearchParams();
    if (filters.cycle) params.set("cycle", filters.cycle);
    if (filters.account_id !== undefined) params.set("account_id", String(filters.account_id));
    if (filters.status) params.set("status", filters.status);
    if (filters.tx_type) params.set("tx_type", filters.tx_type);
    if (filters.search && filters.search.trim()) params.set("search", filters.search.trim());
    const qs = params.toString();
    return requestJson<CycleLedgerResponse>(qs ? `/api/transactions?${qs}` : "/api/transactions");
  },

  createTransaction(payload: ManualTransactionCreate): Promise<ManualTransactionCreateResponse> {
    return requestJson<ManualTransactionCreateResponse>("/api/transactions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  },

  getTransaction(id: number): Promise<TransactionResponse> {
    return requestJson<TransactionResponse>(`/api/transactions/${id}`);
  },

  patchTransaction(id: number, payload: TransactionPatch): Promise<TransactionResponse> {
    return requestJson<TransactionResponse>(`/api/transactions/${id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  },

  putTransactionSplits(
    txId: number,
    payload: TransactionSplitsPut,
  ): Promise<TransactionResponse> {
    return requestJson<TransactionResponse>(`/api/transactions/${txId}/splits`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  },

  deleteTransactionSplits(txId: number): Promise<TransactionResponse> {
    return requestJson<TransactionResponse>(`/api/transactions/${txId}/splits`, {
      method: "DELETE",
    });
  },

  splitTransactionFromReceipt(
    txId: number,
    payload: ReceiptLineItemSplitRequest,
  ): Promise<TransactionResponse> {
    return requestJson<TransactionResponse>(`/api/transactions/${txId}/splits/from-receipt`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  },

  // Statements
  listStatements(): Promise<StatementUploadSummary[]> {
    return requestJson<StatementUploadSummary[]>("/api/statements");
  },

  listStatementTransactions(uploadId: number): Promise<TransactionResponse[]> {
    return requestJson<TransactionResponse[]>(`/api/statements/${uploadId}/transactions`);
  },

  statementDownloadUrl(uploadId: number): string {
    return `/api/statements/${uploadId}/download`;
  },

  statementExportCsvUrl(uploadId: number): string {
    return `/api/statements/${uploadId}/export.csv`;
  },

  uploadStatement(accountId: number, file: File): Promise<StatementUploadSummary> {
    const form = new FormData();
    form.append("file", file);
    return requestJson<StatementUploadSummary>(`/api/accounts/${accountId}/statements`, {
      method: "POST",
      body: form,
    });
  },

  rollbackStatement(uploadId: number): Promise<void> {
    return requestJson<void>(`/api/statements/${uploadId}`, {
      method: "DELETE",
    });
  },

  // Receipts
  listReceipts(
    filters: { cycle?: string; account_id?: number; search?: string } = {},
  ): Promise<ReceiptListItem[]> {
    const params = new URLSearchParams();
    if (filters.cycle) params.set("cycle", filters.cycle);
    if (filters.account_id !== undefined) params.set("account_id", String(filters.account_id));
    if (filters.search && filters.search.trim()) params.set("search", filters.search.trim());
    const qs = params.toString();
    return requestJson<ReceiptListItem[]>(qs ? `/api/receipts?${qs}` : "/api/receipts");
  },

  extractReceipt(file: File): Promise<ReceiptExtractResponse> {
    const form = new FormData();
    form.append("file", file);
    return requestJson<ReceiptExtractResponse>("/api/receipts/extract", {
      method: "POST",
      body: form,
    });
  },

  confirmReceipt(payload: ReceiptConfirmRequest): Promise<TransactionResponse> {
    return requestJson<TransactionResponse>("/api/receipts/confirm", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  },

  receiptImageUrl(receiptId: number): string {
    return `/api/receipts/${receiptId}/image`;
  },

  receiptDownloadUrl(receiptId: number): string {
    return `/api/receipts/${receiptId}/image?download=1`;
  },

  // Reconciliation Queue
  listQueue(): Promise<QueueItemResponse[]> {
    return requestJson<QueueItemResponse[]>("/api/reconciliation/queue");
  },

  mergeQueueItem(queueId: number, payload: QueueMergeRequest): Promise<TransactionResponse> {
    return requestJson<TransactionResponse>(`/api/reconciliation/queue/${queueId}/merge`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  },

  insertQueueItem(queueId: number): Promise<TransactionResponse> {
    return requestJson<TransactionResponse>(`/api/reconciliation/queue/${queueId}/insert`, {
      method: "POST",
    });
  },

  // Categories, Groups & Income Streams
  listCategoryGroups(): Promise<CategoryGroupResponse[]> {
    return requestJson<CategoryGroupResponse[]>("/api/category-groups");
  },

  createCategoryGroup(payload: CategoryGroupCreate): Promise<CategoryGroupResponse> {
    return requestJson<CategoryGroupResponse>("/api/category-groups", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  },

  patchCategoryGroup(
    groupId: number,
    payload: CategoryGroupPatch,
  ): Promise<CategoryGroupResponse> {
    return requestJson<CategoryGroupResponse>(`/api/category-groups/${groupId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  },

  deleteCategoryGroup(groupId: number): Promise<void> {
    return requestJson<void>(`/api/category-groups/${groupId}`, {
      method: "DELETE",
    });
  },

  listCategories(): Promise<CategoryResponse[]> {
    return requestJson<CategoryResponse[]>("/api/categories");
  },

  createCategory(payload: CategoryCreate): Promise<CategoryResponse> {
    return requestJson<CategoryResponse>("/api/categories", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  },

  patchCategory(categoryId: number, payload: CategoryPatch): Promise<CategoryResponse> {
    return requestJson<CategoryResponse>(`/api/categories/${categoryId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  },

  deleteCategory(categoryId: number): Promise<void> {
    return requestJson<void>(`/api/categories/${categoryId}`, {
      method: "DELETE",
    });
  },

  listIncomeStreams(): Promise<IncomeStreamResponse[]> {
    return requestJson<IncomeStreamResponse[]>("/api/income-streams");
  },

  createIncomeStream(payload: IncomeStreamCreate): Promise<IncomeStreamResponse> {
    return requestJson<IncomeStreamResponse>("/api/income-streams", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  },

  // Active Cycle ZBB Workspace
  getBudgetCycle(cycleKey: string): Promise<BudgetCycleResponse> {
    return requestJson<BudgetCycleResponse>(`/api/budget/${cycleKey}`);
  },

  putCategoryAssignment(
    cycleKey: string,
    categoryId: number,
    payload: AssignmentPutRequest,
  ): Promise<BudgetCycleResponse> {
    return requestJson<BudgetCycleResponse>(
      `/api/budget/${cycleKey}/assignments/${categoryId}`,
      {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      },
    );
  },

  putCardReserveAssignment(
    cycleKey: string,
    accountId: number,
    payload: CardReserveAssignRequest,
  ): Promise<BudgetCycleResponse> {
    return requestJson<BudgetCycleResponse>(
      `/api/budget/${cycleKey}/card-reserves/${accountId}`,
      {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      },
    );
  },

  moveEnvelopes(
    cycleKey: string,
    payload: EnvelopeMoveRequest,
  ): Promise<BudgetCycleResponse> {
    return requestJson<BudgetCycleResponse>(`/api/budget/${cycleKey}/move`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  },

  autofillBudget(
    cycleKey: string,
    payload: AutofillRequest,
  ): Promise<BudgetCycleResponse> {
    return requestJson<BudgetCycleResponse>(`/api/budget/${cycleKey}/autofill`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  },

  fundFromPlan(cycleKey: string): Promise<BudgetCycleResponse> {
    return requestJson<BudgetCycleResponse>(`/api/budget/${cycleKey}/fund-from-plan`, {
      method: "POST",
    });
  },

  clearBudget(cycleKey: string): Promise<BudgetCycleResponse> {
    return requestJson<BudgetCycleResponse>(`/api/budget/${cycleKey}/clear`, {
      method: "POST",
    });
  },

  sweepBudget(cycleKey: string, payload: SweepRequest): Promise<BudgetCycleResponse> {
    return requestJson<BudgetCycleResponse>(`/api/budget/${cycleKey}/sweep`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  },

  // 12-Cycle Annual Plan
  getAnnualPlan(year: number): Promise<AnnualPlanResponse> {
    return requestJson<AnnualPlanResponse>(`/api/plan/${year}`);
  },

  updatePlanCell(payload: PlanCellUpdateRequest): Promise<AnnualPlanResponse> {
    return requestJson<AnnualPlanResponse>("/api/plan/cells", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  },

  // Payee Auto-Categorization Rules
  listPayeeRules(): Promise<PayeeRuleResponse[]> {
    return requestJson<PayeeRuleResponse[]>("/api/payee-rules");
  },

  createPayeeRule(payload: PayeeRuleCreate): Promise<PayeeRuleResponse> {
    return requestJson<PayeeRuleResponse>("/api/payee-rules", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  },

  deletePayeeRule(ruleId: number): Promise<void> {
    return requestJson<void>(`/api/payee-rules/${ruleId}`, {
      method: "DELETE",
    });
  },
};
