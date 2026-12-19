import { useMemo } from "react";
import { Plus, Receipt, Scissors, Trash2 } from "lucide-react";
import type { CategoryGroupResponse, CategoryResponse } from "../api/types";
import { centsToDollarInput, formatCents, parseDollarsToCents } from "./format";

export interface DraftSplitRow {
  key: string;
  categoryId: string;
  amountText: string;
  notes: string;
}

export interface ReceiptSplitOption {
  key: number; // DB line_item.id on Reconcile, or index into non-empty lineItems on Capture
  name: string;
  totalCents: number;
}

export interface CategoryOrSplitDraft {
  mode: "single" | "manual_split" | "receipt_split";
  categoryId: string;
  manualRows: DraftSplitRow[];
  receiptItemCategoryMap: Record<number, string>;
}

export function createInitialCategoryOrSplitDraft(
  targetAbsCents: number,
  categories: CategoryResponse[],
  initialCategoryId?: number | null,
): CategoryOrSplitDraft {
  const active = categories.filter((c) => !c.archived);
  const half = Math.floor(targetAbsCents / 2);
  const other = targetAbsCents - half;
  const firstCat = initialCategoryId
    ? String(initialCategoryId)
    : active[0]
      ? String(active[0].id)
      : "";
  const secondCat = active.find((c) => String(c.id) !== firstCat)?.id;

  return {
    mode: "single",
    categoryId: initialCategoryId ? String(initialCategoryId) : "",
    manualRows: [
      {
        key: "split-1",
        categoryId: firstCat,
        amountText: centsToDollarInput(half),
        notes: "",
      },
      {
        key: "split-2",
        categoryId: secondCat ? String(secondCat) : firstCat,
        amountText: centsToDollarInput(other),
        notes: "",
      },
    ],
    receiptItemCategoryMap: {},
  };
}

export function validateCategoryOrSplitDraft(
  draft: CategoryOrSplitDraft,
  targetAbsCents: number,
  currency: string,
): { valid: boolean; remainingCents: number; error: string | null } {
  if (draft.mode === "single") {
    return { valid: true, remainingCents: 0, error: null };
  }

  if (draft.mode === "manual_split") {
    if (draft.manualRows.length < 2) {
      return {
        valid: false,
        remainingCents: targetAbsCents,
        error: "A split requires at least 2 rows.",
      };
    }
    let allocated = 0;
    for (const row of draft.manualRows) {
      if (!row.categoryId) {
        return {
          valid: false,
          remainingCents: targetAbsCents - allocated,
          error: "Select a category for every split row.",
        };
      }
      const c = parseDollarsToCents(row.amountText);
      if (c === null || c <= 0) {
        return {
          valid: false,
          remainingCents: targetAbsCents - allocated,
          error: "Every split row needs a positive dollar amount.",
        };
      }
      allocated += c;
    }
    const remaining = targetAbsCents - allocated;
    if (remaining !== 0) {
      return {
        valid: false,
        remainingCents: remaining,
        error: `Splits must total ${formatCents(targetAbsCents, currency)} (${formatCents(remaining, currency, true)} remaining).`,
      };
    }
    return { valid: true, remainingCents: 0, error: null };
  }

  // receipt_split
  const assignedCats = Object.values(draft.receiptItemCategoryMap).filter(Boolean);
  if (assignedCats.length < 2) {
    return {
      valid: false,
      remainingCents: 0,
      error: "Assign categories to at least 2 receipt items.",
    };
  }
  if (new Set(assignedCats).size < 2) {
    return {
      valid: false,
      remainingCents: 0,
      error: "Choose at least 2 different categories to split this receipt.",
    };
  }
  return { valid: true, remainingCents: 0, error: null };
}

interface InlineCategoryOrSplitProps {
  draft: CategoryOrSplitDraft;
  onChange: (next: CategoryOrSplitDraft) => void;
  targetAbsCents: number;
  currency: string;
  categories: CategoryResponse[];
  groups: CategoryGroupResponse[];
  receiptItems?: ReceiptSplitOption[];
  label?: string;
}

export function InlineCategoryOrSplit({
  draft,
  onChange,
  targetAbsCents,
  currency,
  categories,
  groups,
  receiptItems = [],
  label = "Category",
}: InlineCategoryOrSplitProps) {
  const activeCategories = useMemo(
    () => categories.filter((cat) => !cat.archived),
    [categories],
  );

  const groupedCategories = useMemo(() => {
    const groupNameById = new Map<number, string>();
    for (const g of groups) {
      groupNameById.set(g.id, g.name);
    }
    const byGroup = new Map<string, CategoryResponse[]>();
    for (const c of activeCategories) {
      const gName = groupNameById.get(c.group_id) ?? "Categories";
      const list = byGroup.get(gName) ?? [];
      list.push(c);
      byGroup.set(gName, list);
    }
    return Array.from(byGroup.entries());
  }, [activeCategories, groups]);

  const hasReceiptSplit = receiptItems.length >= 2;

  const allocatedAbsCents = draft.manualRows.reduce((acc, r) => {
    const c = parseDollarsToCents(r.amountText);
    return acc + (c !== null && c > 0 ? c : 0);
  }, 0);
  const remainingCents = targetAbsCents - allocatedAbsCents;

  function openSplitMode() {
    const half = Math.floor(targetAbsCents / 2);
    const other = targetAbsCents - half;
    const firstCat = draft.categoryId || (activeCategories[0] ? String(activeCategories[0].id) : "");
    const secondCat = activeCategories.find((c) => String(c.id) !== firstCat)?.id;
    const existingSum = draft.manualRows.reduce((acc, r) => {
      const c = parseDollarsToCents(r.amountText);
      return acc + (c !== null && c > 0 ? c : 0);
    }, 0);

    const rows =
      draft.manualRows.length >= 2 && existingSum === targetAbsCents
        ? draft.manualRows
        : [
            {
              key: "split-1",
              categoryId: firstCat,
              amountText: centsToDollarInput(half),
              notes: "",
            },
            {
              key: "split-2",
              categoryId: secondCat ? String(secondCat) : firstCat,
              amountText: centsToDollarInput(other),
              notes: "",
            },
          ];

    onChange({
      ...draft,
      mode: "manual_split",
      manualRows: rows,
    });
  }

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <label className="text-xs text-slate-400">{label}</label>
        {draft.mode === "single" ? (
          <button
            type="button"
            onClick={openSplitMode}
            className="inline-flex items-center gap-1 text-xs font-medium text-emerald-400 hover:text-emerald-300"
          >
            <Scissors className="w-3.5 h-3.5" />
            Split
          </button>
        ) : (
          <button
            type="button"
            onClick={() => onChange({ ...draft, mode: "single" })}
            className="text-xs text-slate-400 hover:text-slate-200"
          >
            Use Single Category
          </button>
        )}
      </div>

      {draft.mode === "single" ? (
        <select
          value={draft.categoryId}
          onChange={(e) => onChange({ ...draft, categoryId: e.target.value })}
          className="w-full rounded-xl border border-white/[0.08] bg-[#0B0E14] px-3 py-2 text-sm text-slate-100 focus:border-white/[0.18] focus:outline-none"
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
      ) : (
        <div className="rounded-xl border border-white/[0.06] bg-[#0B0E14] p-3.5 space-y-3">
          {hasReceiptSplit && (
            <div className="inline-flex rounded-full border border-white/[0.08] bg-[#12161F] p-0.5 text-[11px]">
              <button
                type="button"
                onClick={() => onChange({ ...draft, mode: "manual_split" })}
                className={`inline-flex items-center gap-1 rounded-full px-3 py-1 font-medium transition-colors ${
                  draft.mode === "manual_split"
                    ? "bg-white/[0.09] text-slate-100"
                    : "text-slate-400 hover:text-slate-200"
                }`}
              >
                <Scissors className="w-3 h-3" />
                Manual Amounts
              </button>
              <button
                type="button"
                onClick={() => onChange({ ...draft, mode: "receipt_split" })}
                className={`inline-flex items-center gap-1 rounded-full px-3 py-1 font-medium transition-colors ${
                  draft.mode === "receipt_split"
                    ? "bg-white/[0.09] text-slate-100"
                    : "text-slate-400 hover:text-slate-200"
                }`}
              >
                <Receipt className="w-3 h-3" />
                By Receipt Items
              </button>
            </div>
          )}

          {draft.mode === "manual_split" ? (
            <>
              <div className="flex items-center justify-between text-xs">
                <span className="text-slate-400">
                  Split total:{" "}
                  <strong className="text-slate-200 tabular-nums">
                    {formatCents(targetAbsCents, currency)}
                  </strong>
                </span>
                <span
                  className={`font-semibold tabular-nums ${
                    remainingCents === 0
                      ? "text-emerald-400"
                      : remainingCents > 0
                        ? "text-amber-400"
                        : "text-rose-400"
                  }`}
                >
                  {remainingCents === 0
                    ? "Balanced"
                    : `${formatCents(remainingCents, currency, true)} left`}
                </span>
              </div>

              <div className="space-y-2">
                {draft.manualRows.map((row, idx) => (
                  <div key={row.key} className="grid grid-cols-12 gap-2 items-center">
                    <div className="col-span-5">
                      <select
                        value={row.categoryId}
                        onChange={(e) =>
                          onChange({
                            ...draft,
                            manualRows: draft.manualRows.map((item) =>
                              item.key === row.key
                                ? { ...item, categoryId: e.target.value }
                                : item,
                            ),
                          })
                        }
                        className="w-full rounded-xl border border-white/[0.08] bg-[#12161F] px-2.5 py-1.5 text-xs text-slate-100 focus:border-white/[0.18] focus:outline-none"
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
                        value={row.amountText}
                        onChange={(e) =>
                          onChange({
                            ...draft,
                            manualRows: draft.manualRows.map((item) =>
                              item.key === row.key
                                ? { ...item, amountText: e.target.value }
                                : item,
                            ),
                          })
                        }
                        placeholder="0.00"
                        className="w-full rounded-xl border border-white/[0.08] bg-[#12161F] px-2.5 py-1.5 text-right text-xs text-slate-100 tabular-nums focus:border-white/[0.18] focus:outline-none"
                      />
                    </div>
                    <div className="col-span-3">
                      <input
                        type="text"
                        value={row.notes}
                        onChange={(e) =>
                          onChange({
                            ...draft,
                            manualRows: draft.manualRows.map((item) =>
                              item.key === row.key ? { ...item, notes: e.target.value } : item,
                            ),
                          })
                        }
                        placeholder="Note (opt)"
                        className="w-full rounded-xl border border-white/[0.08] bg-[#12161F] px-2.5 py-1.5 text-xs text-slate-200 focus:border-white/[0.18] focus:outline-none"
                      />
                    </div>
                    <div className="col-span-1 flex justify-end">
                      <button
                        type="button"
                        disabled={draft.manualRows.length <= 2}
                        onClick={() =>
                          onChange({
                            ...draft,
                            manualRows: draft.manualRows.filter((item) => item.key !== row.key),
                          })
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
                  onChange({
                    ...draft,
                    manualRows: [
                      ...draft.manualRows,
                      {
                        key: `split-${Date.now()}-${draft.manualRows.length}`,
                        categoryId: activeCategories[0] ? String(activeCategories[0].id) : "",
                        amountText: remainingCents > 0 ? centsToDollarInput(remainingCents) : "0.00",
                        notes: "",
                      },
                    ],
                  })
                }
                className="inline-flex items-center gap-1 text-xs text-emerald-400 hover:text-emerald-300"
              >
                <Plus className="w-3.5 h-3.5" />
                Add Split Line
              </button>
            </>
          ) : (
            <div className="space-y-2">
              <p className="text-[11px] text-slate-400">
                Tag at least 2 receipt items with different categories. Tax, tip, discounts, and
                unassigned fees distribute proportionally to the penny.
              </p>
              <div className="rounded-xl border border-white/[0.06] bg-[#12161F] divide-y divide-white/[0.05]">
                {receiptItems.map((item) => (
                  <div
                    key={item.key}
                    className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 px-2.5 py-2"
                  >
                    <div className="min-w-0">
                      <div className="text-xs font-medium text-slate-200 truncate">{item.name}</div>
                      <div className="text-[11px] text-slate-400 tabular-nums">
                        {formatCents(item.totalCents, currency)}
                      </div>
                    </div>
                    <select
                      value={draft.receiptItemCategoryMap[item.key] ?? ""}
                      onChange={(e) =>
                        onChange({
                          ...draft,
                          receiptItemCategoryMap: {
                            ...draft.receiptItemCategoryMap,
                            [item.key]: e.target.value,
                          },
                        })
                      }
                      className="sm:w-48 rounded-xl border border-white/[0.08] bg-[#0B0E14] px-2.5 py-1.5 text-xs text-slate-100 focus:border-white/[0.18] focus:outline-none"
                    >
                      <option value="">Overhead / Distribute</option>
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
            </div>
          )}
        </div>
      )}
    </div>
  );
}
