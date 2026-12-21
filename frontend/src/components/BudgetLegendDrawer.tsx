import { useEffect, useMemo, useRef, useState } from "react";
import { BookOpen, Search, X } from "lucide-react";
import {
  BUDGET_LEGEND_SECTIONS,
  type LegendSection,
  type LegendSectionId,
} from "../content/budgetLegend";

export interface BudgetLegendDrawerProps {
  isOpen: boolean;
  onClose: () => void;
  initialSectionId?: LegendSectionId | null;
}

export function BudgetLegendDrawer({
  isOpen,
  onClose,
  initialSectionId = null,
}: BudgetLegendDrawerProps) {
  const [search, setSearch] = useState("");
  const [highlightedSectionId, setHighlightedSectionId] = useState<LegendSectionId | null>(null);
  const sectionRefs = useRef<Partial<Record<LegendSectionId, HTMLElement | null>>>({});
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  // Close cleanly on Escape
  useEffect(() => {
    if (!isOpen) return;
    function handleKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    }
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isOpen, onClose]);

  // Reset search when opened with a deep-link section, scroll smoothly & highlight for 1.5s
  useEffect(() => {
    if (!isOpen) {
      setHighlightedSectionId(null);
      return;
    }

    if (initialSectionId) {
      setSearch("");
      setHighlightedSectionId(initialSectionId);
      const scrollTimer = window.setTimeout(() => {
        const el = sectionRefs.current[initialSectionId];
        el?.scrollIntoView({ behavior: "smooth", block: "start" });
      }, 40);
      const clearHighlightTimer = window.setTimeout(() => {
        setHighlightedSectionId((cur) => (cur === initialSectionId ? null : cur));
      }, 1500);
      return () => {
        window.clearTimeout(scrollTimer);
        window.clearTimeout(clearHighlightTimer);
      };
    }

    const focusTimer = window.setTimeout(() => {
      searchInputRef.current?.focus();
    }, 50);
    return () => window.clearTimeout(focusTimer);
  }, [isOpen, initialSectionId]);

  const filteredSections = useMemo<LegendSection[]>(() => {
    const q = search.trim().toLowerCase();
    if (!q) return BUDGET_LEGEND_SECTIONS;

    return BUDGET_LEGEND_SECTIONS.map((section) => {
      const sectionMatches =
        section.title.toLowerCase().includes(q) ||
        section.subtitle.toLowerCase().includes(q) ||
        section.shortLabel.toLowerCase().includes(q);
      if (sectionMatches) return section;

      const matchingItems = section.items.filter(
        (item) =>
          item.term.toLowerCase().includes(q) ||
          item.description.toLowerCase().includes(q) ||
          (item.example?.toLowerCase().includes(q) ?? false) ||
          (item.note?.toLowerCase().includes(q) ?? false) ||
          item.keywords.some((kw) => kw.toLowerCase().includes(q)) ||
          (item.badges?.some((b) => b.label.toLowerCase().includes(q)) ?? false),
      );
      return { ...section, items: matchingItems };
    }).filter((section) => section.items.length > 0);
  }, [search]);

  function handleJumpToSection(sectionId: LegendSectionId) {
    setSearch("");
    setHighlightedSectionId(sectionId);
    window.setTimeout(() => {
      const el = sectionRefs.current[sectionId];
      el?.scrollIntoView({ behavior: "smooth", block: "start" });
    }, 20);
    window.setTimeout(() => {
      setHighlightedSectionId((cur) => (cur === sectionId ? null : cur));
    }, 1500);
  }

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-end md:items-stretch md:justify-end">
      {/* Backdrop */}
      <div
        className="animate-backdrop-fade fixed inset-0 bg-black/60 backdrop-blur-[2px]"
        onClick={onClose}
        aria-hidden="true"
      />

      {/* Slide-over Dialog Panel (bottom sheet on phone, right drawer on desktop) */}
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="budget-legend-title"
        className="animate-sheet-responsive relative z-10 flex max-h-[88dvh] md:max-h-none md:h-full w-full md:max-w-xl flex-col rounded-t-3xl md:rounded-none border-t md:border-t-0 md:border-l border-white/[0.1] md:border-white/[0.08] bg-[#0F131B] text-slate-100 shadow-2xl overflow-hidden"
      >
        <div className="md:hidden mx-auto mt-2.5 mb-0.5 h-1 w-9 rounded-full bg-white/[0.18] shrink-0" />
        {/* Top Header */}
        <div className="border-b border-white/[0.06] bg-[#0B0E14]/70 px-5 sm:px-6 pt-3 md:pt-5 pb-3.5 md:pb-4 space-y-3 shrink-0">
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-3 min-w-0">
              <div className="h-8 w-8 rounded-full bg-white/[0.05] border border-white/[0.08] flex items-center justify-center text-emerald-400 shrink-0">
                <BookOpen className="w-4 h-4" />
              </div>
              <div className="min-w-0">
                <h2
                  id="budget-legend-title"
                  className="text-base font-semibold tracking-tight text-slate-100 truncate"
                >
                  Budget &amp; Ledger Legend
                </h2>
                <p className="hidden md:block text-[11px] text-slate-500 mt-0.5">
                  Press <kbd className="rounded border border-white/[0.08] bg-white/[0.04] px-1.5 py-0.5 text-[10px] font-mono text-slate-300">?</kbd> anywhere to toggle · <kbd className="rounded border border-white/[0.08] bg-white/[0.04] px-1.5 py-0.5 text-[10px] font-mono text-slate-300">Esc</kbd> to close
                </p>
                <p className="md:hidden text-[11px] text-slate-500 mt-0.5">
                  Terms, examples &amp; status guide
                </p>
              </div>
            </div>

            <button
              type="button"
              onClick={onClose}
              aria-label="Close Budget & Ledger Legend"
              className="rounded-full p-2 text-slate-400 hover:bg-white/[0.06] hover:text-slate-100 transition-colors"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          {/* Live Keyword Search */}
          <div className="relative">
            <Search className="w-4 h-4 text-slate-500 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              ref={searchInputRef}
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search terms, statuses, or policies (e.g. pacing, sweep, cutover, stale)..."
              aria-label="Search legend terms"
              className="w-full rounded-xl border border-white/[0.08] bg-[#12161F] pl-10 pr-8 py-2 text-xs text-slate-100 placeholder:text-slate-500 focus:border-white/[0.18] focus:outline-none"
            />
            {search && (
              <button
                type="button"
                onClick={() => setSearch("")}
                aria-label="Clear legend search"
                className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-500 hover:text-slate-200"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>

          {/* Horizontal Quick-Jump Section Pills */}
          <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5">
            {BUDGET_LEGEND_SECTIONS.map((sec) => {
              const isHighlighted = highlightedSectionId === sec.id;
              return (
                <button
                  key={sec.id}
                  type="button"
                  onClick={() => handleJumpToSection(sec.id)}
                  className={`shrink-0 rounded-full border px-3 py-1 text-[11px] font-medium transition-colors ${
                    isHighlighted
                      ? "border-emerald-500/30 bg-emerald-500/15 text-emerald-300"
                      : "border-white/[0.07] bg-white/[0.03] text-slate-400 hover:bg-white/[0.07] hover:text-slate-100"
                  }`}
                >
                  {sec.shortLabel}
                </button>
              );
            })}
          </div>
        </div>

        {/* Scrollable Sections Body */}
        <div className="flex-1 overflow-y-auto px-6 py-5 space-y-4">
          {filteredSections.length === 0 ? (
            <div className="rounded-2xl border border-white/[0.06] bg-[#12161F] p-8 text-center space-y-2">
              <p className="text-sm text-slate-300">
                No legend terms match &ldquo;{search}&rdquo;.
              </p>
              <button
                type="button"
                onClick={() => setSearch("")}
                className="text-xs font-medium text-emerald-400 hover:text-emerald-300"
              >
                Clear search filter
              </button>
            </div>
          ) : (
            filteredSections.map((section) => {
              const isHighlighted = highlightedSectionId === section.id;
              return (
                <section
                  key={section.id}
                  id={`legend-section-${section.id}`}
                  ref={(el) => {
                    sectionRefs.current[section.id] = el;
                  }}
                  className={`scroll-mt-4 rounded-2xl border bg-[#12161F] p-5 space-y-3 transition-all duration-300 ${
                    isHighlighted
                      ? "border-emerald-400/50 ring-1 ring-emerald-500/30 shadow-[0_0_24px_rgba(16,185,129,0.10)]"
                      : "border-white/[0.06]"
                  }`}
                >
                  <div>
                    <h3 className="text-sm font-semibold tracking-tight text-slate-100">
                      {section.title}
                    </h3>
                    <p className="text-xs text-slate-400 mt-0.5">{section.subtitle}</p>
                  </div>

                  <div className="divide-y divide-white/[0.05]">
                    {section.items.map((item) => (
                      <div key={item.id} className="py-3.5 first:pt-1.5 last:pb-0 space-y-1.5">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-xs font-medium text-slate-100">{item.term}</span>
                          {item.badges?.map((badge) =>
                            badge.dotClassName ? (
                              <span
                                key={`${item.id}-${badge.label}`}
                                className={`inline-flex items-center gap-1.5 rounded-full bg-white/[0.04] px-2.5 py-0.5 text-[11px] font-medium text-slate-300 ${badge.className ?? ""}`}
                              >
                                <span
                                  className={`h-1.5 w-1.5 rounded-full shrink-0 ${badge.dotClassName}`}
                                />
                                {badge.label}
                              </span>
                            ) : (
                              <span
                                key={`${item.id}-${badge.label}`}
                                className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-[11px] font-medium tabular-nums ${badge.className ?? "border-white/[0.08] bg-white/[0.04] text-slate-300"}`}
                              >
                                {badge.label}
                              </span>
                            ),
                          )}
                        </div>
                        <p className="text-xs leading-relaxed text-slate-400">{item.description}</p>
                        {item.example && (
                          <p className="border-l-2 border-emerald-500/35 pl-3 text-[11px] leading-relaxed text-slate-300/90">
                            <span className="font-medium text-emerald-400/90 mr-1.5">Example:</span>
                            {item.example}
                          </p>
                        )}
                        {item.note && (
                          <p className="rounded-xl border border-white/[0.06] bg-white/[0.025] px-3 py-2 text-[11px] leading-relaxed text-slate-300">
                            {item.note}
                          </p>
                        )}
                      </div>
                    ))}
                  </div>
                </section>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}
