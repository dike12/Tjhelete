import { useEffect, useState, type ReactNode } from "react";
import { NavLink, useLocation, useNavigate } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import {
  Camera,
  ChevronLeft,
  ChevronRight,
  FileSpreadsheet,
  GitCompareArrows,
  HelpCircle,
  ListOrdered,
  MoreHorizontal,
  Receipt,
  Wallet,
  WifiOff,
  X,
} from "lucide-react";
import { api } from "../api/client";
import { useBudgetLegend } from "./BudgetLegendContext";
import { TjheleteLogo } from "./TjheleteLogo";

interface NavItem {
  to: string;
  label: string;
  icon: typeof ListOrdered;
  showBadge?: boolean;
}

const NAV_ITEMS: NavItem[] = [
  { to: "/", label: "Ledger", icon: ListOrdered },
  { to: "/budget", label: "Budget", icon: Wallet },
  { to: "/capture", label: "Capture", icon: Camera },
  { to: "/receipts", label: "Receipts", icon: Receipt },
  { to: "/statements", label: "Statements", icon: FileSpreadsheet },
  { to: "/reconcile", label: "Reconcile", icon: GitCompareArrows, showBadge: true },
];

export function Layout({ children }: { children: ReactNode }) {
  const [collapsed, setCollapsed] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [isOffline, setIsOffline] = useState<boolean>(
    () => typeof navigator !== "undefined" && !navigator.onLine,
  );
  const { openLegend } = useBudgetLegend();
  const location = useLocation();
  const navigate = useNavigate();

  const queueQuery = useQuery({
    queryKey: ["reconciliation-queue"],
    queryFn: () => api.listQueue(),
    refetchInterval: 30_000,
  });

  const pendingCount = queueQuery.data?.length ?? 0;
  const isMoreRoute =
    location.pathname.startsWith("/reconcile") || location.pathname.startsWith("/statements");

  useEffect(() => {
    function handleOnline() {
      setIsOffline(false);
    }
    function handleOffline() {
      setIsOffline(true);
    }
    window.addEventListener("online", handleOnline);
    window.addEventListener("offline", handleOffline);
    return () => {
      window.removeEventListener("online", handleOnline);
      window.removeEventListener("offline", handleOffline);
    };
  }, []);

  useEffect(() => {
    if (!moreOpen) return;
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") {
        setMoreOpen(false);
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [moreOpen]);

  return (
    <div className="min-h-screen bg-[#0B0E14] text-slate-100 flex flex-col md:flex-row">
      {/* Desktop collapsible sidebar */}
      <aside
        className={`hidden md:flex flex-col border-r border-white/[0.06] bg-[#090C11] transition-all duration-150 shrink-0 ${
          collapsed ? "w-16" : "w-56"
        }`}
      >
        <div className="h-14 px-3.5 flex items-center justify-between border-b border-white/[0.06]">
          {!collapsed && (
            <div className="flex items-center gap-2.5 min-w-0">
              <TjheleteLogo size={28} className="shrink-0" />
              <span className="text-sm font-semibold tracking-tight text-slate-100 truncate">
                Tjhelete
              </span>
            </div>
          )}
          <button
            type="button"
            onClick={() => setCollapsed((c) => !c)}
            aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
            className="p-1.5 rounded-lg text-slate-500 hover:text-slate-200 hover:bg-white/[0.04] transition-colors"
          >
            {collapsed ? <ChevronRight className="w-4 h-4" /> : <ChevronLeft className="w-4 h-4" />}
          </button>
        </div>

        <nav className="flex-1 p-2.5 space-y-0.5">
          {NAV_ITEMS.map(({ to, label, icon: Icon, showBadge }) => (
            <NavLink
              key={to}
              to={to}
              end={to === "/"}
              className={({ isActive }) =>
                `flex items-center justify-between gap-2.5 rounded-lg px-3 py-2 text-xs font-medium transition-colors ${
                  isActive
                    ? "bg-white/[0.07] text-slate-100"
                    : "text-slate-400 hover:text-slate-200 hover:bg-white/[0.03]"
                }`
              }
            >
              <span className="flex items-center gap-2.5 min-w-0">
                <Icon className="w-4 h-4 shrink-0 opacity-80" />
                {!collapsed && <span className="truncate">{label}</span>}
              </span>
              {showBadge && pendingCount > 0 && (
                <span className="inline-flex items-center justify-center min-w-[20px] h-5 px-1.5 rounded-full bg-amber-500/15 text-amber-400 text-[11px] font-semibold tabular-nums">
                  {pendingCount}
                </span>
              )}
            </NavLink>
          ))}
        </nav>

        {/* Sidebar footer Legend / Guide shortcut */}
        <div className="p-2.5 border-t border-white/[0.06]">
          <button
            type="button"
            onClick={() => openLegend(null)}
            title="Open Budget & Ledger Legend (?)"
            aria-label="Open Budget & Ledger Legend"
            className="w-full flex items-center justify-between gap-2 rounded-lg px-3 py-2 text-xs font-medium text-slate-400 hover:text-slate-100 hover:bg-white/[0.03] transition-colors"
          >
            <span className="flex items-center gap-2.5 min-w-0">
              <HelpCircle className="w-4 h-4 shrink-0 text-emerald-400/75" />
              {!collapsed && <span className="truncate">Legend / Guide</span>}
            </span>
            {!collapsed && (
              <kbd className="rounded border border-white/[0.08] bg-[#12161F] px-1.5 py-0.5 text-[10px] font-mono text-slate-400">
                ?
              </kbd>
            )}
          </button>
        </div>
      </aside>

      {/* Main content */}
      <div className="flex-1 min-w-0 flex flex-col">
        {/* Persistent top header bar */}
        <header className="sticky top-0 z-20 border-b border-white/[0.06] bg-[#0B0E14]/90 backdrop-blur safe-pt">
          <div className="h-13 px-4 sm:px-7 py-2.5 flex items-center justify-between gap-3">
            <div className="flex items-center gap-2 md:hidden">
              <TjheleteLogo size={26} className="shrink-0" />
              <span className="text-sm font-semibold tracking-tight text-slate-100">Tjhelete</span>
            </div>
            <div className="hidden md:block text-xs text-slate-500">
              Personal Ledger &amp; Budget
            </div>
            <button
              type="button"
              onClick={() => openLegend(null)}
              aria-label="Open Budget & Ledger Legend"
              className="inline-flex items-center gap-1.5 rounded-full border border-white/[0.08] bg-[#12161F] px-2.5 sm:px-3 py-1 text-xs font-medium text-slate-300 hover:border-white/[0.16] hover:text-slate-100 transition-colors"
            >
              <HelpCircle className="w-3.5 h-3.5 text-emerald-400/80" />
              <span className="hidden sm:inline">Legend</span>
              <kbd className="hidden sm:inline-block font-mono text-[10px] text-slate-500">?</kbd>
            </button>
          </div>
          {isOffline && (
            <div
              role="status"
              className="border-t border-amber-500/25 bg-amber-500/10 px-4 py-1.5 text-center text-[11px] font-medium text-amber-300 flex items-center justify-center gap-1.5"
            >
              <WifiOff className="w-3.5 h-3.5 shrink-0" />
              <span>Offline — unable to reach Tjhelete server. Data will refresh once reconnected.</span>
            </div>
          )}
        </header>

        <main className="flex-1 min-w-0 pb-24 md:pb-10">
          <div className="max-w-[1440px] mx-auto px-3.5 sm:px-7 py-4 sm:py-6">{children}</div>
        </main>
      </div>

      {/* Mobile 5-slot bottom nav */}
      <nav
        aria-label="Mobile navigation"
        className="md:hidden fixed bottom-0 inset-x-0 z-30 border-t border-white/[0.06] bg-[#0F131C]/95 backdrop-blur safe-pb"
      >
        <div className="grid grid-cols-5 items-center h-16 px-1">
          <NavLink
            to="/"
            end
            onClick={() => setMoreOpen(false)}
            className={({ isActive }) =>
              `flex flex-col items-center justify-center gap-1 text-[10px] font-medium transition-colors ${
                isActive && !moreOpen ? "text-emerald-400" : "text-slate-400"
              }`
            }
          >
            <ListOrdered className="w-5 h-5" />
            <span>Ledger</span>
          </NavLink>

          <NavLink
            to="/budget"
            onClick={() => setMoreOpen(false)}
            className={({ isActive }) =>
              `flex flex-col items-center justify-center gap-1 text-[10px] font-medium transition-colors ${
                isActive && !moreOpen ? "text-emerald-400" : "text-slate-400"
              }`
            }
          >
            <Wallet className="w-5 h-5" />
            <span>Budget</span>
          </NavLink>

          <NavLink
            to="/capture"
            onClick={() => setMoreOpen(false)}
            className={({ isActive }) =>
              `flex flex-col items-center justify-center gap-1 text-[10px] font-medium transition-colors ${
                isActive && !moreOpen ? "text-emerald-400" : "text-slate-400"
              }`
            }
          >
            <span className="flex h-8 w-11 items-center justify-center rounded-full bg-emerald-500 text-[#0B0E14] shadow-[0_4px_14px_rgba(16,185,129,0.28)]">
              <Camera className="w-4 h-4" />
            </span>
            <span>Capture</span>
          </NavLink>

          <NavLink
            to="/receipts"
            onClick={() => setMoreOpen(false)}
            className={({ isActive }) =>
              `flex flex-col items-center justify-center gap-1 text-[10px] font-medium transition-colors ${
                isActive && !moreOpen ? "text-emerald-400" : "text-slate-400"
              }`
            }
          >
            <Receipt className="w-5 h-5" />
            <span>Receipts</span>
          </NavLink>

          <button
            type="button"
            onClick={() => setMoreOpen((open) => !open)}
            aria-expanded={moreOpen}
            aria-label="More navigation options"
            className={`relative flex flex-col items-center justify-center gap-1 text-[10px] font-medium transition-colors ${
              moreOpen || isMoreRoute ? "text-emerald-400" : "text-slate-400"
            }`}
          >
            <MoreHorizontal className="w-5 h-5" />
            <span>More</span>
            {pendingCount > 0 && (
              <span
                aria-label={`${pendingCount} pending reconciliation items`}
                className="absolute top-1.5 right-4 h-2 w-2 rounded-full bg-amber-400 ring-2 ring-[#0F131C]"
              />
            )}
          </button>
        </div>
      </nav>

      {/* Mobile "More" Bottom Sheet */}
      {moreOpen && (
        <div className="md:hidden fixed inset-0 z-40 flex items-end">
          <div
            className="animate-backdrop-fade fixed inset-0 bg-black/60 backdrop-blur-[2px]"
            onClick={() => setMoreOpen(false)}
            aria-hidden="true"
          />
          <div
            role="dialog"
            aria-modal="true"
            aria-label="More options"
            className="animate-sheet-responsive relative z-10 w-full rounded-t-3xl border-t border-white/[0.1] bg-[#0F131C] shadow-2xl safe-pb"
          >
            <div className="mx-auto mt-2.5 mb-1 h-1 w-9 rounded-full bg-white/[0.18]" />
            <div className="flex items-center justify-between px-5 py-3 border-b border-white/[0.06]">
              <h2 className="text-sm font-semibold text-slate-100">More</h2>
              <button
                type="button"
                onClick={() => setMoreOpen(false)}
                aria-label="Close more menu"
                className="rounded-full p-1.5 text-slate-400 hover:bg-white/[0.06] hover:text-slate-100"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-4 space-y-2.5">
              <button
                type="button"
                onClick={() => {
                  setMoreOpen(false);
                  navigate("/reconcile");
                }}
                className="w-full flex items-center justify-between gap-3 rounded-2xl border border-white/[0.06] bg-[#12161F] px-4 py-3.5 text-left text-sm font-medium text-slate-100 active:bg-white/[0.05]"
              >
                <span className="flex items-center gap-3">
                  <GitCompareArrows className="w-4 h-4 text-slate-400" />
                  <span>Reconcile Queue</span>
                </span>
                {pendingCount > 0 ? (
                  <span className="rounded-full bg-amber-500/15 px-2.5 py-0.5 text-xs font-semibold text-amber-400 tabular-nums">
                    {pendingCount} pending
                  </span>
                ) : (
                  <ChevronRight className="w-4 h-4 text-slate-500" />
                )}
              </button>

              <button
                type="button"
                onClick={() => {
                  setMoreOpen(false);
                  navigate("/statements");
                }}
                className="w-full flex items-center justify-between gap-3 rounded-2xl border border-white/[0.06] bg-[#12161F] px-4 py-3.5 text-left text-sm font-medium text-slate-100 active:bg-white/[0.05]"
              >
                <span className="flex items-center gap-3">
                  <FileSpreadsheet className="w-4 h-4 text-slate-400" />
                  <span>Statements &amp; Account Balances</span>
                </span>
                <ChevronRight className="w-4 h-4 text-slate-500" />
              </button>

              <button
                type="button"
                onClick={() => {
                  setMoreOpen(false);
                  openLegend(null);
                }}
                className="w-full flex items-center justify-between gap-3 rounded-2xl border border-white/[0.06] bg-[#12161F] px-4 py-3.5 text-left text-sm font-medium text-slate-100 active:bg-white/[0.05]"
              >
                <span className="flex items-center gap-3">
                  <HelpCircle className="w-4 h-4 text-emerald-400/80" />
                  <span>Budget &amp; Ledger Legend</span>
                </span>
                <ChevronRight className="w-4 h-4 text-slate-500" />
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
