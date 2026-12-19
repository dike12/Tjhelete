import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import { HelpCircle } from "lucide-react";
import type { LegendSectionId } from "../content/budgetLegend";
import { BudgetLegendDrawer } from "./BudgetLegendDrawer";

interface BudgetLegendContextValue {
  isOpen: boolean;
  openLegend: (sectionId?: LegendSectionId | null) => void;
  closeLegend: () => void;
  toggleLegend: () => void;
}

const BudgetLegendContext = createContext<BudgetLegendContextValue | null>(null);

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName.toLowerCase();
  if (tag === "input" || tag === "textarea" || tag === "select") {
    return true;
  }
  if (target.isContentEditable) return true;
  return Boolean(target.closest("[contenteditable='true'], [contenteditable='']"));
}

export function BudgetLegendProvider({ children }: { children: ReactNode }) {
  const [isOpen, setIsOpen] = useState(false);
  const [sectionId, setSectionId] = useState<LegendSectionId | null>(null);

  const openLegend = useCallback((targetSection: LegendSectionId | null = null) => {
    setSectionId(targetSection);
    setIsOpen(true);
  }, []);

  const closeLegend = useCallback(() => {
    setIsOpen(false);
  }, []);

  const toggleLegend = useCallback(() => {
    setIsOpen((prev) => {
      if (prev) return false;
      setSectionId(null);
      return true;
    });
  }, []);

  // Global '?' (Shift + /) shortcut — strictly ignored inside editable inputs
  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent) {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (isEditableTarget(e.target)) return;
      if (e.key === "?" || (e.shiftKey && e.key === "/")) {
        e.preventDefault();
        toggleLegend();
      }
    }
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [toggleLegend]);

  const value = useMemo<BudgetLegendContextValue>(
    () => ({ isOpen, openLegend, closeLegend, toggleLegend }),
    [isOpen, openLegend, closeLegend, toggleLegend],
  );

  return (
    <BudgetLegendContext.Provider value={value}>
      {children}
      <BudgetLegendDrawer
        isOpen={isOpen}
        onClose={closeLegend}
        initialSectionId={sectionId}
      />
    </BudgetLegendContext.Provider>
  );
}

export function useBudgetLegend(): BudgetLegendContextValue {
  const ctx = useContext(BudgetLegendContext);
  if (!ctx) {
    throw new Error("useBudgetLegend must be used inside BudgetLegendProvider");
  }
  return ctx;
}

export function LegendHelpButton({
  sectionId,
  label,
  className = "",
}: {
  sectionId: LegendSectionId;
  label: string;
  className?: string;
}) {
  const { openLegend } = useBudgetLegend();

  return (
    <button
      type="button"
      onClick={(e) => {
        e.stopPropagation();
        openLegend(sectionId);
      }}
      title={label}
      aria-label={label}
      className={`inline-flex items-center justify-center rounded-full p-0.5 text-slate-500 hover:text-emerald-400 hover:bg-emerald-500/10 transition-colors ${className}`}
    >
      <HelpCircle className="w-3.5 h-3.5" />
    </button>
  );
}
