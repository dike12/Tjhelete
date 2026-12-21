import { useId, useMemo, useState } from "react";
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
  const [hoveredSankeyId, setHoveredSankeyId] = useState<string | null>(null);
  const [selectedDayIso, setSelectedDayIso] = useState<string | null>(null);
  const svgUid = useId().replace(/:/g, "");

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

  return (
    <div className="rounded-2xl border border-white/[0.06] bg-[#12161F] p-4 sm:p-5 space-y-3.5 h-full flex flex-col justify-between">
      {/* Top Bar: Transitions.dev segmented switcher + Exclude Fixed toggle */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div
          role="tablist"
          aria-label="Budget analytics views"
          className="inline-flex items-center rounded-full border border-white/[0.06] bg-[#0B0E14] p-0.5 text-[11px]"
        >
          {(
            [
              { id: "pacing", label: "Spend Pacing" },
              { id: "sankey", label: "Cash-Flow" },
              { id: "heatmap", label: "Daily Heatmap" },
            ] as const
          ).map((t) => (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={activeTab === t.id}
              onClick={() => setActiveTab(t.id)}
              className={`rounded-full px-2.5 sm:px-3 py-1 font-medium transition-all duration-200 ${
                activeTab === t.id
                  ? "bg-white/[0.11] text-slate-100 shadow-sm"
                  : "text-slate-400 hover:text-slate-200"
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>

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
      </div>

      {/* TAB 1: EvilCharts Glowing Area Spend Pacing */}
      {activeTab === "pacing" && (
        <div key="pacing" className="animate-panel-fade space-y-3">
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

          <div className="h-[168px] w-full">
            <ResponsiveContainer width="100%" height="100%">
              <ComposedChart
                data={analytics.points}
                margin={{ top: 10, right: 8, left: 8, bottom: 0 }}
              >
                <defs>
                  <linearGradient id={areaGradId} x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stopColor={strokeColor} stopOpacity={0.28} />
                    <stop offset="100%" stopColor={strokeColor} stopOpacity={0.01} />
                  </linearGradient>
                  <filter id={glowFilterId} x="-15%" y="-25%" width="130%" height="150%">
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
                  minTickGap={48}
                />
                <YAxis hide domain={[0, "auto"]} />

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
                  fill={`url(#${areaGradId})`}
                  filter={`url(#${glowFilterId})`}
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
        <div key="sankey" className="animate-panel-fade space-y-3">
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
            <span className="text-[11px] text-slate-500">Hover a flow to inspect</span>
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
              hoveredId={hoveredSankeyId}
              onHover={setHoveredSankeyId}
            />
          )}
        </div>
      )}

      {/* TAB 3: EvilCharts 28th-27th Daily Spend Heatmap */}
      {activeTab === "heatmap" && (
        <div key="heatmap" className="animate-panel-fade space-y-3">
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

          <div className="grid grid-cols-6 sm:grid-cols-10 gap-1.5 tabular-nums">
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
                  className={`rounded-lg border px-1 py-1.5 text-center transition-all ${tileCls} ${
                    isSelected ? "ring-1 ring-emerald-400/70 -translate-y-0.5" : ""
                  } ${day.isToday ? "ring-1 ring-white/30" : ""}`}
                >
                  <div className="text-[9.5px] text-slate-400 leading-none truncate">
                    {day.label}
                  </div>
                  <div className="mt-1 text-[11px] font-semibold leading-none">
                    {day.isFuture ? "—" : shortDollars}
                  </div>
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
                <span className="text-slate-400 truncate max-w-[240px]">
                  Largest: {selectedHeatmapDay.topMerchant}
                </span>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function SankeyFlowChart({
  sourceCents,
  sourceLabel,
  nodes,
  hoveredId,
  onHover,
}: {
  sourceCents: number;
  sourceLabel: string;
  nodes: SankeyNode[];
  hoveredId: string | null;
  onHover: (id: string | null) => void;
}) {
  // Layout up to 6 visible targets; collapse tail into "Other Groups" if needed
  const visibleNodes = useMemo(() => {
    if (nodes.length <= 6) return nodes;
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
  }, [nodes, sourceCents]);

  const W = 620;
  const H = 186;
  const topPad = 10;
  const usableH = H - topPad * 2;
  const gap = 8;
  const totalGap = Math.max(0, (visibleNodes.length - 1) * gap);
  const availTargetH = Math.max(60, usableH - totalGap);

  const sumAmounts = visibleNodes.reduce((s, n) => s + n.amountCents, 0) || 1;
  const sourceHeight = Math.min(usableH, Math.max(84, availTargetH));
  const sourceTop = topPad + (usableH - sourceHeight) / 2;

  let srcCursor = sourceTop;
  let dstCursor = topPad;

  const ribbons = visibleNodes.map((n) => {
    const share = n.amountCents / sumAmounts;
    const h = Math.max(12, share * availTargetH);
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
    <div className="space-y-2">
      <svg
        viewBox={`0 0 ${W} ${H}`}
        className="w-full h-[176px] block"
        role="img"
        aria-label="Cycle cash-flow Sankey diagram"
      >
        {/* Left source bar */}
        <rect
          x="6"
          y={sourceTop}
          width="12"
          height={sourceHeight}
          rx="4"
          fill="#34D399"
        />
        <text x="26" y={sourceTop + sourceHeight / 2 - 4} fill="#F1F5F9" fontSize="12" fontWeight="600">
          {sourceLabel}
        </text>
        <text
          x="26"
          y={sourceTop + sourceHeight / 2 + 12}
          fill="#34D399"
          fontSize="11.5"
          fontWeight="500"
        >
          {formatCents(sourceCents)}
        </text>

        {/* Flow ribbons & target nodes */}
        {ribbons.map(({ node, h, srcH, ySrcMid, yDstTop, yDstMid }) => {
          const dimmed = hoveredId !== null && hoveredId !== node.id;
          const strokeW = Math.max(5, Math.min(h, srcH + 6));
          return (
            <g
              key={node.id}
              onMouseEnter={() => onHover(node.id)}
              onMouseLeave={() => onHover(null)}
              style={{ cursor: "pointer", opacity: dimmed ? 0.3 : 1, transition: "opacity 160ms" }}
            >
              <path
                d={`M 18 ${ySrcMid.toFixed(1)} C 175 ${ySrcMid.toFixed(1)}, 225 ${yDstMid.toFixed(1)}, 405 ${yDstMid.toFixed(1)}`}
                stroke={node.color}
                strokeOpacity={hoveredId === node.id ? 0.55 : 0.28}
                strokeWidth={strokeW.toFixed(1)}
                fill="none"
              />
              <rect
                x="405"
                y={yDstTop}
                width="10"
                height={h}
                rx="3.5"
                fill={node.color}
              />
              <text
                x="424"
                y={yDstMid - 1}
                fill="#F1F5F9"
                fontSize="11.5"
                fontWeight="500"
              >
                {node.label.length > 22 ? `${node.label.slice(0, 21)}…` : node.label}
              </text>
              <text
                x="424"
                y={yDstMid + 12}
                fill="#94A3B8"
                fontSize="10.5"
              >
                {formatCents(node.amountCents)} · {node.pct}%
              </text>
            </g>
          );
        })}
      </svg>

      {hovered && (
        <div className="rounded-xl border border-white/[0.06] bg-[#0B0E14] px-3 py-1.5 flex items-center justify-between gap-2 text-xs tabular-nums">
          <span className="flex items-center gap-2 text-slate-200 truncate">
            <span
              className="h-2 w-2 rounded-full shrink-0"
              style={{ backgroundColor: hovered.color }}
            />
            <strong>{hovered.label}</strong>
            <span className="text-slate-500 truncate">· {hovered.subtitle}</span>
          </span>
          <span className="font-semibold text-slate-100 shrink-0">
            {formatCents(hovered.amountCents)} ({hovered.pct}%)
          </span>
        </div>
      )}
    </div>
  );
}
