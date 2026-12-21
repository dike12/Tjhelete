import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  ArrowDown,
  ArrowRight,
  ArrowUp,
  ArrowUpDown,
  Check,
  ChevronLeft,
  ChevronRight,
  Link2,
  Lock,
  Paperclip,
  Receipt,
  RotateCcw,
  Scissors,
  Search,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  Unlock,
  X,
} from "lucide-react";
import { api, ApiError } from "../api/client";
import type {
  CategoryGroupResponse,
  CategoryResponse,
  PayeeRuleResponse,
  ReconStatus,
  RelatedTransactionSummary,
  TransactionPatch,
  TransactionResponse,
  TxType,
} from "../api/types";
import { StatusDot } from "../components/Badges";
import { LegendHelpButton } from "../components/BudgetLegendContext";
import { getCategoryDotColor } from "../components/categoryColors";
import { NumberTicker } from "../components/NumberTicker";
import { SplitEditorModal } from "../components/SplitEditorModal";
import { useToast } from "../components/ToastContext";
import { LEGEND_SECTION_IDS } from "../content/budgetLegend";
import {
  currentCycleKey,
  formatCents,
  formatIsoDate,
  shiftCycleKey,
} from "../components/format";

export function LedgerPage() {
  const queryClient = useQueryClient();
  const [cycle, setCycle] = useState<string>(() => currentCycleKey());
  const [accountId, setAccountId] = useState<string>("");
  const [statusFilter, setStatusFilter] = useState<string>("");
  const [txTypeFilter, setTxTypeFilter] = useState<string>("");
  const [search, setSearch] = useState<string>("");
  const [expandedId, setExpandedId] = useState<number | null>(null);
  const [highlightedId, setHighlightedId] = useState<number | null>(null);
  const [pendingJumpId, setPendingJumpId] = useState<number | null>(null);
  const highlightTimerRef = useRef<number | null>(null);
  const [splittingTx, setSplittingTx] = useState<TransactionResponse | null>(null);
  const [showPayeeRules, setShowPayeeRules] = useState(false);
  const [showMobileFilters, setShowMobileFilters] = useState(false);
  const [sortCol, setSortCol] = useState<"date" | "merchant" | "amount">("date");
  const [sortDir, setSortDir] = useState<"asc" | "desc">("desc");
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  function toggleSort(col: "date" | "merchant" | "amount") {
    if (sortCol === col) {
      setSortDir((d) => (d === "desc" ? "asc" : "desc"));
    } else {
      setSortCol(col);
      setSortDir(col === "merchant" ? "asc" : "desc");
    }
  }

  useEffect(() => {
    return () => {
      if (highlightTimerRef.current !== null) {
        window.clearTimeout(highlightTimerRef.current);
      }
    };
  }, []);

  const accountsQuery = useQuery({
    queryKey: ["accounts"],
    queryFn: () => api.listAccounts(),
  });

  const categoriesQuery = useQuery({
    queryKey: ["categories"],
    queryFn: () => api.listCategories(),
  });

  const groupsQuery = useQuery({
    queryKey: ["category-groups"],
    queryFn: () => api.listCategoryGroups(),
  });

  const payeeRulesQuery = useQuery({
    queryKey: ["payee-rules"],
    queryFn: () => api.listPayeeRules(),
  });

  const ledgerQuery = useQuery({
    queryKey: ["transactions", cycle, accountId, statusFilter, txTypeFilter, search],
    queryFn: () =>
      api.listTransactions({
        cycle,
        account_id: accountId ? Number(accountId) : undefined,
        status: (statusFilter || undefined) as ReconStatus | undefined,
        // Include refunds when viewing "Expenses" so waived fees and returns stay grouped with expenses
        tx_type:
          txTypeFilter === "expense"
            ? undefined
            : ((txTypeFilter || undefined) as TxType | undefined),
        search: search || undefined,
      }),
  });

  const patchMutation = useMutation({
    mutationFn: ({ id, patch }: { id: number; patch: TransactionPatch }) =>
      api.patchTransaction(id, patch),
    onSuccess: () => {
      setErrorMsg(null);
      void queryClient.invalidateQueries({ queryKey: ["transactions"] });
      void queryClient.invalidateQueries({ queryKey: ["reconciliation-queue"] });
      void queryClient.invalidateQueries({ queryKey: ["budget"] });
      void queryClient.invalidateQueries({ queryKey: ["annual-plan"] });
    },
    onError: (err: unknown) => {
      setErrorMsg(err instanceof ApiError ? err.message : "Failed to update transaction.");
    },
  });

  const accountNameById = useMemo(() => {
    const map = new Map<number, string>();
    for (const acc of accountsQuery.data ?? []) {
      map.set(acc.id, acc.name);
    }
    return map;
  }, [accountsQuery.data]);

  const categoryNameById = useMemo(() => {
    const map = new Map<number, string>();
    for (const cat of categoriesQuery.data ?? []) {
      map.set(cat.id, cat.name);
    }
    return map;
  }, [categoriesQuery.data]);

  const categories = categoriesQuery.data ?? [];
  const groups = groupsQuery.data ?? [];
  const payeeRules = payeeRulesQuery.data ?? [];

  const summary = ledgerQuery.data?.summary;
  const rawTransactions = ledgerQuery.data?.transactions ?? [];
  const transactions = useMemo(
    () =>
      txTypeFilter === "expense"
        ? rawTransactions.filter((t) => t.tx_type === "expense" || t.tx_type === "refund")
        : rawTransactions,
    [rawTransactions, txTypeFilter],
  );

  const displayItems = useMemo<LedgerDisplayItem[]>(() => {
    const txById = new Map<number, TransactionResponse>();
    for (const tx of transactions) {
      txById.set(tx.id, tx);
    }

    // Group non-voided linked refunds by their parent expense ID so exact-offsetting
    // pairs (e.g. a monthly bank fee + instant rebate) collapse into one $0.00 row.
    const refundsByExpenseId = new Map<number, TransactionResponse[]>();
    for (const tx of transactions) {
      if (
        tx.tx_type === "refund" &&
        tx.related_tx_id !== null &&
        tx.reconciliation_status !== "voided"
      ) {
        const parent = txById.get(tx.related_tx_id);
        if (
          parent &&
          parent.tx_type === "expense" &&
          parent.reconciliation_status !== "voided"
        ) {
          const list = refundsByExpenseId.get(parent.id) ?? [];
          list.push(tx);
          refundsByExpenseId.set(parent.id, list);
        }
      }
    }

    const fullyRefundedExpenseIds = new Set<number>();
    for (const [expId, refs] of refundsByExpenseId.entries()) {
      const parent = txById.get(expId);
      if (!parent) continue;
      const refundSum = refs.reduce((acc, r) => acc + r.amount_cents, 0);
      if (parent.amount_cents + refundSum === 0) {
        fullyRefundedExpenseIds.add(expId);
      }
    }

    const consumed = new Set<number>();
    const items: LedgerDisplayItem[] = [];
    for (const tx of transactions) {
      if (consumed.has(tx.id)) continue;

      // Collapse exact-offsetting expense + linked refund(s) (works on single-account views too)
      if (tx.tx_type === "expense" && fullyRefundedExpenseIds.has(tx.id)) {
        const refs = refundsByExpenseId.get(tx.id) ?? [];
        if (refs.length > 0 && refs.every((r) => !consumed.has(r.id))) {
          consumed.add(tx.id);
          for (const r of refs) consumed.add(r.id);
          items.push({
            kind: "paired_refund",
            key: `refund-pair-${tx.id}-${refs.map((r) => r.id).join("-")}`,
            expense: tx,
            refunds: refs,
          });
          continue;
        }
      }
      if (
        tx.tx_type === "refund" &&
        tx.related_tx_id !== null &&
        fullyRefundedExpenseIds.has(tx.related_tx_id)
      ) {
        const parent = txById.get(tx.related_tx_id);
        const refs = refundsByExpenseId.get(tx.related_tx_id) ?? [];
        if (parent && !consumed.has(parent.id) && refs.every((r) => !consumed.has(r.id))) {
          consumed.add(parent.id);
          for (const r of refs) consumed.add(r.id);
          items.push({
            kind: "paired_refund",
            key: `refund-pair-${parent.id}-${refs.map((r) => r.id).join("-")}`,
            expense: parent,
            refunds: refs,
          });
          continue;
        }
      }

      // Collapse paired cross-account transfers only when viewing All Accounts
      if (accountId === "" && tx.tx_type === "transfer" && tx.related_tx_id !== null) {
        const partner = txById.get(tx.related_tx_id);
        if (
          partner &&
          !consumed.has(partner.id) &&
          partner.tx_type === "transfer" &&
          partner.related_tx_id === tx.id &&
          ((tx.amount_cents < 0 && partner.amount_cents > 0) ||
            (tx.amount_cents > 0 && partner.amount_cents < 0))
        ) {
          const outflow = tx.amount_cents < 0 ? tx : partner;
          const inflow = tx.amount_cents > 0 ? tx : partner;
          consumed.add(outflow.id);
          consumed.add(inflow.id);
          items.push({
            kind: "paired_transfer",
            key: `pair-${outflow.id}-${inflow.id}`,
            outflow,
            inflow,
          });
          continue;
        }
      }
      consumed.add(tx.id);
      items.push({ kind: "single", key: `tx-${tx.id}`, tx });
    }

    const dirMul = sortDir === "asc" ? 1 : -1;
    const itemDate = (it: LedgerDisplayItem) =>
      it.kind === "paired_transfer"
        ? it.outflow.effective_date
        : it.kind === "paired_refund"
          ? it.expense.effective_date
          : it.tx.effective_date;
    const itemMerchant = (it: LedgerDisplayItem) =>
      it.kind === "paired_transfer"
        ? `${it.outflow.merchant_raw} ${it.inflow.merchant_raw}`
        : it.kind === "paired_refund"
          ? it.expense.merchant_raw
          : it.tx.merchant_raw;
    const itemAmount = (it: LedgerDisplayItem) =>
      it.kind === "paired_transfer"
        ? Math.abs(it.outflow.amount_cents)
        : it.kind === "paired_refund"
          ? 0
          : it.tx.amount_cents;

    return [...items].sort((a, b) => {
      if (sortCol === "amount") {
        const diff = itemAmount(a) - itemAmount(b);
        if (diff !== 0) return diff * dirMul;
      } else if (sortCol === "merchant") {
        const cmp = itemMerchant(a).localeCompare(itemMerchant(b), undefined, {
          sensitivity: "base",
        });
        if (cmp !== 0) return cmp * dirMul;
      } else {
        const cmp = itemDate(a).localeCompare(itemDate(b));
        if (cmp !== 0) return cmp * dirMul;
      }
      return itemDate(b).localeCompare(itemDate(a));
    });
  }, [transactions, accountId, sortCol, sortDir]);

  useEffect(() => {
    if (pendingJumpId === null) return;
    if (!transactions.some((t) => t.id === pendingJumpId)) return;

    const targetId = pendingJumpId;
    setPendingJumpId(null);
    setExpandedId(targetId);
    setHighlightedId(targetId);

    window.requestAnimationFrame(() => {
      const el =
        document.getElementById(`ledger-tx-${targetId}`) ??
        document.querySelector<HTMLElement>(`[data-tx-ids~="${targetId}"]`);
      el?.scrollIntoView({ behavior: "smooth", block: "center" });
    });

    if (highlightTimerRef.current !== null) {
      window.clearTimeout(highlightTimerRef.current);
    }
    highlightTimerRef.current = window.setTimeout(() => {
      setHighlightedId((prev) => (prev === targetId ? null : prev));
      highlightTimerRef.current = null;
    }, 2000);
  }, [pendingJumpId, transactions]);

  function handleJumpToRelated(rel: RelatedTransactionSummary) {
    if (accountId && rel.account_id !== Number(accountId)) {
      setAccountId("");
    }
    if (txTypeFilter && rel.tx_type !== txTypeFilter) {
      setTxTypeFilter("");
    }
    if (statusFilter) {
      setStatusFilter("");
    }
    if (search) {
      setSearch("");
    }
    if (rel.cycle_key !== cycle) {
      setCycle(rel.cycle_key);
    }
    setPendingJumpId(rel.id);
  }

  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") {
        if (showMobileFilters) {
          setShowMobileFilters(false);
        } else if (expandedId !== null && !splittingTx && !showPayeeRules) {
          setExpandedId(null);
        }
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [expandedId, splittingTx, showPayeeRules, showMobileFilters]);

  const isCustomSort = sortCol !== "date" || sortDir !== "desc";
  const activeMobileFilterCount =
    (accountId ? 1 : 0) + (statusFilter ? 1 : 0) + (isCustomSort ? 1 : 0);

  const groupedMobileItems = useMemo(() => {
    if (sortCol !== "date") {
      if (displayItems.length === 0) return [];
      const headerLabel =
        sortCol === "amount"
          ? sortDir === "asc"
            ? "Sorted by Largest Outflow"
            : "Sorted by Largest Inflow"
          : sortDir === "asc"
            ? "Sorted by Merchant (A–Z)"
            : "Sorted by Merchant (Z–A)";
      return [{ key: `${sortCol}-${sortDir}`, label: headerLabel, isDateGroup: false, items: displayItems }];
    }

    const groupsList: { key: string; label: string; isDateGroup: boolean; items: LedgerDisplayItem[] }[] = [];
    for (const item of displayItems) {
      const itemDate =
        item.kind === "paired_transfer"
          ? item.outflow.effective_date
          : item.kind === "paired_refund"
            ? item.expense.effective_date
            : item.tx.effective_date;
      const last = groupsList[groupsList.length - 1];
      if (last && last.key === itemDate) {
        last.items.push(item);
      } else {
        groupsList.push({
          key: itemDate,
          label: formatIsoDate(itemDate),
          isDateGroup: true,
          items: [item],
        });
      }
    }
    return groupsList;
  }, [displayItems, sortCol, sortDir]);

  const selectedDisplayItem = useMemo<LedgerDisplayItem | null>(() => {
    if (expandedId === null) return null;
    for (const item of displayItems) {
      if (item.kind === "paired_transfer") {
        if (item.outflow.id === expandedId || item.inflow.id === expandedId) return item;
      } else if (item.kind === "paired_refund") {
        if (item.expense.id === expandedId || item.refunds.some((r) => r.id === expandedId)) {
          return item;
        }
      } else if (item.tx.id === expandedId) {
        return item;
      }
    }
    return null;
  }, [displayItems, expandedId]);

  return (
    <div className="space-y-6">
      {/* Header + 28th-27th cycle switcher */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2.5 sm:gap-3">
        <div className="flex items-center justify-between gap-2">
          <div>
            <h1 className="text-lg sm:text-xl font-semibold tracking-tight text-slate-100">
              Transaction Ledger
            </h1>
            <p className="hidden sm:block text-xs text-slate-400 mt-0.5">
              28th-to-27th billing cycle truth and reconciliation state
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2.5 self-start">
          <button
            type="button"
            onClick={() => setShowPayeeRules(true)}
            className="hidden md:inline-flex items-center gap-1.5 rounded-full border border-white/[0.07] bg-[#12161F] px-3 py-1.5 text-xs font-medium text-slate-300 hover:border-white/[0.15] hover:text-slate-100 transition-colors"
          >
            <Sparkles className="w-3.5 h-3.5 text-amber-400/90" />
            <span>Payee Rules</span>
            {payeeRules.length > 0 && (
              <span className="text-slate-400 tabular-nums">({payeeRules.length})</span>
            )}
          </button>

          <div className="inline-flex items-center gap-1 rounded-full border border-white/[0.07] bg-[#12161F] px-1.5 py-1">
            <button
              type="button"
              onClick={() => setCycle((c) => shiftCycleKey(c, -1))}
              className="p-1 rounded-full text-slate-400 hover:text-slate-100 hover:bg-white/[0.06] transition-colors"
              aria-label="Previous cycle"
            >
              <ChevronLeft className="w-4 h-4" />
            </button>
            <div className="px-2 sm:px-2.5 py-0.5 text-xs font-medium text-slate-100 tabular-nums">
              <span>{cycle}</span>
              {summary && (
                <span className="text-slate-400 font-normal ml-1.5 sm:ml-2">
                  {formatIsoDate(summary.cycle_start_date)} – {formatIsoDate(summary.cycle_end_date)}
                </span>
              )}
            </div>
            <button
              type="button"
              onClick={() => setCycle((c) => shiftCycleKey(c, 1))}
              className="p-1 rounded-full text-slate-400 hover:text-slate-100 hover:bg-white/[0.06] transition-colors"
              aria-label="Next cycle"
            >
              <ChevronRight className="w-4 h-4" />
            </button>
          </div>
        </div>
      </div>

      {errorMsg && (
        <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-4 py-3 text-sm text-rose-300">
          {errorMsg}
        </div>
      )}

      {/* 2 Soft Rounded Summary Cards (compact 2-up on phone) */}
      <div className="grid grid-cols-2 gap-3 sm:gap-4">
        <div className="rounded-2xl border border-white/[0.06] bg-[#12161F] p-3.5 sm:p-5">
          <div className="text-[11px] sm:text-xs text-slate-400">Net Spend</div>
          <div className="mt-1 sm:mt-1.5 text-lg sm:text-3xl font-semibold tracking-tight tabular-nums text-slate-100">
            {summary ? <NumberTicker valueCents={summary.net_spend_cents} /> : "—"}
          </div>
          <div className="mt-0.5 sm:mt-1 text-[11px] sm:text-xs text-slate-500 truncate">
            Expenses &amp; refunds
          </div>
        </div>

        <div className="rounded-2xl border border-white/[0.06] bg-[#12161F] p-3.5 sm:p-5">
          <div className="text-[11px] sm:text-xs text-slate-400">Earned Income</div>
          <div className="mt-1 sm:mt-1.5 text-lg sm:text-3xl font-semibold tracking-tight tabular-nums text-emerald-400">
            {summary ? (
              <NumberTicker valueCents={summary.earned_income_cents} signed />
            ) : (
              "—"
            )}
          </div>
          <div className="mt-0.5 sm:mt-1 text-[11px] sm:text-xs text-slate-500 truncate">
            {summary && summary.stale_unmatched_count > 0 ? (
              <span className="text-amber-400">
                {summary.stale_unmatched_count} stale (&gt;14d)
              </span>
            ) : (
              "Payroll & deposits"
            )}
          </div>
        </div>
      </div>

      {/* Quiet Account Coverage Strip (desktop only; phone views coverage in Statements) */}
      <div className="hidden md:flex px-1 flex-wrap items-center gap-x-4 gap-y-1.5 text-xs text-slate-400">
        <span className="text-slate-500">Coverage:</span>
        {summary && summary.account_coverage.length > 0 ? (
          summary.account_coverage.map((cov) => (
            <span key={cov.account_id} className="inline-flex items-center gap-1.5 tabular-nums">
              <span className="text-slate-300">{cov.name}</span>
              <span className={cov.statement_max_date ? "text-emerald-400" : "text-slate-500"}>
                {cov.statement_max_date ? formatIsoDate(cov.statement_max_date) : "—"}
              </span>
            </span>
          ))
        ) : (
          <span className="text-slate-500">No accounts configured yet. Add one in Statements.</span>
        )}
      </div>

      {/* Mobile Search + Filters Trigger + Type Chips */}
      <div className="md:hidden space-y-2.5">
        <div className="flex items-center gap-2">
          <div className="relative flex-1">
            <Search className="w-3.5 h-3.5 text-slate-500 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search merchant, category..."
              className="w-full rounded-xl border border-white/[0.07] bg-[#12161F] pl-9 pr-3 py-2 text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-emerald-500/40"
            />
          </div>
          <button
            type="button"
            onClick={() => setShowMobileFilters(true)}
            className={`inline-flex items-center gap-1.5 rounded-xl border px-3 py-2 text-xs font-medium shrink-0 transition-colors ${
              activeMobileFilterCount > 0
                ? "border-emerald-500/35 bg-emerald-500/10 text-emerald-300"
                : "border-white/[0.07] bg-[#12161F] text-slate-300"
            }`}
          >
            <SlidersHorizontal className="w-3.5 h-3.5" />
            <span>Filters</span>
            {activeMobileFilterCount > 0 && (
              <span className="rounded-full bg-emerald-400 text-[#0B0E14] px-1.5 text-[10px] font-bold tabular-nums">
                {activeMobileFilterCount}
              </span>
            )}
          </button>
        </div>

        <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar pb-0.5">
          {(
            [
              { value: "", label: "All" },
              { value: "expense", label: "Expenses" },
              { value: "income", label: "Income" },
              { value: "transfer", label: "Transfers" },
              { value: "opening_balance", label: "Starting" },
            ] as const
          ).map((opt) => (
            <button
              key={opt.value || "all"}
              type="button"
              onClick={() => setTxTypeFilter(opt.value)}
              className={`rounded-full border px-3 py-1 text-xs font-medium whitespace-nowrap transition-colors ${
                txTypeFilter === opt.value
                  ? "border-white/[0.14] bg-white/[0.1] text-slate-100"
                  : "border-white/[0.06] bg-[#12161F] text-slate-400"
              }`}
            >
              {opt.label}
            </button>
          ))}
        </div>
      </div>

      {/* Desktop Filter Bar */}
      <div className="hidden md:flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 flex-1">
          <div className="relative">
            <Search className="w-3.5 h-3.5 text-slate-500 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search merchant, category, notes..."
              className="w-full rounded-xl border border-white/[0.07] bg-[#12161F] pl-9 pr-3 py-2 text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-emerald-500/40"
            />
          </div>

          <select
            value={accountId}
            onChange={(e) => setAccountId(e.target.value)}
            aria-label="Filter by account"
            className="rounded-xl border border-white/[0.07] bg-[#12161F] px-3 py-2 text-xs text-slate-200 focus:outline-none focus:border-emerald-500/40"
          >
            <option value="">All Accounts</option>
            {(accountsQuery.data ?? []).map((acc) => (
              <option key={acc.id} value={String(acc.id)}>
                {acc.name}
              </option>
            ))}
          </select>

          <div className="flex items-center gap-1.5">
            <select
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
              aria-label="Filter by reconciliation status"
              className="flex-1 rounded-xl border border-white/[0.07] bg-[#12161F] px-3 py-2 text-xs text-slate-200 focus:outline-none focus:border-emerald-500/40"
            >
              <option value="">All Statuses</option>
              <option value="reconciled">Reconciled</option>
              <option value="cleared_bank">Cleared</option>
              <option value="unmatched_local">Unmatched</option>
              <option value="manual_final">Cash / Final</option>
              <option value="voided">Voided</option>
            </select>
            <LegendHelpButton
              sectionId={LEGEND_SECTION_IDS.RESERVES_AND_BADGES}
              label="Explain Ledger Status Badges"
            />
          </div>
        </div>

        {/* Quiet Type Segmented Control */}
        <div className="inline-flex items-center rounded-full border border-white/[0.06] bg-[#12161F] p-0.5 text-xs self-start overflow-x-auto max-w-full">
          {(
            [
              { value: "", label: "All" },
              { value: "expense", label: "Expenses" },
              { value: "income", label: "Income" },
              { value: "transfer", label: "Transfers" },
              { value: "opening_balance", label: "Starting" },
            ] as const
          ).map((opt) => (
            <button
              key={opt.value || "all"}
              type="button"
              onClick={() => setTxTypeFilter(opt.value)}
              className={`rounded-full px-3 py-1 font-medium whitespace-nowrap transition-colors ${
                txTypeFilter === opt.value
                  ? "bg-white/[0.1] text-slate-100"
                  : "text-slate-400 hover:text-slate-200"
              }`}
            >
              {opt.label}
            </button>
          ))}
        </div>
      </div>

      {/* Mobile Date-Grouped 2-Line Transaction Cards */}
      <div className="md:hidden space-y-3.5">
        {ledgerQuery.isLoading ? (
          <div className="rounded-2xl border border-white/[0.06] bg-[#12161F] py-12 text-center text-xs text-slate-500">
            Loading transactions...
          </div>
        ) : groupedMobileItems.length === 0 ? (
          <div className="rounded-2xl border border-white/[0.06] bg-[#12161F] py-12 text-center text-xs text-slate-500 px-4">
            No transactions in cycle {cycle} matching the current filters.
          </div>
        ) : (
          groupedMobileItems.map((group) => (
            <div key={group.key} className="space-y-1.5">
              <div className="px-1 text-[11px] font-semibold text-slate-500">
                {group.label}
              </div>
              <div className="rounded-2xl border border-white/[0.06] bg-[#12161F] divide-y divide-white/[0.05] overflow-hidden">
                {group.items.map((item) => {
                  if (item.kind === "paired_transfer") {
                    const { outflow, inflow } = item;
                    const fromName =
                      outflow.account_id !== null
                        ? (accountNameById.get(outflow.account_id) ?? "Account")
                        : "Unassigned";
                    const toName =
                      inflow.account_id !== null
                        ? (accountNameById.get(inflow.account_id) ?? "Account")
                        : "Unassigned";
                    const isSelected = expandedId === outflow.id || expandedId === inflow.id;
                    const subtitle = cleanTransferSubtitle(outflow.merchant_raw, inflow.merchant_raw);
                    return (
                      <button
                        key={item.key}
                        type="button"
                        onClick={() => setExpandedId(isSelected ? null : outflow.id)}
                        className={`w-full text-left px-3.5 py-3 flex items-center justify-between gap-3 transition-colors ${
                          isSelected ? "bg-white/[0.05]" : "active:bg-white/[0.04]"
                        }`}
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1 text-[13px] font-medium text-slate-200 truncate">
                            <span className="truncate">{fromName}</span>
                            <ArrowRight className="w-3 h-3 text-indigo-400 shrink-0" />
                            <span className="truncate">{toName}</span>
                          </div>
                          <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-slate-500 truncate">
                            <span className="h-1.5 w-1.5 rounded-full bg-indigo-400 shrink-0" />
                            <span className="truncate">Transfer · {subtitle}</span>
                          </div>
                        </div>
                        <div className="flex items-center gap-2 shrink-0">
                          <span className="text-[13px] font-medium tabular-nums text-slate-400">
                            {formatCents(Math.abs(outflow.amount_cents), outflow.currency)}
                          </span>
                          <StatusDot status={outflow.reconciliation_status} compact />
                        </div>
                      </button>
                    );
                  }

                  if (item.kind === "paired_refund") {
                    const { expense, refunds } = item;
                    const accName =
                      expense.account_id !== null
                        ? (accountNameById.get(expense.account_id) ?? "Account")
                        : "Unassigned";
                    const isSelected =
                      expandedId === expense.id || refunds.some((r) => r.id === expandedId);
                    return (
                      <button
                        key={item.key}
                        type="button"
                        onClick={() => setExpandedId(isSelected ? null : expense.id)}
                        className={`w-full text-left px-3.5 py-3 flex items-center justify-between gap-3 transition-colors ${
                          isSelected ? "bg-white/[0.05]" : "active:bg-white/[0.04]"
                        }`}
                      >
                        <div className="min-w-0 flex-1">
                          <div className="text-[13px] font-medium text-slate-300 truncate">
                            {expense.merchant_raw}
                          </div>
                          <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-slate-500 truncate">
                            <span className="h-1.5 w-1.5 rounded-full bg-emerald-400 shrink-0" />
                            <span className="truncate">
                              Waived · {formatCents(Math.abs(expense.amount_cents), expense.currency)} · {accName}
                            </span>
                          </div>
                        </div>
                        <div className="flex items-center gap-2 shrink-0">
                          <span className="text-[13px] font-medium tabular-nums text-slate-500">
                            {formatCents(0, expense.currency)}
                          </span>
                          <StatusDot status={expense.reconciliation_status} compact />
                        </div>
                      </button>
                    );
                  }

                  const tx = item.tx;
                  const isSelected = expandedId === tx.id;
                  const accName =
                    tx.account_id !== null
                      ? (accountNameById.get(tx.account_id) ?? "Account")
                      : "Unassigned";
                  const resolvedCategoryLabel =
                    tx.category_id !== null
                      ? (categoryNameById.get(tx.category_id) ?? tx.category ?? null)
                      : tx.category;
                  const subtitleLabel =
                    tx.splits.length > 0
                      ? `Split (${tx.splits.length})`
                      : resolvedCategoryLabel ??
                        (tx.tx_type === "income"
                          ? "Income"
                          : tx.tx_type === "transfer"
                            ? "Transfer"
                            : tx.tx_type === "opening_balance"
                              ? "Starting Balance"
                              : tx.tx_type === "refund"
                                ? "Refund"
                                : "Uncategorized");
                  const dotColor =
                    tx.tx_type === "income"
                      ? "#34D399"
                      : tx.tx_type === "transfer"
                        ? "#818CF8"
                        : tx.tx_type === "opening_balance"
                          ? "#38BDF8"
                          : getCategoryDotColor(resolvedCategoryLabel);
                  return (
                    <button
                      key={item.key}
                      type="button"
                      onClick={() => setExpandedId(isSelected ? null : tx.id)}
                      className={`w-full text-left px-3.5 py-3 flex items-center justify-between gap-3 transition-colors ${
                        isSelected ? "bg-white/[0.05]" : "active:bg-white/[0.04]"
                      }`}
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <span className="text-[13px] font-medium text-slate-100 truncate">
                            {tx.merchant_raw}
                          </span>
                          {tx.receipt && (
                            <Paperclip className="w-3 h-3 text-slate-500 shrink-0" />
                          )}
                          {tx.cycle_key_locked && (
                            <Lock className="w-3 h-3 text-slate-500 shrink-0" />
                          )}
                        </div>
                        <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-slate-500 truncate">
                          <span
                            className="h-1.5 w-1.5 rounded-full shrink-0"
                            style={{ backgroundColor: dotColor }}
                          />
                          {!group.isDateGroup && (
                            <>
                              <span className="tabular-nums shrink-0">
                                {formatIsoDate(tx.effective_date)}
                              </span>
                              <span>·</span>
                            </>
                          )}
                          <span className="truncate">{subtitleLabel}</span>
                          <span>·</span>
                          <span className="truncate">{accName}</span>
                        </div>
                      </div>
                      <div className="flex items-center gap-2 shrink-0">
                        <span
                          className={`text-[13px] font-medium tabular-nums ${
                            tx.reconciliation_status === "voided"
                              ? "text-slate-500 line-through"
                              : tx.tx_type === "transfer"
                                ? "text-slate-400"
                                : tx.amount_cents > 0
                                  ? "text-emerald-400"
                                  : "text-slate-100"
                          }`}
                        >
                          {formatCents(tx.amount_cents, tx.currency, true)}
                        </span>
                        <StatusDot status={tx.reconciliation_status} compact />
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>
          ))
        )}
      </div>

      {/* Desktop Calm Rounded Transaction Table */}
      <div className="hidden md:block rounded-2xl border border-white/[0.06] bg-[#12161F] overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-white/[0.06] text-slate-500">
                <th
                  className="py-3 pl-5 pr-3 font-medium"
                  aria-sort={
                    sortCol === "date"
                      ? sortDir === "asc"
                        ? "ascending"
                        : "descending"
                      : "none"
                  }
                >
                  <button
                    type="button"
                    onClick={() => toggleSort("date")}
                    className={`inline-flex items-center gap-1 transition-colors hover:text-slate-200 ${
                      sortCol === "date" ? "text-slate-200" : ""
                    }`}
                  >
                    <span>Date</span>
                    {sortCol === "date" ? (
                      sortDir === "asc" ? (
                        <ArrowUp className="w-3 h-3 text-emerald-400" />
                      ) : (
                        <ArrowDown className="w-3 h-3 text-emerald-400" />
                      )
                    ) : (
                      <ArrowUpDown className="w-3 h-3 opacity-50" />
                    )}
                  </button>
                </th>
                <th
                  className="py-3 px-3 font-medium"
                  aria-sort={
                    sortCol === "merchant"
                      ? sortDir === "asc"
                        ? "ascending"
                        : "descending"
                      : "none"
                  }
                >
                  <button
                    type="button"
                    onClick={() => toggleSort("merchant")}
                    className={`inline-flex items-center gap-1 transition-colors hover:text-slate-200 ${
                      sortCol === "merchant" ? "text-slate-200" : ""
                    }`}
                  >
                    <span>Merchant</span>
                    {sortCol === "merchant" ? (
                      sortDir === "asc" ? (
                        <ArrowUp className="w-3 h-3 text-emerald-400" />
                      ) : (
                        <ArrowDown className="w-3 h-3 text-emerald-400" />
                      )
                    ) : (
                      <ArrowUpDown className="w-3 h-3 opacity-50" />
                    )}
                  </button>
                </th>
                <th className="py-3 px-3 font-medium hidden sm:table-cell">Account</th>
                <th className="py-3 px-3 font-medium">
                  <span className="inline-flex items-center gap-1">
                    Status
                    <LegendHelpButton
                      sectionId={LEGEND_SECTION_IDS.RESERVES_AND_BADGES}
                      label="Explain Ledger Status Badges"
                    />
                  </span>
                </th>
                <th
                  className="py-3 pl-3 pr-5 font-medium text-right"
                  aria-sort={
                    sortCol === "amount"
                      ? sortDir === "asc"
                        ? "ascending"
                        : "descending"
                      : "none"
                  }
                >
                  <button
                    type="button"
                    onClick={() => toggleSort("amount")}
                    className={`inline-flex items-center gap-1 transition-colors hover:text-slate-200 ${
                      sortCol === "amount" ? "text-slate-200" : ""
                    }`}
                  >
                    <span>Amount</span>
                    {sortCol === "amount" ? (
                      sortDir === "asc" ? (
                        <ArrowUp className="w-3 h-3 text-emerald-400" />
                      ) : (
                        <ArrowDown className="w-3 h-3 text-emerald-400" />
                      )
                    ) : (
                      <ArrowUpDown className="w-3 h-3 opacity-50" />
                    )}
                  </button>
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-white/[0.05]">
              {ledgerQuery.isLoading ? (
                <tr>
                  <td colSpan={5} className="py-12 text-center text-slate-500">
                    Loading transactions...
                  </td>
                </tr>
              ) : displayItems.length === 0 ? (
                <tr>
                  <td colSpan={5} className="py-12 text-center text-slate-500">
                    No transactions in cycle {cycle} matching the current filters.
                  </td>
                </tr>
              ) : (
                displayItems.map((item) => {
                  if (item.kind === "paired_transfer") {
                    const { outflow, inflow } = item;
                    const fromName =
                      outflow.account_id !== null
                        ? (accountNameById.get(outflow.account_id) ?? "Account")
                        : "Unassigned";
                    const toName =
                      inflow.account_id !== null
                        ? (accountNameById.get(inflow.account_id) ?? "Account")
                        : "Unassigned";
                    const isSelected = expandedId === outflow.id || expandedId === inflow.id;
                    const isHighlighted =
                      highlightedId === outflow.id || highlightedId === inflow.id;
                    const anyLocked = outflow.cycle_key_locked || inflow.cycle_key_locked;
                    const subtitle = cleanTransferSubtitle(outflow.merchant_raw, inflow.merchant_raw);
                    return (
                      <tr
                        key={item.key}
                        id={`ledger-tx-${outflow.id}`}
                        data-tx-ids={`${outflow.id} ${inflow.id}`}
                        onClick={() => setExpandedId(isSelected ? null : outflow.id)}
                        className={`cursor-pointer transition-colors ${
                          isHighlighted
                            ? "bg-indigo-500/15 ring-1 ring-inset ring-indigo-400/60"
                            : isSelected
                              ? "bg-white/[0.05]"
                              : "hover:bg-white/[0.025]"
                        }`}
                      >
                        <td className="py-3.5 pl-5 pr-3 whitespace-nowrap text-slate-400 tabular-nums">
                          <div>{formatIsoDate(outflow.effective_date)}</div>
                          {outflow.effective_date !== inflow.effective_date && (
                            <div className="text-[11px] text-slate-500">
                              Arrived {formatIsoDate(inflow.effective_date)}
                            </div>
                          )}
                        </td>
                        <td className="py-3.5 px-3">
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <span className="inline-flex items-center gap-1.5 text-sm font-medium text-slate-200">
                              <span>{fromName}</span>
                              <ArrowRight className="w-3.5 h-3.5 text-indigo-400 shrink-0" />
                              <span>{toName}</span>
                            </span>
                            {anyLocked && (
                              <span title="Cycle locked" className="text-slate-500">
                                <Lock className="w-3 h-3" />
                              </span>
                            )}
                          </div>
                          <div className="mt-0.5 flex items-center gap-1.5 text-slate-500 truncate max-w-md">
                            <span className="h-1.5 w-1.5 rounded-full bg-indigo-400 shrink-0" />
                            <span className="truncate">Transfer · {subtitle}</span>
                          </div>
                        </td>
                        <td className="py-3.5 px-3 whitespace-nowrap text-slate-500 hidden sm:table-cell">
                          Internal
                        </td>
                        <td className="py-3.5 px-3 whitespace-nowrap">
                          <StatusDot status={outflow.reconciliation_status} />
                        </td>
                        <td className="py-3.5 pl-3 pr-5 whitespace-nowrap text-right text-sm font-medium tabular-nums text-slate-400">
                          {formatCents(Math.abs(outflow.amount_cents), outflow.currency)}
                        </td>
                      </tr>
                    );
                  }

                  if (item.kind === "paired_refund") {
                    const { expense, refunds } = item;
                    const accName =
                      expense.account_id !== null
                        ? (accountNameById.get(expense.account_id) ?? "Account")
                        : "Unassigned";
                    const isSelected =
                      expandedId === expense.id || refunds.some((r) => r.id === expandedId);
                    const isHighlighted =
                      highlightedId === expense.id || refunds.some((r) => r.id === highlightedId);
                    const anyLocked =
                      expense.cycle_key_locked || refunds.some((r) => r.cycle_key_locked);
                    const firstRefund = refunds[0];
                    const resolvedCategoryLabel =
                      expense.category_id !== null
                        ? (categoryNameById.get(expense.category_id) ?? expense.category ?? null)
                        : expense.category;
                    return (
                      <tr
                        key={item.key}
                        id={`ledger-tx-${expense.id}`}
                        data-tx-ids={[expense.id, ...refunds.map((r) => r.id)].join(" ")}
                        onClick={() => setExpandedId(isSelected ? null : expense.id)}
                        className={`cursor-pointer transition-colors ${
                          isHighlighted
                            ? "bg-emerald-500/15 ring-1 ring-inset ring-emerald-400/60"
                            : isSelected
                              ? "bg-white/[0.05]"
                              : "hover:bg-white/[0.025]"
                        }`}
                      >
                        <td className="py-3.5 pl-5 pr-3 whitespace-nowrap text-slate-400 tabular-nums">
                          <div>{formatIsoDate(expense.effective_date)}</div>
                          {firstRefund && firstRefund.effective_date !== expense.effective_date && (
                            <div className="text-[11px] text-slate-500">
                              Refunded {formatIsoDate(firstRefund.effective_date)}
                            </div>
                          )}
                        </td>
                        <td className="py-3.5 px-3">
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <span className="text-sm font-medium text-slate-300">
                              {expense.merchant_raw}
                            </span>
                            {anyLocked && (
                              <span title="Cycle locked" className="text-slate-500">
                                <Lock className="w-3 h-3" />
                              </span>
                            )}
                          </div>
                          <div className="mt-0.5 flex items-center gap-1.5 text-slate-500 truncate max-w-md">
                            <span className="h-1.5 w-1.5 rounded-full bg-emerald-400 shrink-0" />
                            <span className="truncate">
                              {resolvedCategoryLabel
                                ? `${resolvedCategoryLabel} · Waived / Refunded`
                                : "Waived / Refunded"}
                              {" · "}
                              {formatCents(Math.abs(expense.amount_cents), expense.currency)} offset
                            </span>
                          </div>
                        </td>
                        <td className="py-3.5 px-3 whitespace-nowrap text-slate-400 hidden sm:table-cell">
                          {accName}
                        </td>
                        <td className="py-3.5 px-3 whitespace-nowrap">
                          <StatusDot status={expense.reconciliation_status} />
                        </td>
                        <td className="py-3.5 pl-3 pr-5 whitespace-nowrap text-right text-sm font-medium tabular-nums text-slate-500">
                          {formatCents(0, expense.currency)}
                        </td>
                      </tr>
                    );
                  }

                  const tx = item.tx;
                  const isSelected = expandedId === tx.id;
                  const isHighlighted = highlightedId === tx.id;
                  const resolvedCategoryLabel =
                    tx.category_id !== null
                      ? (categoryNameById.get(tx.category_id) ?? tx.category ?? null)
                      : tx.category;
                  const subtitleTypeLabel =
                    tx.tx_type === "income"
                      ? "Income"
                      : tx.tx_type === "transfer"
                        ? "Transfer"
                        : tx.tx_type === "opening_balance"
                          ? "Starting Balance"
                          : tx.tx_type === "refund"
                            ? "Refund"
                            : null;
                  const dotColor =
                    tx.tx_type === "income"
                      ? "#34D399"
                      : tx.tx_type === "transfer"
                        ? "#818CF8"
                        : tx.tx_type === "opening_balance"
                          ? "#38BDF8"
                          : getCategoryDotColor(resolvedCategoryLabel);
                  return (
                    <tr
                      key={item.key}
                      id={`ledger-tx-${tx.id}`}
                      onClick={() => setExpandedId(isSelected ? null : tx.id)}
                      className={`cursor-pointer transition-colors ${
                        isHighlighted
                          ? "bg-indigo-500/15 ring-1 ring-inset ring-indigo-400/60"
                          : isSelected
                            ? "bg-white/[0.05]"
                            : "hover:bg-white/[0.025]"
                      }`}
                    >
                      <td className="py-3.5 pl-5 pr-3 whitespace-nowrap text-slate-400 tabular-nums">
                        <div>{formatIsoDate(tx.effective_date)}</div>
                        {tx.occurred_date &&
                          tx.posted_date &&
                          tx.occurred_date !== tx.posted_date && (
                            <div className="text-[11px] text-slate-500">
                              Posted {formatIsoDate(tx.posted_date)}
                            </div>
                          )}
                      </td>
                      <td className="py-3.5 px-3">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <span className="text-sm font-medium text-slate-100">
                            {tx.merchant_raw}
                          </span>
                          {tx.receipt && (
                            <span title="Receipt attached" className="text-slate-500">
                              <Paperclip className="w-3.5 h-3.5" />
                            </span>
                          )}
                          {tx.cycle_key_locked && (
                            <span title="Cycle locked" className="text-slate-500">
                              <Lock className="w-3 h-3" />
                            </span>
                          )}
                          {tx.is_stale && (
                            <span
                              title="Unmatched for over 14 days"
                              className="text-[11px] text-amber-400 font-medium"
                            >
                              · Stale
                            </span>
                          )}
                          {tx.related_tx !== null && (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                handleJumpToRelated(tx.related_tx!);
                              }}
                              title={formatRelatedTooltip(tx, tx.related_tx)}
                              className="inline-flex items-center gap-1 text-[11px] text-indigo-300/90 hover:text-indigo-200 transition-colors"
                            >
                              <Link2 className="w-3 h-3 shrink-0" />
                              <span>{formatRelatedBadgeLabel(tx, tx.related_tx)}</span>
                            </button>
                          )}
                        </div>
                        {tx.splits.length > 0 ? (
                          <div className="mt-0.5 flex items-center gap-1.5 text-slate-400">
                            <Scissors className="w-3 h-3 text-sky-400 shrink-0" />
                            <span className="truncate max-w-md">
                              {tx.splits
                                .map((s) => `${s.category_name} ${formatCents(s.amount_cents, tx.currency)}`)
                                .join(" · ")}
                            </span>
                          </div>
                        ) : resolvedCategoryLabel ? (
                          <div className="mt-0.5 flex items-center gap-1.5 text-slate-400">
                            <span
                              className="h-1.5 w-1.5 rounded-full shrink-0"
                              style={{ backgroundColor: dotColor }}
                            />
                            <span>{resolvedCategoryLabel}</span>
                          </div>
                        ) : subtitleTypeLabel ? (
                          <div className="mt-0.5 flex items-center gap-1.5 text-slate-500">
                            <span
                              className="h-1.5 w-1.5 rounded-full shrink-0"
                              style={{ backgroundColor: dotColor }}
                            />
                            <span>{subtitleTypeLabel}</span>
                          </div>
                        ) : (
                          <div className="mt-0.5 text-slate-600">Uncategorized</div>
                        )}
                      </td>
                      <td className="py-3.5 px-3 whitespace-nowrap text-slate-400 hidden sm:table-cell">
                        {tx.account_id !== null
                          ? (accountNameById.get(tx.account_id) ?? "Account")
                          : "Unassigned"}
                      </td>
                      <td className="py-3.5 px-3 whitespace-nowrap">
                        <StatusDot status={tx.reconciliation_status} />
                      </td>
                      <td
                        className={`py-3.5 pl-3 pr-5 whitespace-nowrap text-right text-sm font-medium tabular-nums ${
                          tx.reconciliation_status === "voided"
                            ? "text-slate-500 line-through"
                            : tx.tx_type === "transfer"
                              ? "text-slate-400"
                              : tx.amount_cents > 0
                                ? "text-emerald-400"
                                : "text-slate-100"
                        }`}
                      >
                        <div>{formatCents(tx.amount_cents, tx.currency, true)}</div>
                        {tx.amount_variance_cents !== 0 && (
                          <div className="text-[11px] font-normal text-amber-400">
                            Var {formatCents(tx.amount_variance_cents, tx.currency, true)}
                          </div>
                        )}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Mobile Filters Bottom Sheet */}
      {showMobileFilters && (
        <div className="md:hidden fixed inset-0 z-50 flex items-end">
          <div
            className="animate-backdrop-fade fixed inset-0 bg-black/60 backdrop-blur-[2px]"
            onClick={() => setShowMobileFilters(false)}
            aria-hidden="true"
          />
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Filter transactions"
            className="animate-sheet-responsive relative z-10 w-full rounded-t-3xl border-t border-white/[0.1] bg-[#0F131C] shadow-2xl safe-pb"
          >
            <div className="mx-auto mt-2.5 mb-1 h-1 w-9 rounded-full bg-white/[0.18]" />
            <div className="flex items-center justify-between px-5 py-3 border-b border-white/[0.06]">
              <h2 className="text-sm font-semibold text-slate-100">Filters &amp; Rules</h2>
              <button
                type="button"
                onClick={() => setShowMobileFilters(false)}
                aria-label="Close filters"
                className="rounded-full p-1.5 text-slate-400 hover:bg-white/[0.06]"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-5 space-y-4 text-xs">
              <div>
                <label className="block text-slate-400 mb-1.5">Account</label>
                <select
                  value={accountId}
                  onChange={(e) => setAccountId(e.target.value)}
                  className="w-full rounded-xl border border-white/[0.08] bg-[#12161F] px-3 py-2.5 text-xs text-slate-100"
                >
                  <option value="">All Accounts</option>
                  {(accountsQuery.data ?? []).map((acc) => (
                    <option key={acc.id} value={String(acc.id)}>
                      {acc.name}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-slate-400 mb-1.5">Status</label>
                <select
                  value={statusFilter}
                  onChange={(e) => setStatusFilter(e.target.value)}
                  className="w-full rounded-xl border border-white/[0.08] bg-[#12161F] px-3 py-2.5 text-xs text-slate-100"
                >
                  <option value="">All Statuses</option>
                  <option value="reconciled">Reconciled</option>
                  <option value="cleared_bank">Cleared</option>
                  <option value="unmatched_local">Unmatched</option>
                  <option value="manual_final">Cash / Final</option>
                  <option value="voided">Voided</option>
                </select>
              </div>
              <div>
                <label className="block text-slate-400 mb-1.5">Sort By</label>
                <select
                  value={`${sortCol}:${sortDir}`}
                  onChange={(e) => {
                    const [c, d] = e.target.value.split(":") as [
                      "date" | "merchant" | "amount",
                      "asc" | "desc",
                    ];
                    setSortCol(c);
                    setSortDir(d);
                  }}
                  className="w-full rounded-xl border border-white/[0.08] bg-[#12161F] px-3 py-2.5 text-xs text-slate-100"
                >
                  <option value="date:desc">Date (Newest first)</option>
                  <option value="date:asc">Date (Oldest first)</option>
                  <option value="amount:asc">Amount (Largest spend first)</option>
                  <option value="amount:desc">Amount (Largest inflow first)</option>
                  <option value="merchant:asc">Merchant (A–Z)</option>
                  <option value="merchant:desc">Merchant (Z–A)</option>
                </select>
              </div>
              <button
                type="button"
                onClick={() => {
                  setShowMobileFilters(false);
                  setShowPayeeRules(true);
                }}
                className="w-full flex items-center justify-between rounded-xl border border-white/[0.06] bg-[#12161F] px-3.5 py-3 text-slate-200"
              >
                <span className="inline-flex items-center gap-2 font-medium">
                  <Sparkles className="w-3.5 h-3.5 text-amber-400/90" />
                  Payee Auto-Categorization Rules
                </span>
                <span className="text-slate-400 tabular-nums">{payeeRules.length}</span>
              </button>
              <div className="flex items-center justify-between gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => {
                    setAccountId("");
                    setStatusFilter("");
                    setSortCol("date");
                    setSortDir("desc");
                  }}
                  className="rounded-full border border-white/[0.08] px-4 py-2 text-slate-300"
                >
                  Reset
                </button>
                <button
                  type="button"
                  onClick={() => setShowMobileFilters(false)}
                  className="rounded-full bg-emerald-500 px-5 py-2 font-semibold text-[#0B0E14]"
                >
                  Done
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Slide-Over Transaction / Transfer Detail Sheet */}
      {selectedDisplayItem && selectedDisplayItem.kind === "single" && (
        <TransactionDetailSheet
          key={selectedDisplayItem.tx.id}
          tx={selectedDisplayItem.tx}
          accountName={
            selectedDisplayItem.tx.account_id !== null
              ? (accountNameById.get(selectedDisplayItem.tx.account_id) ?? "Account")
              : "Unassigned"
          }
          categories={categories}
          groups={groups}
          payeeRules={payeeRules}
          onClose={() => setExpandedId(null)}
          onPatch={(patch) =>
            patchMutation
              .mutateAsync({ id: selectedDisplayItem.tx.id, patch })
              .then(() => undefined)
          }
          onOpenSplit={() => setSplittingTx(selectedDisplayItem.tx)}
          onJumpToRelated={handleJumpToRelated}
          onError={(msg) => setErrorMsg(msg)}
          isPending={patchMutation.isPending}
        />
      )}

      {selectedDisplayItem && selectedDisplayItem.kind === "paired_transfer" && (
        <PairedTransferSheet
          key={selectedDisplayItem.key}
          outflow={selectedDisplayItem.outflow}
          inflow={selectedDisplayItem.inflow}
          fromName={
            selectedDisplayItem.outflow.account_id !== null
              ? (accountNameById.get(selectedDisplayItem.outflow.account_id) ?? "Account")
              : "Unassigned"
          }
          toName={
            selectedDisplayItem.inflow.account_id !== null
              ? (accountNameById.get(selectedDisplayItem.inflow.account_id) ?? "Account")
              : "Unassigned"
          }
          onClose={() => setExpandedId(null)}
          onPatch={(id, patch) =>
            patchMutation.mutateAsync({ id, patch }).then(() => undefined)
          }
          isPending={patchMutation.isPending}
        />
      )}

      {selectedDisplayItem && selectedDisplayItem.kind === "paired_refund" && (
        <PairedRefundSheet
          key={selectedDisplayItem.key}
          expense={selectedDisplayItem.expense}
          refunds={selectedDisplayItem.refunds}
          accountName={
            selectedDisplayItem.expense.account_id !== null
              ? (accountNameById.get(selectedDisplayItem.expense.account_id) ?? "Account")
              : "Unassigned"
          }
          onClose={() => setExpandedId(null)}
          onPatch={(id, patch) =>
            patchMutation.mutateAsync({ id, patch }).then(() => undefined)
          }
          isPending={patchMutation.isPending}
        />
      )}

      {splittingTx && (
        <SplitEditorModal
          tx={splittingTx}
          categories={categories}
          groups={groups}
          onClose={() => setSplittingTx(null)}
        />
      )}
      {showPayeeRules && (
        <PayeeRulesModal
          rules={payeeRules}
          onClose={() => setShowPayeeRules(false)}
          onError={(msg) => setErrorMsg(msg)}
        />
      )}
    </div>
  );
}

function TransactionDetailSheet({
  tx,
  accountName,
  categories,
  groups,
  payeeRules,
  onClose,
  onPatch,
  onOpenSplit,
  onJumpToRelated,
  onError,
  isPending,
}: {
  tx: TransactionResponse;
  accountName: string;
  categories: CategoryResponse[];
  groups: CategoryGroupResponse[];
  payeeRules: PayeeRuleResponse[];
  onClose: () => void;
  onPatch: (patch: TransactionPatch) => Promise<void>;
  onOpenSplit: () => void;
  onJumpToRelated: (rel: RelatedTransactionSummary) => void;
  onError: (msg: string) => void;
  isPending: boolean;
}) {
  const queryClient = useQueryClient();
  const { pushToast } = useToast();
  const [selectedCategoryId, setSelectedCategoryId] = useState<string>(
    tx.category_id !== null ? String(tx.category_id) : "",
  );
  const [txTypeInput, setTxTypeInput] = useState<TxType>(tx.tx_type);
  const [notesInput, setNotesInput] = useState(tx.notes ?? "");
  const [cycleInput, setCycleInput] = useState(tx.cycle_key);
  const [confirmLockCycle, setConfirmLockCycle] = useState(false);
  const [savingDetails, setSavingDetails] = useState(false);
  const [justSaved, setJustSaved] = useState(false);
  const savedTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (savedTimerRef.current !== null) {
        window.clearTimeout(savedTimerRef.current);
      }
    };
  }, []);

  function clearSavedIndicator() {
    if (savedTimerRef.current !== null) {
      window.clearTimeout(savedTimerRef.current);
      savedTimerRef.current = null;
    }
    setJustSaved(false);
  }

  function triggerSavedIndicator() {
    clearSavedIndicator();
    setJustSaved(true);
    savedTimerRef.current = window.setTimeout(() => {
      setJustSaved(false);
      savedTimerRef.current = null;
    }, 2200);
  }

  const cycleInputValid = /^\d{4}-(0[1-9]|1[0-2])$/.test(cycleInput.trim());

  const matchingExactRule = useMemo(() => {
    const target = tx.merchant_normalized.trim().toUpperCase();
    return (
      payeeRules.find(
        (r) => r.match_type === "exact" && r.pattern.trim().toUpperCase() === target,
      ) ?? null
    );
  }, [payeeRules, tx.merchant_normalized]);

  const groupedCategories = useMemo(() => {
    const groupNameById = new Map<number, string>();
    for (const g of groups) {
      groupNameById.set(g.id, g.name);
    }
    const byGroup = new Map<string, CategoryResponse[]>();
    for (const c of categories.filter((cat) => !cat.archived)) {
      const gName = groupNameById.get(c.group_id) ?? "Categories";
      const list = byGroup.get(gName) ?? [];
      list.push(c);
      byGroup.set(gName, list);
    }
    return Array.from(byGroup.entries());
  }, [categories, groups]);

  const createRuleMutation = useMutation({
    mutationFn: (categoryId: number) =>
      api.createPayeeRule({
        match_type: "exact",
        pattern: tx.merchant_normalized,
        category_id: categoryId,
        priority: 50,
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["payee-rules"] });
      pushToast({
        message: `Payee rule saved for ${tx.merchant_raw}`,
        tone: "success",
      });
    },
    onError: (err: unknown) => {
      onError(err instanceof ApiError ? err.message : "Failed to save payee rule.");
    },
  });

  const deleteRuleMutation = useMutation({
    mutationFn: (ruleId: number) => api.deletePayeeRule(ruleId),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["payee-rules"] });
      pushToast({ message: "Payee rule removed", tone: "info" });
    },
    onError: (err: unknown) => {
      onError(err instanceof ApiError ? err.message : "Failed to remove payee rule.");
    },
  });

  const canSplit =
    tx.tx_type !== "opening_balance" &&
    tx.tx_type !== "income" &&
    tx.reconciliation_status !== "voided";

  return (
    <>
      <div
        className="animate-backdrop-fade fixed inset-0 z-40 bg-black/55 backdrop-blur-[2px]"
        onClick={onClose}
        aria-hidden="true"
      />
      <aside
        role="dialog"
        aria-modal="true"
        aria-label={`Transaction details for ${tx.merchant_raw}`}
        className="animate-sheet-responsive fixed inset-x-0 bottom-0 top-auto max-h-[90dvh] rounded-t-3xl border-t md:inset-y-0 md:left-auto md:right-0 md:max-h-none md:rounded-none md:border-t-0 md:border-l z-50 w-full md:max-w-md border-white/[0.1] md:border-white/[0.07] bg-[#0F131C] shadow-2xl flex flex-col overflow-hidden"
      >
        <div className="md:hidden mx-auto mt-2.5 mb-0.5 h-1 w-9 rounded-full bg-white/[0.18] shrink-0" />
        {/* Sheet Header */}
        <div className="px-5 md:px-6 py-4 md:py-5 border-b border-white/[0.06] flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h2 className="text-base font-semibold text-slate-100 truncate">{tx.merchant_raw}</h2>
            <p className="text-xs text-slate-400 mt-0.5 tabular-nums">
              {formatIsoDate(tx.effective_date)} · {accountName}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close transaction sheet"
            className="p-1.5 rounded-lg text-slate-400 hover:text-slate-100 hover:bg-white/[0.06] transition-colors"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Sheet Body */}
        <div className="px-6 py-5 space-y-5 overflow-y-auto flex-1 text-xs">
          {/* Amount & Status */}
          <div className="flex items-baseline justify-between pb-4 border-b border-white/[0.06]">
            <div className="space-y-1">
              <StatusDot status={tx.reconciliation_status} />
              <div className="text-slate-500">
                Cycle {tx.cycle_key}
                {tx.cycle_key_locked && <span className="ml-1 text-amber-400">(locked)</span>}
              </div>
            </div>
            <div className="text-right tabular-nums">
              <div
                className={`text-2xl font-semibold ${
                  tx.reconciliation_status === "voided"
                    ? "text-slate-500 line-through"
                    : tx.amount_cents > 0
                      ? "text-emerald-400"
                      : "text-slate-100"
                }`}
              >
                {formatCents(tx.amount_cents, tx.currency, true)}
              </div>
              {tx.original_amount_cents !== null && (
                <div className="text-[11px] text-slate-500 mt-0.5">
                  Pre-settlement: {formatCents(tx.original_amount_cents, tx.currency)}
                </div>
              )}
            </div>
          </div>

          {tx.bank_merchant_raw && (
            <div className="text-xs text-slate-400 space-y-0.5">
              <div className="text-slate-500">Bank descriptor</div>
              <div className="text-slate-300 font-mono break-all">{tx.bank_merchant_raw}</div>
            </div>
          )}

          {tx.related_tx && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-indigo-500/25 bg-indigo-500/10 px-3 py-2.5 text-indigo-200">
              <div className="flex items-center gap-1.5 min-w-0">
                <Link2 className="w-3.5 h-3.5 text-indigo-400 shrink-0" />
                <span className="truncate">
                  {tx.tx_type === "transfer" ? (
                    <>
                      Paired {tx.amount_cents < 0 ? "to" : "from"}{" "}
                      <strong className="text-indigo-100">
                        {tx.related_tx.account_name ?? "linked account"}
                      </strong>
                    </>
                  ) : (
                    <>
                      Original: <strong className="text-indigo-100">{tx.related_tx.merchant_raw}</strong>
                    </>
                  )}{" "}
                  · {formatIsoDate(tx.related_tx.effective_date)}
                </span>
              </div>
              <button
                type="button"
                onClick={() => onJumpToRelated(tx.related_tx!)}
                className="inline-flex items-center gap-1 rounded-full border border-indigo-400/35 bg-indigo-500/20 px-2.5 py-0.5 text-[11px] font-medium text-indigo-200 hover:bg-indigo-500/30 shrink-0"
              >
                <span>Jump</span>
                <ArrowRight className="w-3 h-3" />
              </button>
            </div>
          )}

          {/* Editable Details */}
          <div className="space-y-3.5">
            {tx.tx_type !== "opening_balance" && (
              <div>
                <label className="block text-slate-400 mb-1">Type</label>
                <select
                  value={txTypeInput}
                  onChange={(e) => {
                    setTxTypeInput(e.target.value as TxType);
                    clearSavedIndicator();
                  }}
                  className="w-full rounded-xl border border-white/[0.08] bg-[#151A26] px-3 py-2 text-xs text-slate-100"
                >
                  {tx.amount_cents < 0 ? (
                    <>
                      <option value="expense">Expense</option>
                      <option value="transfer">Transfer</option>
                    </>
                  ) : (
                    <>
                      <option value="income">Income</option>
                      <option value="refund">Refund</option>
                      <option value="transfer">Transfer</option>
                    </>
                  )}
                </select>
              </div>
            )}

            <div>
              <div className="flex items-center justify-between mb-1">
                <label className="text-slate-400">Category</label>
                {canSplit && (
                  <button
                    type="button"
                    onClick={onOpenSplit}
                    className="inline-flex items-center gap-1 text-[11px] font-medium text-sky-400 hover:text-sky-300"
                  >
                    <Scissors className="w-3 h-3" />
                    {tx.splits.length > 0 ? "Edit Splits" : "Split"}
                  </button>
                )}
              </div>
              {tx.splits.length > 0 ? (
                <div className="rounded-xl border border-sky-500/25 bg-sky-500/10 px-3 py-2 text-xs text-sky-200 space-y-1">
                  <div className="font-medium">Split across {tx.splits.length} categories</div>
                  <div className="text-[11px] text-sky-200/80">
                    {tx.splits
                      .map((s) => `${s.category_name} ${formatCents(s.amount_cents, tx.currency)}`)
                      .join(" · ")}
                  </div>
                </div>
              ) : (
                <select
                  value={selectedCategoryId}
                  onChange={(e) => {
                    setSelectedCategoryId(e.target.value);
                    clearSavedIndicator();
                  }}
                  className="w-full rounded-xl border border-white/[0.08] bg-[#151A26] px-3 py-2 text-xs text-slate-100"
                >
                  <option value="">Uncategorized</option>
                  {groupedCategories.map(([gName, cats]) => (
                    <optgroup key={gName} label={gName}>
                      {cats.map((c) => (
                        <option key={c.id} value={String(c.id)}>
                          {c.name}
                        </option>
                      ))}
                    </optgroup>
                  ))}
                </select>
              )}
            </div>

            <div>
              <label className="block text-slate-400 mb-1">Notes</label>
              <input
                type="text"
                value={notesInput}
                onChange={(e) => {
                  setNotesInput(e.target.value);
                  clearSavedIndicator();
                }}
                placeholder="Optional notes..."
                className="w-full rounded-xl border border-white/[0.08] bg-[#151A26] px-3 py-2 text-xs text-slate-100 placeholder:text-slate-500"
              />
            </div>

            {tx.splits.length === 0 &&
              (matchingExactRule ? (
                <div className="flex items-center justify-between gap-2 rounded-xl border border-emerald-500/25 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-300">
                  <span className="inline-flex items-center gap-1.5 min-w-0 truncate">
                    <Check className="w-3.5 h-3.5 shrink-0" />
                    <span className="truncate">Auto-rule: {matchingExactRule.category_name}</span>
                  </span>
                  <button
                    type="button"
                    disabled={deleteRuleMutation.isPending}
                    onClick={() => deleteRuleMutation.mutate(matchingExactRule.id)}
                    className="inline-flex items-center gap-1 rounded-full border border-rose-500/35 bg-rose-500/15 px-2 py-0.5 text-[11px] font-medium text-rose-300 hover:bg-rose-500/25 disabled:opacity-50 shrink-0"
                  >
                    <RotateCcw className="w-3 h-3" />
                    Undo
                  </button>
                </div>
              ) : selectedCategoryId ? (
                <button
                  type="button"
                  disabled={createRuleMutation.isPending}
                  onClick={() => createRuleMutation.mutate(Number(selectedCategoryId))}
                  className="w-full inline-flex items-center justify-center gap-1.5 rounded-xl border border-white/[0.08] bg-[#151A26] px-3 py-2 text-xs text-slate-200 hover:bg-white/[0.06] disabled:opacity-60 transition-colors"
                >
                  <Sparkles className="w-3.5 h-3.5 text-amber-400" />
                  Always categorize this merchant
                </button>
              ) : null)}
          </div>

          {/* Cycle Lock Controls */}
          {tx.tx_type !== "opening_balance" && (
            <div className="pt-4 border-t border-white/[0.06] space-y-2.5">
              <div className="text-slate-400">Billing Cycle Override</div>
              <div className="flex items-center gap-2">
                <input
                  type="text"
                  value={cycleInput}
                  onChange={(e) => {
                    setCycleInput(e.target.value);
                    setConfirmLockCycle(false);
                  }}
                  placeholder="YYYY-MM"
                  aria-label="Target billing cycle"
                  className="w-28 rounded-xl border border-white/[0.08] bg-[#151A26] px-3 py-1.5 text-xs text-slate-200 tabular-nums"
                />
                <button
                  type="button"
                  disabled={isPending || !cycleInputValid}
                  onClick={() => setConfirmLockCycle(true)}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-white/[0.08] bg-[#151A26] px-3 py-1.5 text-xs text-slate-200 hover:bg-white/[0.06] disabled:opacity-50"
                >
                  <Lock className="w-3 h-3 text-amber-400" />
                  Lock Cycle
                </button>
                {tx.cycle_key_locked && (
                  <button
                    type="button"
                    disabled={isPending}
                    onClick={() => {
                      setConfirmLockCycle(false);
                      void onPatch({ cycle_key_locked: false })
                        .then(() =>
                          pushToast({
                            message: "Billing cycle unlocked",
                            tone: "info",
                          }),
                        )
                        .catch(() => {});
                    }}
                    title="Unlock and restore natural 28th–27th cycle from transaction date"
                    className="inline-flex items-center gap-1 rounded-xl border border-amber-500/35 bg-amber-500/10 px-3 py-1.5 text-xs font-medium text-amber-300 hover:bg-amber-500/20 disabled:opacity-50"
                  >
                    <Unlock className="w-3 h-3" />
                    Unlock
                  </button>
                )}
              </div>

              {confirmLockCycle && cycleInputValid && (
                <div className="rounded-xl border border-amber-500/35 bg-amber-500/10 p-3 space-y-2.5 text-xs">
                  <div className="flex items-start gap-2 text-amber-200">
                    <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
                    <span>
                      {cycleInput.trim() !== tx.cycle_key ? (
                        <>
                          Move &amp; lock from{" "}
                          <strong className="text-amber-300 tabular-nums">{tx.cycle_key}</strong> to{" "}
                          <strong className="text-amber-300 tabular-nums">{cycleInput.trim()}</strong>
                          ?
                        </>
                      ) : (
                        <>
                          Pin this transaction to{" "}
                          <strong className="text-amber-300 tabular-nums">{cycleInput.trim()}</strong>
                          ?
                        </>
                      )}
                    </span>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={isPending}
                      onClick={() => {
                        setConfirmLockCycle(false);
                        const targetCycle = cycleInput.trim();
                        void onPatch({ cycle_key: targetCycle })
                          .then(() =>
                            pushToast({
                              message: `Pinned to cycle ${targetCycle}`,
                              tone: "success",
                            }),
                          )
                          .catch(() => {});
                      }}
                      className="rounded-full bg-amber-400 px-3 py-1 text-xs font-semibold text-[#0B0E14] hover:bg-amber-300 disabled:opacity-50"
                    >
                      Confirm Lock
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmLockCycle(false)}
                      className="rounded-full border border-amber-500/30 px-3 py-1 text-xs text-amber-200 hover:bg-amber-500/15"
                    >
                      Cancel
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}

          {tx.reconciliation_status === "unmatched_local" && (
            <div className="pt-4 border-t border-white/[0.06] flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={isPending}
                onClick={() => void onPatch({ reconciliation_status: "manual_final" }).catch(() => {})}
                className="rounded-full border border-white/[0.1] bg-white/[0.04] px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-white/[0.08] disabled:opacity-50"
              >
                Mark Cash Final
              </button>
              <button
                type="button"
                disabled={isPending}
                onClick={() => void onPatch({ reconciliation_status: "voided" }).catch(() => {})}
                className="rounded-full border border-rose-500/30 bg-rose-500/15 px-3 py-1.5 text-xs font-medium text-rose-300 hover:bg-rose-500/25 disabled:opacity-50"
              >
                Void Entry
              </button>
            </div>
          )}

          {/* Receipt Line Items & PDF Link */}
          {(tx.line_items.length > 0 || tx.receipt) && (
            <div className="pt-4 border-t border-white/[0.06] space-y-3">
              <div className="flex items-center justify-between gap-2">
                <span className="text-slate-400">Receipt breakdown</span>
                {tx.receipt && (
                  <a
                    href={api.receiptImageUrl(tx.receipt.id)}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1.5 text-emerald-400 hover:text-emerald-300 font-medium"
                  >
                    <Receipt className="w-3.5 h-3.5" />
                    {tx.receipt.image_path.toLowerCase().endsWith(".pdf")
                      ? "Open PDF"
                      : "Open image"}
                  </a>
                )}
              </div>
              {tx.line_items.length > 0 && (
                <div className="space-y-2">
                  {tx.line_items.map((item) => (
                    <div key={item.id} className="flex items-center justify-between gap-3">
                      <span className="text-slate-300 truncate">
                        {item.name}
                        {item.item_type !== "item" && (
                          <span className="ml-1.5 text-[11px] text-slate-500 capitalize">
                            ({item.item_type})
                          </span>
                        )}
                      </span>
                      <span
                        className={`tabular-nums shrink-0 ${
                          item.total_cents < 0 ? "text-emerald-400" : "text-slate-200"
                        }`}
                      >
                        {formatCents(item.total_cents, tx.currency)}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>

        {/* Sheet Footer */}
        <div className="px-6 py-4 border-t border-white/[0.06] flex items-center justify-between gap-3">
          <button
            type="button"
            onClick={onClose}
            className="text-xs text-slate-400 hover:text-slate-100 transition-colors"
          >
            Close
          </button>
          <button
            type="button"
            disabled={isPending || savingDetails}
            onClick={async () => {
              const catIdNum = selectedCategoryId ? Number(selectedCategoryId) : null;
              const catObj = catIdNum ? categories.find((c) => c.id === catIdNum) : null;
              setSavingDetails(true);
              clearSavedIndicator();
              try {
                await onPatch({
                  tx_type:
                    tx.tx_type !== "opening_balance" && txTypeInput !== tx.tx_type
                      ? txTypeInput
                      : undefined,
                  category_id: tx.splits.length > 0 ? undefined : catIdNum,
                  category: tx.splits.length > 0 ? undefined : (catObj?.name ?? null),
                  notes: notesInput.trim() || null,
                });
                triggerSavedIndicator();
                pushToast({
                  message: `Saved ${tx.merchant_raw}`,
                  detail: catObj?.name ? `Category: ${catObj.name}` : undefined,
                  tone: "success",
                });
              } catch {
                // Error banner is handled by patchMutation.onError
              } finally {
                setSavingDetails(false);
              }
            }}
            className={`inline-flex items-center gap-1.5 rounded-full px-4 py-1.5 text-xs font-semibold transition-all duration-200 disabled:opacity-50 ${
              justSaved
                ? "bg-emerald-400 text-[#0B0E14] shadow-[0_0_12px_rgba(16,185,129,0.35)]"
                : "bg-emerald-500 text-[#0B0E14] hover:bg-emerald-400"
            }`}
          >
            {savingDetails ? (
              "Saving..."
            ) : justSaved ? (
              <>
                <Check className="w-3.5 h-3.5" />
                Saved
              </>
            ) : (
              "Save Details"
            )}
          </button>
        </div>
      </aside>
    </>
  );
}


function PayeeRulesModal({
  rules,
  onClose,
  onError,
}: {
  rules: PayeeRuleResponse[];
  onClose: () => void;
  onError: (msg: string) => void;
}) {
  const queryClient = useQueryClient();

  const deleteMutation = useMutation({
    mutationFn: (ruleId: number) => api.deletePayeeRule(ruleId),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["payee-rules"] });
    },
    onError: (err: unknown) => {
      onError(err instanceof ApiError ? err.message : "Failed to delete payee rule.");
    },
  });

  return (
    <div className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="payee-rules-title"
        className="max-w-lg w-full rounded-xl border border-[#1F2633] bg-[#12161F] p-5 space-y-4 max-h-[85vh] flex flex-col"
      >
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2
              id="payee-rules-title"
              className="text-base font-semibold text-slate-100 flex items-center gap-2"
            >
              <Sparkles className="w-4 h-4 text-amber-400" />
              Payee Auto-Categorization Rules
            </h2>
            <p className="text-xs text-slate-400 mt-0.5">
              Applied automatically to net-new statement imports. Deleting a rule stops future
              auto-categorization without altering existing transactions.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close payee rules"
            className="text-slate-400 hover:text-slate-200"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto rounded-lg border border-[#1F2633] bg-[#0B0E14] divide-y divide-[#1F2633]">
          {rules.length === 0 ? (
            <div className="px-4 py-8 text-center text-xs text-slate-500">
              No payee rules saved yet. Expand any transaction and click &ldquo;Always categorize
              this merchant&rdquo; to create one.
            </div>
          ) : (
            rules.map((rule) => (
              <div
                key={rule.id}
                className="px-3.5 py-2.5 flex items-center justify-between gap-3 text-xs"
              >
                <div className="min-w-0 space-y-0.5">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="rounded bg-[#1A2130] border border-[#2A3446] px-1.5 py-0.5 text-[10px] uppercase tracking-wider text-slate-300">
                      {rule.match_type}
                    </span>
                    <span className="font-mono text-slate-100 truncate">{rule.pattern}</span>
                  </div>
                  <div className="text-[11px] text-emerald-400">→ {rule.category_name}</div>
                </div>

                <button
                  type="button"
                  disabled={deleteMutation.isPending}
                  onClick={() => deleteMutation.mutate(rule.id)}
                  aria-label={`Delete rule for ${rule.pattern}`}
                  className="inline-flex items-center gap-1 rounded-md border border-rose-500/30 bg-rose-500/10 px-2.5 py-1 text-xs font-medium text-rose-300 hover:bg-rose-500/20 disabled:opacity-50 shrink-0"
                >
                  <Trash2 className="w-3 h-3" />
                  Remove
                </button>
              </div>
            ))
          )}
        </div>

        <div className="flex justify-end pt-2 border-t border-[#1F2633]">
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg border border-[#1F2633] px-4 py-1.5 text-xs text-slate-300 hover:bg-[#171C27]"
          >
            Done
          </button>
        </div>
      </div>
    </div>
  );
}

function formatRelatedBadgeLabel(
  tx: TransactionResponse,
  rel: RelatedTransactionSummary,
): string {
  if (tx.tx_type === "transfer") {
    const arrow = tx.amount_cents < 0 ? "→" : "←";
    return `${arrow} ${rel.account_name ?? "Linked account"}`;
  }
  const cleanMerchant = rel.merchant_raw.trim();
  const shortMerchant =
    cleanMerchant.length > 22 ? `${cleanMerchant.slice(0, 21)}…` : cleanMerchant;
  return `Refund · ${shortMerchant} (${formatIsoDate(rel.effective_date)})`;
}

function formatRelatedTooltip(
  tx: TransactionResponse,
  rel: RelatedTransactionSummary,
): string {
  const dateStr = formatIsoDate(rel.effective_date);
  const amtStr = formatCents(rel.amount_cents, rel.currency, true);
  if (tx.tx_type === "transfer") {
    const dir = tx.amount_cents < 0 ? "to" : "from";
    return `Transfer ${dir} ${rel.account_name ?? "linked account"} · ${dateStr} · ${amtStr} — click to jump`;
  }
  return `Refund for ${rel.merchant_raw} · ${dateStr} · ${amtStr} — click to jump`;
}

type LedgerDisplayItem =
  | { kind: "single"; key: string; tx: TransactionResponse }
  | {
      kind: "paired_transfer";
      key: string;
      outflow: TransactionResponse;
      inflow: TransactionResponse;
    }
  | {
      kind: "paired_refund";
      key: string;
      expense: TransactionResponse;
      refunds: TransactionResponse[];
    };

function cleanTransferSubtitle(outflowMerchant: string, inflowMerchant: string): string {
  const combined = `${outflowMerchant} ${inflowMerchant}`.toLowerCase();
  if (combined.includes("interac") || combined.includes("e-transfer") || combined.includes("e-tfr")) {
    return "Interac E-Transfer";
  }
  if (combined.includes("mb-transfer")) {
    return "Mobile Banking Transfer";
  }
  if (combined.includes("bill pay") || combined.includes("payment received") || combined.includes("payment thank you")) {
    return "Credit Card Payment";
  }
  return outflowMerchant;
}

function PairedTransferSheet({
  outflow,
  inflow,
  fromName,
  toName,
  onClose,
  onPatch,
  isPending,
}: {
  outflow: TransactionResponse;
  inflow: TransactionResponse;
  fromName: string;
  toName: string;
  onClose: () => void;
  onPatch: (id: number, patch: TransactionPatch) => Promise<void>;
  isPending: boolean;
}) {
  return (
    <>
      <div
        className="animate-backdrop-fade fixed inset-0 z-40 bg-black/55 backdrop-blur-[2px]"
        onClick={onClose}
        aria-hidden="true"
      />
      <aside
        role="dialog"
        aria-modal="true"
        aria-label={`Paired transfer ${fromName} to ${toName}`}
        className="animate-sheet-responsive fixed inset-x-0 bottom-0 top-auto max-h-[90dvh] rounded-t-3xl border-t md:inset-y-0 md:left-auto md:right-0 md:max-h-none md:rounded-none md:border-t-0 md:border-l z-50 w-full md:max-w-md border-white/[0.1] md:border-white/[0.07] bg-[#0F131C] shadow-2xl flex flex-col overflow-hidden"
      >
        <div className="md:hidden mx-auto mt-2.5 mb-0.5 h-1 w-9 rounded-full bg-white/[0.18] shrink-0" />
        <div className="px-5 md:px-6 py-4 md:py-5 border-b border-white/[0.06] flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h2 className="text-base font-semibold text-slate-100 flex items-center gap-1.5 flex-wrap">
              <span>{fromName}</span>
              <ArrowRight className="w-4 h-4 text-indigo-400 shrink-0" />
              <span>{toName}</span>
            </h2>
            <p className="text-xs text-slate-400 mt-0.5 tabular-nums">
              Internal transfer · {formatCents(Math.abs(outflow.amount_cents), outflow.currency)}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close transfer sheet"
            className="p-1.5 rounded-lg text-slate-400 hover:text-slate-100 hover:bg-white/[0.06]"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="px-6 py-5 space-y-4 overflow-y-auto flex-1">
          <TransferLegCard
            label="Outflow (From)"
            accountName={fromName}
            tx={outflow}
            onPatch={(patch) => onPatch(outflow.id, patch)}
            isPending={isPending}
          />
          <TransferLegCard
            label="Inflow (To)"
            accountName={toName}
            tx={inflow}
            onPatch={(patch) => onPatch(inflow.id, patch)}
            isPending={isPending}
          />
        </div>

        <div className="px-6 py-4 border-t border-white/[0.06] flex justify-end">
          <button
            type="button"
            onClick={onClose}
            className="text-xs text-slate-400 hover:text-slate-100"
          >
            Close
          </button>
        </div>
      </aside>
    </>
  );
}

function PairedRefundSheet({
  expense,
  refunds,
  accountName,
  onClose,
  onPatch,
  isPending,
}: {
  expense: TransactionResponse;
  refunds: TransactionResponse[];
  accountName: string;
  onClose: () => void;
  onPatch: (id: number, patch: TransactionPatch) => Promise<void>;
  isPending: boolean;
}) {
  return (
    <>
      <div
        className="animate-backdrop-fade fixed inset-0 z-40 bg-black/55 backdrop-blur-[2px]"
        onClick={onClose}
        aria-hidden="true"
      />
      <aside
        role="dialog"
        aria-modal="true"
        aria-label={`Waived or refunded transaction ${expense.merchant_raw}`}
        className="animate-sheet-responsive fixed inset-x-0 bottom-0 top-auto max-h-[90dvh] rounded-t-3xl border-t md:inset-y-0 md:left-auto md:right-0 md:max-h-none md:rounded-none md:border-t-0 md:border-l z-50 w-full md:max-w-md border-white/[0.1] md:border-white/[0.07] bg-[#0F131C] shadow-2xl flex flex-col overflow-hidden"
      >
        <div className="md:hidden mx-auto mt-2.5 mb-0.5 h-1 w-9 rounded-full bg-white/[0.18] shrink-0" />
        <div className="px-5 md:px-6 py-4 md:py-5 border-b border-white/[0.06] flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h2 className="text-base font-semibold text-slate-100 truncate">
              {expense.merchant_raw}
            </h2>
            <p className="text-xs text-slate-400 mt-0.5 tabular-nums">
              {accountName} · Waived / Full Refund · Net {formatCents(0, expense.currency)}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close refund pair sheet"
            className="p-1.5 rounded-full text-slate-400 hover:text-slate-100 hover:bg-white/[0.06]"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="px-6 py-5 space-y-4 overflow-y-auto flex-1">
          <p className="text-xs text-slate-400 leading-relaxed">
            This charge and its linked refund cancel out to{" "}
            <span className="text-slate-200 font-medium tabular-nums">
              {formatCents(0, expense.currency)}
            </span>
            , so they are excluded from uncategorized budget warnings and collapsed into one row.
          </p>
          <TransferLegCard
            label="Original Charge"
            accountName={accountName}
            tx={expense}
            onPatch={(patch) => onPatch(expense.id, patch)}
            isPending={isPending}
          />
          {refunds.map((ref, idx) => (
            <TransferLegCard
              key={ref.id}
              label={refunds.length === 1 ? "Linked Refund / Rebate" : `Linked Refund #${idx + 1}`}
              accountName={accountName}
              tx={ref}
              onPatch={(patch) => onPatch(ref.id, patch)}
              isPending={isPending}
            />
          ))}
        </div>

        <div className="px-6 py-4 border-t border-white/[0.06] flex justify-end">
          <button
            type="button"
            onClick={onClose}
            className="text-xs text-slate-400 hover:text-slate-100"
          >
            Close
          </button>
        </div>
      </aside>
    </>
  );
}

function TransferLegCard({
  label,
  accountName,
  tx,
  onPatch,
  isPending,
}: {
  label: string;
  accountName: string;
  tx: TransactionResponse;
  onPatch: (patch: TransactionPatch) => Promise<void>;
  isPending: boolean;
}) {
  const [txTypeInput, setTxTypeInput] = useState<TxType>(tx.tx_type);
  const [notesInput, setNotesInput] = useState(tx.notes ?? "");
  const [cycleInput, setCycleInput] = useState(tx.cycle_key);
  const [confirmLockCycle, setConfirmLockCycle] = useState(false);
  const [saving, setSaving] = useState(false);
  const [justSaved, setJustSaved] = useState(false);
  const timerRef = useRef<number | null>(null);

  const cycleInputValid = /^\d{4}-(0[1-9]|1[0-2])$/.test(cycleInput.trim());

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
    };
  }, []);

  function clearSaved() {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    setJustSaved(false);
  }

  function triggerSaved() {
    clearSaved();
    setJustSaved(true);
    timerRef.current = window.setTimeout(() => {
      setJustSaved(false);
      timerRef.current = null;
    }, 2200);
  }

  return (
    <div className="rounded-xl border border-white/[0.06] bg-[#12161F] p-3.5 space-y-3">
      <div className="flex items-start justify-between gap-2">
        <div>
          <div className="text-[10px] font-semibold uppercase tracking-wider text-indigo-300">
            {label}
          </div>
          <div className="text-sm font-medium text-slate-100 mt-0.5">{accountName}</div>
          <div className="text-xs text-slate-400 tabular-nums mt-0.5">
            {formatIsoDate(tx.effective_date)} · Cycle {tx.cycle_key}
            {tx.cycle_key_locked && <span className="ml-1 text-amber-400">(locked)</span>}
          </div>
        </div>
        <div
          className={`text-sm font-semibold tabular-nums ${
            tx.amount_cents < 0 ? "text-rose-400" : "text-emerald-400"
          }`}
        >
          {formatCents(tx.amount_cents, tx.currency, true)}
        </div>
      </div>

      <div className="text-xs text-slate-400 truncate" title={tx.bank_merchant_raw ?? tx.merchant_raw}>
        <span className="text-slate-500">Bank:</span>{" "}
        <span className="font-mono text-slate-300">{tx.bank_merchant_raw ?? tx.merchant_raw}</span>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
        <div>
          <label className="block text-[11px] text-slate-400 mb-1">Type</label>
          <select
            value={txTypeInput}
            onChange={(e) => {
              setTxTypeInput(e.target.value as TxType);
              clearSaved();
            }}
            className="w-full rounded-md border border-[#1F2633] bg-[#0B0E14] px-2 py-1.5 text-xs text-slate-100"
          >
            {tx.amount_cents < 0 ? (
              <>
                <option value="transfer">Transfer</option>
                <option value="expense">Expense</option>
              </>
            ) : (
              <>
                <option value="transfer">Transfer</option>
                <option value="income">Income</option>
                <option value="refund">Refund</option>
              </>
            )}
          </select>
        </div>
        <div className="sm:col-span-2">
          <label className="block text-[11px] text-slate-400 mb-1">Notes</label>
          <input
            type="text"
            value={notesInput}
            onChange={(e) => {
              setNotesInput(e.target.value);
              clearSaved();
            }}
            className="w-full rounded-md border border-[#1F2633] bg-[#0B0E14] px-2.5 py-1.5 text-xs text-slate-100"
          />
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          disabled={isPending || saving}
          onClick={async () => {
            setSaving(true);
            clearSaved();
            try {
              await onPatch({
                tx_type: txTypeInput !== tx.tx_type ? txTypeInput : undefined,
                notes: notesInput.trim() || null,
              });
              triggerSaved();
            } catch {
              // Error banner handled by parent
            } finally {
              setSaving(false);
            }
          }}
          className={`inline-flex items-center gap-1 rounded-md border px-2.5 py-1 text-xs font-medium transition-all duration-200 disabled:opacity-50 ${
            justSaved
              ? "bg-emerald-500 border-emerald-400 text-[#0B0E14] font-semibold shadow-[0_0_10px_rgba(16,185,129,0.35)]"
              : "bg-emerald-500/15 border-emerald-500/30 text-emerald-300 hover:bg-emerald-500/25"
          }`}
        >
          {saving ? (
            "Saving..."
          ) : justSaved ? (
            <>
              <Check className="w-3 h-3" />
              Saved
            </>
          ) : (
            "Save"
          )}
        </button>

        <div className="inline-flex items-center gap-1 ml-auto">
          <input
            type="text"
            value={cycleInput}
            onChange={(e) => {
              setCycleInput(e.target.value);
              setConfirmLockCycle(false);
            }}
            placeholder="YYYY-MM"
            aria-label={`${label} billing cycle`}
            className="w-20 rounded-md border border-[#1F2633] bg-[#0B0E14] px-2 py-1 text-xs text-slate-200 tabular-nums"
          />
          <button
            type="button"
            disabled={isPending || !cycleInputValid}
            onClick={() => setConfirmLockCycle(true)}
            className="inline-flex items-center gap-1 rounded-md border border-[#2A3446] bg-[#171C27] px-2 py-1 text-xs text-slate-200 hover:bg-[#1E2534] disabled:opacity-50"
          >
            <Lock className="w-3 h-3 text-amber-400" />
            Lock
          </button>
          {tx.cycle_key_locked && (
            <button
              type="button"
              disabled={isPending}
              onClick={() => {
                setConfirmLockCycle(false);
                void onPatch({ cycle_key_locked: false }).catch(() => {});
              }}
              className="inline-flex items-center gap-1 rounded-md border border-amber-500/35 bg-amber-500/10 px-2 py-1 text-xs text-amber-300 hover:bg-amber-500/20 disabled:opacity-50"
            >
              <Unlock className="w-3 h-3" />
              Unlock
            </button>
          )}
        </div>
      </div>

      {confirmLockCycle && cycleInputValid && (
        <div className="rounded-md border border-amber-500/35 bg-amber-500/10 p-2 flex flex-wrap items-center justify-between gap-2 text-[11px] text-amber-200">
          <span>
            Lock this leg to <strong className="text-amber-300">{cycleInput.trim()}</strong>?
          </span>
          <div className="inline-flex items-center gap-1.5">
            <button
              type="button"
              disabled={isPending}
              onClick={() => {
                setConfirmLockCycle(false);
                void onPatch({ cycle_key: cycleInput.trim() }).catch(() => {});
              }}
              className="rounded bg-amber-400 px-2 py-0.5 font-semibold text-[#0B0E14] hover:bg-amber-300"
            >
              Confirm
            </button>
            <button
              type="button"
              onClick={() => setConfirmLockCycle(false)}
              className="rounded border border-amber-500/30 px-2 py-0.5 text-amber-200"
            >
              Cancel
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
