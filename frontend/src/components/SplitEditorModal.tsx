import { useMemo, useState, type FormEvent } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Plus, Receipt, Scissors, Trash2, X } from "lucide-react";
import { api, ApiError } from "../api/client";
import type {
  CategoryGroupResponse,
  CategoryResponse,
  TransactionResponse,
} from "../api/types";
import { centsToDollarInput, formatCents, parseDollarsToCents } from "./format";

interface ManualSplitDraft {
  key: string;
  categoryId: string;
  amountText: string;
  notes: string;
}

interface SplitEditorModalProps {
  tx: TransactionResponse;
  categories: CategoryResponse[];
  groups: CategoryGroupResponse[];
  onClose: () => void;
}

export function SplitEditorModal({
  tx,
  categories,
  groups,
  onClose,
}: SplitEditorModalProps) {
  const queryClient = useQueryClient();
  const isNegative = tx.amount_cents < 0;
  const targetAbsCents = Math.abs(tx.amount_cents);

  const itemLines = useMemo(
    () => tx.line_items.filter((li) => li.item_type === "item" && li.total_cents > 0),
    [tx.line_items],
  );
  const hasReceiptItems = itemLines.length >= 2;

  const [mode, setMode] = useState<"manual" | "receipt">(
    hasReceiptItems && tx.splits.length === 0 ? "receipt" : "manual",
  );
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [rows, setRows] = useState<ManualSplitDraft[]>(() => {
    if (tx.splits.length >= 2) {
      return tx.splits.map((s, idx) => ({
        key: `existing-${s.id}-${idx}`,
        categoryId: String(s.category_id),
        amountText: centsToDollarInput(Math.abs(s.amount_cents)),
        notes: s.notes ?? "",
      }));
    }
    const half = Math.floor(targetAbsCents / 2);
    const other = targetAbsCents - half;
    const firstCat = tx.category_id ? String(tx.category_id) : (categories[0] ? String(categories[0].id) : "");
    const secondCat = categories.find((c) => String(c.id) !== firstCat)?.id;
    return [
      {
        key: "row-1",
        categoryId: firstCat,
        amountText: centsToDollarInput(half),
        notes: "",
      },
      {
        key: "row-2",
        categoryId: secondCat ? String(secondCat) : firstCat,
        amountText: centsToDollarInput(other),
        notes: "",
      },
    ];
  });

  const [receiptMap, setReceiptMap] = useState<Record<number, string>>(() => {
    const initial: Record<number, string> = {};
    for (const item of itemLines) {
      initial[item.id] = "";
    }
    return initial;
  });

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

  function invalidateAll() {
    void queryClient.invalidateQueries({ queryKey: ["transactions"] });
    void queryClient.invalidateQueries({ queryKey: ["budget"] });
    void queryClient.invalidateQueries({ queryKey: ["annual-plan"] });
  }

  const saveSplitsMutation = useMutation({
    mutationFn: () => {
      const sign = isNegative ? -1 : 1;
      const splits = rows.map((r) => {
        const parsed = parseDollarsToCents(r.amountText);
        if (parsed === null || parsed <= 0) {
          throw new Error("Every split row requires a positive dollar amount.");
        }
        const catId = Number(r.categoryId);
        if (!catId) {
          throw new Error("Every split row requires a category.");
        }
        return {
          category_id: catId,
          amount_cents: sign * parsed,
          notes: r.notes.trim() || null,
        };
      });
      return api.putTransactionSplits(tx.id, { splits });
    },
    onSuccess: () => {
      invalidateAll();
      onClose();
    },
    onError: (err: unknown) => {
      setErrorMsg(err instanceof ApiError || err instanceof Error ? err.message : "Failed to save splits.");
    },
  });

  const receiptSplitMutation = useMutation({
    mutationFn: () => {
      const mapped: Record<number, number> = {};
      for (const [itemIdStr, catIdStr] of Object.entries(receiptMap)) {
        if (catIdStr) {
          mapped[Number(itemIdStr)] = Number(catIdStr);
        }
      }
      if (Object.keys(mapped).length < 2) {
        throw new Error("Assign categories to at least 2 receipt items (overhead like tax, tip & fees is distributed proportionally).");
      }
      const uniqueCats = new Set(Object.values(mapped));
      if (uniqueCats.size < 2) {
        throw new Error("Choose at least 2 different categories to split this receipt.");
      }
      return api.splitTransactionFromReceipt(tx.id, { item_category_map: mapped });
    },
    onSuccess: () => {
      invalidateAll();
      onClose();
    },
    onError: (err: unknown) => {
      setErrorMsg(err instanceof ApiError || err instanceof Error ? err.message : "Failed to auto-split receipt.");
    },
  });

  const clearSplitsMutation = useMutation({
    mutationFn: () => api.deleteTransactionSplits(tx.id),
    onSuccess: () => {
      invalidateAll();
      onClose();
    },
    onError: (err: unknown) => {
      setErrorMsg(err instanceof ApiError ? err.message : "Failed to clear splits.");
    },
  });

  const allocatedAbsCents = rows.reduce((acc, r) => {
    const c = parseDollarsToCents(r.amountText);
    return acc + (c !== null && c > 0 ? c : 0);
  }, 0);
  const remainingCents = targetAbsCents - allocatedAbsCents;

  function handleSubmitManual(e: FormEvent) {
    e.preventDefault();
    setErrorMsg(null);
    if (remainingCents !== 0) {
      setErrorMsg(`Splits must add up to ${formatCents(targetAbsCents, tx.currency)} (remaining: ${formatCents(remainingCents, tx.currency)}).`);
      return;
    }
    saveSplitsMutation.mutate();
  }

  function handleSubmitReceipt(e: FormEvent) {
    e.preventDefault();
    setErrorMsg(null);
    receiptSplitMutation.mutate();
  }

  return (
    <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-[2px] flex items-center justify-center p-4">
      <div className="max-w-xl w-full rounded-2xl border border-white/[0.08] bg-[#12161F] p-6 space-y-4 max-h-[90vh] overflow-y-auto shadow-2xl">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold tracking-tight text-slate-100 flex items-center gap-2">
              <Scissors className="w-4 h-4 text-emerald-400" />
              Split Transaction
            </h2>
            <p className="text-xs text-slate-400 mt-0.5">
              {tx.merchant_raw} · Total{" "}
              <span className="text-slate-200 font-semibold tabular-nums">
                {formatCents(tx.amount_cents, tx.currency, true)}
              </span>
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-full p-1.5 text-slate-400 hover:bg-white/[0.06] hover:text-slate-200 transition-colors"
            aria-label="Close split editor"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {hasReceiptItems && (
          <div className="inline-flex rounded-full border border-white/[0.08] bg-[#0B0E14] p-1 text-xs">
            <button
              type="button"
              onClick={() => {
                setMode("receipt");
                setErrorMsg(null);
              }}
              className={`inline-flex items-center gap-1.5 rounded-full px-3.5 py-1.5 font-medium transition-colors ${
                mode === "receipt"
                  ? "bg-white/[0.09] text-slate-100"
                  : "text-slate-400 hover:text-slate-200"
              }`}
            >
              <Receipt className="w-3.5 h-3.5" />
              Auto-Split from Receipt Items
            </button>
            <button
              type="button"
              onClick={() => {
                setMode("manual");
                setErrorMsg(null);
              }}
              className={`inline-flex items-center gap-1.5 rounded-full px-3.5 py-1.5 font-medium transition-colors ${
                mode === "manual"
                  ? "bg-white/[0.09] text-slate-100"
                  : "text-slate-400 hover:text-slate-200"
              }`}
            >
              <Scissors className="w-3.5 h-3.5" />
              Manual Amounts
            </button>
          </div>
        )}

        {errorMsg && (
          <div className="rounded-xl border border-rose-500/25 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-300">
            {errorMsg}
          </div>
        )}

        {mode === "receipt" && hasReceiptItems ? (
          <form onSubmit={handleSubmitReceipt} className="space-y-4">
            <p className="text-xs text-slate-400">
              Tag each receipt item below. Any unassigned overhead (tax, tip, discounts, delivery or
              service fees) is distributed proportionally to the exact penny using largest-remainder
              rounding.
            </p>
            <div className="rounded-xl border border-white/[0.06] bg-[#0B0E14] divide-y divide-white/[0.05]">
              {itemLines.map((item) => (
                <div
                  key={item.id}
                  className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 px-3.5 py-2.5"
                >
                  <div className="min-w-0">
                    <div className="text-xs font-medium text-slate-200 truncate">{item.name}</div>
                    <div className="text-[11px] text-slate-400 tabular-nums">
                      {formatCents(item.total_cents, tx.currency)}
                    </div>
                  </div>
                  <select
                    value={receiptMap[item.id] ?? ""}
                    onChange={(e) =>
                      setReceiptMap((prev) => ({ ...prev, [item.id]: e.target.value }))
                    }
                    className="sm:w-52 rounded-xl border border-white/[0.08] bg-[#12161F] px-3 py-1.5 text-xs text-slate-100 focus:border-white/[0.18] focus:outline-none"
                  >
                    <option value="">Overhead / Distribute proportionally</option>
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
                </div>
              ))}
            </div>

            <div className="flex items-center justify-between pt-3.5 border-t border-white/[0.06]">
              {tx.splits.length > 0 ? (
                <button
                  type="button"
                  disabled={clearSplitsMutation.isPending}
                  onClick={() => clearSplitsMutation.mutate()}
                  className="rounded-full border border-rose-500/25 bg-rose-500/10 px-3.5 py-1.5 text-xs font-medium text-rose-300 hover:bg-rose-500/20 disabled:opacity-50"
                >
                  Clear Existing Splits
                </button>
              ) : (
                <span />
              )}
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={onClose}
                  className="rounded-full border border-white/[0.08] px-3.5 py-1.5 text-xs text-slate-300 hover:bg-white/[0.04]"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={receiptSplitMutation.isPending}
                  className="rounded-full bg-emerald-500 px-4 py-1.5 text-xs font-semibold text-[#0B0E14] hover:bg-emerald-400 disabled:opacity-50"
                >
                  {receiptSplitMutation.isPending ? "Calculating..." : "Apply Proportional Split"}
                </button>
              </div>
            </div>
          </form>
        ) : (
          <form onSubmit={handleSubmitManual} className="space-y-4">
            <div className="flex items-center justify-between rounded-xl border border-white/[0.06] bg-[#0B0E14] px-3.5 py-2.5 text-xs">
              <span className="text-slate-400">Remaining to allocate</span>
              <span
                className={`font-semibold tabular-nums ${
                  remainingCents === 0
                    ? "text-emerald-400"
                    : remainingCents > 0
                      ? "text-amber-400"
                      : "text-rose-400"
                }`}
              >
                {formatCents(remainingCents, tx.currency)}
              </span>
            </div>

            <div className="space-y-2">
              {rows.map((row, idx) => (
                <div key={row.key} className="grid grid-cols-12 gap-2 items-center">
                  <div className="col-span-5">
                    <select
                      required
                      value={row.categoryId}
                      onChange={(e) =>
                        setRows((prev) =>
                          prev.map((item) =>
                            item.key === row.key ? { ...item, categoryId: e.target.value } : item,
                          ),
                        )
                      }
                      className="w-full rounded-xl border border-white/[0.08] bg-[#0B0E14] px-3 py-1.5 text-xs text-slate-100 focus:border-white/[0.18] focus:outline-none"
                    >
                      <option value="">Select category...</option>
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
                  </div>
                  <div className="col-span-3">
                    <input
                      type="text"
                      inputMode="decimal"
                      required
                      value={row.amountText}
                      onChange={(e) =>
                        setRows((prev) =>
                          prev.map((item) =>
                            item.key === row.key ? { ...item, amountText: e.target.value } : item,
                          ),
                        )
                      }
                      placeholder="0.00"
                      className="w-full rounded-xl border border-white/[0.08] bg-[#0B0E14] px-3 py-1.5 text-right text-xs text-slate-100 tabular-nums focus:border-white/[0.18] focus:outline-none"
                    />
                  </div>
                  <div className="col-span-3">
                    <input
                      type="text"
                      value={row.notes}
                      onChange={(e) =>
                        setRows((prev) =>
                          prev.map((item) =>
                            item.key === row.key ? { ...item, notes: e.target.value } : item,
                          ),
                        )
                      }
                      placeholder="Note (opt)"
                      className="w-full rounded-xl border border-white/[0.08] bg-[#0B0E14] px-2.5 py-1.5 text-xs text-slate-200 focus:border-white/[0.18] focus:outline-none"
                    />
                  </div>
                  <div className="col-span-1 flex justify-end">
                    <button
                      type="button"
                      disabled={rows.length <= 2}
                      onClick={() =>
                        setRows((prev) => prev.filter((item) => item.key !== row.key))
                      }
                      aria-label={`Remove split row ${idx + 1}`}
                      className="p-1 text-slate-500 hover:text-rose-400 disabled:opacity-30"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              ))}
            </div>

            <button
              type="button"
              onClick={() =>
                setRows((prev) => [
                  ...prev,
                  {
                    key: `row-${Date.now()}-${prev.length}`,
                    categoryId: categories[0] ? String(categories[0].id) : "",
                    amountText: remainingCents > 0 ? centsToDollarInput(remainingCents) : "0.00",
                    notes: "",
                  },
                ])
              }
              className="inline-flex items-center gap-1.5 text-xs text-emerald-400 hover:text-emerald-300"
            >
              <Plus className="w-3.5 h-3.5" />
              Add Split Line
            </button>

            <div className="flex items-center justify-between pt-3.5 border-t border-white/[0.06]">
              {tx.splits.length > 0 ? (
                <button
                  type="button"
                  disabled={clearSplitsMutation.isPending}
                  onClick={() => clearSplitsMutation.mutate()}
                  className="rounded-full border border-rose-500/25 bg-rose-500/10 px-3.5 py-1.5 text-xs font-medium text-rose-300 hover:bg-rose-500/20 disabled:opacity-50"
                >
                  Clear Splits
                </button>
              ) : (
                <span />
              )}
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={onClose}
                  className="rounded-full border border-white/[0.08] px-3.5 py-1.5 text-xs text-slate-300 hover:bg-white/[0.04]"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={saveSplitsMutation.isPending || remainingCents !== 0}
                  className="rounded-full bg-emerald-500 px-4 py-1.5 text-xs font-semibold text-[#0B0E14] hover:bg-emerald-400 disabled:opacity-40"
                >
                  {saveSplitsMutation.isPending ? "Saving..." : "Save Splits"}
                </button>
              </div>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
