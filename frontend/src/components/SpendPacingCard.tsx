import { useEffect, useId, useMemo, useState } from "react";
import { Maximize2, Minimize2 } from "lucide-react";
import {
  Area,
  ComposedChart,
  Line,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import type {
  CategoryGroupResponse,
  EnvelopeRowResponse,
  TransactionResponse,
} from "../api/types";
import { formatCents, formatIsoDate } from "./format";
import { NumberTicker } from "./NumberTicker";
import { useToast } from "./ToastContext";

interface SpendPacingCardProps {
  cycleKey?: string;
  cycleStartDate: string;
  cycleEndDate: string;
  priorIncomeCents?: number;
  groups: CategoryGroupResponse[];
  envelopes: EnvelopeRowResponse[];
  transactions: TransactionResponse[];
}

type AnalyticsTab = "pacing" | "sankey" | "heatmap";

const FIXED_GROUP_RE = /\b(fixed|bills|housing|rent)\b/i;

const SANKEY_PALETTE = [
  "#38BDF8", // sky
  "#A78BFA", // violet
  "#34D399", // emerald
  "#FB7185", // rose
  "#FBBF24", // amber
  "#2DD4BF", // teal
  "#818CF8", // indigo
] as const;

function parseUtcDayMs(iso: string): number {
  const parts = iso.split("-").map((p) => Number.parseInt(p, 10));
  return Date.UTC(parts[0] ?? 2026, (parts[1] ?? 1) - 1, parts[2] ?? 1);
}

function addDaysIso(startMs: number, offsetDays: number): string {
  const d = new Date(startMs + offsetDays * 86_400_000);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function todayUtcDayMs(): number {
  const now = new Date();
  return Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
}

interface PacingPoint {
  dayIndex: number;
  isoDate: string;
  label: string;
  actualCents: number | null;
  dailyCents: number;
  idealCents: number;
}

interface DayHeatmapCell {
  isoDate: string;
  label: string;
  spentCents: number;
  txCount: number;
  topMerchant: string | null;
  isFuture: boolean;
  isToday: boolean;
}

interface SankeyNode {
  id: string;
  label: string;
  amountCents: number;
  color: string;
  pct: number;
  subtitle: string;
}

function PacingTooltip({
  active,
  payload,
}: {
  active?: boolean;
  payload?: ReadonlyArray<{ payload?: PacingPoint }>;
}) {
  const point = payload?.[0]?.payload;
  if (!active || !point) return null;

  const actual = point.actualCents;
  const delta = actual !== null ? actual - point.idealCents : null;

  return (
    <div className="rounded-xl border border-white/[0.12] bg-[#0F131C]/95 backdrop-blur-md px-3 py-2.5 text-[11.5px] shadow-2xl shadow-black/60 min-w-[172px] tabular-nums">
      <div className="font-semibold text-slate-100 mb-1.5">{point.label}</div>
      {actual !== null ? (
        <>
          <div className="flex items-center justify-between gap-4">
            <span className="text-slate-400">Cumulative</span>
            <span className="font-semibold text-slate-100">{formatCents(actual)}</span>
          </div>
          {point.dailyCents > 0 && (
            <div className="flex items-center justify-between gap-4 mt-0.5">
              <span className="text-slate-400">Day spend</span>
              <span className="text-slate-300">+{formatCents(point.dailyCents)}</span>
            </div>
          )}
          {point.idealCents > 0 && (
            <>
              <div className="flex items-center justify-between gap-4 mt-0.5">
                <span className="text-slate-400">Ideal pace</span>
                <span className="text-slate-300">{formatCents(point.idealCents)}</span>
              </div>
              {delta !== null && (
                <div className="flex items-center justify-between gap-4 mt-1 pt-1 border-t border-white/[0.06]">
                  <span className="text-slate-400">Pace delta</span>
                  <span
                    className={`font-semibold ${
                      delta > 0 ? "text-amber-400" : "text-emerald-400"
                    }`}
                  >
                    {delta > 0 ? "+" : ""}
                    {formatCents(delta)}
                  </span>
                </div>
              )}
            </>
          )}
        </>
      ) : (
        <div className="flex items-center justify-between gap-4">
          <span className="text-slate-400">Ideal pace</span>
          <span className="text-slate-300">{formatCents(point.idealCents)}</span>
        </div>
      )}
    </div>
  );
}

export function SpendPacingCard({
  cycleKey,
  cycleStartDate,
  cycleEndDate,
  priorIncomeCents = 0,
  groups,
  envelopes,
  transactions,
}: SpendPacingCardProps) {
  const { pushToast } = useToast();
  const [activeTab, setActiveTab] = useState<AnalyticsTab>("pacing");
  const [excludeFixed, setExcludeFixed] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [hoveredSankeyId, setHoveredSankeyId] = useState<string | null>(null);
  const [selectedDayIso, setSelectedDayIso] = useState<string | null>(null);
  const svgUid = useId().replace(/:/g, "");

  useEffect(() => {
    if (!expanded) return;
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") {
        setExpanded(false);
      }
    }
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [expanded]);

  const expenseGroupIds = useMemo(
    () => new Set(groups.filter((g) => g.plan_section === "expenses").map((g) => g.id)),
    [groups],
  );

  const fixedCategoryIds = useMemo(() => {
    const fixedGroupIds = new Set(
      groups
        .filter((g) => g.plan_section === "expenses" && FIXED_GROUP_RE.test(g.name))
        .map((g) => g.id),
    );
    const ids = new Set<number>();
    for (const env of envelopes) {
      if (
        fixedGroupIds.has(env.group_id) ||
        (expenseGroupIds.has(env.group_id) && /^(rent|mortgage)$/i.test(env.name.trim()))
      ) {
        ids.add(env.category_id);
      }
    }
    return ids;
  }, [groups, envelopes, expenseGroupIds]);

  const hasFixedCategories = fixedCategoryIds.size > 0;

  const analytics = useMemo(() => {
    const startMs = parseUtcDayMs(cycleStartDate);
    const endMs = parseUtcDayMs(cycleEndDate);
    const totalDays = Math.max(1, Math.round((endMs - startMs) / 86_400_000) + 1);
    const nowMs = todayUtcDayMs();

    const clampedEndMs = Math.min(Math.max(nowMs, startMs), endMs);
    const currentDayIdx = Math.max(
      0,
      Math.min(totalDays - 1, Math.round((clampedEndMs - startMs) / 86_400_000)),
    );
    const isPastCycle = nowMs > endMs;
    const isFutureCycle = nowMs < startMs;
    const activeEndIdx = isPastCycle ? totalDays - 1 : isFutureCycle ? -1 : currentDayIdx;

    let budgetCents = 0;
    let totalSpentCents = 0;
    for (const env of envelopes) {
      if (!expenseGroupIds.has(env.group_id)) continue;
      if (excludeFixed && fixedCategoryIds.has(env.category_id)) continue;
      if (env.target_type !== "none" && env.target_cents > 0) {
        budgetCents += env.target_cents;
      }
      totalSpentCents += Math.max(0, -env.activity_cents);
    }

    const dailyDelta = new Array<number>(totalDays).fill(0);
    const dailyTxCounts = new Array<number>(totalDays).fill(0);
    const dailyTopMerchant = new Array<{ name: string; cents: number } | null>(totalDays).fill(
      null,
    );

    for (const tx of transactions) {
      if (tx.reconciliation_status === "voided") continue;
      if (tx.tx_type !== "expense" && tx.tx_type !== "refund") continue;

      const txMs = parseUtcDayMs(tx.effective_date);
      const dayIdx = Math.max(
        0,
        Math.min(totalDays - 1, Math.round((txMs - startMs) / 86_400_000)),
      );

      let txContribution = 0;
      if (tx.splits.length > 0) {
        for (const s of tx.splits) {
          if (excludeFixed && fixedCategoryIds.has(s.category_id)) continue;
          txContribution += -s.amount_cents;
        }
      } else {
        if (excludeFixed && tx.category_id !== null && fixedCategoryIds.has(tx.category_id)) {
          continue;
        }
        txContribution = -tx.amount_cents;
      }

      if (txContribution !== 0) {
        dailyDelta[dayIdx] = (dailyDelta[dayIdx] ?? 0) + txContribution;
        if (txContribution > 0) {
          dailyTxCounts[dayIdx] = (dailyTxCounts[dayIdx] ?? 0) + 1;
          const prevTop = dailyTopMerchant[dayIdx];
          if (!prevTop || txContribution > prevTop.cents) {
            dailyTopMerchant[dayIdx] = { name: tx.merchant_raw, cents: txContribution };
          }
        }
      }
    }

    const points: PacingPoint[] = [];
    const heatmapDays: DayHeatmapCell[] = [];
    let running = 0;
    let zeroSpendDays = 0;
    let maxDailySpend = 0;

    for (let i = 0; i < totalDays; i += 1) {
      const isoDate = addDaysIso(startMs, i);
      const label = formatIsoDate(isoDate);
      const daySpend = Math.max(0, dailyDelta[i] ?? 0);
      const isFuture = i > activeEndIdx;
      const isToday = !isPastCycle && !isFutureCycle && i === currentDayIdx;

      if (!isFuture) {
        running = Math.max(0, running + (dailyDelta[i] ?? 0));
        if (daySpend === 0) zeroSpendDays += 1;
        if (daySpend > maxDailySpend) maxDailySpend = daySpend;
      }

      const idealCents =
        budgetCents > 0
          ? Math.round((budgetCents * (i + 1)) / totalDays)
          : 0;

      points.push({
        dayIndex: i,
        isoDate,
        label,
        actualCents: isFuture ? null : running,
        dailyCents: isFuture ? 0 : daySpend,
        idealCents,
      });

      heatmapDays.push({
        isoDate,
        label,
        spentCents: isFuture ? 0 : daySpend,
        txCount: isFuture ? 0 : (dailyTxCounts[i] ?? 0),
        topMerchant: isFuture ? null : (dailyTopMerchant[i]?.name ?? null),
        isFuture,
        isToday,
      });
    }

    // Align final active point with authoritative envelope spent if higher
    const finalSpent = totalSpentCents > 0 ? totalSpentCents : running;
    if (activeEndIdx >= 0 && points[activeEndIdx]) {
      points[activeEndIdx]!.actualCents = finalSpent;
    }

    const activeIdealCents =
      activeEndIdx >= 0 ? (points[activeEndIdx]?.idealCents ?? 0) : 0;
    const paceDeltaCents = finalSpent - activeIdealCents;
    const isOverBudget = budgetCents > 0 && finalSpent > budgetCents;
    const isOverPace = budgetCents > 0 && !isOverBudget && paceDeltaCents > 0;

    return {
      totalDays,
      dayNumber: Math.max(1, activeEndIdx + 1),
      daysRemaining: Math.max(0, totalDays - (activeEndIdx + 1)),
      isPastCycle,
      isFutureCycle,
      budgetCents,
      spentCents: finalSpent,
      paceDeltaCents,
      isOverBudget,
      isOverPace,
      points,
      heatmapDays,
      zeroSpendDays,
      maxDailySpend,
    };
  }, [
    cycleStartDate,
    cycleEndDate,
    envelopes,
    expenseGroupIds,
    fixedCategoryIds,
    excludeFixed,
    transactions,
  ]);

  // Compute Cash-Flow Sankey nodes directly from real groups + envelopes + prior income
  const sankey = useMemo(() => {
    const groupTotals: Array<{
      id: string;
      label: string;
      amountCents: number;
      section: "expenses" | "savings";
      topCat: string;
    }> = [];

    for (const grp of groups) {
      const grpEnvs = envelopes.filter((e) => e.group_id === grp.id);
      let total = 0;
      let topName = "";
      let topVal = -1;

      for (const env of grpEnvs) {
        const val =
          grp.plan_section === "savings"
            ? Math.max(0, env.assigned_cents, Math.abs(env.activity_cents))
            : Math.max(0, -env.activity_cents);
        total += val;
        if (val > topVal && val > 0) {
          topVal = val;
          topName = env.name;
        }
      }

      if (total > 0) {
        groupTotals.push({
          id: `grp-${grp.id}`,
          label: grp.name,
          amountCents: total,
          section: grp.plan_section,
          topCat: topName,
        });
      }
    }

    groupTotals.sort((a, b) => b.amountCents - a.amountCents);
    const totalAllocatedOut = groupTotals.reduce((s, g) => s + g.amountCents, 0);
    const sourceCents = Math.max(priorIncomeCents, totalAllocatedOut);
    const bufferCents = Math.max(0, priorIncomeCents - totalAllocatedOut);

    const nodes: SankeyNode[] = groupTotals.map((g, idx) => ({
      id: g.id,
      label: g.label,
      amountCents: g.amountCents,
      color:
        g.section === "savings"
          ? "#34D399"
          : (SANKEY_PALETTE[idx % SANKEY_PALETTE.length] ?? "#38BDF8"),
      pct: sourceCents > 0 ? Math.round((g.amountCents / sourceCents) * 100) : 0,
      subtitle: g.topCat ? `Top: ${g.topCat}` : g.section,
    }));

    if (bufferCents > 0) {
      nodes.push({
        id: "buffer",
        label: "Unspent Buffer",
        amountCents: bufferCents,
        color: "#94A3B8",
        pct: sourceCents > 0 ? Math.round((bufferCents / sourceCents) * 100) : 0,
        subtitle: "Remaining cycle cash",
      });
    }

    return {
      sourceCents,
      hasPriorIncome: priorIncomeCents > 0,
      nodes,
    };
  }, [groups, envelopes, priorIncomeCents]);

  const strokeColor = analytics.isOverBudget
    ? "#FB7185"
    : analytics.isOverPace
      ? "#FBBF24"
      : "#34D399";

  const midLabel = analytics.isPastCycle
    ? "Cycle ended"
    : analytics.isFutureCycle
      ? "Upcoming"
      : `Day ${analytics.dayNumber} of ${analytics.totalDays}`;

  const selectedHeatmapDay = useMemo(
    () => analytics.heatmapDays.find((d) => d.isoDate === selectedDayIso) ?? null,
    [analytics.heatmapDays, selectedDayIso],
  );

  const areaGradId = `ecArea-${svgUid}`;
  const glowFilterId = `ecGlow-${svgUid}`;

  const renderCardBody = (isFull: boolean) => {
    const gradId = isFull ? `${areaGradId}-full` : areaGradId;
    const glowId = isFull ? `${glowFilterId}-full` : glowFilterId;

    return (
      <>
        {/* Top Bar: Transitions.dev segmented switcher + Exclude Fixed + Expand/Collapse */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div
            role="tablist"
            aria-label="Budget analytics views"
            className="inline-flex items-center rounded-full border border-white/[0.06] bg-[#0B0E14] p-0.5 text-[11px] max-w-full overflow-x-auto no-scrollbar"
          >
            {(
              [
                { id: "pacing", label: "Pacing", fullLabel: "Spend Pacing" },
                { id: "sankey", label: "Cash-Flow", fullLabel: "Cash-Flow" },
                { id: "heatmap", label: "Heatmap", fullLabel: "Daily Heatmap" },
              ] as const
            ).map((t) => (
              <button
                key={t.id}
                type="button"
                role="tab"
                aria-selected={activeTab === t.id}
                onClick={() => setActiveTab(t.id)}
                className={`rounded-full px-2.5 sm:px-3 py-1 font-medium whitespace-nowrap transition-all duration-200 ${
                  activeTab === t.id
                    ? "bg-white/[0.11] text-slate-100 shadow-sm"
                    : "text-slate-400 hover:text-slate-200"
                }`}
              >
                <span className="sm:hidden">{t.label}</span>
                <span className="hidden sm:inline">{t.fullLabel}</span>
              </button>
            ))}
          </div>

          <div className="flex items-center gap-1.5">
            {hasFixedCategories && activeTab !== "sankey" && (
              <button
                type="button"
                onClick={() => {
                  const next = !excludeFixed;
                  setExcludeFixed(next);
                  pushToast({
                    message: next
                      ? "Excluding fixed rent & bills"
                      : "Including fixed expenses",
                    tone: "info",
                    durationMs: 2200,
                  });
                }}
                className={`rounded-full px-3 py-1 text-[11px] font-medium transition-colors ${
                  excludeFixed
                    ? "bg-emerald-500/15 text-emerald-300 border border-emerald-500/30"
                    : "bg-white/[0.04] text-slate-300 border border-white/[0.08] hover:bg-white/[0.08]"
                }`}
              >
                {excludeFixed ? "Exclude Fixed ✓" : "Exclude Fixed"}
              </button>
            )}

            <button
              type="button"
              onClick={() => setExpanded((v) => !v)}
              title={isFull ? "Exit full screen (Esc)" : "Expand to full screen"}
              aria-label={isFull ? "Exit full screen" : "Expand analytics card to full screen"}
              className="inline-flex items-center gap-1.5 rounded-full border border-white/[0.08] bg-white/[0.04] px-2.5 py-1 text-[11px] font-medium text-slate-300 hover:bg-white/[0.09] hover:text-slate-100 transition-colors"
            >
              {isFull ? (
                <>
                  <Minimize2 className="w-3.5 h-3.5" />
                  <span>Close</span>
                </>
              ) : (
                <>
                  <Maximize2 className="w-3.5 h-3.5" />
                  <span className="hidden sm:inline">Expand</span>
                </>
              )}
            </button>
          </div>
        </div>

        {/* TAB 1: EvilCharts Glowing Area Spend Pacing */}
        {activeTab === "pacing" && (
          <div key={`pacing-${isFull ? "full" : "card"}`} className="animate-panel-fade space-y-3">
            <div>
              <div className="text-xs text-slate-400">
                {excludeFixed ? "Variable Expenses Spent" : "Cycle Expenses Spent"}
              </div>
              <div className="mt-0.5 flex items-baseline gap-2.5 flex-wrap tabular-nums">
                <NumberTicker
                  valueCents={analytics.spentCents}
                  className={`text-2xl sm:text-3xl font-semibold tracking-tight ${
                    analytics.isOverBudget ? "text-rose-400" : "text-slate-100"
                  }`}
                />
                {analytics.budgetCents > 0 && (
                  <span className="text-xs text-slate-400">
                    of {formatCents(analytics.budgetCents)}{" "}
                    {excludeFixed ? "variable target" : "planned"}
                  </span>
                )}
              </div>
              <div className="mt-1 flex flex-wrap items-center gap-2 text-xs tabular-nums">
                {analytics.budgetCents > 0 ? (
                  analytics.isOverBudget ? (
                    <span className="inline-flex items-center gap-1.5 text-rose-400 font-medium">
                      <span className="h-1.5 w-1.5 rounded-full bg-rose-400" />
                      {midLabel} · Over budget by{" "}
                      {formatCents(analytics.spentCents - analytics.budgetCents)}
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1.5 text-slate-400">
                      <span
                        className="h-1.5 w-1.5 rounded-full"
                        style={{ backgroundColor: strokeColor }}
                      />
                      <span>{midLabel}</span>
                      <span>·</span>
                      <span
                        className={
                          analytics.isOverPace
                            ? "text-amber-400 font-medium"
                            : "text-emerald-400 font-medium"
                        }
                      >
                        {analytics.isOverPace
                          ? `Over pace +${formatCents(analytics.paceDeltaCents)}`
                          : `${formatCents(analytics.budgetCents - analytics.spentCents)} left`}
                      </span>
                      {!analytics.isPastCycle &&
                        !analytics.isFutureCycle &&
                        analytics.daysRemaining > 0 && (
                          <span className="text-slate-500">({analytics.daysRemaining}d left)</span>
                        )}
                    </span>
                  )
                ) : (
                  <span className="text-slate-500">
                    {midLabel} · Set category targets to track pacing
                  </span>
                )}
              </div>
            </div>

            <div className={isFull ? "h-[340px] sm:h-[420px] w-full" : "h-[168px] w-full"}>
              <ResponsiveContainer width="100%" height="100%">
                <ComposedChart
                  data={analytics.points}
                  margin={{ top: 10, right: 12, left: isFull ? 4 : 8, bottom: 0 }}
                >
                  <defs>
                    <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stopColor={strokeColor} stopOpacity={0.28} />
                      <stop offset="100%" stopColor={strokeColor} stopOpacity={0.01} />
                    </linearGradient>
                    <filter id={glowId} x="-15%" y="-25%" width="130%" height="150%">
                      <feGaussianBlur stdDeviation="3" result="blur" />
                      <feMerge>
                        <feMergeNode in="blur" />
                        <feMergeNode in="SourceGraphic" />
                      </feMerge>
                    </filter>
                  </defs>

                  <XAxis
                    dataKey="label"
                    axisLine={{ stroke: "rgba(255,255,255,0.06)" }}
                    tickLine={false}
                    tick={{ fill: "#64748B", fontSize: 11 }}
                    interval="preserveStartEnd"
                    minTickGap={isFull ? 32 : 48}
                  />
                  <YAxis
                    hide={!isFull}
                    width={isFull ? 58 : 0}
                    axisLine={false}
                    tickLine={false}
                    tick={{ fill: "#64748B", fontSize: 11 }}
                    tickFormatter={(v: number) => `$${Math.round(v / 100).toLocaleString("en-CA")}`}
                    domain={[0, "auto"]}
                  />

                  <Tooltip
                    cursor={{
                      stroke: "rgba(255,255,255,0.18)",
                      strokeWidth: 1,
                      strokeDasharray: "3 3",
                    }}
                    content={<PacingTooltip />}
                  />

                  {analytics.budgetCents > 0 && (
                    <Line
                      type="linear"
                      dataKey="idealCents"
                      stroke="rgba(148,163,184,0.32)"
                      strokeWidth={1.3}
                      strokeDasharray="4 4"
                      dot={false}
                      activeDot={false}
                      isAnimationActive={false}
                    />
                  )}

                  <Area
                    type="monotone"
                    dataKey="actualCents"
                    stroke={strokeColor}
                    strokeWidth={2.4}
                    fill={`url(#${gradId})`}
                    filter={`url(#${glowId})`}
                    connectNulls={false}
                    dot={false}
                    activeDot={{
                      r: 4.5,
                      fill: strokeColor,
                      stroke: "#12161F",
                      strokeWidth: 2,
                    }}
                    animationDuration={450}
                  />
                </ComposedChart>
              </ResponsiveContainer>
            </div>
          </div>
        )}

        {/* TAB 2: EvilCharts Cash-Flow Sankey */}
        {activeTab === "sankey" && (
          <div key={`sankey-${isFull ? "full" : "card"}`} className="animate-panel-fade space-y-3">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <div>
                <div className="text-xs text-slate-400">
                  {sankey.hasPriorIncome
                    ? "Cycle Cash-Flow Routing"
                    : "Category Group Spend Distribution"}
                </div>
                <div className="mt-0.5 flex items-baseline gap-2 tabular-nums">
                  <NumberTicker
                    valueCents={sankey.sourceCents}
                    className="text-xl sm:text-2xl font-semibold text-slate-100"
                  />
                  <span className="text-xs text-slate-500">
                    {sankey.hasPriorIncome
                      ? `prior income routed into ${cycleKey ?? "cycle"}`
                      : "categorized cycle outflow"}
                  </span>
                </div>
              </div>
              <span className="text-[11px] text-slate-500">
                {sankey.nodes.length}{" "}
                {sankey.nodes.length === 1 ? "destination" : "destinations"} · Hover a flow to
                inspect
              </span>
            </div>

            {sankey.nodes.length === 0 || sankey.sourceCents <= 0 ? (
              <div className="rounded-xl border border-dashed border-white/[0.08] bg-[#0B0E14]/60 py-10 text-center text-xs text-slate-500">
                Categorize expenses or record prior-cycle income to see cash-flow routing.
              </div>
            ) : (
              <SankeyFlowChart
                sourceCents={sankey.sourceCents}
                sourceLabel={sankey.hasPriorIncome ? "Prior Income" : "Cycle Outflow"}
                nodes={sankey.nodes}
                hoveredId={expanded && !isFull ? null : hoveredSankeyId}
                onHover={setHoveredSankeyId}
                expanded={isFull}
                onRequestExpand={!isFull ? () => setExpanded(true) : undefined}
              />
            )}
          </div>
        )}

        {/* TAB 3: EvilCharts 28th-27th Daily Spend Heatmap */}
        {activeTab === "heatmap" && (
          <div key={`heatmap-${isFull ? "full" : "card"}`} className="animate-panel-fade space-y-3">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <div>
                <div className="text-xs text-slate-400">
                  {excludeFixed
                    ? "Variable Daily Spend Heatmap"
                    : "28th–27th Daily Spend Heatmap"}
                </div>
                <div className="mt-0.5 flex items-baseline gap-2 tabular-nums">
                  <span className="text-xl sm:text-2xl font-semibold text-slate-100">
                    {analytics.zeroSpendDays} zero-spend{" "}
                    {analytics.zeroSpendDays === 1 ? "day" : "days"}
                  </span>
                  <span className="text-xs text-slate-500">
                    {analytics.isPastCycle ? "in this cycle" : "so far"}
                  </span>
                </div>
              </div>
              <div className="flex items-center gap-1.5 text-[10px] text-slate-500">
                <span>$0</span>
                <span className="h-2.5 w-2.5 rounded bg-white/[0.04] border border-white/[0.06]" />
                <span className="h-2.5 w-2.5 rounded bg-emerald-500/20" />
                <span className="h-2.5 w-2.5 rounded bg-sky-500/25" />
                <span className="h-2.5 w-2.5 rounded bg-amber-500/30" />
                <span>High</span>
              </div>
            </div>

            <div
              className={`grid gap-1.5 tabular-nums ${
                isFull
                  ? "grid-cols-3 sm:grid-cols-6 lg:grid-cols-8 gap-2"
                  : "grid-cols-5 sm:grid-cols-10"
              }`}
            >
              {analytics.heatmapDays.map((day) => {
                const intensity =
                  day.isFuture || day.spentCents <= 0
                    ? 0
                    : day.spentCents < 5000
                      ? 1
                      : day.spentCents < 15000
                        ? 2
                        : 3;
                const tileCls = day.isFuture
                  ? "bg-white/[0.015] border-white/[0.03] text-slate-600 cursor-default"
                  : intensity === 0
                    ? "bg-white/[0.03] border-white/[0.05] text-slate-500 hover:border-white/[0.16]"
                    : intensity === 1
                      ? "bg-emerald-500/15 border-emerald-500/25 text-emerald-300 hover:border-emerald-400/50"
                      : intensity === 2
                        ? "bg-sky-500/15 border-sky-500/25 text-sky-300 hover:border-sky-400/50"
                        : "bg-amber-500/20 border-amber-500/30 text-amber-300 hover:border-amber-400/60";
                const isSelected = selectedDayIso === day.isoDate;
                const shortDollars =
                  day.spentCents === 0
                    ? "$0"
                    : `$${Math.round(day.spentCents / 100).toLocaleString("en-CA")}`;

                return (
                  <button
                    key={day.isoDate}
                    type="button"
                    disabled={day.isFuture}
                    onClick={() => {
                      setSelectedDayIso(isSelected ? null : day.isoDate);
                      pushToast({
                        message:
                          day.spentCents === 0
                            ? `${day.label}: Zero-spend day`
                            : `${day.label}: ${formatCents(day.spentCents)} spent`,
                        detail: day.topMerchant
                          ? `${day.txCount} ${day.txCount === 1 ? "tx" : "txs"} · Top: ${day.topMerchant}`
                          : undefined,
                        tone: day.spentCents === 0 ? "success" : "info",
                        durationMs: 2600,
                      });
                    }}
                    className={`rounded-lg border text-center transition-all ${tileCls} ${
                      isFull ? "px-2 py-2.5" : "px-1 py-1.5"
                    } ${isSelected ? "ring-1 ring-emerald-400/70 -translate-y-0.5" : ""} ${
                      day.isToday ? "ring-1 ring-white/30" : ""
                    }`}
                  >
                    <div
                      className={`${
                        isFull ? "text-[11px]" : "text-[9.5px]"
                      } text-slate-400 leading-none truncate`}
                    >
                      {day.label}
                    </div>
                    <div
                      className={`mt-1 ${
                        isFull ? "text-sm" : "text-[11px]"
                      } font-semibold leading-none`}
                    >
                      {day.isFuture ? "—" : isFull ? formatCents(day.spentCents) : shortDollars}
                    </div>
                    {isFull && (
                      <div className="mt-1 text-[10px] text-slate-400/90 truncate min-h-[13px]">
                        {day.isFuture ? "" : (day.topMerchant ?? "Zero spend")}
                      </div>
                    )}
                  </button>
                );
              })}
            </div>

            {selectedHeatmapDay && (
              <div className="rounded-xl border border-white/[0.06] bg-[#0B0E14] px-3 py-2 flex flex-wrap items-center justify-between gap-2 text-xs tabular-nums">
                <span className="text-slate-300">
                  <strong className="text-slate-100">{selectedHeatmapDay.label}</strong>:{" "}
                  {selectedHeatmapDay.spentCents === 0
                    ? "No expenses logged"
                    : `${formatCents(selectedHeatmapDay.spentCents)} across ${selectedHeatmapDay.txCount} ${
                        selectedHeatmapDay.txCount === 1 ? "transaction" : "transactions"
                      }`}
                </span>
                {selectedHeatmapDay.topMerchant && (
                  <span className="text-slate-400 truncate max-w-[320px]">
                    Largest: {selectedHeatmapDay.topMerchant}
                  </span>
                )}
              </div>
            )}
          </div>
        )}
      </>
    );
  };

  return (
    <>
      <div className="rounded-2xl border border-white/[0.06] bg-[#12161F] p-4 sm:p-5 space-y-3.5 h-full flex flex-col justify-between">
        {renderCardBody(false)}
      </div>

      {/* Full-Screen Analytics Modal (edge-to-edge on phone, centered modal on desktop) */}
      {expanded && (
        <div className="fixed inset-0 z-[60] flex items-end sm:items-center justify-center sm:p-6">
          <div
            className="animate-backdrop-fade fixed inset-0 bg-black/75 backdrop-blur-sm"
            onClick={() => setExpanded(false)}
            aria-hidden="true"
          />
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Expanded Budget Analytics"
            className="animate-panel-fade relative z-10 w-full h-[100dvh] sm:h-auto sm:max-w-6xl sm:max-h-[92dvh] overflow-y-auto rounded-none sm:rounded-3xl border-0 sm:border sm:border-white/[0.1] bg-[#12161F] p-4 sm:p-7 safe-pt safe-pb shadow-2xl space-y-5"
          >
            {renderCardBody(true)}
          </div>
        </div>
      )}
    </>
  );
}

function SankeyFlowChart({
  sourceCents,
  sourceLabel,
  nodes,
  hoveredId,
  onHover,
  expanded,
  onRequestExpand,
}: {
  sourceCents: number;
  sourceLabel: string;
  nodes: SankeyNode[];
  hoveredId: string | null;
  onHover: (id: string | null) => void;
  expanded: boolean;
  onRequestExpand?: () => void;
}) {
  // In compact mode, show top 5 + Other; in expanded full-screen, show EVERY group untruncated
  const collapsedCount = !expanded && nodes.length > 6 ? nodes.length - 5 : 0;
  const visibleNodes = useMemo(() => {
    if (expanded || nodes.length <= 6) return nodes;
    const head = nodes.slice(0, 5);
    const tail = nodes.slice(5);
    const tailCents = tail.reduce((s, n) => s + n.amountCents, 0);
    return [
      ...head,
      {
        id: "other",
        label: `Other (${tail.length} groups)`,
        amountCents: tailCents,
        color: "#64748B",
        pct: sourceCents > 0 ? Math.round((tailCents / sourceCents) * 100) : 0,
        subtitle: tail.map((t) => t.label).join(", "),
      },
    ];
  }, [nodes, sourceCents, expanded]);

  // Dynamic height ensures two-line labels NEVER overlap or clip off the bottom
  const W = expanded ? 960 : 700;
  const topPad = 14;
  const gap = expanded ? 12 : 10;
  const minRowH = expanded ? 38 : 30;
  const sumAmounts = visibleNodes.reduce((s, n) => s + n.amountCents, 0) || 1;
  const targetPoolH = Math.max(
    expanded ? 340 : 190,
    visibleNodes.length * (minRowH + gap),
  );

  // Compute row heights first so SVG total height fits all nodes cleanly
  const rawHeights = visibleNodes.map((n) =>
    Math.max(minRowH, (n.amountCents / sumAmounts) * targetPoolH),
  );
  const totalRowsH =
    rawHeights.reduce((acc, h) => acc + h, 0) +
    Math.max(0, (visibleNodes.length - 1) * gap);
  const H = Math.ceil(totalRowsH + topPad * 2);

  const sourceHeight = Math.max(90, totalRowsH * 0.86);
  const sourceTop = topPad + (totalRowsH - sourceHeight) / 2;

  const srcBarX = 8;
  const srcBarW = 14;
  const srcEdgeX = srcBarX + srcBarW;
  const dstBarX = expanded ? 560 : 420;
  const dstBarW = 12;
  const labelX = dstBarX + dstBarW + 14;
  const cp1X = srcEdgeX + (dstBarX - srcEdgeX) * 0.42;
  const cp2X = srcEdgeX + (dstBarX - srcEdgeX) * 0.58;

  let srcCursor = sourceTop;
  let dstCursor = topPad;

  const ribbons = visibleNodes.map((n, i) => {
    const share = n.amountCents / sumAmounts;
    const h = rawHeights[i] ?? minRowH;
    const srcH = Math.max(4, share * sourceHeight);
    const ySrcMid = srcCursor + srcH / 2;
    const yDstTop = dstCursor;
    const yDstMid = dstCursor + h / 2;
    srcCursor += srcH;
    dstCursor += h + gap;
    return { node: n, h, srcH, ySrcMid, yDstTop, yDstMid };
  });

  const hovered = visibleNodes.find((n) => n.id === hoveredId) ?? null;

  return (
    <div className="space-y-3">
      {/* Mobile-native Proportional Stacked Flow Bar + Tappable Rows (< 640px) */}
      <div className="sm:hidden space-y-3">
        {/* Stacked horizontal proportion bar */}
        <div className="h-3 w-full rounded-full bg-white/[0.06] overflow-hidden flex gap-0.5">
          {visibleNodes.map((n) => {
            const widthPct = Math.max(2, (n.amountCents / sumAmounts) * 100);
            const dimmed = hoveredId !== null && hoveredId !== n.id;
            return (
              <button
                key={n.id}
                type="button"
                aria-label={`${n.label}: ${formatCents(n.amountCents)} (${n.pct}%)`}
                onClick={() => onHover(hoveredId === n.id ? null : n.id)}
                className="h-full transition-opacity duration-150 first:rounded-l-full last:rounded-r-full"
                style={{
                  width: `${widthPct}%`,
                  backgroundColor: n.color,
                  opacity: dimmed ? 0.3 : 1,
                }}
              />
            );
          })}
        </div>

        {/* Clean tappable mobile rows (always legible on 360px–430px phones) */}
        <div className="rounded-xl border border-white/[0.06] bg-[#0B0E14] divide-y divide-white/[0.05] overflow-hidden">
          {visibleNodes.map((n) => {
            const isSelected = hoveredId === n.id;
            return (
              <button
                key={n.id}
                type="button"
                onClick={() => onHover(isSelected ? null : n.id)}
                className={`w-full text-left px-3 py-2.5 transition-colors tabular-nums ${
                  isSelected ? "bg-white/[0.05]" : "active:bg-white/[0.03]"
                }`}
              >
                <div className="flex items-center justify-between gap-2 text-xs">
                  <span className="flex items-center gap-2 min-w-0 font-medium text-slate-100">
                    <span
                      className="h-2 w-2 rounded-full shrink-0"
                      style={{ backgroundColor: n.color }}
                    />
                    <span className="truncate">{n.label}</span>
                  </span>
                  <span className="shrink-0 font-semibold text-slate-100">
                    {formatCents(n.amountCents)}{" "}
                    <span className="font-normal text-slate-400">({n.pct}%)</span>
                  </span>
                </div>
                {n.subtitle && (
                  <div className="mt-0.5 pl-4 text-[11px] text-slate-500 truncate">
                    {n.subtitle}
                  </div>
                )}
              </button>
            );
          })}
        </div>
      </div>

      {/* Tablet / Desktop SVG Sankey Diagram (>= 640px) */}
      <div className={expanded ? "hidden sm:block w-full overflow-x-auto" : "hidden sm:block w-full"}>
        <svg
          viewBox={`0 0 ${W} ${H}`}
          className="w-full h-auto block"
          style={{ minWidth: expanded ? "640px" : undefined }}
          role="img"
          aria-label="Cycle cash-flow Sankey diagram"
          onMouseLeave={() => onHover(null)}
        >
          {/* Left source bar */}
          <rect
            x={srcBarX}
            y={sourceTop}
            width={srcBarW}
            height={sourceHeight}
            rx="4"
            fill="#34D399"
          />
          <text
            x={srcEdgeX + 10}
            y={sourceTop + sourceHeight / 2 - 4}
            fill="#F1F5F9"
            fontSize={expanded ? 14 : 12.5}
            fontWeight="600"
          >
            {sourceLabel}
          </text>
          <text
            x={srcEdgeX + 10}
            y={sourceTop + sourceHeight / 2 + 14}
            fill="#34D399"
            fontSize={expanded ? 13 : 12}
            fontWeight="500"
          >
            {formatCents(sourceCents)}
          </text>

          {/* Flow ribbons & target nodes */}
          {ribbons.map(({ node, h, srcH, ySrcMid, yDstTop, yDstMid }) => {
            const dimmed = hoveredId !== null && hoveredId !== node.id;
            const strokeW = Math.max(5, Math.min(h * 0.85, srcH + 6));
            const displayLabel =
              expanded || node.label.length <= 28
                ? node.label
                : `${node.label.slice(0, 27)}…`;
            return (
              <g
                key={node.id}
                onMouseEnter={() => onHover(node.id)}
                style={{
                  cursor: "pointer",
                  opacity: dimmed ? 0.28 : 1,
                  transition: "opacity 160ms",
                }}
              >
                {/* Solid gap-free hit target behind bar + two-line label so hover never flickers */}
                <rect
                  x={dstBarX - 4}
                  y={Math.max(0, yDstTop - gap / 2)}
                  width={W - dstBarX + 4}
                  height={h + gap}
                  fill="transparent"
                />
                <path
                  d={`M ${srcEdgeX} ${ySrcMid.toFixed(1)} C ${cp1X.toFixed(1)} ${ySrcMid.toFixed(1)}, ${cp2X.toFixed(1)} ${yDstMid.toFixed(1)}, ${dstBarX} ${yDstMid.toFixed(1)}`}
                  stroke={node.color}
                  strokeOpacity={hoveredId === node.id ? 0.58 : 0.28}
                  strokeWidth={strokeW.toFixed(1)}
                  fill="none"
                />
                <rect
                  x={dstBarX}
                  y={yDstTop}
                  width={dstBarW}
                  height={h}
                  rx="4"
                  fill={node.color}
                />
                <text
                  x={labelX}
                  y={yDstMid - 2}
                  fill="#F1F5F9"
                  fontSize={expanded ? 13.5 : 12}
                  fontWeight="500"
                >
                  {displayLabel}
                </text>
                <text
                  x={labelX}
                  y={yDstMid + (expanded ? 14 : 12)}
                  fill="#94A3B8"
                  fontSize={expanded ? 12 : 11}
                >
                  {formatCents(node.amountCents)} · {node.pct}%
                  {expanded && node.subtitle ? ` · ${node.subtitle}` : ""}
                </text>
              </g>
            );
          })}
        </svg>
      </div>

      {/* Compact prompt to expand when groups were collapsed */}
      {!expanded && collapsedCount > 0 && onRequestExpand && (
        <div className="flex items-center justify-between gap-2 rounded-xl border border-white/[0.06] bg-[#0B0E14]/70 px-3 py-1.5 text-[11px] text-slate-400">
          <span>
            Showing top 5 groups + {collapsedCount} combined in Other.
          </span>
          <button
            type="button"
            onClick={onRequestExpand}
            className="text-emerald-400 hover:text-emerald-300 font-medium shrink-0"
          >
            Expand all {nodes.length} flows
          </button>
        </div>
      )}

      {/* Fixed-height Hover Inspector Bar (tablet/desktop; mobile already shows full details inline) */}
      <div className="hidden sm:flex min-h-[38px] rounded-xl border border-white/[0.06] bg-[#0B0E14] px-3.5 py-2 items-center justify-between gap-2 text-xs tabular-nums">
        {hovered ? (
          <>
            <span className="flex items-center gap-2 text-slate-200 min-w-0">
              <span
                className="h-2 w-2 rounded-full shrink-0"
                style={{ backgroundColor: hovered.color }}
              />
              <strong className="shrink-0">{hovered.label}</strong>
              <span className="text-slate-500 truncate">· {hovered.subtitle}</span>
            </span>
            <span className="font-semibold text-slate-100 shrink-0">
              {formatCents(hovered.amountCents)} ({hovered.pct}%)
            </span>
          </>
        ) : (
          <span className="text-slate-500">
            Hover any flow or category group to highlight its share of {sourceLabel.toLowerCase()}.
          </span>
        )}
      </div>

      {/* Full-Screen Detailed Breakdown Grid (desktop/tablet; mobile shows full list above) */}
      {expanded && (
        <div
          onMouseLeave={() => onHover(null)}
          className="hidden sm:grid grid-cols-2 lg:grid-cols-3 gap-2.5 pt-2 border-t border-white/[0.06]"
        >
          {nodes.map((n) => {
            const isHovered = hoveredId === n.id;
            return (
              <div
                key={n.id}
                onMouseEnter={() => onHover(n.id)}
                className={`rounded-xl border p-3 transition-colors tabular-nums ${
                  isHovered
                    ? "border-white/[0.2] bg-white/[0.04]"
                    : "border-white/[0.06] bg-[#0B0E14]"
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="flex items-center gap-2 min-w-0 text-xs font-medium text-slate-100">
                    <span
                      className="h-2 w-2 rounded-full shrink-0"
                      style={{ backgroundColor: n.color }}
                    />
                    <span className="truncate">{n.label}</span>
                  </span>
                  <span className="text-xs font-semibold text-slate-100 shrink-0">
                    {formatCents(n.amountCents)}
                  </span>
                </div>
                <div className="mt-1.5 flex items-center justify-between gap-2 text-[11px] text-slate-400">
                  <span className="truncate">{n.subtitle}</span>
                  <span className="shrink-0">{n.pct}%</span>
                </div>
                <div className="mt-2 h-1 w-full rounded-full bg-white/[0.06] overflow-hidden">
                  <div
                    className="h-full rounded-full"
                    style={{ width: `${Math.min(100, n.pct)}%`, backgroundColor: n.color }}
                  />
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
