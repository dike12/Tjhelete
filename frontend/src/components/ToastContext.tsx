import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { AlertTriangle, Check, Info, X } from "lucide-react";

export type ToastTone = "success" | "info" | "warning" | "error";

export interface ToastAction {
  label: string;
  onClick: () => void;
}

export interface ToastOptions {
  message: string;
  detail?: string;
  tone?: ToastTone;
  durationMs?: number;
  action?: ToastAction;
}

interface ToastItem extends Required<Pick<ToastOptions, "message" | "tone">> {
  id: number;
  detail?: string;
  action?: ToastAction;
}

interface ToastContextValue {
  pushToast: (options: ToastOptions | string) => void;
  dismissToast: (id: number) => void;
}

const ToastContext = createContext<ToastContextValue | null>(null);

const TONE_STYLES: Record<
  ToastTone,
  { border: string; iconBg: string; iconColor: string }
> = {
  success: {
    border: "border-emerald-500/35",
    iconBg: "bg-emerald-500/15",
    iconColor: "text-emerald-400",
  },
  info: {
    border: "border-sky-500/35",
    iconBg: "bg-sky-500/15",
    iconColor: "text-sky-400",
  },
  warning: {
    border: "border-amber-500/35",
    iconBg: "bg-amber-500/15",
    iconColor: "text-amber-400",
  },
  error: {
    border: "border-rose-500/40",
    iconBg: "bg-rose-500/15",
    iconColor: "text-rose-400",
  },
};

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const nextIdRef = useRef(1);
  const timersRef = useRef<Map<number, number>>(new Map());

  const dismissToast = useCallback((id: number) => {
    const timer = timersRef.current.get(id);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      timersRef.current.delete(id);
    }
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const pushToast = useCallback(
    (input: ToastOptions | string) => {
      const opts: ToastOptions = typeof input === "string" ? { message: input } : input;
      const id = nextIdRef.current++;
      const durationMs = opts.durationMs ?? (opts.tone === "error" ? 4500 : 3200);
      const item: ToastItem = {
        id,
        message: opts.message,
        detail: opts.detail,
        tone: opts.tone ?? "success",
        action: opts.action,
      };
      setToasts((prev) => [...prev.slice(-3), item]);
      const timer = window.setTimeout(() => {
        timersRef.current.delete(id);
        setToasts((prev) => prev.filter((t) => t.id !== id));
      }, durationMs);
      timersRef.current.set(id, timer);
    },
    [],
  );

  useEffect(() => {
    const timers = timersRef.current;
    return () => {
      for (const t of timers.values()) {
        window.clearTimeout(t);
      }
      timers.clear();
    };
  }, []);

  const value = useMemo<ToastContextValue>(
    () => ({ pushToast, dismissToast }),
    [pushToast, dismissToast],
  );

  return (
    <ToastContext.Provider value={value}>
      {children}
      {/* beUI-inspired floating toast stack (safe above mobile bottom nav) */}
      <div
        aria-live="polite"
        aria-atomic="false"
        className="pointer-events-none fixed bottom-20 md:bottom-5 inset-x-4 sm:inset-x-auto sm:right-5 z-[70] flex flex-col items-center sm:items-end gap-2 sm:max-w-sm"
      >
        {toasts.map((toast) => {
          const style = TONE_STYLES[toast.tone];
          return (
            <div
              key={toast.id}
              role="status"
              className={`pointer-events-auto animate-toast-in flex items-center gap-2.5 rounded-2xl border ${style.border} bg-[#131B24]/95 backdrop-blur-md px-3.5 py-2.5 text-xs text-slate-100 shadow-2xl shadow-black/60`}
            >
              <span
                className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-full ${style.iconBg} ${style.iconColor}`}
              >
                {toast.tone === "success" ? (
                  <Check className="w-3 h-3" />
                ) : toast.tone === "info" ? (
                  <Info className="w-3 h-3" />
                ) : (
                  <AlertTriangle className="w-3 h-3" />
                )}
              </span>

              <div className="min-w-0 flex-1">
                <div className="font-medium leading-snug text-slate-100">{toast.message}</div>
                {toast.detail && (
                  <div className="text-[11px] text-slate-400 leading-snug mt-0.5 truncate">
                    {toast.detail}
                  </div>
                )}
              </div>

              {toast.action && (
                <button
                  type="button"
                  onClick={() => {
                    toast.action?.onClick();
                    dismissToast(toast.id);
                  }}
                  className="shrink-0 rounded-full border border-white/[0.1] bg-white/[0.06] px-2.5 py-0.5 text-[11px] font-medium text-slate-200 hover:bg-white/[0.12] transition-colors"
                >
                  {toast.action.label}
                </button>
              )}

              <button
                type="button"
                onClick={() => dismissToast(toast.id)}
                aria-label="Dismiss notification"
                className="shrink-0 rounded-full p-0.5 text-slate-500 hover:text-slate-200 transition-colors"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          );
        })}
      </div>
    </ToastContext.Provider>
  );
}

export function useToast(): ToastContextValue {
  const ctx = useContext(ToastContext);
  if (!ctx) {
    throw new Error("useToast must be used inside a ToastProvider");
  }
  return ctx;
}
