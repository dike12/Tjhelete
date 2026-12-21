import { useMemo } from "react";
import { Check, Cpu, Loader2, Sparkles } from "lucide-react";
import type { ReceiptExtractResponse } from "../api/types";
import { formatCents } from "./format";

interface ExtractionTraceCardProps {
  isRunning: boolean;
  fileName: string | null;
  isPdf: boolean;
  durationMs: number | null;
  extracted: ReceiptExtractResponse | null;
}

interface TraceStep {
  title: string;
  detail: string;
  status: "done" | "running" | "warn" | "wait";
}

function detectParserMeta(rawOcrJson: string | undefined): {
  isDeterministicPdf: boolean;
  label: string;
} {
  if (!rawOcrJson) {
    return { isDeterministicPdf: false, label: "Vision OCR" };
  }
  try {
    const parsed = JSON.parse(rawOcrJson) as Record<string, unknown>;
    if (parsed.parser === "uber_eats_pdf_deterministic") {
      return {
        isDeterministicPdf: true,
        label: "Deterministic PDF Parser (pypdfium2 · 0 LLM calls)",
      };
    }
  } catch {
    // Non-JSON raw payload falls back to Vision OCR label
  }
  return { isDeterministicPdf: false, label: "Vision LLM Receipt Extraction" };
}

/**
 * affectUI-inspired agent/pipeline trace card for Receipt Capture.
 * Shows live progress while extracting, then settles into a verified 3-step trace.
 */
export function ExtractionTraceCard({
  isRunning,
  fileName,
  isPdf,
  durationMs,
  extracted,
}: ExtractionTraceCardProps) {
  const parserMeta = useMemo(
    () => detectParserMeta(extracted?.raw_ocr_json),
    [extracted?.raw_ocr_json],
  );

  if (!isRunning && !extracted) return null;

  const steps: TraceStep[] = isRunning
    ? [
        {
          title: isPdf
            ? "Inspecting PDF text layer & layout"
            : "Preparing receipt image for OCR",
          detail: fileName ? `Reading ${fileName}...` : "Running extraction pipeline...",
          status: "running",
        },
        {
          title: "Penny-Exact Math Verification Gate",
          detail: "Pending subtotal − discount + tax + tip = total check...",
          status: "wait",
        },
        {
          title: "Cleared Bank Candidate Matcher",
          detail: "Pending statement-first duplicate & reconciliation scan...",
          status: "wait",
        },
      ]
    : extracted
      ? [
          {
            title: parserMeta.label,
            detail: `Extracted ${extracted.line_items.length} line ${
              extracted.line_items.length === 1 ? "item" : "items"
            } · ${extracted.merchant_name} (${formatCents(extracted.total_cents, extracted.currency)})`,
            status: "done",
          },
          {
            title: "Penny-Exact Math Verification Gate",
            detail: extracted.math_valid
              ? `Balanced to the exact penny (${formatCents(extracted.total_cents, extracted.currency)})`
              : `Off by ${formatCents(extracted.math_delta_cents, extracted.currency, true)} — review summary or line items below`,
            status: extracted.math_valid ? "done" : "warn",
          },
          {
            title: "Cleared Bank Candidate Matcher",
            detail:
              extracted.matched_bank_candidates.length === 0
                ? "No cleared bank row yet — ready to save as unmatched local entry"
                : (() => {
                    const exact = extracted.matched_bank_candidates.filter(
                      (c) => c.variance_type === "none",
                    );
                    if (exact.length === 1 && exact[0]) {
                      return `Exact match found: ${exact[0].merchant_raw} (${formatCents(exact[0].amount_cents, extracted.currency)})`;
                    }
                    return `${extracted.matched_bank_candidates.length} candidate bank ${
                      extracted.matched_bank_candidates.length === 1 ? "row" : "rows"
                    } found — select one below`;
                  })(),
            status:
              extracted.matched_bank_candidates.length > 0 &&
              extracted.matched_bank_candidates.every((c) => c.variance_type !== "none")
                ? "warn"
                : "done",
          },
        ]
      : [];

  return (
    <div className="animate-panel-fade rounded-2xl border border-white/[0.06] bg-[#12161F] p-4 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-xs font-semibold text-slate-200">
          {parserMeta.isDeterministicPdf && !isRunning ? (
            <Cpu className="w-3.5 h-3.5 text-emerald-400" />
          ) : (
            <Sparkles className="w-3.5 h-3.5 text-sky-400" />
          )}
          <span>Extraction Pipeline Trace</span>
        </div>
        <span className="text-[11px] tabular-nums text-slate-400">
          {isRunning ? (
            <span className="inline-flex items-center gap-1.5 text-sky-400">
              <Loader2 className="w-3 h-3 animate-spin" />
              Running...
            </span>
          ) : (
            <span className="text-emerald-400">
              {durationMs !== null ? `${durationMs} ms` : "Verified"}
              {parserMeta.isDeterministicPdf ? " · 0 LLM calls" : ""}
            </span>
          )}
        </span>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-3 gap-2.5">
        {steps.map((step, idx) => (
          <div
            key={idx}
            className={`flex items-start gap-2.5 rounded-xl border p-3 transition-colors ${
              step.status === "done"
                ? "border-emerald-500/25 bg-[#0B0E14]"
                : step.status === "running"
                  ? "border-sky-500/35 bg-[#0B0E14]"
                  : step.status === "warn"
                    ? "border-amber-500/30 bg-[#0B0E14]"
                    : "border-white/[0.05] bg-[#0B0E14]/60"
            }`}
          >
            <span
              className={`mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[11px] font-bold ${
                step.status === "done"
                  ? "bg-emerald-500/15 text-emerald-400"
                  : step.status === "running"
                    ? "bg-sky-500/15 text-sky-400"
                    : step.status === "warn"
                      ? "bg-amber-500/15 text-amber-400"
                      : "bg-white/[0.06] text-slate-500"
              }`}
            >
              {step.status === "done" ? (
                <Check className="w-3 h-3" />
              ) : step.status === "running" ? (
                <Loader2 className="w-3 h-3 animate-spin" />
              ) : step.status === "warn" ? (
                "!"
              ) : (
                idx + 1
              )}
            </span>
            <div className="min-w-0">
              <div
                className={`text-xs font-medium leading-snug ${
                  step.status === "wait" ? "text-slate-500" : "text-slate-100"
                }`}
              >
                {step.title}
              </div>
              <div className="mt-0.5 text-[11px] leading-snug text-slate-400 break-words">
                {step.detail}
              </div>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
