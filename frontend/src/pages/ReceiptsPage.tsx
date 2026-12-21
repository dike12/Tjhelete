import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import {
  ArrowUpDown,
  Camera,
  Download,
  ExternalLink,
  FileText,
  Image as ImageIcon,
  Receipt,
  Search,
  X,
} from "lucide-react";
import { api } from "../api/client";
import type { LineItemType, ReceiptListItem, ReconStatus } from "../api/types";
import { StatusDot } from "../components/Badges";
import { getCategoryDotColor } from "../components/categoryColors";
import { formatCents, formatIsoDate } from "../components/format";
import { NumberTicker } from "../components/NumberTicker";
import { useToast } from "../components/ToastContext";

const LINE_ITEM_TYPE_STYLES: Record<LineItemType, { label: string; cls: string }> = {
  item: {
    label: "Item",
    cls: "bg-[#1A2130] text-slate-300 border-[#2A3446]",
  },
  adjustment: {
    label: "Adjustment",
    cls: "bg-amber-500/15 text-amber-300 border-amber-500/30",
  },
  discount: {
    label: "Discount",
    cls: "bg-emerald-500/15 text-emerald-300 border-emerald-500/30",
  },
  tax: {
    label: "Tax",
    cls: "bg-sky-500/15 text-sky-300 border-sky-500/30",
  },
  tip: {
    label: "Tip",
    cls: "bg-indigo-500/15 text-indigo-300 border-indigo-500/30",
  },
};

type ReceiptSort = "date_desc" | "date_asc" | "amount_desc" | "amount_asc" | "merchant_asc";

export function ReceiptsPage() {
  const { pushToast } = useToast();
  const [search, setSearch] = useState("");
  const [accountFilter, setAccountFilter] = useState<string>("");
  const [cycleFilter, setCycleFilter] = useState<string>("");
  const [statusFilter, setStatusFilter] = useState<ReconStatus | "">("");
  const [sortBy, setSortBy] = useState<ReceiptSort>("date_desc");
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [mobileSheetOpen, setMobileSheetOpen] = useState(false);

  const accountsQuery = useQuery({
    queryKey: ["accounts"],
    queryFn: () => api.listAccounts(),
  });

  const receiptsQuery = useQuery({
    queryKey: ["receipts"],
    queryFn: () => api.listReceipts(),
  });

  const allReceipts = receiptsQuery.data ?? [];

  const availableCycles = useMemo(() => {
    const set = new Set<string>();
    for (const r of allReceipts) {
      set.add(r.cycle_key);
    }
    return Array.from(set).sort((a, b) => b.localeCompare(a));
  }, [allReceipts]);

  const filteredReceipts = useMemo(() => {
    const q = search.trim().toLowerCase();
    const list = allReceipts.filter((r) => {
      if (accountFilter && String(r.account_id ?? "") !== accountFilter) return false;
      if (cycleFilter && r.cycle_key !== cycleFilter) return false;
      if (statusFilter && r.reconciliation_status !== statusFilter) return false;
      if (q) {
        const haystack = [
          r.merchant_name,
          r.filename,
          r.category ?? "",
          r.account_name ?? "",
          r.notes ?? "",
          r.cycle_key,
          ...r.line_items.map((li) => li.name),
        ]
          .join(" ")
          .toLowerCase();
        if (!haystack.includes(q)) return false;
      }
      return true;
    });
    return [...list].sort((a, b) => {
      if (sortBy === "date_asc") return a.receipt_date.localeCompare(b.receipt_date);
      if (sortBy === "amount_desc") return b.total_cents - a.total_cents;
      if (sortBy === "amount_asc") return a.total_cents - b.total_cents;
      if (sortBy === "merchant_asc") {
        return a.merchant_name.localeCompare(b.merchant_name, undefined, { sensitivity: "base" });
      }
      return b.receipt_date.localeCompare(a.receipt_date);
    });
  }, [allReceipts, search, accountFilter, cycleFilter, statusFilter, sortBy]);

  useEffect(() => {
    const first = filteredReceipts[0];
    if (!first) {
      setSelectedId(null);
      return;
    }
    if (selectedId === null || !filteredReceipts.some((r) => r.id === selectedId)) {
      setSelectedId(first.id);
    }
  }, [filteredReceipts, selectedId]);

  const selected: ReceiptListItem | null = useMemo(
    () => filteredReceipts.find((r) => r.id === selectedId) ?? null,
    [filteredReceipts, selectedId],
  );

  const stats = useMemo(() => {
    let totalCents = 0;
    let pdfCount = 0;
    let imageCount = 0;
    let reconciledCount = 0;
    for (const r of filteredReceipts) {
      totalCents += r.total_cents;
      if (r.is_pdf) pdfCount += 1;
      else imageCount += 1;
      if (r.reconciliation_status === "reconciled") reconciledCount += 1;
    }
    return { totalCents, pdfCount, imageCount, reconciledCount };
  }, [filteredReceipts]);

  return (
    <div className="space-y-5">
      {/* Page Header */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2.5 sm:gap-3">
        <div className="flex items-baseline justify-between gap-3 sm:block">
          <h1 className="text-lg sm:text-xl font-semibold tracking-tight text-slate-100">
            Saved Receipts
          </h1>
          <p className="md:hidden text-xs text-slate-400 tabular-nums">
            {filteredReceipts.length} shown · <NumberTicker valueCents={stats.totalCents} />
          </p>
          <p className="hidden md:block text-xs text-slate-400 mt-0.5">
            Browse, search, preview, and download archived receipt PDFs and photos
          </p>
        </div>

        <Link
          to="/capture"
          className="hidden md:inline-flex items-center gap-1.5 self-start rounded-full bg-emerald-500 px-4 py-1.5 text-xs font-semibold text-[#0B0E14] hover:bg-emerald-400 transition-colors"
        >
          <Camera className="w-3.5 h-3.5" />
          Capture Receipt
        </Link>
      </div>

      {/* Desktop Summary Strip */}
      <div className="hidden md:grid grid-cols-1 sm:grid-cols-3 gap-4">
        <div className="rounded-2xl border border-white/[0.06] bg-[#12161F] p-5">
          <div className="text-xs text-slate-400">Saved Files</div>
          <div className="mt-1.5 text-2xl font-semibold text-slate-100 tabular-nums">
            {filteredReceipts.length}
          </div>
          <div className="mt-0.5 text-xs text-slate-500 tabular-nums">
            {stats.pdfCount} PDF{stats.pdfCount === 1 ? "" : "s"} · {stats.imageCount} image
            {stats.imageCount === 1 ? "" : "s"}
          </div>
        </div>

        <div className="rounded-2xl border border-white/[0.06] bg-[#12161F] p-5">
          <div className="text-xs text-slate-400">Receipt Total</div>
          <div className="mt-1.5 text-2xl font-semibold text-slate-100 tabular-nums">
            <NumberTicker valueCents={stats.totalCents} />
          </div>
          <div className="mt-0.5 text-xs text-slate-500">Sum of matching archived receipts</div>
        </div>

        <div className="rounded-2xl border border-white/[0.06] bg-[#12161F] p-5">
          <div className="text-xs text-slate-400">Reconciled to Bank</div>
          <div className="mt-1.5 text-2xl font-semibold text-emerald-400 tabular-nums">
            {stats.reconciledCount} / {filteredReceipts.length}
          </div>
          <div className="mt-0.5 text-xs text-slate-500">
            Matched to cleared statement transactions
          </div>
        </div>
      </div>

      {/* Filter Bar */}
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative flex-1 min-w-[200px]">
          <Search className="w-3.5 h-3.5 text-slate-500 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search merchant, filename, category, line items..."
            className="w-full rounded-xl border border-white/[0.07] bg-[#12161F] pl-9 pr-3 py-2 text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-emerald-500/40"
          />
        </div>

        <select
          value={accountFilter}
          onChange={(e) => setAccountFilter(e.target.value)}
          aria-label="Filter by account"
          className="hidden sm:inline-block shrink-0 whitespace-nowrap rounded-xl border border-white/[0.07] bg-[#12161F] px-3 py-2 text-xs text-slate-200"
        >
          <option value="">All Accounts</option>
          {(accountsQuery.data ?? []).map((acc) => (
            <option key={acc.id} value={String(acc.id)}>
              {acc.name}
            </option>
          ))}
        </select>

        <select
          value={cycleFilter}
          onChange={(e) => setCycleFilter(e.target.value)}
          aria-label="Filter by cycle"
          className="hidden sm:inline-block shrink-0 whitespace-nowrap rounded-xl border border-white/[0.07] bg-[#12161F] px-3 py-2 text-xs text-slate-200 tabular-nums"
        >
          <option value="">All Cycles</option>
          {availableCycles.map((c) => (
            <option key={c} value={c}>
              {c}
            </option>
          ))}
        </select>

        <select
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value as ReconStatus | "")}
          aria-label="Filter by status"
          className="hidden sm:inline-block shrink-0 whitespace-nowrap rounded-xl border border-white/[0.07] bg-[#12161F] px-3 py-2 text-xs text-slate-200"
        >
          <option value="">All Statuses</option>
          <option value="reconciled">Reconciled</option>
          <option value="unmatched_local">Unmatched</option>
          <option value="voided">Voided</option>
        </select>

        <div className="relative inline-flex items-center shrink-0 w-full sm:w-auto">
          <ArrowUpDown className="w-3.5 h-3.5 text-slate-500 absolute left-3 pointer-events-none" />
          <select
            value={sortBy}
            onChange={(e) => setSortBy(e.target.value as ReceiptSort)}
            aria-label="Sort receipts"
            className="w-full sm:w-auto whitespace-nowrap rounded-xl border border-white/[0.07] bg-[#12161F] pl-8 pr-3 py-2 text-xs text-slate-200"
          >
            <option value="date_desc">Newest first</option>
            <option value="date_asc">Oldest first</option>
            <option value="amount_desc">Highest total</option>
            <option value="amount_asc">Lowest total</option>
            <option value="merchant_asc">Merchant A–Z</option>
          </select>
        </div>
      </div>

      {/* Loading / Error / Empty States */}
      {receiptsQuery.isLoading ? (
        <div className="rounded-xl border border-[#1F2633] bg-[#12161F] p-10 text-center text-sm text-slate-400">
          Loading saved receipts...
        </div>
      ) : receiptsQuery.isError ? (
        <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-4 text-sm text-rose-300">
          Failed to load saved receipts.
        </div>
      ) : allReceipts.length === 0 ? (
        <div className="rounded-xl border border-dashed border-[#2A3446] bg-[#12161F] p-12 text-center space-y-3">
          <Receipt className="w-9 h-9 text-slate-500 mx-auto" />
          <div className="text-sm font-medium text-slate-200">No saved receipts yet</div>
          <p className="text-xs text-slate-400 max-w-md mx-auto">
            Upload a receipt photo or Uber Eats PDF on the Capture page. Once confirmed, it will be
            renamed automatically and archived here.
          </p>
          <Link
            to="/capture"
            className="inline-flex items-center gap-2 rounded-lg bg-emerald-500 px-4 py-2 text-sm font-semibold text-[#0B0E14] hover:bg-emerald-400"
          >
            <Camera className="w-4 h-4" />
            Upload First Receipt
          </Link>
        </div>
      ) : filteredReceipts.length === 0 ? (
        <div className="rounded-xl border border-[#1F2633] bg-[#12161F] p-10 text-center text-sm text-slate-400">
          No receipts match your current filters.
        </div>
      ) : (
        /* Master-Detail Archive View */
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
          {/* Left: Receipt List */}
          <div className="lg:col-span-5 rounded-2xl border border-white/[0.06] bg-[#12161F] divide-y divide-white/[0.05] overflow-hidden max-h-[760px] overflow-y-auto">
            {filteredReceipts.map((r) => {
              const isSelected = selected?.id === r.id;
              return (
                <button
                  key={r.id}
                  type="button"
                  onClick={() => {
                    setSelectedId(r.id);
                    setMobileSheetOpen(true);
                  }}
                  className={`w-full text-left px-4 py-3.5 transition-colors flex items-start justify-between gap-3 ${
                    isSelected
                      ? "bg-white/[0.06] border-l-2 border-l-emerald-400"
                      : "hover:bg-white/[0.025] border-l-2 border-l-transparent"
                  }`}
                >
                  <div className="flex items-start gap-3 min-w-0">
                    <div className="mt-0.5 h-8 w-8 rounded-xl bg-white/[0.04] border border-white/[0.06] flex items-center justify-center shrink-0 text-slate-400">
                      {r.is_pdf ? (
                        <FileText className="w-4 h-4" />
                      ) : (
                        <ImageIcon className="w-4 h-4" />
                      )}
                    </div>
                    <div className="min-w-0 space-y-1">
                      <div className="text-sm font-medium text-slate-100 truncate">
                        {r.merchant_name}
                      </div>
                      <div
                        className="text-[11px] font-mono text-slate-500 truncate"
                        title={r.filename}
                      >
                        {r.filename}
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-slate-400">
                        <span className="tabular-nums">{formatIsoDate(r.receipt_date)}</span>
                        <span>·</span>
                        <span>{r.account_name ?? "Unassigned"}</span>
                        {r.category && (
                          <>
                            <span>·</span>
                            <span className="inline-flex items-center gap-1 text-slate-300">
                              <span
                                className="h-1.5 w-1.5 rounded-full shrink-0"
                                style={{ backgroundColor: getCategoryDotColor(r.category) }}
                              />
                              {r.category}
                            </span>
                          </>
                        )}
                      </div>
                    </div>
                  </div>

                  <div className="text-right shrink-0 space-y-1.5">
                    <div className="text-sm font-medium text-slate-100 tabular-nums">
                      {formatCents(r.total_cents, r.currency)}
                    </div>
                    <div className="flex justify-end">
                      <StatusDot status={r.reconciliation_status} />
                    </div>
                  </div>
                </button>
              );
            })}
          </div>

          {/* Right: Live Preview & Breakdown (Desktop split-pane) */}
          {selected && (
            <div
              key={selected.id}
              className="animate-panel-fade hidden lg:block lg:col-span-7 rounded-2xl border border-white/[0.06] bg-[#12161F] p-5 space-y-4"
            >
              {/* Top Inspector Header */}
              <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-3 pb-3.5 border-b border-white/[0.06]">
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-2.5">
                    <h2 className="text-base font-semibold text-slate-100 truncate">
                      {selected.merchant_name}
                    </h2>
                    <StatusDot status={selected.reconciliation_status} />
                  </div>
                  <div className="text-xs font-mono text-slate-500 break-all">
                    {selected.filename}
                  </div>
                  <div className="flex flex-wrap items-center gap-2 text-xs text-slate-400">
                    <span className="tabular-nums">{formatIsoDate(selected.receipt_date)}</span>
                    <span>·</span>
                    <span>Cycle {selected.cycle_key}</span>
                    <span>·</span>
                    <span>
                      {selected.account_name ?? "Unassigned"}
                      {selected.card_last4 ? ` (••${selected.card_last4})` : ""}
                    </span>
                    {selected.category && (
                      <>
                        <span>·</span>
                        <span className="text-slate-200">{selected.category}</span>
                      </>
                    )}
                  </div>
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  <a
                    href={api.receiptImageUrl(selected.id)}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1.5 rounded-full border border-white/[0.08] bg-white/[0.04] px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-white/[0.08] transition-colors"
                  >
                    <ExternalLink className="w-3.5 h-3.5" />
                    Open
                  </a>
                  <a
                    href={api.receiptDownloadUrl(selected.id)}
                    download={selected.filename}
                    onClick={() =>
                      pushToast({
                        message: "Downloading receipt",
                        detail: selected.filename,
                        tone: "info",
                        durationMs: 2400,
                      })
                    }
                    className="inline-flex items-center gap-1.5 rounded-full bg-emerald-500 px-3.5 py-1.5 text-xs font-semibold text-[#0B0E14] hover:bg-emerald-400 transition-colors"
                  >
                    <Download className="w-3.5 h-3.5" />
                    Download
                  </a>
                </div>
              </div>

              {/* Embedded Document Preview */}
              <div>
                {selected.is_pdf ? (
                  <iframe
                    key={selected.id}
                    src={api.receiptImageUrl(selected.id)}
                    title={selected.filename}
                    className="w-full h-[460px] rounded-lg border border-[#1F2633] bg-white"
                  />
                ) : (
                  <img
                    key={selected.id}
                    src={api.receiptImageUrl(selected.id)}
                    alt={selected.filename}
                    className="w-full max-h-[460px] rounded-lg border border-[#1F2633] object-contain bg-black"
                  />
                )}
              </div>

              {/* Monetary Breakdown */}
              <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
                {[
                  { label: "Subtotal", cents: selected.subtotal_cents, cls: "text-slate-200" },
                  {
                    label: "Discount",
                    cents: selected.discount_cents > 0 ? -selected.discount_cents : 0,
                    cls: selected.discount_cents > 0 ? "text-emerald-400" : "text-slate-400",
                  },
                  { label: "Tax", cents: selected.tax_cents, cls: "text-slate-200" },
                  { label: "Tip", cents: selected.tip_cents, cls: "text-slate-200" },
                  { label: "Total", cents: selected.total_cents, cls: "text-slate-100 font-semibold" },
                ].map((m) => (
                  <div
                    key={m.label}
                    className="rounded-lg border border-[#1F2633] bg-[#0B0E14] px-3 py-2"
                  >
                    <div className="text-[11px] text-slate-500">{m.label}</div>
                    <div className={`text-sm tabular-nums ${m.cls}`}>
                      {formatCents(m.cents, selected.currency)}
                    </div>
                  </div>
                ))}
              </div>

              {/* Itemized Line Items */}
              {selected.line_items.length > 0 && (
                <div>
                  <div className="text-xs font-semibold uppercase tracking-wider text-slate-400 mb-2">
                    Line Items ({selected.line_items.length})
                  </div>
                  <div className="rounded-lg border border-[#1F2633] bg-[#0B0E14] divide-y divide-[#1F2633]">
                    {selected.line_items.map((item) => {
                      const badge = LINE_ITEM_TYPE_STYLES[item.item_type];
                      return (
                        <div
                          key={item.id}
                          className="flex items-center justify-between gap-3 px-3 py-2 text-xs"
                        >
                          <div className="flex items-center gap-2 min-w-0">
                            <span className="text-slate-200 truncate">{item.name}</span>
                            <span
                              className={`shrink-0 rounded border px-1.5 py-0.5 text-[10px] uppercase tracking-wider ${badge.cls}`}
                            >
                              {badge.label}
                            </span>
                          </div>
                          <span
                            className={`tabular-nums shrink-0 ${
                              item.total_cents < 0 ? "text-emerald-400" : "text-slate-200"
                            }`}
                          >
                            {formatCents(item.total_cents, selected.currency)}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {selected.notes && (
                <div className="rounded-lg border border-[#1F2633] bg-[#0B0E14] px-3 py-2 text-xs text-slate-300">
                  <span className="text-slate-500 mr-1.5">Notes:</span>
                  {selected.notes}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* Mobile Full-Height Receipt Detail Bottom Sheet */}
      {mobileSheetOpen && selected && (
        <div className="lg:hidden fixed inset-0 z-50 flex items-end">
          <div
            className="animate-backdrop-fade fixed inset-0 bg-black/65 backdrop-blur-[2px]"
            onClick={() => setMobileSheetOpen(false)}
            aria-hidden="true"
          />
          <div
            role="dialog"
            aria-modal="true"
            aria-label={`Receipt ${selected.merchant_name}`}
            className="animate-sheet-responsive relative z-10 w-full max-h-[90dvh] rounded-t-3xl border-t border-white/[0.1] bg-[#0F131C] shadow-2xl flex flex-col overflow-hidden safe-pb"
          >
            <div className="mx-auto mt-2.5 mb-0.5 h-1 w-9 rounded-full bg-white/[0.18] shrink-0" />
            <div className="px-5 py-3.5 border-b border-white/[0.06] flex items-start justify-between gap-3">
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <h2 className="text-base font-semibold text-slate-100 truncate">
                    {selected.merchant_name}
                  </h2>
                  <StatusDot status={selected.reconciliation_status} compact />
                </div>
                <p className="text-xs text-slate-400 mt-0.5 tabular-nums">
                  {formatIsoDate(selected.receipt_date)} · {selected.account_name ?? "Unassigned"} ·{" "}
                  {formatCents(selected.total_cents, selected.currency)}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setMobileSheetOpen(false)}
                aria-label="Close receipt preview"
                className="rounded-full p-1.5 text-slate-400 hover:bg-white/[0.06]"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 space-y-4 overflow-y-auto flex-1">
              <div className="grid grid-cols-2 gap-2.5">
                <a
                  href={api.receiptImageUrl(selected.id)}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center justify-center gap-1.5 rounded-full border border-white/[0.08] bg-white/[0.04] py-2 text-xs font-medium text-slate-200"
                >
                  <ExternalLink className="w-3.5 h-3.5" />
                  Open Full
                </a>
                <a
                  href={api.receiptDownloadUrl(selected.id)}
                  download={selected.filename}
                  onClick={() =>
                    pushToast({
                      message: "Downloading receipt",
                      detail: selected.filename,
                      tone: "info",
                      durationMs: 2400,
                    })
                  }
                  className="inline-flex items-center justify-center gap-1.5 rounded-full bg-emerald-500 py-2 text-xs font-semibold text-[#0B0E14]"
                >
                  <Download className="w-3.5 h-3.5" />
                  Download
                </a>
              </div>

              {selected.is_pdf ? (
                <iframe
                  key={`mobile-${selected.id}`}
                  src={api.receiptImageUrl(selected.id)}
                  title={selected.filename}
                  className="w-full h-[320px] rounded-xl border border-white/[0.08] bg-white"
                />
              ) : (
                <img
                  key={`mobile-${selected.id}`}
                  src={api.receiptImageUrl(selected.id)}
                  alt={selected.filename}
                  className="w-full max-h-[320px] rounded-xl border border-white/[0.08] object-contain bg-black"
                />
              )}

              {selected.line_items.length > 0 && (
                <div className="rounded-2xl border border-white/[0.06] bg-[#12161F] divide-y divide-white/[0.05]">
                  {selected.line_items.map((item) => (
                    <div
                      key={item.id}
                      className="flex items-center justify-between gap-3 px-3.5 py-2.5 text-xs"
                    >
                      <span className="text-slate-300 truncate">{item.name}</span>
                      <span
                        className={`tabular-nums shrink-0 ${
                          item.total_cents < 0 ? "text-emerald-400" : "text-slate-100"
                        }`}
                      >
                        {formatCents(item.total_cents, selected.currency)}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
