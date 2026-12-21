import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CheckCircle2, FileText, GitMerge, PlusCircle } from "lucide-react";
import { api, ApiError } from "../api/client";
import type { CategoryGroupResponse, CategoryResponse, QueueItemResponse } from "../api/types";
import { VarianceBadge } from "../components/Badges";
import {
  createInitialCategoryOrSplitDraft,
  InlineCategoryOrSplit,
  validateCategoryOrSplitDraft,
  type CategoryOrSplitDraft,
  type ReceiptSplitOption,
} from "../components/InlineCategoryOrSplit";
import { formatCents, formatIsoDateWithYear, parseDollarsToCents } from "../components/format";
import { useToast } from "../components/ToastContext";

function parseReasons(rawJson: string): string[] {
  try {
    const parsed = JSON.parse(rawJson) as unknown;
    if (Array.isArray(parsed)) {
      return parsed.filter((v): v is string => typeof v === "string");
    }
  } catch {
    // Fallback to raw string
  }
  return rawJson ? [rawJson] : [];
}

export function ReconcilePage() {
  const queryClient = useQueryClient();
  const { pushToast } = useToast();
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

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

  const queueQuery = useQuery({
    queryKey: ["reconciliation-queue"],
    queryFn: () => api.listQueue(),
  });

  const mergeMutation = useMutation({
    mutationFn: async ({
      queueId,
      targetTxId,
      draft,
    }: {
      queueId: number;
      targetTxId: number;
      draft: CategoryOrSplitDraft;
    }) => {
      const merged = await api.mergeQueueItem(queueId, { target_transaction_id: targetTxId });
      if (draft.mode === "single") {
        if (draft.categoryId) {
          const catId = Number(draft.categoryId);
          if (merged.category_id !== catId) {
            return api.patchTransaction(merged.id, { category_id: catId });
          }
        }
        return merged;
      }
      if (draft.mode === "manual_split") {
        const sign = merged.amount_cents < 0 ? -1 : 1;
        const splits = draft.manualRows.map((row) => ({
          category_id: Number(row.categoryId),
          amount_cents: sign * (parseDollarsToCents(row.amountText) ?? 0),
          notes: row.notes.trim() || null,
        }));
        return api.putTransactionSplits(merged.id, { splits });
      }
      const itemCategoryMap: Record<number, number> = {};
      for (const [itemIdStr, catIdStr] of Object.entries(draft.receiptItemCategoryMap)) {
        if (catIdStr) {
          itemCategoryMap[Number(itemIdStr)] = Number(catIdStr);
        }
      }
      return api.splitTransactionFromReceipt(merged.id, {
        item_category_map: itemCategoryMap,
      });
    },
    onSuccess: (merged) => {
      setErrorMsg(null);
      pushToast({
        message: "Merged & reconciled",
        detail: merged.merchant_raw,
        tone: "success",
      });
      void queryClient.invalidateQueries({ queryKey: ["reconciliation-queue"] });
      void queryClient.invalidateQueries({ queryKey: ["transactions"] });
      void queryClient.invalidateQueries({ queryKey: ["budget"] });
      void queryClient.invalidateQueries({ queryKey: ["annual-plan"] });
      void queryClient.invalidateQueries({ queryKey: ["receipts"] });
    },
    onError: (err: unknown) => {
      setErrorMsg(
        err instanceof ApiError || err instanceof Error ? err.message : "Failed to merge queue item.",
      );
    },
  });

  const insertMutation = useMutation({
    mutationFn: (queueId: number) => api.insertQueueItem(queueId),
    onSuccess: () => {
      setErrorMsg(null);
      pushToast({
        message: "Kept bank row as separate transaction",
        tone: "info",
      });
      void queryClient.invalidateQueries({ queryKey: ["reconciliation-queue"] });
      void queryClient.invalidateQueries({ queryKey: ["transactions"] });
      void queryClient.invalidateQueries({ queryKey: ["budget"] });
    },
    onError: (err: unknown) => {
      setErrorMsg(err instanceof ApiError ? err.message : "Failed to insert separate transaction.");
    },
  });

  const accountNameById = useMemo(() => {
    const map = new Map<number, string>();
    for (const acc of accountsQuery.data ?? []) {
      map.set(acc.id, acc.name);
    }
    return map;
  }, [accountsQuery.data]);

  const items = queueQuery.data ?? [];

  return (
    <div className="space-y-5">
      <div>
        <h1 className="text-xl font-semibold tracking-tight text-slate-100">
          Reconciliation Queue
        </h1>
        <p className="text-xs text-slate-400 mt-0.5">
          Review tip variances, FX differences, wrong-card blocks, and ambiguous bank matches
        </p>
      </div>

      {errorMsg && (
        <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-4 py-3 text-sm text-rose-300">
          {errorMsg}
        </div>
      )}

      {queueQuery.isLoading ? (
        <div className="text-sm text-slate-500">Loading queue...</div>
      ) : items.length === 0 ? (
        <div className="rounded-2xl border border-white/[0.06] bg-[#12161F] p-10 text-center space-y-2">
          <CheckCircle2 className="w-8 h-8 text-emerald-400 mx-auto" />
          <div className="text-sm font-medium text-slate-200">Reconciliation queue is clear</div>
          <div className="text-xs text-slate-500">
            All statement rows have been matched or settled cleanly.
          </div>
        </div>
      ) : (
        <div className="space-y-4">
          {items.map((item) => (
            <QueueComparisonCard
              key={item.id}
              item={item}
              accountName={accountNameById.get(item.account_id) ?? "Account"}
              categories={categoriesQuery.data ?? []}
              groups={groupsQuery.data ?? []}
              isBusy={mergeMutation.isPending || insertMutation.isPending}
              onMerge={(targetTxId, draft) =>
                mergeMutation.mutate({ queueId: item.id, targetTxId, draft })
              }
              onInsertSeparate={() => insertMutation.mutate(item.id)}
            />
          ))}
        </div>
      )}
    </div>
  );
}

function QueueComparisonCard({
  item,
  accountName,
  categories,
  groups,
  isBusy,
  onMerge,
  onInsertSeparate,
}: {
  item: QueueItemResponse;
  accountName: string;
  categories: CategoryResponse[];
  groups: CategoryGroupResponse[];
  isBusy: boolean;
  onMerge: (targetTxId: number, draft: CategoryOrSplitDraft) => void;
  onInsertSeparate: () => void;
}) {
  const reasons = parseReasons(item.match_reasons_json);
  const candidate = item.candidate_transaction;
  const varianceDelta =
    candidate !== null ? Math.abs(item.amount_cents) - Math.abs(candidate.amount_cents) : null;
  const targetAbsCents = Math.abs(item.amount_cents);
  const currency = candidate?.currency ?? "CAD";

  const [catSplitDraft, setCatSplitDraft] = useState<CategoryOrSplitDraft>(() =>
    createInitialCategoryOrSplitDraft(targetAbsCents, categories, candidate?.category_id),
  );

  const receiptSplitOptions = useMemo<ReceiptSplitOption[]>(() => {
    if (!candidate) return [];
    return candidate.line_items
      .filter((li) => li.item_type === "item" && li.total_cents > 0)
      .map((li) => ({ key: li.id, name: li.name, totalCents: li.total_cents }));
  }, [candidate]);

  const catSplitValidation = useMemo(
    () =>
      candidate !== null
        ? validateCategoryOrSplitDraft(catSplitDraft, targetAbsCents, currency)
        : { valid: true, remainingCents: 0, error: null },
    [candidate, catSplitDraft, targetAbsCents, currency],
  );

  const confidencePct = Math.max(0, Math.min(100, Math.round((item.match_score / 105) * 100)));

  return (
    <div className="animate-panel-fade rounded-2xl border border-white/[0.06] bg-[#12161F] overflow-hidden">
      {/* affectUI Approval Card Header */}
      <div className="px-4 sm:px-5 py-3.5 border-b border-white/[0.06] bg-white/[0.015] flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5 flex-wrap">
          <VarianceBadge variance={item.variance_type} hasCandidate={candidate !== null} />
          <div className="inline-flex items-center gap-2 text-xs text-slate-400 tabular-nums">
            <span>
              Confidence <strong className="text-slate-100">{item.match_score}/105</strong>
            </span>
            <span className="hidden sm:inline-block h-1.5 w-14 rounded-full bg-white/[0.08] overflow-hidden">
              <span
                className={`block h-full rounded-full ${
                  confidencePct >= 80
                    ? "bg-emerald-400"
                    : confidencePct >= 55
                      ? "bg-amber-400"
                      : "bg-rose-400"
                }`}
                style={{ width: `${confidencePct}%` }}
              />
            </span>
          </div>
          <span className="text-xs text-slate-500">· {accountName}</span>
        </div>

        <div className="flex flex-wrap items-center gap-2 w-full sm:w-auto">
          <button
            type="button"
            disabled={isBusy}
            onClick={onInsertSeparate}
            className="flex-1 sm:flex-none inline-flex items-center justify-center gap-1.5 rounded-full border border-white/[0.1] bg-white/[0.04] px-3.5 py-2 sm:py-1.5 text-xs font-medium text-slate-200 hover:bg-white/[0.08] disabled:opacity-40 transition-colors"
          >
            <PlusCircle className="w-3.5 h-3.5" />
            Keep Separate
          </button>
          {candidate !== null && (
            <button
              type="button"
              disabled={isBusy || !catSplitValidation.valid}
              onClick={() => onMerge(candidate.id, catSplitDraft)}
              className="flex-1 sm:flex-none inline-flex items-center justify-center gap-1.5 rounded-full bg-emerald-500 px-4 py-2 sm:py-1.5 text-xs font-semibold text-[#0B0E14] hover:bg-emerald-400 disabled:opacity-40 transition-colors"
            >
              <GitMerge className="w-3.5 h-3.5" />
              Approve &amp; Merge
            </button>
          )}
        </div>
      </div>

      {/* Side-by-Side Comparison Panels */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-3.5 p-4 sm:p-5">
        {/* Left: Bank Statement Row */}
        <div className="lg:col-span-5 rounded-xl border border-white/[0.06] bg-[#0B0E14] p-4 space-y-2">
          <div className="text-[11px] font-semibold uppercase tracking-wider text-sky-400">
            Cleared Bank Charge
          </div>
          <div className="text-base font-semibold text-slate-100">{item.merchant_raw}</div>
          <div className="flex items-baseline justify-between">
            <span className="text-xs text-slate-400 tabular-nums">
              Posted {formatIsoDateWithYear(item.posted_date)}
            </span>
            <span
              className={`text-lg font-semibold tabular-nums ${
                item.amount_cents < 0 ? "text-slate-100" : "text-emerald-400"
              }`}
            >
              {formatCents(item.amount_cents, "CAD", true)}
            </span>
          </div>
          {reasons.length > 0 && (
            <div className="flex flex-wrap gap-1.5 pt-2">
              {reasons.map((reason, idx) => (
                <span
                  key={idx}
                  className="rounded-md bg-[#12161F] border border-white/[0.07] px-2 py-0.5 text-[11px] font-mono text-slate-400"
                >
                  {reason}
                </span>
              ))}
            </div>
          )}
        </div>

        {/* Middle: Candidate Local Transaction */}
        <div
          className={`lg:col-span-4 rounded-xl border p-4 space-y-2 bg-[#0B0E14] ${
            varianceDelta !== null && varianceDelta !== 0
              ? "border-amber-500/25"
              : "border-white/[0.06]"
          }`}
        >
          <div className="text-[11px] font-semibold uppercase tracking-wider text-amber-400">
            Unmatched Local Receipt
          </div>
          {candidate ? (
            <>
              <div className="text-base font-semibold text-slate-100">
                {candidate.merchant_raw}
              </div>
              <div className="flex items-baseline justify-between">
                <span className="text-xs text-slate-400 tabular-nums">
                  Occurred {formatIsoDateWithYear(candidate.occurred_date)}
                </span>
                <span className="text-lg font-semibold tabular-nums text-amber-300">
                  {formatCents(candidate.amount_cents, candidate.currency, true)}
                </span>
              </div>
              {varianceDelta !== null && varianceDelta !== 0 && (
                <div className="inline-flex items-center gap-1.5 rounded-full bg-amber-500/10 border border-amber-500/25 px-2.5 py-0.5 text-[11px] font-medium text-amber-300 tabular-nums">
                  Settlement delta: {formatCents(varianceDelta, "CAD", true)}
                </div>
              )}
              {candidate.receipt && (
                <div className="text-xs text-slate-400 space-y-0.5 pt-1 tabular-nums">
                  <div>
                    Subtotal {formatCents(candidate.receipt.subtotal_cents, candidate.receipt.currency)}{" "}
                    · Tax {formatCents(candidate.receipt.tax_cents, candidate.receipt.currency)} · Tip{" "}
                    {formatCents(candidate.receipt.tip_cents, candidate.receipt.currency)}
                  </div>
                  {candidate.receipt.card_last4 && (
                    <div>Receipt card: ••{candidate.receipt.card_last4}</div>
                  )}
                </div>
              )}
            </>
          ) : (
            <div className="text-xs text-slate-500 pt-1">
              No active unmatched local candidate (previous candidate was already reconciled). Click{" "}
              <strong className="text-slate-300">Keep Separate</strong> to insert this bank row into
              the ledger.
            </div>
          )}
        </div>

        {/* Right: Receipt Image / PDF Preview */}
        <div className="lg:col-span-3 flex flex-col justify-center">
          {candidate?.receipt ? (
            candidate.receipt.image_path.toLowerCase().endsWith(".pdf") ? (
              <a
                href={api.receiptImageUrl(candidate.receipt.id)}
                target="_blank"
                rel="noreferrer"
                className="h-36 rounded-lg border border-[#1F2633] hover:border-emerald-500/50 bg-[#0B0E14] flex flex-col items-center justify-center gap-2 text-slate-300 hover:text-emerald-300 transition-colors"
              >
                <FileText className="w-8 h-8 text-emerald-400" />
                <span className="text-xs font-medium">Open PDF Receipt</span>
              </a>
            ) : (
              <a
                href={api.receiptImageUrl(candidate.receipt.id)}
                target="_blank"
                rel="noreferrer"
                className="block group"
              >
                <img
                  src={api.receiptImageUrl(candidate.receipt.id)}
                  alt={`Receipt for ${candidate.receipt.merchant_name}`}
                  className="w-full h-36 object-cover rounded-lg border border-[#1F2633] group-hover:border-emerald-500/50 bg-black"
                />
                <div className="text-[11px] text-center text-slate-400 group-hover:text-emerald-400 mt-1">
                  View full receipt
                </div>
              </a>
            )
          ) : (
            <div className="h-28 rounded-lg border border-dashed border-[#1F2633] flex items-center justify-center text-xs text-slate-600">
              No receipt attached
            </div>
          )}
        </div>
      </div>

      {/* Category or Split Assignment on Merge */}
      {candidate !== null && (
        <div className="px-4 py-3 border-t border-[#1F2633] bg-[#0F131B]/60 space-y-1.5">
          <InlineCategoryOrSplit
            draft={catSplitDraft}
            onChange={setCatSplitDraft}
            targetAbsCents={targetAbsCents}
            currency={currency}
            categories={categories}
            groups={groups}
            receiptItems={receiptSplitOptions}
            label="Assign Category or Split on Merge"
          />
          {!catSplitValidation.valid && catSplitValidation.error && (
            <p className="text-[11px] text-amber-300">{catSplitValidation.error}</p>
          )}
        </div>
      )}
    </div>
  );
}
