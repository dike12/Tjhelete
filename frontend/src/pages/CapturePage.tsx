import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { useSearchParams } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  Camera,
  CheckCircle2,
  ExternalLink,
  FileText,
  PenLine,
  Plus,
  Trash2,
  Upload,
} from "lucide-react";
import { api, ApiError } from "../api/client";
import type {
  DuplicateCandidate,
  LineItemInput,
  LineItemType,
  ManualTransactionCreate,
  ReceiptExtractResponse,
  TxType,
} from "../api/types";
import { VarianceBadge } from "../components/Badges";
import { ExtractionTraceCard } from "../components/ExtractionTraceCard";
import { useToast } from "../components/ToastContext";
import {
  createInitialCategoryOrSplitDraft,
  InlineCategoryOrSplit,
  validateCategoryOrSplitDraft,
  type CategoryOrSplitDraft,
  type ReceiptSplitOption,
} from "../components/InlineCategoryOrSplit";
import {
  centsToDollarInput,
  formatCents,
  formatIsoDate,
  parseDollarsToCents,
  todayIso,
} from "../components/format";

type CaptureTab = "receipt" | "manual";

interface EditableLineItem {
  name: string;
  quantity: string;
  totalDollars: string;
  item_type: LineItemType;
}

export function CapturePage() {
  const [searchParams] = useSearchParams();
  const [tab, setTab] = useState<CaptureTab>("receipt");

  useEffect(() => {
    if (searchParams.get("shared") === "1") {
      setTab("receipt");
    }
  }, [searchParams]);

  return (
    <div className="space-y-5 max-w-4xl mx-auto">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-slate-100">Capture</h1>
          <p className="text-xs text-slate-400 mt-0.5">
            Snap a photo, upload a PDF receipt (e.g. Uber Eats), or log a manual transaction
          </p>
        </div>

        <div className="inline-flex rounded-full border border-white/[0.06] bg-[#12161F] p-0.5 self-start text-xs">
          <button
            type="button"
            onClick={() => setTab("receipt")}
            className={`inline-flex items-center gap-1.5 rounded-full px-3.5 py-1.5 font-medium transition-colors ${
              tab === "receipt"
                ? "bg-white/[0.1] text-slate-100"
                : "text-slate-400 hover:text-slate-200"
            }`}
          >
            <Camera className="w-3.5 h-3.5" />
            Snap Receipt
          </button>
          <button
            type="button"
            onClick={() => setTab("manual")}
            className={`inline-flex items-center gap-1.5 rounded-full px-3.5 py-1.5 font-medium transition-colors ${
              tab === "manual"
                ? "bg-white/[0.1] text-slate-100"
                : "text-slate-400 hover:text-slate-200"
            }`}
          >
            <PenLine className="w-3.5 h-3.5" />
            Manual Entry
          </button>
        </div>
      </div>

      {tab === "receipt" ? <ReceiptCaptureFlow /> : <ManualEntryForm />}
    </div>
  );
}

function ReceiptCaptureFlow() {
  const queryClient = useQueryClient();
  const { pushToast } = useToast();
  const [searchParams, setSearchParams] = useSearchParams();
  const sharedConsumedRef = useRef(false);
  const extractStartRef = useRef<number | null>(null);
  const [uploadedFileName, setUploadedFileName] = useState<string | null>(null);
  const [extractDurationMs, setExtractDurationMs] = useState<number | null>(null);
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

  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [previewKind, setPreviewKind] = useState<"image" | "pdf" | null>(null);
  const [extracted, setExtracted] = useState<ReceiptExtractResponse | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);

  // Editable receipt fields
  const [merchantName, setMerchantName] = useState("");
  const [receiptDate, setReceiptDate] = useState(todayIso());
  const [accountId, setAccountId] = useState("");
  const [cardLast4, setCardLast4] = useState("");
  const [currency, setCurrency] = useState("CAD");
  const [subtotalStr, setSubtotalStr] = useState("0.00");
  const [discountStr, setDiscountStr] = useState("0.00");
  const [taxStr, setTaxStr] = useState("0.00");
  const [tipStr, setTipStr] = useState("0.00");
  const [totalStr, setTotalStr] = useState("0.00");
  const [notes, setNotes] = useState("");
  const [attachToTxId, setAttachToTxId] = useState<number | null>(null);
  const [lineItems, setLineItems] = useState<EditableLineItem[]>([]);
  const [showMobilePreview, setShowMobilePreview] = useState(false);
  const [showMobileLines, setShowMobileLines] = useState(false);
  const [catSplitDraft, setCatSplitDraft] = useState<CategoryOrSplitDraft>(() =>
    createInitialCategoryOrSplitDraft(0, []),
  );

  useEffect(() => {
    return () => {
      if (previewUrl) URL.revokeObjectURL(previewUrl);
    };
  }, [previewUrl]);

  const extractMutation = useMutation({
    mutationFn: (file: File) => api.extractReceipt(file),
    onSuccess: (data) => {
      const elapsed =
        extractStartRef.current !== null
          ? Math.max(1, Math.round(performance.now() - extractStartRef.current))
          : null;
      setExtractDurationMs(elapsed);
      setErrorMsg(null);
      setSuccessMsg(null);
      setExtracted(data);
      pushToast({
        message: `Extracted ${data.merchant_name}`,
        detail: `${formatCents(data.total_cents, data.currency)}${elapsed !== null ? ` · ${elapsed} ms` : ""}`,
        tone: data.math_valid ? "success" : "warning",
      });
      setShowMobilePreview(false);
      setShowMobileLines(false);
      setMerchantName(data.merchant_name);
      setReceiptDate(data.receipt_date);
      setAccountId(data.resolved_account_id !== null ? String(data.resolved_account_id) : "");
      setCardLast4(data.card_last4 ?? "");
      setCurrency(data.currency);
      setSubtotalStr(centsToDollarInput(data.subtotal_cents));
      setDiscountStr(centsToDollarInput(data.discount_cents));
      setTaxStr(centsToDollarInput(data.tax_cents));
      setTipStr(centsToDollarInput(data.tip_cents));
      setTotalStr(centsToDollarInput(data.total_cents));
      const exactMatches = data.matched_bank_candidates.filter((c) => c.variance_type === "none");
      const autoAttach = exactMatches.length === 1 ? exactMatches[0] : undefined;
      setAttachToTxId(autoAttach ? autoAttach.transaction_id : null);
      setCatSplitDraft(
        createInitialCategoryOrSplitDraft(
          autoAttach ? Math.abs(autoAttach.amount_cents) : data.total_cents,
          categoriesQuery.data ?? [],
        ),
      );
      setLineItems(
        data.line_items.map((li) => ({
          name: li.name,
          quantity: String(li.quantity),
          totalDollars: centsToDollarInput(li.total_cents),
          item_type: li.item_type,
        })),
      );
    },
    onError: (err: unknown) => {
      setErrorMsg(err instanceof ApiError ? err.message : "Failed to extract receipt.");
    },
  });

  const confirmMutation = useMutation({
    mutationFn: async () => {
      if (!extracted) {
        throw new Error("No extracted receipt to confirm.");
      }
      const subtotal = parseDollarsToCents(subtotalStr) ?? 0;
      const discount = parseDollarsToCents(discountStr) ?? 0;
      const tax = parseDollarsToCents(taxStr) ?? 0;
      const tip = parseDollarsToCents(tipStr) ?? 0;
      const total = parseDollarsToCents(totalStr) ?? 0;

      const parsedItems: LineItemInput[] = lineItems
        .filter((li) => li.name.trim().length > 0)
        .map((li) => {
          const totalCents = parseDollarsToCents(li.totalDollars) ?? 0;
          const qty = Number.parseFloat(li.quantity) || 1;
          return {
            name: li.name.trim(),
            quantity: qty > 0 ? qty : 1,
            unit_price_cents: totalCents,
            total_cents: totalCents,
            item_type: li.item_type,
          };
        });

      const selectedSingleCatId =
        attachToTxId !== null && catSplitDraft.mode === "single" && catSplitDraft.categoryId
          ? Number(catSplitDraft.categoryId)
          : null;

      const confirmedTx = await api.confirmReceipt({
        image_sha256: extracted.image_sha256,
        image_path: extracted.image_path,
        account_id: accountId ? Number(accountId) : null,
        merchant_name: merchantName.trim(),
        receipt_date: receiptDate,
        card_last4: cardLast4.trim() ? cardLast4.trim() : null,
        currency: currency.trim().toUpperCase() || "CAD",
        subtotal_cents: subtotal,
        discount_cents: discount,
        tax_cents: tax,
        tip_cents: tip,
        total_cents: total,
        category: null,
        category_id: selectedSingleCatId,
        notes: notes.trim() || null,
        line_items: parsedItems,
        raw_ocr_json: extracted.raw_ocr_json,
        attach_to_transaction_id: attachToTxId,
      });

      if (attachToTxId !== null && catSplitDraft.mode === "manual_split") {
        const sign = confirmedTx.amount_cents < 0 ? -1 : 1;
        const splits = catSplitDraft.manualRows.map((row) => ({
          category_id: Number(row.categoryId),
          amount_cents: sign * (parseDollarsToCents(row.amountText) ?? 0),
          notes: row.notes.trim() || null,
        }));
        return api.putTransactionSplits(confirmedTx.id, { splits });
      }

      if (attachToTxId !== null && catSplitDraft.mode === "receipt_split") {
        const itemCategoryMap: Record<number, number> = {};
        for (const [idxStr, catIdStr] of Object.entries(catSplitDraft.receiptItemCategoryMap)) {
          if (!catIdStr) continue;
          const savedItem = confirmedTx.line_items[Number(idxStr)];
          if (savedItem) {
            itemCategoryMap[savedItem.id] = Number(catIdStr);
          }
        }
        return api.splitTransactionFromReceipt(confirmedTx.id, {
          item_category_map: itemCategoryMap,
        });
      }

      return confirmedTx;
    },
    onSuccess: (tx) => {
      setErrorMsg(null);
      const msg =
        attachToTxId !== null
          ? `Receipt attached and reconciled (${tx.merchant_raw}).`
          : `Receipt saved as unmatched local entry (${tx.merchant_raw}).`;
      setSuccessMsg(msg);
      pushToast({
        message:
          attachToTxId !== null
            ? "Receipt attached & reconciled"
            : "Receipt saved as unmatched entry",
        detail: tx.merchant_raw,
        tone: "success",
      });
      setExtracted(null);
      setPreviewUrl(null);
      setPreviewKind(null);
      setUploadedFileName(null);
      setExtractDurationMs(null);
      setNotes("");
      void queryClient.invalidateQueries({ queryKey: ["transactions"] });
      void queryClient.invalidateQueries({ queryKey: ["budget"] });
      void queryClient.invalidateQueries({ queryKey: ["annual-plan"] });
      void queryClient.invalidateQueries({ queryKey: ["receipts"] });
      void queryClient.invalidateQueries({ queryKey: ["reconciliation-queue"] });
    },
    onError: (err: unknown) => {
      setErrorMsg(
        err instanceof ApiError || err instanceof Error
          ? err.message
          : "Failed to confirm receipt.",
      );
    },
  });

  const mathCheck = useMemo(() => {
    const subtotal = parseDollarsToCents(subtotalStr) ?? 0;
    const discount = parseDollarsToCents(discountStr) ?? 0;
    const tax = parseDollarsToCents(taxStr) ?? 0;
    const tip = parseDollarsToCents(tipStr) ?? 0;
    const total = parseDollarsToCents(totalStr) ?? 0;
    const expected = subtotal - discount + tax + tip;
    const delta = total - expected;

    const nonEmptyItems = lineItems.filter((li) => li.name.trim().length > 0);
    const itemsSum = nonEmptyItems.reduce(
      (acc, li) => acc + (parseDollarsToCents(li.totalDollars) ?? 0),
      0,
    );
    const itemsDelta = nonEmptyItems.length > 0 ? total - itemsSum : 0;

    return {
      total,
      delta,
      itemsSum,
      itemsCount: nonEmptyItems.length,
      itemsDelta,
      valid: total > 0 && delta === 0 && itemsDelta === 0,
    };
  }, [subtotalStr, discountStr, taxStr, tipStr, totalStr, lineItems]);

  const selectedBankMatch = useMemo(
    () =>
      extracted?.matched_bank_candidates.find((c) => c.transaction_id === attachToTxId) ?? null,
    [extracted, attachToTxId],
  );

  const targetSplitAbsCents = selectedBankMatch
    ? Math.abs(selectedBankMatch.amount_cents)
    : mathCheck.total;

  const receiptSplitOptions = useMemo<ReceiptSplitOption[]>(() => {
    const nonEmpty = lineItems.filter((li) => li.name.trim().length > 0);
    const opts: ReceiptSplitOption[] = [];
    nonEmpty.forEach((li, idx) => {
      const cents = parseDollarsToCents(li.totalDollars) ?? 0;
      if (li.item_type === "item" && cents > 0) {
        opts.push({ key: idx, name: li.name.trim(), totalCents: cents });
      }
    });
    return opts;
  }, [lineItems]);

  const catSplitValidation = useMemo(
    () =>
      attachToTxId !== null
        ? validateCategoryOrSplitDraft(catSplitDraft, targetSplitAbsCents, currency)
        : { valid: true, remainingCents: 0, error: null },
    [attachToTxId, catSplitDraft, targetSplitAbsCents, currency],
  );

  function syncSummaryFromLines() {
    const nonEmpty = lineItems.filter((li) => li.name.trim().length > 0);
    if (nonEmpty.length === 0) return;
    let sub = 0;
    let disc = 0;
    let tax = 0;
    let tip = 0;
    for (const li of nonEmpty) {
      const cents = parseDollarsToCents(li.totalDollars) ?? 0;
      if (li.item_type === "tax") {
        tax += cents;
      } else if (li.item_type === "tip") {
        tip += cents;
      } else if (li.item_type === "discount" && cents < 0) {
        disc += -cents;
      } else {
        sub += cents;
      }
    }
    setSubtotalStr(centsToDollarInput(Math.max(0, sub)));
    setDiscountStr(centsToDollarInput(Math.max(0, disc)));
    setTaxStr(centsToDollarInput(Math.max(0, tax)));
    setTipStr(centsToDollarInput(Math.max(0, tip)));
  }

  function handleFileChange(file: File | undefined) {
    if (!file) return;
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    const isPdf =
      file.type === "application/pdf" || file.name.toLowerCase().endsWith(".pdf");
    setUploadedFileName(file.name);
    setExtractDurationMs(null);
    setExtracted(null);
    extractStartRef.current = performance.now();
    setPreviewUrl(URL.createObjectURL(file));
    setPreviewKind(isPdf ? "pdf" : "image");
    extractMutation.mutate(file);
  }

  // Consume Android Web Share Target file stashed by /sw.js
  useEffect(() => {
    if (searchParams.get("shared") !== "1" || sharedConsumedRef.current) return;
    sharedConsumedRef.current = true;
    setSearchParams({}, { replace: true });

    if (typeof window === "undefined" || !("caches" in window)) return;
    void (async () => {
      try {
        const shareCache = await window.caches.open("tjhelete-share-target-v1");
        const cached = await shareCache.match("/__shared-receipt__");
        if (!cached) return;
        const blob = await cached.blob();
        const encodedName = cached.headers.get("X-Shared-Filename");
        const filename = encodedName ? decodeURIComponent(encodedName) : "shared-receipt";
        const contentType =
          cached.headers.get("Content-Type") ||
          blob.type ||
          (filename.toLowerCase().endsWith(".pdf") ? "application/pdf" : "image/jpeg");
        await shareCache.delete("/__shared-receipt__");
        const sharedFile = new File([blob], filename, { type: contentType });
        handleFileChange(sharedFile);
      } catch {
        setErrorMsg("Could not load shared receipt file. Try uploading it manually.");
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams]);

  return (
    <div className="space-y-4">
      {errorMsg && (
        <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-4 py-3 text-sm text-rose-300">
          {errorMsg}
        </div>
      )}
      {successMsg && (
        <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-4 py-3 text-sm text-emerald-300 flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 shrink-0" />
          {successMsg}
        </div>
      )}

      {/* Upload / Camera Picker */}
      <div className="rounded-2xl border border-dashed border-white/[0.12] bg-[#12161F] p-5 sm:p-7 text-center">
        <div className="flex items-center justify-center gap-3 text-slate-400 mb-2">
          <Camera className="w-7 h-7" />
          <FileText className="w-7 h-7" />
        </div>
        <p className="text-sm text-slate-200 font-medium">
          Take a receipt photo or upload an image / PDF
        </p>
        <p className="text-xs text-slate-500 mt-1">
          JPG, PNG, WEBP, PDF (max 15 MB) · side-effect free until you verify &amp; confirm
        </p>
        <div className="mt-4 flex flex-col sm:flex-row items-stretch sm:items-center justify-center gap-2.5 sm:gap-3">
          <label className="inline-flex items-center justify-center gap-2 cursor-pointer rounded-xl sm:rounded-full bg-emerald-500 px-5 py-3 sm:py-2 text-sm font-semibold text-[#0B0E14] hover:bg-emerald-400 transition-colors">
            <Camera className="w-4 h-4" />
            <span>{extractMutation.isPending ? "Extracting..." : "Take Photo"}</span>
            <input
              type="file"
              accept="image/*"
              capture="environment"
              disabled={extractMutation.isPending}
              onChange={(e) => {
                handleFileChange(e.target.files?.[0]);
                e.target.value = "";
              }}
              className="hidden"
            />
          </label>
          <label className="inline-flex items-center justify-center gap-2 cursor-pointer rounded-xl sm:rounded-full border border-white/[0.1] bg-[#0B0E14] sm:bg-[#171C27] px-5 py-2.5 sm:py-2 text-sm font-medium text-slate-200 hover:bg-white/[0.06] transition-colors">
            <Upload className="w-4 h-4" />
            <span>{extractMutation.isPending ? "Extracting..." : "Upload Image / PDF"}</span>
            <input
              type="file"
              accept="image/*,application/pdf,.pdf"
              disabled={extractMutation.isPending}
              onChange={(e) => {
                handleFileChange(e.target.files?.[0]);
                e.target.value = "";
              }}
              className="hidden"
            />
          </label>
        </div>
      </div>

      {/* affectUI Extraction Pipeline Trace */}
      <ExtractionTraceCard
        isRunning={extractMutation.isPending}
        fileName={uploadedFileName}
        isPdf={previewKind === "pdf"}
        durationMs={extractDurationMs}
        extracted={extracted}
      />

      {/* Side-by-side Verification Editor (collapsible preview on phone) */}
      {extracted && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
          {/* Receipt Image or PDF Preview */}
          <div className="lg:col-span-5 rounded-2xl border border-white/[0.06] bg-[#12161F] p-4 flex flex-col">
            <div className="flex items-center justify-between gap-2">
              <button
                type="button"
                onClick={() => setShowMobilePreview((v) => !v)}
                className="lg:pointer-events-none text-left text-xs font-medium uppercase tracking-wider text-slate-400 hover:text-slate-200"
              >
                {previewKind === "pdf" ? "Receipt PDF" : "Receipt Image"}
                <span className="lg:hidden ml-2 normal-case tracking-normal text-emerald-400">
                  {showMobilePreview ? "Hide ▴" : "Preview ▾"}
                </span>
              </button>
              {previewUrl && previewKind === "pdf" && (
                <a
                  href={previewUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 text-xs text-emerald-400 hover:text-emerald-300"
                >
                  Open PDF
                  <ExternalLink className="w-3 h-3" />
                </a>
              )}
            </div>
            <div className={`${showMobilePreview ? "block mt-3" : "hidden"} lg:block lg:mt-2`}>
              {previewUrl ? (
                previewKind === "pdf" ? (
                  <iframe
                    src={previewUrl}
                    title="Uploaded receipt PDF preview"
                    className="w-full h-[380px] lg:h-[540px] rounded-xl border border-white/[0.08] bg-white"
                  />
                ) : (
                  <img
                    src={previewUrl}
                    alt="Uploaded receipt preview"
                    className="w-full rounded-xl border border-white/[0.08] object-contain max-h-[380px] lg:max-h-[540px] bg-black"
                  />
                )
              ) : (
                <div className="h-48 lg:h-64 flex items-center justify-center text-xs text-slate-500">
                  No preview available
                </div>
              )}
            </div>
          </div>

          {/* Editable Verification Form */}
          <div className="lg:col-span-7 rounded-2xl border border-white/[0.06] bg-[#12161F] p-5 space-y-4">
            {/* Live Math Balance Badge */}
            <div
              className={`rounded-lg border px-3.5 py-2.5 text-xs space-y-1 ${
                mathCheck.valid
                  ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
                  : "border-rose-500/30 bg-rose-500/10 text-rose-300"
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium flex items-center gap-1.5">
                  {mathCheck.valid ? (
                    <CheckCircle2 className="w-4 h-4 shrink-0" />
                  ) : (
                    <AlertTriangle className="w-4 h-4 shrink-0" />
                  )}
                  {mathCheck.valid
                    ? "Receipt math balanced — ready to confirm"
                    : "Fix math mismatch before confirming:"}
                </span>
                <span className="tabular-nums font-semibold">
                  {formatCents(mathCheck.total, currency)}
                </span>
              </div>
              {!mathCheck.valid && (
                <ul className="pl-5 list-disc space-y-0.5 text-[11px] text-rose-200/90 tabular-nums">
                  {mathCheck.delta !== 0 && (
                    <li className="flex flex-wrap items-center gap-2">
                      <span>
                        Summary (subtotal - discount + tax + tip) is off by{" "}
                        <strong>{formatCents(mathCheck.delta, currency, true)}</strong>
                      </span>
                      {mathCheck.itemsCount > 0 && mathCheck.itemsDelta === 0 && (
                        <button
                          type="button"
                          onClick={syncSummaryFromLines}
                          className="rounded border border-emerald-500/40 bg-emerald-500/15 px-2 py-0.5 text-[11px] font-medium text-emerald-300 hover:bg-emerald-500/25"
                        >
                          Sync summary from lines
                        </button>
                      )}
                    </li>
                  )}
                  {mathCheck.itemsDelta !== 0 && (
                    <li>
                      Line items sum ({formatCents(mathCheck.itemsSum, currency)}) is off from total
                      by <strong>{formatCents(mathCheck.itemsDelta, currency, true)}</strong> — edit
                      rows or click Clear All to save totals only
                    </li>
                  )}
                </ul>
              )}
            </div>

            {/* Statement-First Matching Candidates */}
            {extracted.matched_bank_candidates.length > 0 && (
              <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 space-y-2">
                <div className="text-xs font-semibold text-amber-300">
                  Matching Cleared Bank Transactions Found
                </div>
                <p className="text-xs text-amber-200/80">
                  Attach this receipt directly to an existing statement entry instead of creating a
                  duplicate local row:
                </p>
                <div className="space-y-1.5">
                  <label className="flex items-center gap-2 text-xs text-slate-200 cursor-pointer">
                    <input
                      type="radio"
                      name="attach_bank"
                      checked={attachToTxId === null}
                      onChange={() => {
                        setAttachToTxId(null);
                        setCatSplitDraft(
                          createInitialCategoryOrSplitDraft(
                            mathCheck.total,
                            categoriesQuery.data ?? [],
                          ),
                        );
                      }}
                    />
                    Create new unmatched local entry
                  </label>
                  {extracted.matched_bank_candidates.map((cand) => (
                    <label
                      key={cand.transaction_id}
                      className="flex items-center justify-between gap-2 rounded-md border border-[#1F2633] bg-[#0B0E14] px-2.5 py-2 text-xs cursor-pointer"
                    >
                      <span className="flex items-center gap-2 min-w-0">
                        <input
                          type="radio"
                          name="attach_bank"
                          checked={attachToTxId === cand.transaction_id}
                          onChange={() => {
                            setAttachToTxId(cand.transaction_id);
                            setCatSplitDraft(
                              createInitialCategoryOrSplitDraft(
                                Math.abs(cand.amount_cents),
                                categoriesQuery.data ?? [],
                              ),
                            );
                          }}
                        />
                        <span className="truncate text-slate-200">
                          {formatIsoDate(cand.posted_date)} · {cand.merchant_raw}
                        </span>
                      </span>
                      <span className="flex items-center gap-2 shrink-0">
                        <VarianceBadge variance={cand.variance_type} hasCandidate />
                        <span className="tabular-nums font-medium text-rose-400">
                          {formatCents(cand.amount_cents)}
                        </span>
                      </span>
                    </label>
                  ))}
                </div>
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-xs text-slate-400 mb-1">Merchant</label>
                <input
                  type="text"
                  value={merchantName}
                  onChange={(e) => setMerchantName(e.target.value)}
                  className="w-full rounded-lg border border-[#1F2633] bg-[#0B0E14] px-3 py-2 text-sm text-slate-100"
                />
              </div>
              <div>
                <label className="block text-xs text-slate-400 mb-1">Receipt Date</label>
                <input
                  type="date"
                  value={receiptDate}
                  onChange={(e) => setReceiptDate(e.target.value)}
                  className="w-full rounded-lg border border-[#1F2633] bg-[#0B0E14] px-3 py-2 text-sm text-slate-100"
                />
              </div>
              <div>
                <label className="block text-xs text-slate-400 mb-1">Account</label>
                <select
                  value={accountId}
                  onChange={(e) => setAccountId(e.target.value)}
                  className="w-full rounded-lg border border-[#1F2633] bg-[#0B0E14] px-3 py-2 text-sm text-slate-100"
                >
                  <option value="">Unassigned</option>
                  {(accountsQuery.data ?? []).map((acc) => (
                    <option key={acc.id} value={String(acc.id)}>
                      {acc.name} {acc.card_last4 ? `(••${acc.card_last4})` : ""}
                    </option>
                  ))}
                </select>
              </div>
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="block text-xs text-slate-400 mb-1">Card Last 4 or 5</label>
                  <input
                    type="text"
                    maxLength={5}
                    value={cardLast4}
                    onChange={(e) => setCardLast4(e.target.value)}
                    placeholder="1234 / 10004"
                    className="w-full rounded-lg border border-[#1F2633] bg-[#0B0E14] px-3 py-2 text-sm text-slate-100 tabular-nums"
                  />
                </div>
                <div>
                  <label className="block text-xs text-slate-400 mb-1">Currency</label>
                  <input
                    type="text"
                    maxLength={3}
                    value={currency}
                    onChange={(e) => setCurrency(e.target.value.toUpperCase())}
                    className="w-full rounded-lg border border-[#1F2633] bg-[#0B0E14] px-3 py-2 text-sm text-slate-100 uppercase"
                  />
                </div>
              </div>
            </div>

            {/* Monetary Breakdown */}
            <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
              {[
                { label: "Subtotal", value: subtotalStr, set: setSubtotalStr },
                { label: "Discount", value: discountStr, set: setDiscountStr },
                { label: "Tax", value: taxStr, set: setTaxStr },
                { label: "Tip", value: tipStr, set: setTipStr },
                { label: "Total", value: totalStr, set: setTotalStr },
              ].map((field) => (
                <div key={field.label}>
                  <label className="block text-xs text-slate-400 mb-1">{field.label}</label>
                  <input
                    type="text"
                    inputMode="decimal"
                    value={field.value}
                    onChange={(e) => field.set(e.target.value)}
                    className="w-full rounded-lg border border-[#1F2633] bg-[#0B0E14] px-2.5 py-2 text-sm text-slate-100 tabular-nums"
                  />
                </div>
              ))}
            </div>

            {/* Line Items Editor (collapsible on phone when math is balanced) */}
            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <button
                  type="button"
                  onClick={() => setShowMobileLines((v) => !v)}
                  className="lg:pointer-events-none flex items-center gap-2 text-left"
                >
                  <span className="text-xs font-semibold uppercase tracking-wider text-slate-400">
                    Line Items ({lineItems.length})
                  </span>
                  {mathCheck.itemsCount > 0 && (
                    <span
                      className={`text-[11px] tabular-nums ${
                        mathCheck.itemsDelta === 0 ? "text-emerald-400" : "text-amber-400"
                      }`}
                    >
                      (Sum: {formatCents(mathCheck.itemsSum, currency)})
                    </span>
                  )}
                  {lineItems.length > 0 && mathCheck.itemsDelta === 0 && (
                    <span className="lg:hidden text-[11px] text-emerald-400">
                      {showMobileLines ? "Hide ▴" : "Expand ▾"}
                    </span>
                  )}
                </button>
                <div className="flex items-center gap-3">
                  {mathCheck.itemsCount > 0 && (
                    <button
                      type="button"
                      onClick={syncSummaryFromLines}
                      className="text-xs text-sky-400 hover:text-sky-300"
                    >
                      Sync Totals
                    </button>
                  )}
                  {lineItems.length > 0 && (
                    <button
                      type="button"
                      onClick={() => setLineItems([])}
                      className="text-xs text-slate-400 hover:text-rose-300"
                    >
                      Clear All
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => {
                      setShowMobileLines(true);
                      setLineItems((prev) => [
                        ...prev,
                        { name: "", quantity: "1", totalDollars: "0.00", item_type: "item" },
                      ]);
                    }}
                    className="inline-flex items-center gap-1 text-xs text-emerald-400 hover:text-emerald-300"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    Add Line
                  </button>
                </div>
              </div>
              <div
                className={`space-y-2 ${
                  showMobileLines || mathCheck.itemsDelta !== 0 ? "block" : "hidden lg:block"
                }`}
              >
                {lineItems.map((item, idx) => (
                  <div key={idx} className="grid grid-cols-12 gap-2 items-center">
                    <input
                      type="text"
                      placeholder="Item name"
                      value={item.name}
                      onChange={(e) =>
                        setLineItems((prev) =>
                          prev.map((row, i) => (i === idx ? { ...row, name: e.target.value } : row)),
                        )
                      }
                      className="col-span-5 rounded-md border border-[#1F2633] bg-[#0B0E14] px-2 py-1.5 text-xs text-slate-100"
                    />
                    <select
                      value={item.item_type}
                      onChange={(e) =>
                        setLineItems((prev) =>
                          prev.map((row, i) =>
                            i === idx
                              ? { ...row, item_type: e.target.value as LineItemType }
                              : row,
                          ),
                        )
                      }
                      className="col-span-3 rounded-md border border-[#1F2633] bg-[#0B0E14] px-2 py-1.5 text-xs text-slate-200"
                    >
                      <option value="item">Item</option>
                      <option value="tax">Tax</option>
                      <option value="tip">Tip</option>
                      <option value="discount">Discount</option>
                      <option value="adjustment">Adjustment</option>
                    </select>
                    <input
                      type="text"
                      inputMode="decimal"
                      value={item.totalDollars}
                      onChange={(e) =>
                        setLineItems((prev) =>
                          prev.map((row, i) =>
                            i === idx ? { ...row, totalDollars: e.target.value } : row,
                          ),
                        )
                      }
                      className="col-span-3 rounded-md border border-[#1F2633] bg-[#0B0E14] px-2 py-1.5 text-xs text-slate-100 tabular-nums"
                    />
                    <button
                      type="button"
                      onClick={() => setLineItems((prev) => prev.filter((_, i) => i !== idx))}
                      className="col-span-1 text-slate-500 hover:text-rose-400 flex justify-center"
                      aria-label="Remove line item"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                ))}
              </div>
            </div>

            <div className="space-y-3">
              {attachToTxId !== null ? (
                <div className="space-y-1.5">
                  <InlineCategoryOrSplit
                    draft={catSplitDraft}
                    onChange={setCatSplitDraft}
                    targetAbsCents={targetSplitAbsCents}
                    currency={currency}
                    categories={categoriesQuery.data ?? []}
                    groups={groupsQuery.data ?? []}
                    receiptItems={receiptSplitOptions}
                    label="Category / Split"
                  />
                  {!catSplitValidation.valid && catSplitValidation.error && (
                    <p className="text-[11px] text-amber-300">{catSplitValidation.error}</p>
                  )}
                </div>
              ) : (
                <p className="rounded-lg border border-[#1F2633] bg-[#0B0E14] px-3 py-2 text-xs text-slate-400">
                  No bank match selected — you can assign a category or split when this receipt is
                  matched in Reconciliation.
                </p>
              )}

              <div>
                <label className="block text-xs text-slate-400 mb-1">Notes</label>
                <input
                  type="text"
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  className="w-full rounded-lg border border-[#1F2633] bg-[#0B0E14] px-3 py-2 text-sm text-slate-100"
                />
              </div>
            </div>

            <div className="flex items-center justify-end gap-3 pt-2 border-t border-[#1F2633]">
              <button
                type="button"
                onClick={() => {
                  setExtracted(null);
                  setPreviewUrl(null);
                  setPreviewKind(null);
                }}
                className="rounded-lg border border-[#1F2633] px-4 py-2 text-sm text-slate-300 hover:bg-[#1A202D]"
              >
                Discard
              </button>
              <button
                type="button"
                disabled={
                  !mathCheck.valid ||
                  !merchantName.trim() ||
                  !catSplitValidation.valid ||
                  confirmMutation.isPending
                }
                onClick={() => confirmMutation.mutate()}
                className="rounded-lg bg-emerald-500 px-4 py-2 text-sm font-semibold text-[#0B0E14] hover:bg-emerald-400 disabled:opacity-40"
              >
                {confirmMutation.isPending
                  ? "Saving..."
                  : attachToTxId !== null
                    ? "Attach & Reconcile"
                    : "Confirm Receipt"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function ManualEntryForm() {
  const queryClient = useQueryClient();
  const { pushToast } = useToast();
  const accountsQuery = useQuery({
    queryKey: ["accounts"],
    queryFn: () => api.listAccounts(),
  });

  const [accountId, setAccountId] = useState("");
  const [txType, setTxType] = useState<TxType>("expense");
  const [amountStr, setAmountStr] = useState("");
  const [currency, setCurrency] = useState("CAD");
  const [merchantRaw, setMerchantRaw] = useState("");
  const [occurredDate, setOccurredDate] = useState(todayIso());
  const [category, setCategory] = useState("");
  const [notes, setNotes] = useState("");
  const [isCashFinal, setIsCashFinal] = useState(false);

  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);
  const [pendingPayload, setPendingPayload] = useState<ManualTransactionCreate | null>(null);
  const [duplicateCandidates, setDuplicateCandidates] = useState<DuplicateCandidate[]>([]);

  const createMutation = useMutation({
    mutationFn: (payload: ManualTransactionCreate) => api.createTransaction(payload),
    onSuccess: (resp, variables) => {
      setErrorMsg(null);
      if (!resp.created) {
        setPendingPayload(variables);
        setDuplicateCandidates(resp.duplicate_candidates);
        return;
      }
      setPendingPayload(null);
      setDuplicateCandidates([]);
      const savedMsg = `Saved ${resp.transaction?.merchant_raw ?? "transaction"} (${formatCents(
        resp.transaction?.amount_cents ?? 0,
        resp.transaction?.currency ?? "CAD",
        true,
      )}).`;
      setSuccessMsg(savedMsg);
      pushToast({
        message: `Saved ${resp.transaction?.merchant_raw ?? "transaction"}`,
        detail: formatCents(
          resp.transaction?.amount_cents ?? 0,
          resp.transaction?.currency ?? "CAD",
          true,
        ),
        tone: "success",
      });
      setAmountStr("");
      setMerchantRaw("");
      setNotes("");
      void queryClient.invalidateQueries({ queryKey: ["transactions"] });
    },
    onError: (err: unknown) => {
      setErrorMsg(err instanceof ApiError ? err.message : "Failed to save transaction.");
    },
  });

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setErrorMsg(null);
    setSuccessMsg(null);

    const parsed = parseDollarsToCents(amountStr);
    if (parsed === null || parsed === 0) {
      setErrorMsg("Enter a valid non-zero dollar amount (e.g. 24.50).");
      return;
    }

    const absCents = Math.abs(parsed);
    const signedCents =
      txType === "expense"
        ? -absCents
        : txType === "transfer"
          ? parsed
          : absCents;

    createMutation.mutate({
      account_id: accountId ? Number(accountId) : null,
      amount_cents: signedCents,
      currency: currency.trim().toUpperCase() || "CAD",
      tx_type: txType,
      merchant_raw: merchantRaw.trim(),
      occurred_date: occurredDate,
      category: category.trim() || null,
      notes: notes.trim() || null,
      is_cash_final: isCashFinal,
      force_create: false,
    });
  }

  return (
    <div className="space-y-4">
      {errorMsg && (
        <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-4 py-3 text-sm text-rose-300">
          {errorMsg}
        </div>
      )}
      {successMsg && (
        <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-4 py-3 text-sm text-emerald-300 flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 shrink-0" />
          {successMsg}
        </div>
      )}

      <form
        onSubmit={handleSubmit}
        className="rounded-xl border border-[#1F2633] bg-[#12161F] p-5 space-y-4"
      >
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div>
            <label className="block text-xs text-slate-400 mb-1">Merchant / Description</label>
            <input
              type="text"
              required
              value={merchantRaw}
              onChange={(e) => setMerchantRaw(e.target.value)}
              placeholder="e.g. Bistro 42"
              className="w-full rounded-lg border border-[#1F2633] bg-[#0B0E14] px-3 py-2 text-sm text-slate-100"
            />
          </div>

          <div>
            <label className="block text-xs text-slate-400 mb-1">Occurred Date</label>
            <input
              type="date"
              required
              value={occurredDate}
              onChange={(e) => setOccurredDate(e.target.value)}
              className="w-full rounded-lg border border-[#1F2633] bg-[#0B0E14] px-3 py-2 text-sm text-slate-100"
            />
          </div>

          <div>
            <label className="block text-xs text-slate-400 mb-1">Type</label>
            <select
              value={txType}
              onChange={(e) => setTxType(e.target.value as TxType)}
              className="w-full rounded-lg border border-[#1F2633] bg-[#0B0E14] px-3 py-2 text-sm text-slate-100"
            >
              <option value="expense">Expense (outflow)</option>
              <option value="refund">Refund (inflow)</option>
              <option value="income">Income (inflow)</option>
              <option value="transfer">Transfer (signed)</option>
            </select>
          </div>

          <div className="grid grid-cols-3 gap-2">
            <div className="col-span-2">
              <label className="block text-xs text-slate-400 mb-1">Amount ($)</label>
              <input
                type="text"
                inputMode="decimal"
                required
                value={amountStr}
                onChange={(e) => setAmountStr(e.target.value)}
                placeholder="24.50"
                className="w-full rounded-lg border border-[#1F2633] bg-[#0B0E14] px-3 py-2 text-sm text-slate-100 tabular-nums"
              />
            </div>
            <div>
              <label className="block text-xs text-slate-400 mb-1">Currency</label>
              <input
                type="text"
                maxLength={3}
                value={currency}
                onChange={(e) => setCurrency(e.target.value.toUpperCase())}
                className="w-full rounded-lg border border-[#1F2633] bg-[#0B0E14] px-3 py-2 text-sm text-slate-100 uppercase"
              />
            </div>
          </div>

          <div>
            <label className="block text-xs text-slate-400 mb-1">Account</label>
            <select
              value={accountId}
              onChange={(e) => setAccountId(e.target.value)}
              className="w-full rounded-lg border border-[#1F2633] bg-[#0B0E14] px-3 py-2 text-sm text-slate-100"
            >
              <option value="">Unassigned</option>
              {(accountsQuery.data ?? []).map((acc) => (
                <option key={acc.id} value={String(acc.id)}>
                  {acc.name}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label className="block text-xs text-slate-400 mb-1">Category</label>
            <input
              type="text"
              value={category}
              onChange={(e) => setCategory(e.target.value)}
              placeholder="Dining, Transit, Groceries..."
              className="w-full rounded-lg border border-[#1F2633] bg-[#0B0E14] px-3 py-2 text-sm text-slate-100"
            />
          </div>
        </div>

        <div>
          <label className="block text-xs text-slate-400 mb-1">Notes</label>
          <input
            type="text"
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            className="w-full rounded-lg border border-[#1F2633] bg-[#0B0E14] px-3 py-2 text-sm text-slate-100"
          />
        </div>

        <label className="inline-flex items-center gap-2 text-sm text-slate-300 cursor-pointer">
          <input
            type="checkbox"
            checked={isCashFinal}
            onChange={(e) => setIsCashFinal(e.target.checked)}
            className="rounded border-[#1F2633] bg-[#0B0E14]"
          />
          Cash / non-bank entry (mark immediately as final, exempt from bank reconciliation)
        </label>

        <div className="flex justify-end pt-2 border-t border-[#1F2633]">
          <button
            type="submit"
            disabled={createMutation.isPending}
            className="rounded-lg bg-emerald-500 px-5 py-2 text-sm font-semibold text-[#0B0E14] hover:bg-emerald-400 disabled:opacity-40"
          >
            {createMutation.isPending ? "Saving..." : "Save Transaction"}
          </button>
        </div>
      </form>

      {/* Reverse Duplicate Guard Modal */}
      {pendingPayload && duplicateCandidates.length > 0 && (
        <div className="animate-backdrop-fade fixed inset-0 z-50 bg-black/70 backdrop-blur-[2px] flex items-center justify-center p-4">
          <div className="animate-panel-fade max-w-lg w-full rounded-2xl border border-amber-500/30 bg-[#12161F] p-5 space-y-4 shadow-2xl">
            <div className="flex items-start gap-3">
              <AlertTriangle className="w-5 h-5 text-amber-400 shrink-0 mt-0.5" />
              <div>
                <h2 className="text-base font-semibold text-slate-100">
                  Possible Duplicate Already Cleared
                </h2>
                <p className="text-xs text-slate-400 mt-1">
                  One or more bank statement rows already match this entry. Review before creating a
                  separate local transaction:
                </p>
              </div>
            </div>

            <div className="space-y-2">
              {duplicateCandidates.map((cand) => (
                <div
                  key={cand.transaction_id}
                  className="rounded-lg border border-[#1F2633] bg-[#0B0E14] p-3 flex items-center justify-between text-xs"
                >
                  <div>
                    <div className="font-medium text-slate-100">{cand.merchant_raw}</div>
                    <div className="text-slate-400 mt-0.5">
                      Posted {formatIsoDate(cand.posted_date)} · Score {cand.match_score}/105
                    </div>
                  </div>
                  <div className="text-right">
                    <div className="font-semibold tabular-nums text-rose-400">
                      {formatCents(cand.amount_cents)}
                    </div>
                    <div className="mt-1">
                      <VarianceBadge variance={cand.variance_type} hasCandidate />
                    </div>
                  </div>
                </div>
              ))}
            </div>

            <div className="flex items-center justify-end gap-2 pt-2 border-t border-[#1F2633]">
              <button
                type="button"
                onClick={() => {
                  setPendingPayload(null);
                  setDuplicateCandidates([]);
                }}
                className="rounded-lg border border-[#1F2633] px-4 py-2 text-sm text-slate-300 hover:bg-[#1A202D]"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={createMutation.isPending}
                onClick={() =>
                  createMutation.mutate({ ...pendingPayload, force_create: true })
                }
                className="rounded-lg bg-amber-500 px-4 py-2 text-sm font-semibold text-[#0B0E14] hover:bg-amber-400"
              >
                Create Anyway
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
