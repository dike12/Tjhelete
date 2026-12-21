import { Fragment, useMemo, useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  ArrowRightLeft,
  CalendarRange,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  CreditCard,
  History,
  Layers,
  Pencil,
  Plus,
  Trash2,
  Wand2,
  X,
} from "lucide-react";
import { api, ApiError } from "../api/client";
import type {
  AnnualPlanResponse,
  AnnualPlanRow,
  BudgetCycleResponse,
  CategoryGroupResponse,
  EnvelopeRowResponse,
  PlanSection,
  PlanViewMode,
  RolloverPolicy,
  TargetType,
} from "../api/types";
import { InlineAmountInput } from "../components/InlineAmountInput";
import { LegendHelpButton } from "../components/BudgetLegendContext";
import { getCategoryDotColor } from "../components/categoryColors";
import { NumberTicker } from "../components/NumberTicker";
import { SpendPacingCard } from "../components/SpendPacingCard";
import { useToast } from "../components/ToastContext";
import { LEGEND_SECTION_IDS } from "../content/budgetLegend";
import {
  centsToDollarInput,
  currentCycleKey,
  formatCents,
  formatIsoDate,
  parseDollarsToCents,
  shiftCycleKey,
} from "../components/format";

const MONTH_LABELS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

type BudgetTab = "active" | "annual";

export function BudgetPage() {
  const [tab, setTab] = useState<BudgetTab>("active");
  const [cycle, setCycle] = useState<string>(() => currentCycleKey());
  const [year, setYear] = useState<number>(() => {
    const cur = currentCycleKey();
    return Number.parseInt(cur.slice(0, 4), 10) || new Date().getFullYear();
  });

  return (
    <div className="space-y-5">
      {/* Header & Top Sub-Tab Toggle */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-slate-100">
            Budget
          </h1>
          <p className="text-xs text-slate-400 mt-0.5">
            Cycle spend pacing, lagged income &amp; 12-cycle annual blueprint
          </p>
        </div>

        <div className="hidden md:inline-flex rounded-full border border-white/[0.06] bg-[#12161F] p-0.5 self-start text-xs">
          <button
            type="button"
            onClick={() => setTab("active")}
            className={`inline-flex items-center gap-1.5 rounded-full px-3.5 py-1.5 font-medium transition-colors ${
              tab === "active"
                ? "bg-white/[0.1] text-slate-100"
                : "text-slate-400 hover:text-slate-200"
            }`}
          >
            <Layers className="w-3.5 h-3.5" />
            Active Cycle
          </button>
          <button
            type="button"
            onClick={() => setTab("annual")}
            className={`inline-flex items-center gap-1.5 rounded-full px-3.5 py-1.5 font-medium transition-colors ${
              tab === "annual"
                ? "bg-white/[0.1] text-slate-100"
                : "text-slate-400 hover:text-slate-200"
            }`}
          >
            <CalendarRange className="w-3.5 h-3.5" />
            Annual Plan
          </button>
        </div>
      </div>

      {tab === "active" ? (
        <ActiveCycleWorkspace cycle={cycle} onCycleChange={setCycle} />
      ) : (
        <>
          <div className="md:hidden rounded-2xl border border-white/[0.06] bg-[#12161F] p-6 text-center space-y-3">
            <CalendarRange className="w-6 h-6 text-slate-400 mx-auto" />
            <div className="text-sm font-medium text-slate-100">
              12-Cycle Annual Plan is best on tablet &amp; desktop
            </div>
            <p className="text-xs text-slate-400">
              Switch back to Active Cycle to view your Spend Pacing curve and category envelopes on phone.
            </p>
            <button
              type="button"
              onClick={() => setTab("active")}
              className="rounded-full bg-emerald-500 px-4 py-1.5 text-xs font-semibold text-[#0B0E14]"
            >
              View Active Cycle
            </button>
          </div>
          <div className="hidden md:block">
            <AnnualPlanWorkspace year={year} onYearChange={setYear} />
          </div>
        </>
      )}
    </div>
  );
}

// ============================================================================
// ACTIVE CYCLE WORKSPACE
// ============================================================================

interface MoveModalState {
  mode: "cover" | "move";
  envelope: EnvelopeRowResponse;
}

function ActiveCycleWorkspace({
  cycle,
  onCycleChange,
}: {
  cycle: string;
  onCycleChange: (next: string) => void;
}) {
  const queryClient = useQueryClient();
  const { pushToast } = useToast();
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [collapsedGroups, setCollapsedGroups] = useState<Record<number, boolean>>({});
  const [closeoutDismissed, setCloseoutDismissed] = useState(false);
  const [sweepDestId, setSweepDestId] = useState<string>("");
  const [showAuditLog, setShowAuditLog] = useState(false);
  const [showAddGroup, setShowAddGroup] = useState(false);
  const [addingCatGroupId, setAddingCatGroupId] = useState<number | null>(null);
  const [editingGroupId, setEditingGroupId] = useState<number | null>(null);
  const [editingGroupName, setEditingGroupName] = useState("");
  const [editingGroupSection, setEditingGroupSection] = useState<PlanSection>("expenses");
  const [confirmDeleteGroupId, setConfirmDeleteGroupId] = useState<number | null>(null);
  const [editingCatId, setEditingCatId] = useState<number | null>(null);
  const [editingCatName, setEditingCatName] = useState("");
  const [editingCatGroupId, setEditingCatGroupId] = useState<string>("");
  const [editingCatRollover, setEditingCatRollover] = useState<RolloverPolicy>("sweep");
  const [editingCatTargetType, setEditingCatTargetType] = useState<TargetType>("none");
  const [selectedMobileEnv, setSelectedMobileEnv] = useState<EnvelopeRowResponse | null>(null);
  const [editingCatTargetDollars, setEditingCatTargetDollars] = useState("");
  const [editingCatTargetDate, setEditingCatTargetDate] = useState("");
  const [confirmDeleteCatId, setConfirmDeleteCatId] = useState<number | null>(null);
  const [moveModal, setMoveModal] = useState<MoveModalState | null>(null);

  const budgetQuery = useQuery({
    queryKey: ["budget", cycle],
    queryFn: () => api.getBudgetCycle(cycle),
  });

  const cycleTxQuery = useQuery({
    queryKey: ["transactions", cycle, "", "", "", ""],
    queryFn: () => api.listTransactions({ cycle }),
  });

  function onBudgetSuccess(data: BudgetCycleResponse) {
    setErrorMsg(null);
    queryClient.setQueryData(["budget", cycle], data);
    void queryClient.invalidateQueries({ queryKey: ["budget"] });
    void queryClient.invalidateQueries({ queryKey: ["annual-plan"] });
  }

  function onBudgetError(err: unknown) {
    setErrorMsg(err instanceof ApiError ? err.message : "Budget action failed.");
  }

  const assignMutation = useMutation({
    mutationFn: ({ categoryId, assignedCents }: { categoryId: number; assignedCents: number }) =>
      api.putCategoryAssignment(cycle, categoryId, { assigned_cents: assignedCents }),
    onSuccess: (data) => {
      onBudgetSuccess(data);
      pushToast({ message: "Assignment updated", durationMs: 2200 });
    },
    onError: onBudgetError,
  });

  const cardReserveMutation = useMutation({
    mutationFn: ({ accountId, assignedCents }: { accountId: number; assignedCents: number }) =>
      api.putCardReserveAssignment(cycle, accountId, { assigned_cents: assignedCents }),
    onSuccess: (data) => {
      onBudgetSuccess(data);
      pushToast({ message: "Card reserve updated", durationMs: 2200 });
    },
    onError: onBudgetError,
  });

  const sweepMutation = useMutation({
    mutationFn: () =>
      api.sweepBudget(cycle, {
        destination_category_id: sweepDestId ? Number(sweepDestId) : null,
      }),
    onSuccess: (data) => {
      onBudgetSuccess(data);
      pushToast({ message: "Swept leftover funds", tone: "success" });
    },
    onError: onBudgetError,
  });

  const moveMutation = useMutation({
    mutationFn: ({
      fromCategoryId,
      toCategoryId,
      amountCents,
    }: {
      fromCategoryId: number;
      toCategoryId: number;
      amountCents: number;
    }) =>
      api.moveEnvelopes(cycle, {
        from_category_id: fromCategoryId,
        to_category_id: toCategoryId,
        amount_cents: amountCents,
      }),
    onSuccess: (data) => {
      setMoveModal(null);
      onBudgetSuccess(data);
      pushToast({ message: "Moved envelope funds" });
    },
    onError: onBudgetError,
  });

  const renameGroupMutation = useMutation({
    mutationFn: ({
      groupId,
      name,
      planSection,
    }: {
      groupId: number;
      name: string;
      planSection: PlanSection;
    }) =>
      api.patchCategoryGroup(groupId, {
        name: name.trim(),
        plan_section: planSection,
      }),
    onSuccess: () => {
      setErrorMsg(null);
      setEditingGroupId(null);
      pushToast({ message: "Category group updated" });
      void queryClient.invalidateQueries({ queryKey: ["budget"] });
      void queryClient.invalidateQueries({ queryKey: ["category-groups"] });
      void queryClient.invalidateQueries({ queryKey: ["annual-plan"] });
    },
    onError: onBudgetError,
  });

  const deleteGroupMutation = useMutation({
    mutationFn: (groupId: number) => api.deleteCategoryGroup(groupId),
    onSuccess: () => {
      setErrorMsg(null);
      setConfirmDeleteGroupId(null);
      pushToast({ message: "Category group deleted", tone: "info" });
      void queryClient.invalidateQueries({ queryKey: ["budget"] });
      void queryClient.invalidateQueries({ queryKey: ["category-groups"] });
      void queryClient.invalidateQueries({ queryKey: ["annual-plan"] });
    },
    onError: (err: unknown) => {
      setConfirmDeleteGroupId(null);
      onBudgetError(err);
    },
  });

  const editCategoryMutation = useMutation({
    mutationFn: ({
      categoryId,
      name,
      groupId,
      rolloverPolicy,
      targetType,
      targetDollars,
      targetDate,
    }: {
      categoryId: number;
      name: string;
      groupId: number;
      rolloverPolicy: RolloverPolicy;
      targetType: TargetType;
      targetDollars: string;
      targetDate: string;
    }) => {
      const targetCents =
        targetType === "none" ? 0 : (parseDollarsToCents(targetDollars) ?? -1);
      if (targetType !== "none" && targetCents < 0) {
        throw new Error("Enter a valid target dollar amount.");
      }
      if (targetType === "by_date" && (!targetDate || targetCents <= 0)) {
        throw new Error("By-date targets require a positive amount and target date.");
      }
      return api.patchCategory(categoryId, {
        name: name.trim(),
        group_id: groupId,
        rollover_policy: rolloverPolicy,
        target_type: targetType,
        target_cents: targetCents,
        target_date: targetType === "by_date" ? targetDate : null,
      });
    },
    onSuccess: () => {
      setErrorMsg(null);
      setEditingCatId(null);
      pushToast({ message: "Category saved" });
      void queryClient.invalidateQueries({ queryKey: ["budget"] });
      void queryClient.invalidateQueries({ queryKey: ["categories"] });
      void queryClient.invalidateQueries({ queryKey: ["annual-plan"] });
      void queryClient.invalidateQueries({ queryKey: ["transactions"] });
    },
    onError: (err: unknown) => {
      setErrorMsg(
        err instanceof ApiError || err instanceof Error
          ? err.message
          : "Failed to update category.",
      );
    },
  });

  const deleteCategoryMutation = useMutation({
    mutationFn: (categoryId: number) => api.deleteCategory(categoryId),
    onSuccess: () => {
      setErrorMsg(null);
      setConfirmDeleteCatId(null);
      pushToast({ message: "Category deleted", tone: "info" });
      void queryClient.invalidateQueries({ queryKey: ["budget"] });
      void queryClient.invalidateQueries({ queryKey: ["categories"] });
      void queryClient.invalidateQueries({ queryKey: ["annual-plan"] });
      void queryClient.invalidateQueries({ queryKey: ["transactions"] });
    },
    onError: (err: unknown) => {
      setConfirmDeleteCatId(null);
      onBudgetError(err);
    },
  });

  const budget = budgetQuery.data;
  const isBusy =
    assignMutation.isPending ||
    cardReserveMutation.isPending ||
    sweepMutation.isPending ||
    moveMutation.isPending ||
    renameGroupMutation.isPending ||
    deleteGroupMutation.isPending ||
    editCategoryMutation.isPending ||
    deleteCategoryMutation.isPending;

  const envelopesByGroup = useMemo(() => {
    const map = new Map<number, EnvelopeRowResponse[]>();
    for (const env of budget?.envelopes ?? []) {
      const list = map.get(env.group_id) ?? [];
      list.push(env);
      map.set(env.group_id, list);
    }
    return map;
  }, [budget?.envelopes]);

  const expenseGroupIds = useMemo(
    () =>
      new Set(
        (budget?.groups ?? [])
          .filter((g) => g.plan_section === "expenses")
          .map((g) => g.id),
      ),
    [budget?.groups],
  );

  const cycleSpendSummary = useMemo(() => {
    let totalBudgetCents = 0;
    let totalSpentCents = 0;
    for (const env of budget?.envelopes ?? []) {
      if (!expenseGroupIds.has(env.group_id)) continue;
      if (env.target_type !== "none" && env.target_cents > 0) {
        totalBudgetCents += env.target_cents;
      }
      totalSpentCents += Math.max(0, -env.activity_cents);
    }
    return { totalBudgetCents, totalSpentCents };
  }, [budget?.envelopes, expenseGroupIds]);

  const overspentEnvelopes = useMemo(
    () =>
      (budget?.envelopes ?? []).filter((e) => {
        if (!expenseGroupIds.has(e.group_id)) return false;
        const spent = Math.max(0, -e.activity_cents);
        return e.target_type !== "none" && e.target_cents > 0 && spent > e.target_cents;
      }),
    [budget?.envelopes, expenseGroupIds],
  );

  const sweepableTotalCents = useMemo(
    () =>
      (budget?.envelopes ?? [])
        .filter((e) => e.rollover_policy === "sweep" && e.available_cents > 0)
        .reduce((acc, e) => acc + e.available_cents, 0),
    [budget?.envelopes],
  );

  return (
    <div className="space-y-6">
      {/* Cycle Switcher + Uncategorized Pill + Add Group */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="inline-flex items-center gap-1 rounded-full border border-white/[0.07] bg-[#12161F] px-1.5 py-1">
          <button
            type="button"
            onClick={() => onCycleChange(shiftCycleKey(cycle, -1))}
            className="p-1 rounded-full text-slate-400 hover:text-slate-100 hover:bg-white/[0.06] transition-colors"
            aria-label="Previous cycle"
          >
            <ChevronLeft className="w-4 h-4" />
          </button>
          <div className="px-2.5 py-0.5 text-xs font-medium text-slate-100 tabular-nums">
            <span>{cycle}</span>
            {budget && (
              <span className="text-slate-400 font-normal ml-2">
                {formatIsoDate(budget.cycle_start_date)} – {formatIsoDate(budget.cycle_end_date)}
              </span>
            )}
          </div>
          <button
            type="button"
            onClick={() => onCycleChange(shiftCycleKey(cycle, 1))}
            className="p-1 rounded-full text-slate-400 hover:text-slate-100 hover:bg-white/[0.06] transition-colors"
            aria-label="Next cycle"
          >
            <ChevronRight className="w-4 h-4" />
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          {budget && budget.uncategorized_count > 0 && (
            <Link
              to="/"
              className="inline-flex items-center gap-1.5 rounded-full border border-amber-500/30 bg-amber-500/10 px-3 py-1.5 text-xs font-medium text-amber-300 hover:bg-amber-500/20"
            >
              <AlertTriangle className="w-3.5 h-3.5" />
              {budget.uncategorized_count} uncategorized (
              {formatCents(budget.uncategorized_cents)})
            </Link>
          )}
          <button
            type="button"
            onClick={() => setShowAddGroup(true)}
            className="inline-flex items-center gap-1.5 rounded-full border border-white/[0.08] bg-[#12161F] px-3.5 py-1.5 text-xs font-medium text-slate-200 hover:bg-white/[0.06] transition-colors"
          >
            <Plus className="w-3.5 h-3.5" />
            Add Group
          </button>
        </div>
      </div>

      {errorMsg && (
        <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-4 py-3 text-sm text-rose-300 flex items-center justify-between">
          <span>{errorMsg}</span>
          <button
            type="button"
            onClick={() => setErrorMsg(null)}
            className="text-rose-300/70 hover:text-rose-200"
            aria-label="Dismiss error"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* EvilCharts Interactive Analytics Card + Lagged Income Cards */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        <div className="lg:col-span-8">
          {budget ? (
            <SpendPacingCard
              cycleKey={budget.cycle_key}
              cycleStartDate={budget.cycle_start_date}
              cycleEndDate={budget.cycle_end_date}
              priorIncomeCents={budget.prior_cycle_actual_income_cents}
              groups={budget.groups}
              envelopes={budget.envelopes}
              transactions={cycleTxQuery.data?.transactions ?? []}
            />
          ) : (
            <div className="rounded-2xl border border-white/[0.06] bg-[#12161F] p-5 h-full flex flex-col justify-between">
              <div className="text-xs text-slate-400">Cycle Expenses Spent</div>
              <div className="mt-2 text-2xl font-semibold text-slate-100 tabular-nums">
                {formatCents(cycleSpendSummary.totalSpentCents)}
              </div>
              <div className="mt-1 text-xs text-slate-500">Loading pacing curve...</div>
            </div>
          )}
        </div>

        <div className="lg:col-span-4 grid grid-cols-2 lg:grid-cols-1 gap-3 sm:gap-4">
          <div className="rounded-2xl border border-white/[0.06] bg-[#12161F] p-3.5 sm:p-5 flex flex-col justify-between">
            <div className="text-[11px] sm:text-xs text-slate-400 truncate">
              Prior Income ({budget?.source_income_cycle_key ?? "—"})
            </div>
            <div className="mt-1 sm:mt-1.5 text-lg sm:text-2xl font-semibold text-emerald-400 tabular-nums">
              {budget ? (
                <NumberTicker
                  valueCents={budget.prior_cycle_actual_income_cents}
                  signed
                />
              ) : (
                "—"
              )}
            </div>
            <div className="mt-0.5 sm:mt-1 text-[11px] sm:text-xs text-slate-500 truncate">
              Funds {cycle}
            </div>
          </div>

          <div className="rounded-2xl border border-white/[0.06] bg-[#12161F] p-3.5 sm:p-5 flex flex-col justify-between">
            <div className="flex items-center gap-1.5 text-[11px] sm:text-xs text-slate-400">
              <span className="truncate">Next-Cycle Hold</span>
              <LegendHelpButton
                sectionId={LEGEND_SECTION_IDS.CYCLES_AND_INCOME}
                label="Explain Next-Cycle Holding"
              />
            </div>
            <div className="mt-1 sm:mt-1.5 text-lg sm:text-2xl font-semibold text-sky-400 tabular-nums">
              {budget ? (
                <NumberTicker valueCents={budget.next_cycle_holding_cents} />
              ) : (
                "—"
              )}
            </div>
            <div className="mt-0.5 sm:mt-1 text-[11px] sm:text-xs text-slate-500 truncate">
              Unlocks on the 28th
            </div>
          </div>
        </div>
      </div>

      {/* Dismissible Cycle Closeout Checklist Banner */}
      {budget && !closeoutDismissed && (overspentEnvelopes.length > 0 || sweepableTotalCents > 0) && (
        <div className="rounded-2xl border border-white/[0.06] bg-[#12161F] p-4 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
          <div className="space-y-1">
            <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-slate-200">
              <Wand2 className="w-3.5 h-3.5 text-emerald-400" />
              Cycle Alerts
            </div>
            <div className="text-xs text-slate-400 flex flex-wrap gap-x-4 gap-y-1">
              {overspentEnvelopes.length > 0 ? (
                <span className="text-rose-300 font-medium">
                  {overspentEnvelopes.length} over-budget{" "}
                  {overspentEnvelopes.length === 1 ? "category" : "categories"}:{" "}
                  {overspentEnvelopes.map((e) => e.name).join(", ")}
                </span>
              ) : (
                <span className="text-emerald-400">All categories within budget.</span>
              )}
              {sweepableTotalCents > 0 && (
                <span>
                  Sweepable leftovers:{" "}
                  <strong className="text-slate-200 tabular-nums">
                    {formatCents(sweepableTotalCents)}
                  </strong>
                </span>
              )}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {sweepableTotalCents > 0 && (
              <>
                <select
                  value={sweepDestId}
                  onChange={(e) => setSweepDestId(e.target.value)}
                  aria-label="Sweep destination"
                  className="rounded-md border border-[#1F2633] bg-[#0B0E14] px-2.5 py-1.5 text-xs text-slate-200"
                >
                  <option value="">Sweep to Ready to Assign</option>
                  {budget.envelopes.map((env) => (
                    <option key={env.category_id} value={String(env.category_id)}>
                      Sweep to {env.name}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={() => sweepMutation.mutate()}
                  className="rounded-md bg-emerald-500/15 border border-emerald-500/30 px-3 py-1.5 text-xs font-medium text-emerald-300 hover:bg-emerald-500/25 disabled:opacity-50"
                >
                  Sweep Leftovers
                </button>
              </>
            )}
            <button
              type="button"
              onClick={() => setCloseoutDismissed(true)}
              className="p-1 text-slate-500 hover:text-slate-300"
              aria-label="Dismiss closeout checklist"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>
      )}

      {/* Credit Card Payment Reserve Strip */}
      {budget && budget.card_reserves.length > 0 && (
        <>
          {/* Mobile Compact 2-up Card Reserves */}
          <div className="md:hidden space-y-2">
            <div className="px-1 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
              Credit Card Reserves
            </div>
            <div className="grid grid-cols-2 gap-2.5">
              {budget.card_reserves.map((cr) => {
                const isCovered = cr.shortfall_cents === 0;
                return (
                  <div
                    key={cr.account_id}
                    className="rounded-2xl border border-white/[0.06] bg-[#12161F] p-3"
                  >
                    <div className="text-xs font-medium text-slate-100 truncate">{cr.name}</div>
                    <div
                      className={`mt-1 text-[11px] font-medium tabular-nums ${
                        isCovered ? "text-emerald-400" : "text-rose-400"
                      }`}
                    >
                      {isCovered ? "100% Covered" : `Short ${formatCents(cr.shortfall_cents)}`}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          {/* Desktop Card Reserves */}
          <div className="hidden md:block rounded-2xl border border-white/[0.06] bg-[#12161F] p-5 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-xs font-semibold text-slate-200">
              <CreditCard className="w-4 h-4 text-sky-400" />
              <span>Credit Card Payment Reserves</span>
              <LegendHelpButton
                sectionId={LEGEND_SECTION_IDS.RESERVES_AND_BADGES}
                label="Explain Credit Card Payment Reserves"
              />
            </div>
            <span className="text-[11px] text-slate-500 hidden sm:inline">
              Funded credit purchases reserve cash here
            </span>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            {budget.card_reserves.map((cr) => {
              const debtCents = Math.abs(Math.min(0, cr.working_balance_cents));
              const isCovered = cr.shortfall_cents === 0;
              return (
                <div
                  key={cr.account_id}
                  className="rounded-xl border border-white/[0.05] bg-[#0B0E14]/70 p-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                >
                  <div className="space-y-1 min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-sm font-semibold text-slate-100">{cr.name}</span>
                      {cr.card_last4 && (
                        <span className="text-[11px] text-slate-400 tabular-nums">
                          ••{cr.card_last4}
                        </span>
                      )}
                      {isCovered ? (
                        <span className="inline-flex items-center gap-1 rounded-md border border-emerald-500/30 bg-emerald-500/15 px-2 py-0.5 text-[11px] font-medium text-emerald-400">
                          <CheckCircle2 className="w-3 h-3" />
                          100% Covered
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1 rounded-md border border-rose-500/30 bg-rose-500/15 px-2 py-0.5 text-[11px] font-medium text-rose-300 tabular-nums">
                          <AlertTriangle className="w-3 h-3" />
                          Short {formatCents(cr.shortfall_cents)}
                        </span>
                      )}
                    </div>
                    <div className="text-xs text-slate-400 tabular-nums">
                      Reserve{" "}
                      <strong className="text-slate-200">
                        {formatCents(cr.reserve_available_cents)}
                      </strong>{" "}
                      / Debt{" "}
                      <strong className="text-slate-200">{formatCents(debtCents)}</strong>
                      {cr.payments_cents !== 0 && (
                        <span className="ml-2 text-slate-500">
                          (Paid {formatCents(cr.payments_cents)})
                        </span>
                      )}
                    </div>
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    <span className="text-[11px] text-slate-500">Assign:</span>
                    <InlineAmountInput
                      valueCents={cr.assigned_cents}
                      disabled={isBusy}
                      ariaLabel={`Reserve assignment for ${cr.name}`}
                      onCommit={(nextCents) =>
                        cardReserveMutation.mutate({
                          accountId: cr.account_id,
                          assignedCents: nextCents,
                        })
                      }
                    />
                  </div>
                </div>
              );
            })}
          </div>
        </div>
        </>
      )}

      {/* Mobile 2-Line Category Envelopes List */}
      <div className="md:hidden space-y-4">
        {budgetQuery.isLoading ? (
          <div className="rounded-2xl border border-white/[0.06] bg-[#12161F] py-10 text-center text-xs text-slate-500">
            Loading cycle {cycle}...
          </div>
        ) : !budget || budget.groups.length === 0 ? (
          <div className="rounded-2xl border border-white/[0.06] bg-[#12161F] py-10 text-center text-xs text-slate-400 space-y-2.5">
            <div>No category groups created yet.</div>
            <button
              type="button"
              onClick={() => setShowAddGroup(true)}
              className="inline-flex items-center gap-1.5 rounded-full bg-emerald-500 px-4 py-1.5 text-xs font-semibold text-[#0B0E14]"
            >
              <Plus className="w-3.5 h-3.5" />
              Create First Group
            </button>
          </div>
        ) : (
          budget.groups.map((grp) => {
            const rows = envelopesByGroup.get(grp.id) ?? [];
            const isExpenseSection = grp.plan_section === "expenses";
            return (
              <div key={grp.id} className="space-y-1.5">
                <div className="px-1 flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                  <span>{grp.name}</span>
                  <span className="font-normal normal-case tracking-normal text-slate-500">
                    {grp.plan_section}
                  </span>
                </div>
                <div className="rounded-2xl border border-white/[0.06] bg-[#12161F] divide-y divide-white/[0.05] overflow-hidden">
                  {rows.length === 0 ? (
                    <div className="px-4 py-3 text-xs text-slate-500">No categories yet</div>
                  ) : (
                    rows.map((env) => {
                      const spentCents = Math.max(0, -env.activity_cents);
                      const hasBudgetTarget = env.target_type !== "none" && env.target_cents > 0;
                      const isOverspentTarget =
                        isExpenseSection && hasBudgetTarget && spentCents > env.target_cents;
                      const isExactPaid =
                        isExpenseSection && hasBudgetTarget && spentCents === env.target_cents;
                      const pct = hasBudgetTarget
                        ? Math.min(100, Math.round((spentCents / env.target_cents) * 100))
                        : 0;
                      const dotCol = isOverspentTarget
                        ? "#FB7185"
                        : isExactPaid
                          ? "#34D399"
                          : getCategoryDotColor(env.name);
                      return (
                        <button
                          key={env.category_id}
                          type="button"
                          onClick={() => setSelectedMobileEnv(env)}
                          className="w-full text-left px-3.5 py-3 active:bg-white/[0.04] transition-colors"
                        >
                          <div className="flex items-center justify-between gap-2 text-[13px]">
                            <span className="flex items-center gap-2 min-w-0">
                              <span
                                className="h-2 w-2 rounded-full shrink-0"
                                style={{ backgroundColor: dotCol }}
                              />
                              <span className="font-medium text-slate-100 truncate">
                                {env.name}
                              </span>
                              {isExactPaid && (
                                <span className="rounded-full bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-400">
                                  Paid
                                </span>
                              )}
                              {isOverspentTarget && (
                                <span className="rounded-full bg-rose-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-rose-400">
                                  Over
                                </span>
                              )}
                            </span>
                            <span className="text-xs tabular-nums text-slate-400 shrink-0">
                              <strong className="text-slate-100 font-semibold">
                                {formatCents(spentCents)}
                              </strong>
                              {hasBudgetTarget && ` / ${formatCents(env.target_cents)}`}
                            </span>
                          </div>
                          {hasBudgetTarget && (
                            <div className="mt-2 h-1 rounded-full bg-white/[0.06] overflow-hidden">
                              <div
                                className="h-full rounded-full transition-all"
                                style={{ width: `${pct}%`, backgroundColor: dotCol }}
                              />
                            </div>
                          )}
                        </button>
                      );
                    })
                  )}
                </div>
              </div>
            );
          })
        )}

        <div className="rounded-xl border border-dashed border-white/[0.08] px-4 py-3 text-center text-[11px] text-slate-500">
          12-Cycle Annual Plan grid is optimized for tablet &amp; desktop.
        </div>
      </div>

      {/* Desktop Envelopes Table */}
      <div className="hidden md:block rounded-2xl border border-white/[0.06] bg-[#12161F] overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-sm">
            <thead>
              <tr className="border-b border-white/[0.06] text-xs text-slate-500">
                <th className="py-3 pl-5 pr-4 font-medium">
                  <span className="inline-flex items-center gap-1">
                    Category / Target
                    <LegendHelpButton
                      sectionId={LEGEND_SECTION_IDS.CATEGORY_TARGETS}
                      label="Explain Category Targets"
                    />
                  </span>
                </th>
                <th className="py-3 px-3 font-medium hidden sm:table-cell">
                  <span className="inline-flex items-center gap-1">
                    Policy
                    <LegendHelpButton
                      sectionId={LEGEND_SECTION_IDS.ROLLOVER_POLICIES}
                      label="Explain Rollover Policies (Accumulate vs. Sweep)"
                    />
                  </span>
                </th>
                <th className="py-3 px-3 text-right font-medium hidden md:table-cell">Rollover</th>
                <th className="py-3 px-3 text-right font-medium">Assigned</th>
                <th className="py-3 px-3 text-right font-medium">Activity</th>
                <th className="py-3 pl-3 pr-5 text-right font-medium">Available</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-white/[0.05]">
              {budgetQuery.isLoading ? (
                <tr>
                  <td colSpan={6} className="py-10 text-center text-slate-500">
                    Loading cycle {cycle}...
                  </td>
                </tr>
              ) : !budget || budget.groups.length === 0 ? (
                <tr>
                  <td colSpan={6} className="py-10 text-center text-slate-400 space-y-2">
                    <div>No category groups created yet.</div>
                    <button
                      type="button"
                      onClick={() => setShowAddGroup(true)}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-500 px-3 py-1.5 text-xs font-semibold text-[#0B0E14] hover:bg-emerald-400"
                    >
                      <Plus className="w-3.5 h-3.5" />
                      Create First Category Group
                    </button>
                  </td>
                </tr>
              ) : (
                budget.groups.map((grp) => {
                  const rows = envelopesByGroup.get(grp.id) ?? [];
                  const isCollapsed = Boolean(collapsedGroups[grp.id]);
                  const grpAssigned = rows.reduce((s, r) => s + r.assigned_cents, 0);
                  const grpActivity = rows.reduce((s, r) => s + r.activity_cents, 0);
                  const grpAvailable = rows.reduce((s, r) => s + r.available_cents, 0);

                  return (
                    <Fragment key={grp.id}>
                      <tr className="bg-white/[0.025]">
                        <td className="py-2.5 pl-5 pr-4" colSpan={2}>
                          {editingGroupId === grp.id ? (
                            <form
                              onSubmit={(e) => {
                                e.preventDefault();
                                if (editingGroupName.trim()) {
                                  renameGroupMutation.mutate({
                                    groupId: grp.id,
                                    name: editingGroupName,
                                    planSection: editingGroupSection,
                                  });
                                }
                              }}
                              className="flex flex-wrap items-center gap-1.5"
                            >
                              <input
                                type="text"
                                required
                                autoFocus
                                value={editingGroupName}
                                onChange={(e) => setEditingGroupName(e.target.value)}
                                onKeyDown={(e) => {
                                  if (e.key === "Escape") setEditingGroupId(null);
                                }}
                                aria-label="Rename category group"
                                className="w-40 rounded border border-emerald-500/50 bg-[#0B0E14] px-2 py-1 text-xs text-slate-100 focus:outline-none"
                              />
                              <select
                                value={editingGroupSection}
                                onChange={(e) =>
                                  setEditingGroupSection(e.target.value as PlanSection)
                                }
                                aria-label="Plan section"
                                className="rounded border border-[#2A3446] bg-[#0B0E14] px-2 py-1 text-xs text-slate-200"
                              >
                                <option value="expenses">Expenses</option>
                                <option value="savings">Savings</option>
                              </select>
                              <button
                                type="submit"
                                disabled={renameGroupMutation.isPending}
                                className="inline-flex items-center gap-1 rounded bg-emerald-500 px-2 py-1 text-[11px] font-semibold text-[#0B0E14] hover:bg-emerald-400"
                              >
                                <Check className="w-3 h-3" />
                                Save
                              </button>
                              <button
                                type="button"
                                onClick={() => setEditingGroupId(null)}
                                className="rounded border border-[#2A3446] px-2 py-1 text-[11px] text-slate-300"
                              >
                                Cancel
                              </button>
                            </form>
                          ) : (
                            <div className="flex flex-wrap items-center gap-2">
                              <button
                                type="button"
                                onClick={() =>
                                  setCollapsedGroups((prev) => ({
                                    ...prev,
                                    [grp.id]: !prev[grp.id],
                                  }))
                                }
                                className="inline-flex items-center gap-1.5 font-semibold text-xs uppercase tracking-wider text-slate-200 hover:text-white"
                              >
                                {isCollapsed ? (
                                  <ChevronRight className="w-3.5 h-3.5 text-slate-400" />
                                ) : (
                                  <ChevronDown className="w-3.5 h-3.5 text-slate-400" />
                                )}
                                {grp.name}
                              </button>
                              <span className="text-[10px] uppercase tracking-wider rounded bg-[#1A2130] px-1.5 py-0.5 text-slate-400">
                                {grp.plan_section}
                              </span>
                              <button
                                type="button"
                                onClick={() =>
                                  setAddingCatGroupId(addingCatGroupId === grp.id ? null : grp.id)
                                }
                                className="ml-1 inline-flex items-center gap-0.5 text-[11px] text-emerald-400 hover:text-emerald-300"
                              >
                                <Plus className="w-3 h-3" />
                                Add Category
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  setConfirmDeleteGroupId(null);
                                  setEditingGroupId(grp.id);
                                  setEditingGroupName(grp.name);
                                  setEditingGroupSection(grp.plan_section);
                                }}
                                title="Rename group"
                                aria-label={`Rename group ${grp.name}`}
                                className="p-1 rounded text-slate-500 hover:text-slate-200 hover:bg-[#1A2130]"
                              >
                                <Pencil className="w-3 h-3" />
                              </button>
                              {confirmDeleteGroupId === grp.id ? (
                                <span className="inline-flex items-center gap-1">
                                  <button
                                    type="button"
                                    disabled={deleteGroupMutation.isPending}
                                    onClick={() => deleteGroupMutation.mutate(grp.id)}
                                    className="rounded bg-rose-500 px-2 py-0.5 text-[11px] font-semibold text-white hover:bg-rose-400 disabled:opacity-50"
                                  >
                                    Confirm Delete
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => setConfirmDeleteGroupId(null)}
                                    className="rounded border border-[#2A3446] px-1.5 py-0.5 text-[11px] text-slate-300"
                                  >
                                    Cancel
                                  </button>
                                </span>
                              ) : (
                                <button
                                  type="button"
                                  onClick={() => setConfirmDeleteGroupId(grp.id)}
                                  title={
                                    rows.length > 0
                                      ? "Move categories out before deleting this group"
                                      : "Delete empty group"
                                  }
                                  aria-label={`Delete group ${grp.name}`}
                                  className="p-1 rounded text-slate-500 hover:text-rose-400 hover:bg-rose-500/10"
                                >
                                  <Trash2 className="w-3 h-3" />
                                </button>
                              )}
                            </div>
                          )}
                        </td>
                        <td className="py-2.5 px-3 text-right text-xs text-slate-500 hidden md:table-cell tabular-nums" />
                        <td className="py-2.5 px-3 text-right text-xs font-medium text-slate-300 tabular-nums">
                          {formatCents(grpAssigned)}
                        </td>
                        <td className="py-2.5 px-3 text-right text-xs font-medium text-slate-400 tabular-nums">
                          {formatCents(grpActivity)}
                        </td>
                        <td className="py-2.5 px-4 text-right text-xs font-semibold text-slate-200 tabular-nums">
                          {formatCents(grpAvailable)}
                        </td>
                      </tr>

                      {addingCatGroupId === grp.id && (
                        <InlineAddCategoryRow
                          groupId={grp.id}
                          onClose={() => setAddingCatGroupId(null)}
                        />
                      )}

                      {!isCollapsed && rows.length === 0 && addingCatGroupId !== grp.id && (
                        <tr className="bg-[#12161F]">
                          <td colSpan={6} className="py-2.5 px-6 text-xs text-slate-500">
                            No categories in <span className="text-slate-300">{grp.name}</span> yet —{" "}
                            <button
                              type="button"
                              onClick={() => setAddingCatGroupId(grp.id)}
                              className="text-emerald-400 hover:text-emerald-300 font-medium underline underline-offset-2"
                            >
                              add a category
                            </button>{" "}
                            so it appears in both Active Cycle and Annual Plan.
                          </td>
                        </tr>
                      )}

                      {!isCollapsed &&
                        rows.map((env) => {
                          const isExpenseSection = grp.plan_section === "expenses";
                          const hasBudgetTarget = env.target_type !== "none" && env.target_cents > 0;
                          const spentCents = Math.max(0, -env.activity_cents);
                          const overByCents =
                            isExpenseSection && hasBudgetTarget
                              ? Math.max(0, spentCents - env.target_cents)
                              : 0;
                          const leftTargetCents =
                            isExpenseSection && hasBudgetTarget
                              ? Math.max(0, env.target_cents - spentCents)
                              : 0;
                          const isOverspentTarget = overByCents > 0;
                          const isExactPaid =
                            isExpenseSection &&
                            hasBudgetTarget &&
                            spentCents === env.target_cents;
                          const spentPct =
                            isExpenseSection && hasBudgetTarget
                              ? Math.min(100, Math.round((spentCents / env.target_cents) * 100))
                              : 0;

                          const targetFundedPct =
                            !isExpenseSection && env.target_cents > 0
                              ? Math.min(
                                  100,
                                  Math.max(
                                    0,
                                    Math.round(
                                      ((env.rollover_in_cents + env.assigned_cents) /
                                        env.target_cents) *
                                        100,
                                    ),
                                  ),
                                )
                              : null;

                          return (
                            <tr
                              key={env.category_id}
                              className={`transition-colors group/cat ${
                                isOverspentTarget
                                  ? "bg-rose-500/[0.06] hover:bg-rose-500/[0.11]"
                                  : isExactPaid
                                    ? "bg-emerald-500/[0.05] hover:bg-emerald-500/[0.09]"
                                    : "hover:bg-[#171C27]"
                              }`}
                            >
                              <td className="py-3 px-4">
                                {editingCatId === env.category_id ? (
                                  <form
                                    onSubmit={(e) => {
                                      e.preventDefault();
                                      if (editingCatName.trim() && editingCatGroupId) {
                                        editCategoryMutation.mutate({
                                          categoryId: env.category_id,
                                          name: editingCatName,
                                          groupId: Number(editingCatGroupId),
                                          rolloverPolicy: editingCatRollover,
                                          targetType: editingCatTargetType,
                                          targetDollars: editingCatTargetDollars,
                                          targetDate: editingCatTargetDate,
                                        });
                                      }
                                    }}
                                    className="flex flex-wrap items-center gap-1.5"
                                  >
                                    <input
                                      type="text"
                                      required
                                      autoFocus
                                      value={editingCatName}
                                      onChange={(e) => setEditingCatName(e.target.value)}
                                      onKeyDown={(e) => {
                                        if (e.key === "Escape") setEditingCatId(null);
                                      }}
                                      aria-label="Rename category"
                                      className="w-36 rounded border border-emerald-500/50 bg-[#0B0E14] px-2 py-1 text-xs text-slate-100 focus:outline-none"
                                    />
                                    <select
                                      value={editingCatGroupId}
                                      onChange={(e) => setEditingCatGroupId(e.target.value)}
                                      aria-label="Category group"
                                      className="rounded border border-[#2A3446] bg-[#0B0E14] px-2 py-1 text-xs text-slate-200"
                                    >
                                      {budget.groups.map((g) => (
                                        <option key={g.id} value={String(g.id)}>
                                          {g.name}
                                        </option>
                                      ))}
                                    </select>
                                    <span className="inline-flex items-center gap-1">
                                      <select
                                        value={editingCatRollover}
                                        onChange={(e) =>
                                          setEditingCatRollover(e.target.value as RolloverPolicy)
                                        }
                                        aria-label="Rollover policy"
                                        className="rounded border border-[#2A3446] bg-[#0B0E14] px-2 py-1 text-xs text-slate-200"
                                      >
                                        <option value="sweep">Sweep</option>
                                        <option value="accumulate">Accumulate</option>
                                      </select>
                                      <LegendHelpButton
                                        sectionId={LEGEND_SECTION_IDS.ROLLOVER_POLICIES}
                                        label="Explain Rollover Policy"
                                      />
                                    </span>
                                    <span className="inline-flex items-center gap-1">
                                      <select
                                        value={editingCatTargetType}
                                        onChange={(e) =>
                                          setEditingCatTargetType(e.target.value as TargetType)
                                        }
                                        aria-label="Target type"
                                        className="rounded border border-[#2A3446] bg-[#0B0E14] px-2 py-1 text-xs text-slate-200"
                                      >
                                        <option value="none">No Target</option>
                                        <option value="refill">Refill Target</option>
                                        <option value="fixed">Fixed Contribution</option>
                                        <option value="by_date">Sinking Fund by Date</option>
                                      </select>
                                      <LegendHelpButton
                                        sectionId={LEGEND_SECTION_IDS.CATEGORY_TARGETS}
                                        label="Explain Category Targets"
                                      />
                                    </span>
                                    {editingCatTargetType !== "none" && (
                                      <input
                                        type="text"
                                        inputMode="decimal"
                                        value={editingCatTargetDollars}
                                        onChange={(e) => setEditingCatTargetDollars(e.target.value)}
                                        placeholder="Target $"
                                        aria-label="Target amount"
                                        className="w-24 rounded border border-[#2A3446] bg-[#0B0E14] px-2 py-1 text-xs text-slate-100 tabular-nums"
                                      />
                                    )}
                                    {editingCatTargetType === "by_date" && (
                                      <input
                                        type="date"
                                        value={editingCatTargetDate}
                                        onChange={(e) => setEditingCatTargetDate(e.target.value)}
                                        aria-label="Target date"
                                        className="rounded border border-[#2A3446] bg-[#0B0E14] px-2 py-1 text-xs text-slate-100"
                                      />
                                    )}
                                    <button
                                      type="submit"
                                      disabled={editCategoryMutation.isPending}
                                      className="inline-flex items-center gap-1 rounded bg-emerald-500 px-2 py-1 text-[11px] font-semibold text-[#0B0E14] hover:bg-emerald-400"
                                    >
                                      <Check className="w-3 h-3" />
                                      Save
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => setEditingCatId(null)}
                                      className="rounded border border-[#2A3446] px-2 py-1 text-[11px] text-slate-300"
                                    >
                                      Cancel
                                    </button>
                                  </form>
                                ) : (
                                  <div className="flex items-center gap-2 flex-wrap">
                                    <span
                                      className="h-2 w-2 rounded-full shrink-0"
                                      style={{
                                        backgroundColor: isOverspentTarget
                                          ? "#FB7185"
                                          : isExactPaid
                                            ? "#34D399"
                                            : getCategoryDotColor(env.name),
                                      }}
                                    />
                                    <span className="font-medium text-slate-100">{env.name}</span>
                                    {isOverspentTarget && (
                                      <span className="text-[11px] font-medium text-rose-400 tabular-nums">
                                        Over {formatCents(overByCents)}
                                      </span>
                                    )}
                                    {isExactPaid && (
                                      <span className="text-[11px] font-medium text-emerald-400">
                                        Paid
                                      </span>
                                    )}
                                    <button
                                      type="button"
                                      onClick={() => {
                                        setConfirmDeleteCatId(null);
                                        setEditingCatId(env.category_id);
                                        setEditingCatName(env.name);
                                        setEditingCatGroupId(String(env.group_id));
                                        setEditingCatRollover(env.rollover_policy);
                                        setEditingCatTargetType(env.target_type);
                                        setEditingCatTargetDollars(
                                          env.target_cents > 0
                                            ? centsToDollarInput(env.target_cents)
                                            : "",
                                        );
                                        setEditingCatTargetDate(env.target_date ?? "");
                                      }}
                                      title="Edit / rename category"
                                      aria-label={`Edit category ${env.name}`}
                                      className="p-1 rounded text-slate-500 hover:text-slate-200 hover:bg-[#1A2130]"
                                    >
                                      <Pencil className="w-3 h-3" />
                                    </button>
                                    {confirmDeleteCatId === env.category_id ? (
                                      <span className="inline-flex items-center gap-1">
                                        <button
                                          type="button"
                                          disabled={deleteCategoryMutation.isPending}
                                          onClick={() =>
                                            deleteCategoryMutation.mutate(env.category_id)
                                          }
                                          className="rounded bg-rose-500 px-2 py-0.5 text-[11px] font-semibold text-white hover:bg-rose-400 disabled:opacity-50"
                                        >
                                          Confirm Delete
                                        </button>
                                        <button
                                          type="button"
                                          onClick={() => setConfirmDeleteCatId(null)}
                                          className="rounded border border-[#2A3446] px-1.5 py-0.5 text-[11px] text-slate-300"
                                        >
                                          Cancel
                                        </button>
                                      </span>
                                    ) : (
                                      <button
                                        type="button"
                                        onClick={() => setConfirmDeleteCatId(env.category_id)}
                                        title="Delete category"
                                        aria-label={`Delete category ${env.name}`}
                                        className="p-1 rounded text-slate-500 hover:text-rose-400 hover:bg-rose-500/10"
                                      >
                                        <Trash2 className="w-3 h-3" />
                                      </button>
                                    )}
                                  </div>
                                )}
                                {hasBudgetTarget && isExpenseSection && (
                                  <div className="mt-1.5 space-y-1 max-w-xs">
                                    <div className="flex items-center justify-between text-[11px] tabular-nums">
                                      <span
                                        className={
                                          isOverspentTarget
                                            ? "text-rose-300 font-medium"
                                            : isExactPaid
                                              ? "text-emerald-300 font-medium"
                                              : spentCents > 0
                                                ? "text-sky-300"
                                                : "text-slate-400"
                                        }
                                      >
                                        {formatCents(spentCents)} / {formatCents(env.target_cents)}
                                      </span>
                                      {isOverspentTarget ? (
                                        <span className="text-rose-400 font-semibold">
                                          Over by {formatCents(overByCents)}
                                        </span>
                                      ) : isExactPaid ? (
                                        <span className="text-emerald-400 font-medium">
                                          100% · On budget
                                        </span>
                                      ) : spentCents > 0 ? (
                                        <span className="text-slate-300">
                                          {formatCents(leftTargetCents)} left
                                        </span>
                                      ) : (
                                        <span className="text-slate-500">
                                          {formatCents(env.target_cents)} budget
                                        </span>
                                      )}
                                    </div>
                                    <div className="h-1.5 w-full rounded-full bg-white/[0.07] overflow-hidden">
                                      <div
                                        className={`h-full rounded-full transition-all duration-300 ${
                                          isOverspentTarget
                                            ? "bg-rose-500"
                                            : isExactPaid
                                              ? "bg-emerald-500"
                                              : spentPct >= 85
                                                ? "bg-amber-400"
                                                : "bg-sky-400"
                                        }`}
                                        style={{ width: `${spentPct}%` }}
                                      />
                                    </div>
                                  </div>
                                )}
                                {hasBudgetTarget && !isExpenseSection && (
                                  <div className="mt-1.5 space-y-1 max-w-xs">
                                    <div className="flex items-center justify-between text-[11px] text-slate-400 tabular-nums">
                                      <span>
                                        {env.target_type === "refill"
                                          ? "Refill"
                                          : env.target_type === "fixed"
                                            ? "Fixed"
                                            : `By ${env.target_date ?? ""}`}{" "}
                                        {formatCents(env.target_cents)}
                                      </span>
                                      {env.needed_cents > 0 ? (
                                        <span className="text-amber-400">
                                          Need {formatCents(env.needed_cents)}
                                        </span>
                                      ) : (
                                        <span className="text-emerald-400">Funded</span>
                                      )}
                                    </div>
                                    {targetFundedPct !== null && (
                                      <div className="h-1.5 w-full rounded-full bg-white/[0.07] overflow-hidden">
                                        <div
                                          className={`h-full rounded-full transition-all duration-300 ${
                                            env.needed_cents === 0
                                              ? "bg-emerald-500"
                                              : "bg-amber-400"
                                          }`}
                                          style={{ width: `${targetFundedPct}%` }}
                                        />
                                      </div>
                                    )}
                                  </div>
                                )}
                              </td>
                              <td className="py-3 px-3 hidden sm:table-cell">
                                <span
                                  className={`text-xs ${
                                    env.rollover_policy === "accumulate"
                                      ? "text-indigo-300/80"
                                      : "text-slate-500"
                                  }`}
                                >
                                  {env.rollover_policy === "accumulate" ? "Accumulate" : "Sweep"}
                                </span>
                              </td>
                              <td className="py-3 px-3 text-right text-xs text-slate-400 tabular-nums hidden md:table-cell">
                                {env.rollover_in_cents !== 0
                                  ? formatCents(env.rollover_in_cents)
                                  : "—"}
                              </td>
                              <td className="py-3 px-3 text-right">
                                <InlineAmountInput
                                  valueCents={env.assigned_cents}
                                  disabled={isBusy}
                                  ariaLabel={`Assigned for ${env.name}`}
                                  onCommit={(nextCents) =>
                                    assignMutation.mutate({
                                      categoryId: env.category_id,
                                      assignedCents: nextCents,
                                    })
                                  }
                                />
                              </td>
                              <td
                                className={`py-3 px-3 text-right text-sm tabular-nums ${
                                  isOverspentTarget
                                    ? "text-rose-400 font-semibold"
                                    : isExactPaid
                                      ? "text-emerald-400 font-semibold"
                                      : spentCents > 0
                                        ? "text-sky-300 font-medium"
                                        : "text-slate-500"
                                }`}
                              >
                                {formatCents(env.activity_cents)}
                              </td>
                              <td className="py-3 px-4 text-right">
                                <button
                                  type="button"
                                  disabled={isBusy}
                                  onClick={() =>
                                    setMoveModal({
                                      mode: env.available_cents < 0 ? "cover" : "move",
                                      envelope: env,
                                    })
                                  }
                                  title={
                                    env.available_cents < 0
                                      ? "Click to cover overspending from another envelope"
                                      : "Click to move cash to another envelope"
                                  }
                                  className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-xs font-semibold tabular-nums transition-colors ${
                                    env.available_cents < 0
                                      ? "bg-rose-500/15 text-rose-300 border-rose-500/35 hover:bg-rose-500/25"
                                      : env.available_cents > 0
                                        ? "bg-emerald-500/15 text-emerald-300 border-emerald-500/35 hover:bg-emerald-500/25"
                                        : "bg-slate-500/10 text-slate-400 border-slate-500/25 hover:bg-slate-500/20"
                                  }`}
                                >
                                  {formatCents(env.available_cents)}
                                </button>
                              </td>
                            </tr>
                          );
                        })}
                    </Fragment>
                  );
                })
              )}
            </tbody>
            {budget && budget.envelopes.length > 0 && (
              <tfoot>
                <tr className="border-t border-[#2A3446] bg-[#0F131B] text-xs font-semibold">
                  <td className="py-3 px-4 text-slate-300" colSpan={2}>
                    Cycle Totals
                  </td>
                  <td className="py-3 px-3 hidden md:table-cell" />
                  <td className="py-3 px-3 text-right text-slate-100 tabular-nums">
                    {formatCents(budget.total_assigned_cents)}
                  </td>
                  <td className="py-3 px-3 text-right text-slate-300 tabular-nums">
                    {formatCents(budget.total_activity_cents)}
                  </td>
                  <td className="py-3 px-4 text-right text-emerald-400 tabular-nums">
                    {formatCents(budget.total_available_cents)}
                  </td>
                </tr>
              </tfoot>
            )}
          </table>
        </div>
      </div>

      {/* Collapsible Allocation Audit Log Drawer (Transitions.dev smooth height) */}
      {budget && (
        <div className="rounded-2xl border border-white/[0.06] bg-[#12161F] overflow-hidden">
          <button
            type="button"
            onClick={() => setShowAuditLog((v) => !v)}
            className="w-full px-4 py-3 flex items-center justify-between text-xs font-semibold uppercase tracking-wider text-slate-300 hover:bg-white/[0.025] transition-colors"
          >
            <span className="inline-flex items-center gap-2">
              <History className="w-4 h-4 text-slate-400" />
              Allocation Audit Log ({budget.recent_events.length})
            </span>
            <ChevronDown
              className={`w-4 h-4 text-slate-400 transition-transform duration-200 ${
                showAuditLog ? "rotate-180" : ""
              }`}
            />
          </button>
          <div className="collapse-grid" data-open={showAuditLog ? "true" : "false"}>
            <div>
              <div className="border-t border-white/[0.06] divide-y divide-white/[0.05] max-h-64 overflow-y-auto">
                {budget.recent_events.length === 0 ? (
                  <div className="px-4 py-6 text-center text-xs text-slate-500">
                    No allocation events recorded for {cycle} yet.
                  </div>
                ) : (
                  budget.recent_events.map((ev) => (
                    <div
                      key={ev.id}
                      className="px-4 py-2.5 flex items-center justify-between gap-3 text-xs"
                    >
                      <div className="min-w-0">
                        <span className="inline-block rounded bg-[#1A2130] px-1.5 py-0.5 text-[10px] uppercase tracking-wider text-slate-300 mr-2">
                          {ev.event_type}
                        </span>
                        <span className="text-slate-300">{ev.detail}</span>
                      </div>
                      <span className="shrink-0 tabular-nums text-slate-400">
                        {formatCents(ev.amount_cents, "CAD", true)}
                      </span>
                    </div>
                  ))
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Add Category Group Modal */}
      {showAddGroup && (
        <AddCategoryGroupModal
          onClose={() => setShowAddGroup(false)}
          onGroupCreated={(groupId, hasFirstCategory) => {
            setShowAddGroup(false);
            if (!hasFirstCategory) {
              setAddingCatGroupId(groupId);
            }
          }}
        />
      )}

      {/* Mobile Category Detail & Edit Bottom Sheet */}
      {selectedMobileEnv && budget && (
        <MobileCategorySheet
          env={selectedMobileEnv}
          groups={budget.groups}
          isPending={editCategoryMutation.isPending}
          onClose={() => setSelectedMobileEnv(null)}
          onSave={(payload) => {
            editCategoryMutation.mutate(payload, {
              onSuccess: () => setSelectedMobileEnv(null),
            });
          }}
        />
      )}

      {/* Move / Cover Overspending Modal */}
      {moveModal && budget && (
        <EnvelopeMoveModal
          mode={moveModal.mode}
          envelope={moveModal.envelope}
          allEnvelopes={budget.envelopes}
          isPending={moveMutation.isPending}
          onClose={() => setMoveModal(null)}
          onConfirm={(fromId, toId, amountCents) =>
            moveMutation.mutate({
              fromCategoryId: fromId,
              toCategoryId: toId,
              amountCents,
            })
          }
        />
      )}
    </div>
  );
}

function AddCategoryGroupModal({
  onClose,
  onGroupCreated,
}: {
  onClose: () => void;
  onGroupCreated: (groupId: number, hasFirstCategory: boolean) => void;
}) {
  const queryClient = useQueryClient();
  const [name, setName] = useState("");
  const [planSection, setPlanSection] = useState<PlanSection>("expenses");
  const [firstCategoryName, setFirstCategoryName] = useState("");
  const [rolloverPolicy, setRolloverPolicy] = useState<RolloverPolicy>("sweep");
  const [targetType, setTargetType] = useState<TargetType>("none");
  const [targetDollars, setTargetDollars] = useState("");
  const [targetDate, setTargetDate] = useState("");
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const createMutation = useMutation({
    mutationFn: async () => {
      const firstCat = firstCategoryName.trim();
      let targetCents = 0;
      if (firstCat && targetType !== "none") {
        const parsed = parseDollarsToCents(targetDollars);
        if (parsed === null || parsed < 0) {
          throw new Error("Enter a valid target dollar amount for the first category.");
        }
        if (targetType === "by_date" && (!targetDate || parsed <= 0)) {
          throw new Error("By-date targets require a positive amount and target date.");
        }
        targetCents = parsed;
      }

      const grp = await api.createCategoryGroup({
        name: name.trim(),
        plan_section: planSection,
      });
      if (firstCat) {
        await api.createCategory({
          group_id: grp.id,
          name: firstCat,
          rollover_policy: rolloverPolicy,
          target_type: targetType,
          target_cents: targetCents,
          target_date: targetType === "by_date" ? targetDate : null,
        });
      }
      return { groupId: grp.id, hasFirstCategory: Boolean(firstCat) };
    },
    onSuccess: ({ groupId, hasFirstCategory }) => {
      void queryClient.invalidateQueries({ queryKey: ["budget"] });
      void queryClient.invalidateQueries({ queryKey: ["category-groups"] });
      void queryClient.invalidateQueries({ queryKey: ["categories"] });
      void queryClient.invalidateQueries({ queryKey: ["annual-plan"] });
      onGroupCreated(groupId, hasFirstCategory);
    },
    onError: (err: unknown) => {
      setErrorMsg(
        err instanceof ApiError || err instanceof Error
          ? err.message
          : "Failed to create category group.",
      );
    },
  });

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setErrorMsg(null);
    createMutation.mutate();
  }

  return (
    <div className="animate-backdrop-fade fixed inset-0 z-50 bg-black/75 backdrop-blur-[2px] flex items-center justify-center p-4">
      <div className="animate-panel-fade max-w-md w-full rounded-2xl border border-white/[0.08] bg-[#12161F] p-5 space-y-4 max-h-[90vh] overflow-y-auto shadow-2xl">
        <div className="flex items-center justify-between">
          <h2 className="text-base font-semibold text-slate-100">New Category Group</h2>
          <button
            type="button"
            onClick={onClose}
            className="text-slate-400 hover:text-slate-200"
            aria-label="Close modal"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {errorMsg && (
          <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
            {errorMsg}
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-3">
          <div>
            <label className="block text-xs text-slate-400 mb-1">Group Name</label>
            <input
              type="text"
              required
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g. Housing, Everyday Living, Sinking Funds"
              className="w-full rounded-lg border border-[#1F2633] bg-[#0B0E14] px-3 py-2 text-sm text-slate-100"
            />
          </div>
          <div>
            <label className="block text-xs text-slate-400 mb-1">Annual Plan Section</label>
            <select
              value={planSection}
              onChange={(e) => {
                const next = e.target.value as PlanSection;
                setPlanSection(next);
                setRolloverPolicy(next === "savings" ? "accumulate" : "sweep");
              }}
              className="w-full rounded-lg border border-[#1F2633] bg-[#0B0E14] px-3 py-2 text-sm text-slate-100"
            >
              <option value="expenses">Expenses</option>
              <option value="savings">Savings &amp; Sinking Funds</option>
            </select>
          </div>
          <div>
            <label className="block text-xs text-slate-400 mb-1">
              First Category Name (optional)
            </label>
            <input
              type="text"
              value={firstCategoryName}
              onChange={(e) => setFirstCategoryName(e.target.value)}
              placeholder="e.g. Rent, Groceries, TFSA"
              className="w-full rounded-lg border border-[#1F2633] bg-[#0B0E14] px-3 py-2 text-sm text-slate-100"
            />
            <p className="mt-1 text-[11px] text-slate-500">
              Groups organize categories. Categories are the envelopes shown in Active Cycle and
              Annual Plan.
            </p>
          </div>

          {firstCategoryName.trim() !== "" && (
            <div className="rounded-lg border border-[#1F2633] bg-[#0B0E14] p-3 space-y-3">
              <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                First Category Settings
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <div className="flex items-center gap-1 mb-1">
                    <label className="text-xs text-slate-400">Rollover Policy</label>
                    <LegendHelpButton
                      sectionId={LEGEND_SECTION_IDS.ROLLOVER_POLICIES}
                      label="Explain Rollover Policies"
                    />
                  </div>
                  <select
                    value={rolloverPolicy}
                    onChange={(e) => setRolloverPolicy(e.target.value as RolloverPolicy)}
                    className="w-full rounded-lg border border-[#1F2633] bg-[#12161F] px-2.5 py-1.5 text-xs text-slate-100"
                  >
                    <option value="sweep">Sweep Leftovers</option>
                    <option value="accumulate">Accumulate Rollover</option>
                  </select>
                </div>
                <div>
                  <div className="flex items-center gap-1 mb-1">
                    <label className="text-xs text-slate-400">Target / Contribution</label>
                    <LegendHelpButton
                      sectionId={LEGEND_SECTION_IDS.CATEGORY_TARGETS}
                      label="Explain Category Targets"
                    />
                  </div>
                  <select
                    value={targetType}
                    onChange={(e) => setTargetType(e.target.value as TargetType)}
                    className="w-full rounded-lg border border-[#1F2633] bg-[#12161F] px-2.5 py-1.5 text-xs text-slate-100"
                  >
                    <option value="none">No Target</option>
                    <option value="refill">Refill Target</option>
                    <option value="fixed">Fixed Contribution</option>
                    <option value="by_date">Sinking Fund by Date</option>
                  </select>
                </div>
              </div>

              {targetType !== "none" && (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs text-slate-400 mb-1">Target Amount ($)</label>
                    <input
                      type="text"
                      inputMode="decimal"
                      required
                      value={targetDollars}
                      onChange={(e) => setTargetDollars(e.target.value)}
                      placeholder="e.g. 2000.00"
                      className="w-full rounded-lg border border-[#1F2633] bg-[#12161F] px-2.5 py-1.5 text-xs text-slate-100 tabular-nums"
                    />
                  </div>
                  {targetType === "by_date" && (
                    <div>
                      <label className="block text-xs text-slate-400 mb-1">Target Date</label>
                      <input
                        type="date"
                        required
                        value={targetDate}
                        onChange={(e) => setTargetDate(e.target.value)}
                        className="w-full rounded-lg border border-[#1F2633] bg-[#12161F] px-2.5 py-1.5 text-xs text-slate-100"
                      />
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          <div className="flex justify-end gap-2 pt-3 border-t border-[#1F2633]">
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-[#1F2633] px-3 py-1.5 text-xs text-slate-300"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={createMutation.isPending}
              className="rounded-lg bg-emerald-500 px-4 py-1.5 text-xs font-semibold text-[#0B0E14] hover:bg-emerald-400 disabled:opacity-50"
            >
              {createMutation.isPending ? "Creating..." : "Create"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

function InlineAddCategoryRow({
  groupId,
  onClose,
}: {
  groupId: number;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const [name, setName] = useState("");
  const [rolloverPolicy, setRolloverPolicy] = useState<RolloverPolicy>("sweep");
  const [targetType, setTargetType] = useState<TargetType>("none");
  const [targetDollars, setTargetDollars] = useState("");
  const [targetDate, setTargetDate] = useState("");
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const createMutation = useMutation({
    mutationFn: () => {
      const targetCents =
        targetType === "none" ? 0 : (parseDollarsToCents(targetDollars) ?? -1);
      if (targetType !== "none" && targetCents < 0) {
        throw new Error("Enter a valid target dollar amount.");
      }
      if (targetType === "by_date" && (!targetDate || targetCents <= 0)) {
        throw new Error("By-date targets require a positive amount and target date.");
      }
      return api.createCategory({
        group_id: groupId,
        name: name.trim(),
        rollover_policy: rolloverPolicy,
        target_type: targetType,
        target_cents: targetCents,
        target_date: targetType === "by_date" ? targetDate : null,
      });
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["budget"] });
      void queryClient.invalidateQueries({ queryKey: ["categories"] });
      void queryClient.invalidateQueries({ queryKey: ["annual-plan"] });
      onClose();
    },
    onError: (err: unknown) => {
      setErrorMsg(
        err instanceof ApiError || err instanceof Error ? err.message : "Failed to add category.",
      );
    },
  });

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setErrorMsg(null);
    createMutation.mutate();
  }

  return (
    <tr className="bg-[#131926]">
      <td colSpan={6} className="px-4 py-3">
        <form onSubmit={handleSubmit} className="space-y-2">
          {errorMsg && <div className="text-xs text-rose-300">{errorMsg}</div>}
          <div className="flex flex-wrap items-center gap-2">
            <input
              type="text"
              required
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Category name (e.g. Groceries)"
              className="w-48 rounded-md border border-[#2A3446] bg-[#0B0E14] px-2.5 py-1.5 text-xs text-slate-100"
            />
            <span className="inline-flex items-center gap-1">
              <select
                value={rolloverPolicy}
                onChange={(e) => setRolloverPolicy(e.target.value as RolloverPolicy)}
                aria-label="Rollover policy"
                className="rounded-md border border-[#2A3446] bg-[#0B0E14] px-2.5 py-1.5 text-xs text-slate-200"
              >
                <option value="sweep">Sweep Leftovers</option>
                <option value="accumulate">Accumulate Rollover</option>
              </select>
              <LegendHelpButton
                sectionId={LEGEND_SECTION_IDS.ROLLOVER_POLICIES}
                label="Explain Rollover Policies"
              />
            </span>
            <span className="inline-flex items-center gap-1">
              <select
                value={targetType}
                onChange={(e) => setTargetType(e.target.value as TargetType)}
                aria-label="Target type"
                className="rounded-md border border-[#2A3446] bg-[#0B0E14] px-2.5 py-1.5 text-xs text-slate-200"
              >
                <option value="none">No Target</option>
                <option value="refill">Refill Target</option>
                <option value="fixed">Fixed Contribution</option>
                <option value="by_date">Sinking Fund by Date</option>
              </select>
              <LegendHelpButton
                sectionId={LEGEND_SECTION_IDS.CATEGORY_TARGETS}
                label="Explain Category Targets"
              />
            </span>
            {targetType !== "none" && (
              <input
                type="text"
                inputMode="decimal"
                value={targetDollars}
                onChange={(e) => setTargetDollars(e.target.value)}
                placeholder="Target $"
                className="w-24 rounded-md border border-[#2A3446] bg-[#0B0E14] px-2.5 py-1.5 text-xs text-slate-100 tabular-nums"
              />
            )}
            {targetType === "by_date" && (
              <input
                type="date"
                value={targetDate}
                onChange={(e) => setTargetDate(e.target.value)}
                className="rounded-md border border-[#2A3446] bg-[#0B0E14] px-2.5 py-1.5 text-xs text-slate-100"
              />
            )}
            <button
              type="submit"
              disabled={createMutation.isPending}
              className="rounded-md bg-emerald-500 px-3 py-1.5 text-xs font-semibold text-[#0B0E14] hover:bg-emerald-400 disabled:opacity-50"
            >
              Add
            </button>
            <button
              type="button"
              onClick={onClose}
              className="rounded-md border border-[#2A3446] px-2.5 py-1.5 text-xs text-slate-300"
            >
              Cancel
            </button>
          </div>
        </form>
      </td>
    </tr>
  );
}

function EnvelopeMoveModal({
  mode,
  envelope,
  allEnvelopes,
  isPending,
  onClose,
  onConfirm,
}: {
  mode: "cover" | "move";
  envelope: EnvelopeRowResponse;
  allEnvelopes: EnvelopeRowResponse[];
  isPending: boolean;
  onClose: () => void;
  onConfirm: (fromId: number, toId: number, amountCents: number) => void;
}) {
  const otherEnvelopes = useMemo(
    () =>
      allEnvelopes.filter((e) => e.category_id !== envelope.category_id),
    [allEnvelopes, envelope.category_id],
  );
  const defaultCounterparty = useMemo(() => {
    if (mode === "cover") {
      const funded = otherEnvelopes.find((e) => e.available_cents >= Math.abs(envelope.available_cents));
      return funded ?? otherEnvelopes.find((e) => e.available_cents > 0) ?? otherEnvelopes[0];
    }
    return otherEnvelopes[0];
  }, [mode, otherEnvelopes, envelope.available_cents]);

  const [counterpartyId, setCounterpartyId] = useState<string>(
    defaultCounterparty ? String(defaultCounterparty.category_id) : "",
  );
  const [amountText, setAmountText] = useState<string>(() =>
    centsToDollarInput(Math.abs(envelope.available_cents) || 5000),
  );
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setErrorMsg(null);
    const cents = parseDollarsToCents(amountText);
    const otherId = Number(counterpartyId);
    if (!otherId) {
      setErrorMsg("Select another envelope.");
      return;
    }
    if (cents === null || cents <= 0) {
      setErrorMsg("Enter a positive dollar amount to move.");
      return;
    }
    if (mode === "cover") {
      onConfirm(otherId, envelope.category_id, cents);
    } else {
      onConfirm(envelope.category_id, otherId, cents);
    }
  }

  return (
    <div className="animate-backdrop-fade fixed inset-0 z-50 bg-black/75 backdrop-blur-[2px] flex items-center justify-center p-4">
      <div className="animate-panel-fade max-w-md w-full rounded-2xl border border-white/[0.08] bg-[#12161F] p-5 space-y-4 shadow-2xl">
        <div className="flex items-center justify-between">
          <h2 className="text-base font-semibold text-slate-100 flex items-center gap-2">
            <ArrowRightLeft className="w-4 h-4 text-emerald-400" />
            {mode === "cover"
              ? `Cover ${envelope.name} Overspending`
              : `Move Cash from ${envelope.name}`}
          </h2>
          <button
            type="button"
            onClick={onClose}
            className="text-slate-400 hover:text-slate-200"
            aria-label="Close move modal"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {errorMsg && (
          <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
            {errorMsg}
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-3">
          <div>
            <label className="block text-xs text-slate-400 mb-1">
              {mode === "cover" ? "Cover From Envelope" : "Move To Envelope"}
            </label>
            <select
              required
              value={counterpartyId}
              onChange={(e) => setCounterpartyId(e.target.value)}
              className="w-full rounded-lg border border-[#1F2633] bg-[#0B0E14] px-3 py-2 text-sm text-slate-100"
            >
              <option value="">Select category...</option>
              {otherEnvelopes.map((e) => (
                <option key={e.category_id} value={String(e.category_id)}>
                  {e.name} (Avail: {formatCents(e.available_cents)})
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="block text-xs text-slate-400 mb-1">Amount ($)</label>
            <input
              type="text"
              inputMode="decimal"
              required
              value={amountText}
              onChange={(e) => setAmountText(e.target.value)}
              className="w-full rounded-lg border border-[#1F2633] bg-[#0B0E14] px-3 py-2 text-sm text-slate-100 tabular-nums"
            />
          </div>
          <p className="text-[11px] text-slate-500">
            Ready to Assign stays unchanged. If this covers credit card overspending, your card
            payment reserve heals automatically.
          </p>
          <div className="flex justify-end gap-2 pt-3 border-t border-[#1F2633]">
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-[#1F2633] px-3 py-1.5 text-xs text-slate-300"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={isPending}
              className="rounded-lg bg-emerald-500 px-4 py-1.5 text-xs font-semibold text-[#0B0E14] hover:bg-emerald-400 disabled:opacity-50"
            >
              {isPending ? "Moving..." : mode === "cover" ? "Cover Overspending" : "Move Cash"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

// ============================================================================
// 12-CYCLE ANNUAL PLAN WORKSPACE
// ============================================================================

function formatPlanCents(cents: number, showPlus = false): string {
  const negative = cents < 0;
  const absCents = Math.abs(cents);
  const dollars = Math.floor(absCents / 100);
  const rem = absCents % 100;
  const prefix = negative ? "-" : showPlus && cents > 0 ? "+" : "";
  if (rem === 0) {
    return `${prefix}$${dollars.toLocaleString("en-CA")}`;
  }
  return `${prefix}$${dollars.toLocaleString("en-CA")}.${String(rem).padStart(2, "0")}`;
}

interface PlanCellEditTarget {
  section: "income" | "category";
  rowId: number;
  rowName: string;
  monthIdx: number;
  cycleKey: string;
  currentCents: number;
}

function AnnualPlanWorkspace({
  year,
  onYearChange,
}: {
  year: number;
  onYearChange: (next: number) => void;
}) {
  const queryClient = useQueryClient();
  const { pushToast } = useToast();
  const [viewMode, setViewMode] = useState<PlanViewMode>("plan");
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [editCell, setEditCell] = useState<PlanCellEditTarget | null>(null);
  const [newStreamName, setNewStreamName] = useState("");
  const [showAddStream, setShowAddStream] = useState(false);
  const [addCatSection, setAddCatSection] = useState<PlanSection | null>(null);

  const planQuery = useQuery({
    queryKey: ["annual-plan", year],
    queryFn: () => api.getAnnualPlan(year),
  });

  const groupsQuery = useQuery({
    queryKey: ["category-groups"],
    queryFn: () => api.listCategoryGroups(),
  });

  const cellMutation = useMutation({
    mutationFn: ({
      target,
      plannedCents,
      fillForward,
    }: {
      target: PlanCellEditTarget;
      plannedCents: number;
      fillForward: boolean;
    }) =>
      api.updatePlanCell({
        section: target.section,
        row_id: target.rowId,
        cycle_key: target.cycleKey,
        planned_cents: plannedCents,
        fill_forward_through_month: fillForward ? 12 : null,
      }),
    onSuccess: (updated: AnnualPlanResponse, vars) => {
      setErrorMsg(null);
      setEditCell(null);
      queryClient.setQueryData(["annual-plan", year], updated);
      pushToast({
        message: `Updated ${vars.target.rowName}`,
        detail: vars.fillForward
          ? `Filled ${formatCents(vars.plannedCents)} forward through Dec`
          : `${vars.target.cycleKey}: ${formatCents(vars.plannedCents)}`,
        tone: "success",
      });
      void queryClient.invalidateQueries({ queryKey: ["annual-plan"] });
    },
    onError: (err: unknown) => {
      setErrorMsg(err instanceof ApiError ? err.message : "Failed to save plan cell.");
    },
  });

  const createStreamMutation = useMutation({
    mutationFn: () => api.createIncomeStream({ name: newStreamName.trim() }),
    onSuccess: (created) => {
      setNewStreamName("");
      setShowAddStream(false);
      setErrorMsg(null);
      pushToast({ message: `Added income stream ${created.name}`, tone: "success" });
      void queryClient.invalidateQueries({ queryKey: ["annual-plan", year] });
    },
    onError: (err: unknown) => {
      setErrorMsg(err instanceof ApiError ? err.message : "Failed to create income stream.");
    },
  });

  const plan = planQuery.data;

  function renderCellValue(
    planVal: number,
    actualVal: number | null,
    deltaVal: number | null,
    showPlus = false,
  ): string {
    if (viewMode === "plan") return formatPlanCents(planVal, showPlus);
    if (viewMode === "actual") return actualVal === null ? "—" : formatPlanCents(actualVal, showPlus);
    return deltaVal === null ? "—" : formatPlanCents(deltaVal, true);
  }

  function renderTotalsArray(
    planArr: number[],
    actualArr: Array<number | null>,
    invertDeltaColor = false,
  ) {
    const planTotal = planArr.reduce((a, b) => a + b, 0);
    const hasAnyActual = actualArr.some((v) => v !== null);
    const actualTotal = actualArr.reduce<number>((a, b) => a + (b ?? 0), 0);
    const deltaTotal = actualArr.reduce<number>(
      (acc, v, idx) => acc + (v !== null ? v - (planArr[idx] ?? 0) : 0),
      0,
    );

    return (
      <>
        {planArr.map((pVal, idx) => {
          const aVal = actualArr[idx] ?? null;
          const dVal = aVal === null ? null : aVal - pVal;
          const deltaCls =
            viewMode === "delta" && dVal !== null && dVal !== 0
              ? (invertDeltaColor ? dVal < 0 : dVal > 0)
                ? "text-emerald-400"
                : "text-rose-400"
              : "text-slate-200";
          return (
            <td
              key={idx}
              className={`py-2 px-1.5 text-right text-[11px] font-semibold tabular-nums whitespace-nowrap ${deltaCls}`}
            >
              {renderCellValue(pVal, aVal, dVal)}
            </td>
          );
        })}
        <td className="py-2 px-2 text-right text-[11px] font-bold tabular-nums text-slate-100 whitespace-nowrap bg-[#0F131B]">
          {viewMode === "plan"
            ? formatPlanCents(planTotal)
            : viewMode === "actual"
              ? hasAnyActual
                ? formatPlanCents(actualTotal)
                : "—"
              : hasAnyActual
                ? formatPlanCents(deltaTotal, true)
                : "—"}
        </td>
      </>
    );
  }

  function renderEditableSectionRows(
    rows: AnnualPlanRow[],
    apiSection: "income" | "category",
    invertDeltaColor: boolean,
  ) {
    return rows.map((row) => {
      const planSum = row.plan_by_month.reduce((a, b) => a + b, 0);
      const hasAnyActual = row.actual_by_month.some((v) => v !== null);
      const actualSum = row.actual_by_month.reduce<number>((a, b) => a + (b ?? 0), 0);
      const deltaSum = row.delta_by_month.reduce<number>((a, b) => a + (b ?? 0), 0);

      return (
        <tr key={`${apiSection}-${row.row_id}`} className="hover:bg-[#171C27]">
          <td
            title={row.name}
            className="sticky left-0 z-10 bg-[#12161F] py-2 px-3 text-xs font-medium text-slate-200 border-r border-[#1F2633] truncate max-w-[160px]"
          >
            {row.name}
          </td>
          {row.plan_by_month.map((pVal, idx) => {
            const aVal = row.actual_by_month[idx] ?? null;
            const dVal = row.delta_by_month[idx] ?? null;
            const cycleKey = plan?.cycle_keys[idx] ?? `${year}-${String(idx + 1).padStart(2, "0")}`;

            if (viewMode === "plan") {
              return (
                <td key={idx} className="py-1 px-0.5 text-right whitespace-nowrap">
                  <button
                    type="button"
                    onClick={() =>
                      setEditCell({
                        section: apiSection,
                        rowId: row.row_id,
                        rowName: row.name,
                        monthIdx: idx,
                        cycleKey,
                        currentCents: pVal,
                      })
                    }
                    className={`w-full rounded px-1 py-1 text-right text-[11px] tabular-nums border border-transparent hover:border-emerald-500/40 hover:bg-[#1A2130] transition-colors ${
                      pVal === 0 ? "text-slate-500" : "text-slate-200"
                    }`}
                  >
                    {formatPlanCents(pVal)}
                  </button>
                </td>
              );
            }

            const deltaCls =
              viewMode === "delta" && dVal !== null && dVal !== 0
                ? (invertDeltaColor ? dVal < 0 : dVal > 0)
                  ? "text-emerald-400"
                  : "text-rose-400"
                : "text-slate-300";

            return (
              <td
                key={idx}
                className={`py-2 px-1.5 text-right text-[11px] tabular-nums whitespace-nowrap ${deltaCls}`}
              >
                {renderCellValue(pVal, aVal, dVal)}
              </td>
            );
          })}
          <td className="py-2 px-2 text-right text-[11px] font-semibold tabular-nums text-slate-200 whitespace-nowrap bg-[#0F131B]/60">
            {viewMode === "plan"
              ? formatPlanCents(planSum)
              : viewMode === "actual"
                ? hasAnyActual
                  ? formatPlanCents(actualSum)
                  : "—"
                : hasAnyActual
                  ? formatPlanCents(deltaSum, true)
                  : "—"}
          </td>
        </tr>
      );
    });
  }

  return (
    <div className="space-y-5">
      {/* Top YTD Performance Summary Card */}
      {plan && (
        <div className="rounded-xl border border-[#1F2633] bg-[#12161F] p-4 space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-slate-300">
              <span>{year} Annual Plan · YTD Performance Summary</span>
              <LegendHelpButton
                sectionId={LEGEND_SECTION_IDS.GROUPS_AND_PLAN}
                label="Explain Category Groups and 12-Cycle Annual Plan"
              />
            </h2>
            <span className="text-xs text-slate-400 tabular-nums">
              {plan.performance_summary.completed_months} active / completed{" "}
              {plan.performance_summary.completed_months === 1 ? "cycle" : "cycles"}
            </span>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <YtdBarCard
              label="Income Earned"
              actualCents={plan.performance_summary.income_actual_cents}
              planCents={plan.performance_summary.income_plan_cents}
              barColor="bg-emerald-500"
            />
            <YtdBarCard
              label="Expenses Spent"
              actualCents={plan.performance_summary.expenses_actual_cents}
              planCents={plan.performance_summary.expenses_plan_cents}
              barColor={
                plan.performance_summary.expenses_actual_cents >
                plan.performance_summary.expenses_plan_cents
                  ? "bg-rose-500"
                  : "bg-sky-400"
              }
            />
            <YtdBarCard
              label="Savings Funded"
              actualCents={plan.performance_summary.savings_actual_cents}
              planCents={plan.performance_summary.savings_plan_cents}
              barColor="bg-emerald-400"
            />
          </div>
        </div>
      )}

      {/* Controls: Year Switcher + Plan | Actual | Delta Toggle + Add Income Stream */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="inline-flex items-center gap-1 rounded-lg border border-[#1F2633] bg-[#12161F] p-1">
          <button
            type="button"
            onClick={() => onYearChange(year - 1)}
            className="p-1.5 rounded-md text-slate-400 hover:text-slate-100 hover:bg-[#1B2230]"
            aria-label="Previous year"
          >
            <ChevronLeft className="w-4 h-4" />
          </button>
          <span className="px-3 py-1 text-sm font-semibold text-slate-100 tabular-nums">
            {year}
          </span>
          <button
            type="button"
            onClick={() => onYearChange(year + 1)}
            className="p-1.5 rounded-md text-slate-400 hover:text-slate-100 hover:bg-[#1B2230]"
            aria-label="Next year"
          >
            <ChevronRight className="w-4 h-4" />
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex rounded-lg border border-[#1F2633] bg-[#12161F] p-1 text-xs">
            {(["plan", "actual", "delta"] as const).map((m) => (
              <button
                key={m}
                type="button"
                onClick={() => setViewMode(m)}
                className={`rounded-md px-3 py-1 font-medium capitalize transition-colors ${
                  viewMode === m
                    ? "bg-emerald-500/15 text-emerald-300 border border-emerald-500/30"
                    : "text-slate-400 hover:text-slate-200 border border-transparent"
                }`}
              >
                {m}
              </button>
            ))}
          </div>

          {showAddStream ? (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (newStreamName.trim()) createStreamMutation.mutate();
              }}
              className="inline-flex items-center gap-1.5"
            >
              <input
                type="text"
                required
                value={newStreamName}
                onChange={(e) => setNewStreamName(e.target.value)}
                placeholder="Stream name (e.g. Salary)"
                className="w-44 rounded-lg border border-[#2A3446] bg-[#0B0E14] px-2.5 py-1.5 text-xs text-slate-100"
              />
              <button
                type="submit"
                disabled={createStreamMutation.isPending}
                className="rounded-lg bg-emerald-500 px-3 py-1.5 text-xs font-semibold text-[#0B0E14] hover:bg-emerald-400"
              >
                Add
              </button>
              <button
                type="button"
                onClick={() => setShowAddStream(false)}
                className="p-1.5 text-slate-400 hover:text-slate-200"
                aria-label="Cancel add stream"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </form>
          ) : (
            <button
              type="button"
              onClick={() => setShowAddStream(true)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[#2A3446] bg-[#171C27] px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-[#1E2534]"
            >
              <Plus className="w-3.5 h-3.5" />
              Add Income Stream
            </button>
          )}
        </div>
      </div>

      {errorMsg && (
        <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-4 py-3 text-sm text-rose-300">
          {errorMsg}
        </div>
      )}

      {/* Full 12-Cycle Annual Plan Grid (fits Jan–Dec + Total on desktop) */}
      <div className="rounded-xl border border-[#1F2633] bg-[#12161F] overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-[#1F2633] bg-[#0F131B] text-[10px] uppercase tracking-wider text-slate-400">
                <th className="sticky left-0 z-20 bg-[#0F131B] py-2.5 px-3 w-[155px] min-w-[140px] border-r border-[#1F2633]">
                  Category
                </th>
                {MONTH_LABELS.map((m) => (
                  <th key={m} className="py-2.5 px-1.5 text-right min-w-[60px]">
                    {m}
                  </th>
                ))}
                <th className="py-2.5 px-2 text-right min-w-[74px] bg-[#0B0E14]">Total</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#1F2633]">
              {planQuery.isLoading || !plan ? (
                <tr>
                  <td colSpan={14} className="py-10 text-center text-slate-500">
                    Loading {year} annual plan...
                  </td>
                </tr>
              ) : (
                <>
                  {/* Income Section */}
                  <tr className="bg-[#0F131B]/80">
                    <td
                      colSpan={14}
                      className="sticky left-0 py-2 px-3 text-[11px] font-semibold uppercase tracking-wider text-emerald-400"
                    >
                      Income (Earned This Cycle)
                    </td>
                  </tr>
                  {plan.income_rows.length === 0 ? (
                    <tr>
                      <td colSpan={14} className="py-3 px-3 text-slate-500">
                        No income streams yet. Click &ldquo;Add Income Stream&rdquo; above to plan
                        monthly income.
                      </td>
                    </tr>
                  ) : (
                    renderEditableSectionRows(plan.income_rows, "income", false)
                  )}
                  <tr className="bg-[#0F131B]/60">
                    <td className="sticky left-0 z-10 bg-[#0F131B] py-2 px-3 font-semibold text-slate-300 border-r border-[#1F2633] whitespace-nowrap">
                      Total Income
                    </td>
                    {renderTotalsArray(plan.total_income_plan, plan.total_income_actual, false)}
                  </tr>

                  {/* Highlighted 1-Cycle Lagged Bridge Row */}
                  <tr className="bg-sky-500/10 border-y border-sky-500/30">
                    <td
                      title="Available to Plan (Prior-Cycle Income)"
                      className="sticky left-0 z-10 bg-[#102030] py-2 px-3 font-semibold text-sky-300 border-r border-sky-500/30 whitespace-nowrap"
                    >
                      Available (Prior Inc.)
                    </td>
                    {plan.available_to_plan.map((pVal, idx) => {
                      const aVal = plan.available_actual[idx] ?? null;
                      const dVal = aVal === null ? null : aVal - pVal;
                      return (
                        <td
                          key={idx}
                          className="py-2 px-1.5 text-right text-[11px] font-semibold text-sky-200 tabular-nums whitespace-nowrap"
                        >
                          {renderCellValue(pVal, aVal, dVal)}
                        </td>
                      );
                    })}
                    <td className="py-2 px-2 text-right text-[11px] font-bold text-sky-200 tabular-nums whitespace-nowrap bg-[#102030]">
                      {viewMode === "plan"
                        ? formatPlanCents(plan.available_to_plan.reduce((a, b) => a + b, 0))
                        : viewMode === "actual"
                          ? plan.available_actual.some((v) => v !== null)
                            ? formatPlanCents(
                                plan.available_actual.reduce<number>((a, b) => a + (b ?? 0), 0),
                              )
                            : "—"
                          : "—"}
                    </td>
                  </tr>

                  {/* Expenses Section */}
                  <tr className="bg-[#0F131B]/80">
                    <td colSpan={14} className="sticky left-0 py-2 px-3">
                      <div className="flex items-center gap-3">
                        <span className="text-[11px] font-semibold uppercase tracking-wider text-rose-300">
                          Expenses
                        </span>
                        <button
                          type="button"
                          onClick={() => setAddCatSection("expenses")}
                          className="inline-flex items-center gap-1 text-[11px] font-medium text-emerald-400 hover:text-emerald-300"
                        >
                          <Plus className="w-3 h-3" />
                          Add Expense Category
                        </button>
                      </div>
                    </td>
                  </tr>
                  {plan.expense_rows.length === 0 ? (
                    <tr>
                      <td colSpan={14} className="py-3 px-3 text-slate-500">
                        No expense categories yet. Click{" "}
                        <button
                          type="button"
                          onClick={() => setAddCatSection("expenses")}
                          className="text-emerald-400 hover:text-emerald-300 underline underline-offset-2"
                        >
                          + Add Expense Category
                        </button>{" "}
                        above to add one.
                      </td>
                    </tr>
                  ) : (
                    renderEditableSectionRows(plan.expense_rows, "category", true)
                  )}
                  <tr className="bg-[#0F131B]/60">
                    <td className="sticky left-0 z-10 bg-[#0F131B] py-2 px-3 font-semibold text-slate-300 border-r border-[#1F2633] whitespace-nowrap">
                      Total Expenses
                    </td>
                    {renderTotalsArray(plan.total_expenses_plan, plan.total_expenses_actual, true)}
                  </tr>

                  {/* Savings & Sinking Funds Section */}
                  <tr className="bg-[#0F131B]/80">
                    <td colSpan={14} className="sticky left-0 py-2 px-3">
                      <div className="flex items-center gap-3">
                        <span className="text-[11px] font-semibold uppercase tracking-wider text-amber-300">
                          Savings &amp; Sinking Funds
                        </span>
                        <button
                          type="button"
                          onClick={() => setAddCatSection("savings")}
                          className="inline-flex items-center gap-1 text-[11px] font-medium text-emerald-400 hover:text-emerald-300"
                        >
                          <Plus className="w-3 h-3" />
                          Add Savings Category
                        </button>
                      </div>
                    </td>
                  </tr>
                  {plan.savings_rows.length === 0 ? (
                    <tr>
                      <td colSpan={14} className="py-3 px-3 text-slate-500">
                        No savings categories yet. Click{" "}
                        <button
                          type="button"
                          onClick={() => setAddCatSection("savings")}
                          className="text-emerald-400 hover:text-emerald-300 underline underline-offset-2"
                        >
                          + Add Savings Category
                        </button>{" "}
                        above to plan sinking funds &amp; investments.
                      </td>
                    </tr>
                  ) : (
                    renderEditableSectionRows(plan.savings_rows, "category", false)
                  )}
                  <tr className="bg-[#0F131B]/60">
                    <td className="sticky left-0 z-10 bg-[#0F131B] py-2 px-3 font-semibold text-slate-300 border-r border-[#1F2633] whitespace-nowrap">
                      Total Savings
                    </td>
                    {renderTotalsArray(plan.total_savings_plan, plan.total_savings_actual, false)}
                  </tr>

                  {/* Zero-Based Unallocated Footer */}
                  <tr className="bg-[#0B0E14] border-t-2 border-[#2A3446]">
                    <td className="sticky left-0 z-10 bg-[#0B0E14] py-2.5 px-3 font-bold text-slate-100 border-r border-[#1F2633] whitespace-nowrap">
                      Unallocated
                    </td>
                    {plan.unallocated_plan.map((pVal, idx) => {
                      const aVal = plan.unallocated_actual[idx] ?? null;
                      const val =
                        viewMode === "plan"
                          ? pVal
                          : viewMode === "actual"
                            ? aVal
                            : aVal === null
                              ? null
                              : aVal - pVal;
                      const cls =
                        val === null
                          ? "text-slate-500"
                          : val === 0
                            ? "text-emerald-400"
                            : val > 0
                              ? "text-amber-300"
                              : "text-rose-400";
                      return (
                        <td
                          key={idx}
                          className={`py-2.5 px-1.5 text-right text-[11px] font-bold tabular-nums whitespace-nowrap ${cls}`}
                        >
                          {val === null ? "—" : formatPlanCents(val, val !== 0)}
                        </td>
                      );
                    })}
                    <td className="py-2.5 px-2 text-right text-[11px] font-bold tabular-nums text-slate-100 whitespace-nowrap bg-[#0B0E14]">
                      {viewMode === "plan"
                        ? formatPlanCents(
                            plan.unallocated_plan.reduce((a, b) => a + b, 0),
                            true,
                          )
                        : "—"}
                    </td>
                  </tr>
                </>
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Add Category Directly from Annual Plan */}
      {addCatSection && (
        <AddPlanCategoryModal
          section={addCatSection}
          existingGroups={(groupsQuery.data ?? []).filter(
            (g) => !g.archived && g.plan_section === addCatSection,
          )}
          onClose={() => setAddCatSection(null)}
        />
      )}

      {/* Plan Cell Editor Modal */}
      {editCell && (
        <PlanCellEditorModal
          target={editCell}
          isPending={cellMutation.isPending}
          onClose={() => setEditCell(null)}
          onSave={(plannedCents, fillForward) =>
            cellMutation.mutate({ target: editCell, plannedCents, fillForward })
          }
        />
      )}
    </div>
  );
}

function AddPlanCategoryModal({
  section,
  existingGroups,
  onClose,
}: {
  section: PlanSection;
  existingGroups: CategoryGroupResponse[];
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const [name, setName] = useState("");
  const [groupId, setGroupId] = useState<string>(
    existingGroups[0] ? String(existingGroups[0].id) : "",
  );
  const [newGroupName, setNewGroupName] = useState(
    section === "expenses" ? "Living Expenses" : "Savings & Sinking Funds",
  );
  const [rolloverPolicy, setRolloverPolicy] = useState<RolloverPolicy>(
    section === "savings" ? "accumulate" : "sweep",
  );
  const [targetType, setTargetType] = useState<TargetType>("none");
  const [targetDollars, setTargetDollars] = useState("");
  const [targetDate, setTargetDate] = useState("");
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const mutation = useMutation({
    mutationFn: async () => {
      const targetCents =
        targetType === "none" ? 0 : (parseDollarsToCents(targetDollars) ?? -1);
      if (targetType !== "none" && targetCents < 0) {
        throw new Error("Enter a valid target dollar amount.");
      }
      if (targetType === "by_date" && (!targetDate || targetCents <= 0)) {
        throw new Error("By-date targets require a positive amount and target date.");
      }

      let targetGroupId = groupId ? Number(groupId) : 0;
      if (!targetGroupId) {
        const gName = newGroupName.trim();
        if (!gName) {
          throw new Error("Enter a group name for this category.");
        }
        const createdGroup = await api.createCategoryGroup({
          name: gName,
          plan_section: section,
        });
        targetGroupId = createdGroup.id;
      }
      return api.createCategory({
        group_id: targetGroupId,
        name: name.trim(),
        rollover_policy: rolloverPolicy,
        target_type: targetType,
        target_cents: targetCents,
        target_date: targetType === "by_date" ? targetDate : null,
      });
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["annual-plan"] });
      void queryClient.invalidateQueries({ queryKey: ["budget"] });
      void queryClient.invalidateQueries({ queryKey: ["categories"] });
      void queryClient.invalidateQueries({ queryKey: ["category-groups"] });
      onClose();
    },
    onError: (err: unknown) => {
      setErrorMsg(
        err instanceof ApiError || err instanceof Error ? err.message : "Failed to add category.",
      );
    },
  });

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setErrorMsg(null);
    mutation.mutate();
  }

  return (
    <div className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4">
      <div className="max-w-md w-full rounded-xl border border-[#1F2633] bg-[#12161F] p-5 space-y-4">
        <div className="flex items-center justify-between">
          <h2 className="text-base font-semibold text-slate-100">
            Add {section === "expenses" ? "Expense" : "Savings"} Category
          </h2>
          <button
            type="button"
            onClick={onClose}
            className="text-slate-400 hover:text-slate-200"
            aria-label="Close modal"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {errorMsg && (
          <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
            {errorMsg}
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-3">
          <div>
            <label className="block text-xs text-slate-400 mb-1">Category Name</label>
            <input
              type="text"
              required
              autoFocus
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={section === "expenses" ? "e.g. Rent, Groceries, Internet" : "e.g. TFSA, Travel Fund"}
              className="w-full rounded-lg border border-[#1F2633] bg-[#0B0E14] px-3 py-2 text-sm text-slate-100"
            />
          </div>

          {existingGroups.length > 0 ? (
            <div>
              <label className="block text-xs text-slate-400 mb-1">Category Group</label>
              <select
                value={groupId}
                onChange={(e) => setGroupId(e.target.value)}
                className="w-full rounded-lg border border-[#1F2633] bg-[#0B0E14] px-3 py-2 text-sm text-slate-100"
              >
                {existingGroups.map((g) => (
                  <option key={g.id} value={String(g.id)}>
                    {g.name}
                  </option>
                ))}
                <option value="">+ Create new group...</option>
              </select>
            </div>
          ) : null}

          {!groupId && (
            <div>
              <label className="block text-xs text-slate-400 mb-1">New Group Name</label>
              <input
                type="text"
                required
                value={newGroupName}
                onChange={(e) => setNewGroupName(e.target.value)}
                className="w-full rounded-lg border border-[#1F2633] bg-[#0B0E14] px-3 py-2 text-sm text-slate-100"
              />
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <div className="flex items-center gap-1 mb-1">
                <label className="text-xs text-slate-400">Rollover Policy</label>
                <LegendHelpButton
                  sectionId={LEGEND_SECTION_IDS.ROLLOVER_POLICIES}
                  label="Explain Rollover Policies"
                />
              </div>
              <select
                value={rolloverPolicy}
                onChange={(e) => setRolloverPolicy(e.target.value as RolloverPolicy)}
                className="w-full rounded-lg border border-[#1F2633] bg-[#0B0E14] px-3 py-2 text-sm text-slate-100"
              >
                <option value="sweep">Sweep Leftovers</option>
                <option value="accumulate">Accumulate Rollover</option>
              </select>
            </div>
            <div>
              <div className="flex items-center gap-1 mb-1">
                <label className="text-xs text-slate-400">Target / Contribution</label>
                <LegendHelpButton
                  sectionId={LEGEND_SECTION_IDS.CATEGORY_TARGETS}
                  label="Explain Category Targets"
                />
              </div>
              <select
                value={targetType}
                onChange={(e) => setTargetType(e.target.value as TargetType)}
                className="w-full rounded-lg border border-[#1F2633] bg-[#0B0E14] px-3 py-2 text-sm text-slate-100"
              >
                <option value="none">No Target</option>
                <option value="refill">Refill Target</option>
                <option value="fixed">Fixed Contribution</option>
                <option value="by_date">Sinking Fund by Date</option>
              </select>
            </div>
          </div>

          {targetType !== "none" && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-xs text-slate-400 mb-1">Target Amount ($)</label>
                <input
                  type="text"
                  inputMode="decimal"
                  required
                  value={targetDollars}
                  onChange={(e) => setTargetDollars(e.target.value)}
                  placeholder="e.g. 500.00"
                  className="w-full rounded-lg border border-[#1F2633] bg-[#0B0E14] px-3 py-2 text-sm text-slate-100 tabular-nums"
                />
              </div>
              {targetType === "by_date" && (
                <div>
                  <label className="block text-xs text-slate-400 mb-1">Target Date</label>
                  <input
                    type="date"
                    required
                    value={targetDate}
                    onChange={(e) => setTargetDate(e.target.value)}
                    className="w-full rounded-lg border border-[#1F2633] bg-[#0B0E14] px-3 py-2 text-sm text-slate-100"
                  />
                </div>
              )}
            </div>
          )}

          <div className="flex justify-end gap-2 pt-3 border-t border-[#1F2633]">
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-[#1F2633] px-3 py-1.5 text-xs text-slate-300"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={mutation.isPending}
              className="rounded-lg bg-emerald-500 px-4 py-1.5 text-xs font-semibold text-[#0B0E14] hover:bg-emerald-400 disabled:opacity-50"
            >
              {mutation.isPending ? "Adding..." : "Add Category"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

function YtdBarCard({
  label,
  actualCents,
  planCents,
  barColor,
}: {
  label: string;
  actualCents: number;
  planCents: number;
  barColor: string;
}) {
  const pct =
    planCents > 0 ? Math.min(100, Math.round((actualCents / planCents) * 100)) : actualCents > 0 ? 100 : 0;

  return (
    <div className="rounded-lg border border-[#1F2633] bg-[#0B0E14] p-3 space-y-2">
      <div className="flex items-center justify-between text-xs">
        <span className="text-slate-400">{label}</span>
        <span className="text-slate-300 font-semibold tabular-nums">{pct}%</span>
      </div>
      <div className="text-sm font-semibold text-slate-100 tabular-nums">
        <NumberTicker valueCents={actualCents} />{" "}
        <span className="text-xs font-normal text-slate-500">
          / {formatCents(planCents)} plan
        </span>
      </div>
      <div className="h-1.5 w-full rounded-full bg-white/[0.07] overflow-hidden">
        <div
          className={`h-full rounded-full transition-all duration-300 ${barColor}`}
          style={{ width: `${pct}%` }}
        />
      </div>
    </div>
  );
}

function PlanCellEditorModal({
  target,
  isPending,
  onClose,
  onSave,
}: {
  target: PlanCellEditTarget;
  isPending: boolean;
  onClose: () => void;
  onSave: (plannedCents: number, fillForward: boolean) => void;
}) {
  const [amountText, setAmountText] = useState(() => centsToDollarInput(target.currentCents));
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const monthLabel = MONTH_LABELS[target.monthIdx] ?? target.cycleKey;

  function submit(fillForward: boolean) {
    setErrorMsg(null);
    const parsed = parseDollarsToCents(amountText);
    if (parsed === null || parsed < 0) {
      setErrorMsg("Enter a non-negative dollar amount.");
      return;
    }
    onSave(parsed, fillForward);
  }

  return (
    <div className="animate-backdrop-fade fixed inset-0 z-50 bg-black/75 backdrop-blur-[2px] flex items-center justify-center p-4">
      <div className="animate-panel-fade max-w-sm w-full rounded-2xl border border-white/[0.08] bg-[#12161F] p-5 space-y-4 shadow-2xl">
        <div className="flex items-center justify-between">
          <div>
            <h2 className="text-sm font-semibold text-slate-100">{target.rowName}</h2>
            <p className="text-xs text-slate-400">
              Plan cycle {target.cycleKey} ({monthLabel})
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="text-slate-400 hover:text-slate-200"
            aria-label="Close cell editor"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {errorMsg && (
          <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
            {errorMsg}
          </div>
        )}

        <form
          onSubmit={(e) => {
            e.preventDefault();
            submit(false);
          }}
          className="space-y-4"
        >
          <div>
            <label className="block text-xs text-slate-400 mb-1">Planned Amount ($)</label>
            <input
              type="text"
              inputMode="decimal"
              autoFocus
              value={amountText}
              onChange={(e) => setAmountText(e.target.value)}
              className="w-full rounded-lg border border-[#1F2633] bg-[#0B0E14] px-3 py-2 text-sm text-slate-100 tabular-nums"
            />
          </div>

          <div className="flex flex-col gap-2 pt-2 border-t border-[#1F2633]">
            <button
              type="submit"
              disabled={isPending}
              className="w-full rounded-lg bg-emerald-500 px-3 py-2 text-xs font-semibold text-[#0B0E14] hover:bg-emerald-400 disabled:opacity-50"
            >
              {isPending ? "Saving..." : `Save ${monthLabel} Only`}
            </button>
            {target.monthIdx < 11 && (
              <button
                type="button"
                disabled={isPending}
                onClick={() => submit(true)}
                className="w-full rounded-lg border border-emerald-500/35 bg-emerald-500/15 px-3 py-2 text-xs font-medium text-emerald-300 hover:bg-emerald-500/25 disabled:opacity-50"
              >
                Fill Forward ({monthLabel} → Dec)
              </button>
            )}
          </div>
        </form>
      </div>
    </div>
  );
}

function MobileCategorySheet({
  env,
  groups,
  isPending,
  onClose,
  onSave,
}: {
  env: EnvelopeRowResponse;
  groups: CategoryGroupResponse[];
  isPending: boolean;
  onClose: () => void;
  onSave: (payload: {
    categoryId: number;
    name: string;
    groupId: number;
    rolloverPolicy: RolloverPolicy;
    targetType: TargetType;
    targetDollars: string;
    targetDate: string;
  }) => void;
}) {
  const [name, setName] = useState(env.name);
  const [groupId, setGroupId] = useState(String(env.group_id));
  const [rolloverPolicy, setRolloverPolicy] = useState<RolloverPolicy>(env.rollover_policy);
  const [targetType, setTargetType] = useState<TargetType>(env.target_type);
  const [targetDollars, setTargetDollars] = useState(
    env.target_cents > 0 ? centsToDollarInput(env.target_cents) : "",
  );
  const [targetDate, setTargetDate] = useState(env.target_date ?? "");

  const spentCents = Math.max(0, -env.activity_cents);
  const remainingCents =
    env.target_type !== "none" && env.target_cents > 0
      ? env.target_cents - spentCents
      : env.available_cents;

  return (
    <div className="md:hidden fixed inset-0 z-50 flex items-end">
      <div
        className="animate-backdrop-fade fixed inset-0 bg-black/60 backdrop-blur-[2px]"
        onClick={onClose}
        aria-hidden="true"
      />
      <div
        role="dialog"
        aria-modal="true"
        aria-label={`Category ${env.name}`}
        className="animate-sheet-responsive relative z-10 w-full max-h-[88dvh] rounded-t-3xl border-t border-white/[0.1] bg-[#0F131C] shadow-2xl flex flex-col overflow-hidden safe-pb"
      >
        <div className="mx-auto mt-2.5 mb-0.5 h-1 w-9 rounded-full bg-white/[0.18] shrink-0" />
        <div className="flex items-start justify-between gap-3 px-5 py-3.5 border-b border-white/[0.06]">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <span
                className="h-2.5 w-2.5 rounded-full shrink-0"
                style={{ backgroundColor: getCategoryDotColor(env.name) }}
              />
              <h2 className="text-base font-semibold text-slate-100 truncate">{env.name}</h2>
            </div>
            <p className="text-[11px] text-slate-400 mt-0.5">
              Policy: {env.rollover_policy === "accumulate" ? "Accumulate" : "Sweep"} · Rollover{" "}
              {formatCents(env.rollover_in_cents)}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close category sheet"
            className="rounded-full p-1.5 text-slate-400 hover:bg-white/[0.06]"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            onSave({
              categoryId: env.category_id,
              name,
              groupId: Number(groupId),
              rolloverPolicy,
              targetType,
              targetDollars,
              targetDate,
            });
          }}
          className="p-5 space-y-4 overflow-y-auto text-xs"
        >
          <div className="grid grid-cols-2 gap-3">
            <div className="rounded-2xl border border-white/[0.06] bg-[#12161F] p-3">
              <div className="text-[11px] text-slate-400">Spent</div>
              <div className="mt-1 text-base font-semibold text-slate-100 tabular-nums">
                {formatCents(spentCents)}
              </div>
            </div>
            <div className="rounded-2xl border border-white/[0.06] bg-[#12161F] p-3">
              <div className="text-[11px] text-slate-400">
                {env.target_type !== "none" && env.target_cents > 0 ? "Remaining" : "Available"}
              </div>
              <div
                className={`mt-1 text-base font-semibold tabular-nums ${
                  remainingCents < 0 ? "text-rose-400" : "text-emerald-400"
                }`}
              >
                {formatCents(remainingCents)}
              </div>
            </div>
          </div>

          <div>
            <label className="block text-slate-400 mb-1">Category Name</label>
            <input
              type="text"
              required
              value={name}
              onChange={(e) => setName(e.target.value)}
              className="w-full rounded-xl border border-white/[0.08] bg-[#12161F] px-3 py-2 text-xs text-slate-100"
            />
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-slate-400 mb-1">Group</label>
              <select
                value={groupId}
                onChange={(e) => setGroupId(e.target.value)}
                className="w-full rounded-xl border border-white/[0.08] bg-[#12161F] px-3 py-2 text-xs text-slate-100"
              >
                {groups.map((g) => (
                  <option key={g.id} value={String(g.id)}>
                    {g.name}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-slate-400 mb-1">Rollover Policy</label>
              <select
                value={rolloverPolicy}
                onChange={(e) => setRolloverPolicy(e.target.value as RolloverPolicy)}
                className="w-full rounded-xl border border-white/[0.08] bg-[#12161F] px-3 py-2 text-xs text-slate-100"
              >
                <option value="sweep">Sweep</option>
                <option value="accumulate">Accumulate</option>
              </select>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-slate-400 mb-1">Target Type</label>
              <select
                value={targetType}
                onChange={(e) => setTargetType(e.target.value as TargetType)}
                className="w-full rounded-xl border border-white/[0.08] bg-[#12161F] px-3 py-2 text-xs text-slate-100"
              >
                <option value="none">None</option>
                <option value="refill">Cycle Refill</option>
                <option value="fixed">Fixed</option>
                <option value="by_date">By Date</option>
              </select>
            </div>
            <div>
              <label className="block text-slate-400 mb-1">Target Amount</label>
              <input
                type="text"
                inputMode="decimal"
                disabled={targetType === "none"}
                value={targetDollars}
                onChange={(e) => setTargetDollars(e.target.value)}
                placeholder="0.00"
                className="w-full rounded-xl border border-white/[0.08] bg-[#12161F] px-3 py-2 text-xs text-slate-100 tabular-nums disabled:opacity-40"
              />
            </div>
          </div>

          {targetType === "by_date" && (
            <div>
              <label className="block text-slate-400 mb-1">Target Date</label>
              <input
                type="date"
                value={targetDate}
                onChange={(e) => setTargetDate(e.target.value)}
                className="w-full rounded-xl border border-white/[0.08] bg-[#12161F] px-3 py-2 text-xs text-slate-100"
              />
            </div>
          )}

          <button
            type="submit"
            disabled={isPending}
            className="w-full rounded-full bg-emerald-500 py-2.5 text-xs font-semibold text-[#0B0E14] disabled:opacity-50"
          >
            {isPending ? "Saving..." : "Save Category"}
          </button>
        </form>
      </div>
    </div>
  );
}

// Keep unused CategoryGroupResponse import clean if referenced externally
export type { CategoryGroupResponse };
