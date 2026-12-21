import { useEffect, useRef, useState } from "react";
import { formatCents } from "./format";

interface NumberTickerProps {
  valueCents: number;
  currency?: string;
  signed?: boolean;
  durationMs?: number;
  className?: string;
}

/**
 * beUI-inspired smooth animated currency counter with tabular numerals.
 * Respects prefers-reduced-motion and snaps crisply to exact cents.
 */
export function NumberTicker({
  valueCents,
  currency = "CAD",
  signed = false,
  durationMs = 380,
  className = "",
}: NumberTickerProps) {
  const [displayCents, setDisplayCents] = useState<number>(valueCents);
  const previousRef = useRef<number>(valueCents);

  useEffect(() => {
    const startVal = previousRef.current;
    const endVal = valueCents;
    if (startVal === endVal) return;

    const prefersReduced =
      typeof window !== "undefined" &&
      window.matchMedia &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    if (prefersReduced || durationMs <= 0) {
      previousRef.current = endVal;
      setDisplayCents(endVal);
      return;
    }

    let frameId = 0;
    const startTime = performance.now();

    const tick = (now: number) => {
      const elapsed = now - startTime;
      const t = Math.min(1, elapsed / durationMs);
      // Cubic ease-out for calm settling
      const eased = 1 - Math.pow(1 - t, 3);
      const current = Math.round(startVal + (endVal - startVal) * eased);
      setDisplayCents(current);
      if (t < 1) {
        frameId = window.requestAnimationFrame(tick);
      } else {
        previousRef.current = endVal;
        setDisplayCents(endVal);
      }
    };

    frameId = window.requestAnimationFrame(tick);
    return () => {
      window.cancelAnimationFrame(frameId);
      previousRef.current = endVal;
    };
  }, [valueCents, durationMs]);

  return (
    <span className={`tabular-nums ${className}`}>
      {formatCents(displayCents, currency, signed)}
    </span>
  );
}
