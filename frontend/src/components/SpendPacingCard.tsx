import { useMemo, useState } from "react";
import type {
  CategoryGroupResponse,
  EnvelopeRowResponse,
  TransactionResponse,
} from "../api/types";
import { formatCents, formatIsoDate } from "./format";

interface SpendPacingCardProps {
  cycleStartDate: string;
  cycleEndDate: string;
  groups: CategoryGroupResponse[];
  envelopes: EnvelopeRowResponse[];
  transactions: TransactionResponse[];
}

const FIXED_GROUP_RE = /\b(fixed|bills|housing|rent)\b/i;

function parseUtcDayMs(iso: string): number {
  const parts = iso.split("-").map((p) => Number.parseInt(p, 10));
  return Date.UTC(parts[0] ?? 2026, (parts[1] ?? 1) - 1, parts[2] ?? 1);
}

function todayUtcDayMs(): number {
  const now = new Date();
  return Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
}

export function SpendPacingCard({
  cycleStartDate,
  cycleEndDate,
  groups,
  envelopes,
  transactions,
}: SpendPacingCardProps) {
  const [excludeFixed, setExcludeFixed] = useState(false);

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

  const pacing = useMemo(() => {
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

    // Build daily cumulative spend series across transactions in this cycle
    const dailyDelta = new Array<number>(totalDays).fill(0);
    for (const tx of transactions) {
      if (tx.reconciliation_status === "voided") continue;
      if (tx.tx_type !== "expense" && tx.tx_type !== "refund") continue;

      const txMs = parseUtcDayMs(tx.effective_date);
      const dayIdx = Math.max(0, Math.min(totalDays - 1, Math.round((txMs - startMs) / 86_400_000)));

      if (tx.splits.length > 0) {
        for (const s of tx.splits) {
          if (excludeFixed && fixedCategoryIds.has(s.category_id)) continue;
          dailyDelta[dayIdx] = (dailyDelta[dayIdx] ?? 0) + -s.amount_cents;
        }
      } else {
        if (excludeFixed && tx.category_id !== null && fixedCategoryIds.has(tx.category_id)) {
          continue;
        }
        dailyDelta[dayIdx] = (dailyDelta[dayIdx] ?? 0) + -tx.amount_cents;
      }
    }

    const activeEndIdx = isPastCycle ? totalDays - 1 : isFutureCycle ? 0 : currentDayIdx;
    const cumulative: number[] = [];
    let running = 0;
    for (let i = 0; i <= activeEndIdx; i += 1) {
      running = Math.max(0, running + (dailyDelta[i] ?? 0));
      cumulative.push(running);
    }

    // Use the larger of budget or actual spend as chart ceiling
    const finalSpent = totalSpentCents > 0 ? totalSpentCents : running;
    const ceiling = Math.max(100, budgetCents, ...cumulative, finalSpent);

    // Map onto SVG coordinates (x: 16..584, y: 94..18)
    const xLeft = 16;
    const xRight = 584;
    const yBottom = 94;
    const yTop = 18;
    const xForDay = (d: number) =>
      totalDays <= 1 ? xLeft : xLeft + (d / (totalDays - 1)) * (xRight - xLeft);
    const yForCents = (c: number) => yBottom - (Math.max(0, c) / ceiling) * (yBottom - yTop);

    const points = cumulative.map((val, idx) => [xForDay(idx), yForCents(val)] as const);
    const linePath = points
      .map(([x, y], i) => `${i === 0 ? "M" : "L"}${x.toFixed(1)},${y.toFixed(1)}`)
      .join(" ");
    const lastPt = points[points.length - 1] ?? ([xLeft, yBottom] as const);
    const areaPath =
      points.length > 0
        ? `${linePath} L${lastPt[0].toFixed(1)},${yBottom} L${xLeft},${yBottom} Z`
        : "";

    const idealEndY = budgetCents > 0 ? yForCents(budgetCents) : yTop;
    const isOver = budgetCents > 0 && finalSpent > budgetCents;

    return {
      totalDays,
      dayNumber: activeEndIdx + 1,
      daysRemaining: Math.max(0, totalDays - (activeEndIdx + 1)),
      isPastCycle,
      isFutureCycle,
      budgetCents,
      spentCents: finalSpent,
      isOver,
      linePath,
      areaPath,
      lastX: lastPt[0],
      lastY: lastPt[1],
      idealEndY,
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

  const strokeColor = pacing.isOver ? "#FB7185" : "#34D399";
  const midLabel = pacing.isPastCycle
    ? "Cycle ended"
    : pacing.isFutureCycle
      ? "Upcoming"
      : `Day ${pacing.dayNumber} of ${pacing.totalDays}`;

  return (
    <div className="rounded-2xl border border-white/[0.06] bg-[#12161F] p-5 space-y-3">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="text-xs text-slate-400">
            {excludeFixed ? "Variable Expenses Spent" : "Cycle Expenses Spent"}
          </div>
          <div className="mt-1 flex items-baseline gap-2.5 flex-wrap tabular-nums">
            <span
              className={`text-2xl sm:text-3xl font-semibold tracking-tight ${
                pacing.isOver ? "text-rose-400" : "text-slate-100"
              }`}
            >
              {formatCents(pacing.spentCents)}
            </span>
            {pacing.budgetCents > 0 && (
              <span className="text-xs text-slate-400">
                of {formatCents(pacing.budgetCents)} {excludeFixed ? "variable budget" : "planned"}
              </span>
            )}
          </div>
          <div className="mt-1 text-xs tabular-nums">
            {pacing.budgetCents > 0 ? (
              pacing.isOver ? (
                <span className="text-rose-400">
                  {midLabel} · Over budget by {formatCents(pacing.spentCents - pacing.budgetCents)}
                </span>
              ) : (
                <span className="text-slate-400">
                  {midLabel} ·{" "}
                  <span className="text-emerald-400">
                    {formatCents(pacing.budgetCents - pacing.spentCents)} remaining
                  </span>
                  {!pacing.isPastCycle && !pacing.isFutureCycle && pacing.daysRemaining > 0
                    ? ` for ${pacing.daysRemaining}d`
                    : ""}
                </span>
              )
            ) : (
              <span className="text-slate-500">
                {midLabel} · Set category targets to track pacing
              </span>
            )}
          </div>
        </div>

        {hasFixedCategories && (
          <button
            type="button"
            onClick={() => setExcludeFixed((v) => !v)}
            className={`rounded-full px-3 py-1.5 text-xs font-medium transition-colors ${
              excludeFixed
                ? "bg-emerald-500/15 text-emerald-300 border border-emerald-500/30"
                : "bg-white/[0.05] text-slate-300 border border-white/[0.08] hover:bg-white/[0.09]"
            }`}
          >
            {excludeFixed ? "Include Fixed" : "Exclude Fixed"}
          </button>
        )}
      </div>

      <svg viewBox="0 0 600 118" className="w-full h-32" role="img" aria-label="Cycle spend pacing chart">
        {pacing.budgetCents > 0 && (
          <line
            x1="16"
            y1="94"
            x2="584"
            y2={pacing.idealEndY.toFixed(1)}
            stroke="#2A3346"
            strokeWidth="1.5"
            strokeDasharray="4 4"
          />
        )}
        <line x1="16" y1="94" x2="584" y2="94" stroke="rgba(255,255,255,0.06)" strokeWidth="1" />
        {pacing.areaPath && <path d={pacing.areaPath} fill={strokeColor} opacity="0.12" />}
        {pacing.linePath && (
          <path
            d={pacing.linePath}
            fill="none"
            stroke={strokeColor}
            strokeWidth="2.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        )}
        <circle
          cx={pacing.lastX.toFixed(1)}
          cy={pacing.lastY.toFixed(1)}
          r="4.5"
          fill={strokeColor}
          stroke="#12161F"
          strokeWidth="2.5"
        />
        <text x="16" y="113" fill="#64748B" fontSize="12">
          {formatIsoDate(cycleStartDate)}
        </text>
        <text x="584" y="113" fill="#64748B" fontSize="12" textAnchor="end">
          {formatIsoDate(cycleEndDate)}
        </text>
      </svg>
    </div>
  );
}
