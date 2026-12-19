import type { ReconStatus, TxType, VarianceType } from "../api/types";

const STATUS_STYLES: Record<ReconStatus, { label: string; cls: string }> = {
  reconciled: {
    label: "Reconciled",
    cls: "bg-emerald-500/15 text-emerald-400 border-emerald-500/30",
  },
  cleared_bank: {
    label: "Cleared Bank",
    cls: "bg-sky-500/15 text-sky-400 border-sky-500/30",
  },
  unmatched_local: {
    label: "Unmatched Local",
    cls: "bg-amber-500/15 text-amber-400 border-amber-500/30",
  },
  manual_final: {
    label: "Cash / Final",
    cls: "bg-slate-500/20 text-slate-300 border-slate-500/30",
  },
  voided: {
    label: "Voided",
    cls: "bg-rose-500/15 text-rose-400 border-rose-500/30 line-through",
  },
};

const TYPE_STYLES: Record<TxType, { label: string; cls: string }> = {
  expense: {
    label: "Expense",
    cls: "bg-rose-500/10 text-rose-300 border-rose-500/25",
  },
  refund: {
    label: "Refund",
    cls: "bg-emerald-500/10 text-emerald-300 border-emerald-500/25",
  },
  income: {
    label: "Income",
    cls: "bg-emerald-500/15 text-emerald-300 border-emerald-500/30",
  },
  transfer: {
    label: "Transfer",
    cls: "bg-indigo-500/15 text-indigo-300 border-indigo-500/30",
  },
  opening_balance: {
    label: "Starting Balance",
    cls: "bg-sky-500/15 text-sky-300 border-sky-500/30",
  },
};

const VARIANCE_STYLES: Record<VarianceType, { label: string; cls: string }> = {
  none: {
    label: "No Candidate",
    cls: "bg-slate-500/15 text-slate-300 border-slate-500/30",
  },
  tip_variance: {
    label: "Tip Variance",
    cls: "bg-amber-500/15 text-amber-300 border-amber-500/30",
  },
  fx_variance: {
    label: "FX Variance",
    cls: "bg-amber-500/15 text-amber-300 border-amber-500/30",
  },
  amount_mismatch: {
    label: "Amount Mismatch",
    cls: "bg-rose-500/15 text-rose-400 border-rose-500/30",
  },
  wrong_account: {
    label: "Wrong Card / Account",
    cls: "bg-rose-500/15 text-rose-400 border-rose-500/30",
  },
  ambiguous_score: {
    label: "Ambiguous Match",
    cls: "bg-amber-500/15 text-amber-300 border-amber-500/30",
  },
};

const STATUS_DOTS: Record<ReconStatus, { label: string; dot: string; text: string }> = {
  reconciled: {
    label: "Reconciled",
    dot: "bg-emerald-400",
    text: "text-slate-300",
  },
  cleared_bank: {
    label: "Cleared",
    dot: "bg-slate-500",
    text: "text-slate-400",
  },
  unmatched_local: {
    label: "Unmatched",
    dot: "bg-amber-400",
    text: "text-amber-300",
  },
  manual_final: {
    label: "Cash / Final",
    dot: "bg-slate-400",
    text: "text-slate-400",
  },
  voided: {
    label: "Voided",
    dot: "bg-rose-400",
    text: "text-rose-400 line-through",
  },
};

export function StatusDot({
  status,
  compact = false,
}: {
  status: ReconStatus;
  compact?: boolean;
}) {
  const cfg = STATUS_DOTS[status];
  if (compact) {
    return (
      <span
        title={cfg.label}
        aria-label={cfg.label}
        className={`inline-block h-1.5 w-1.5 rounded-full shrink-0 ${cfg.dot}`}
      />
    );
  }
  return (
    <span className={`inline-flex items-center gap-1.5 text-xs ${cfg.text}`}>
      <span className={`h-1.5 w-1.5 rounded-full shrink-0 ${cfg.dot}`} />
      <span>{cfg.label}</span>
    </span>
  );
}

export function StatusBadge({ status }: { status: ReconStatus }) {
  const cfg = STATUS_STYLES[status];
  return (
    <span
      className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-[11px] font-medium ${cfg.cls}`}
    >
      {cfg.label}
    </span>
  );
}

export function TxTypeBadge({ txType }: { txType: TxType }) {
  const cfg = TYPE_STYLES[txType];
  return (
    <span
      className={`inline-flex items-center rounded-md border px-2 py-0.5 text-xs font-medium ${cfg.cls}`}
    >
      {cfg.label}
    </span>
  );
}

export function VarianceBadge({
  variance,
  hasCandidate = false,
}: {
  variance: VarianceType;
  hasCandidate?: boolean;
}) {
  const cfg =
    variance === "none" && hasCandidate
      ? {
          label: "Exact Match",
          cls: "bg-emerald-500/15 text-emerald-400 border-emerald-500/30",
        }
      : VARIANCE_STYLES[variance];
  return (
    <span
      className={`inline-flex items-center rounded-md border px-2 py-0.5 text-xs font-medium ${cfg.cls}`}
    >
      {cfg.label}
    </span>
  );
}
