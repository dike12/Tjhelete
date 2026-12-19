import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { centsToDollarInput, formatCents } from "./format";

type Token =
  | { kind: "num"; value: number }
  | { kind: "op"; value: "+" | "-" | "*" | "/" }
  | { kind: "lparen" }
  | { kind: "rparen" };

function tokenizeArithmetic(expr: string): Token[] | null {
  const tokens: Token[] = [];
  let i = 0;
  const s = expr.replace(/[$,\s]/g, "");
  if (!s) return null;

  while (i < s.length) {
    const ch = s[i] ?? "";
    if ((ch >= "0" && ch <= "9") || ch === ".") {
      let end = i;
      let dotSeen = false;
      while (end < s.length) {
        const c = s[end] ?? "";
        if (c >= "0" && c <= "9") {
          end += 1;
        } else if (c === "." && !dotSeen) {
          dotSeen = true;
          end += 1;
        } else {
          break;
        }
      }
      const raw = s.slice(i, end);
      if (raw === ".") return null;
      const num = Number.parseFloat(raw);
      if (!Number.isFinite(num)) return null;
      tokens.push({ kind: "num", value: num });
      i = end;
      continue;
    }

    if (ch === "+" || ch === "-" || ch === "*" || ch === "/") {
      tokens.push({ kind: "op", value: ch });
      i += 1;
      continue;
    }
    if (ch === "(") {
      tokens.push({ kind: "lparen" });
      i += 1;
      continue;
    }
    if (ch === ")") {
      tokens.push({ kind: "rparen" });
      i += 1;
      continue;
    }
    return null;
  }

  return tokens;
}

/**
 * Deterministic recursive-descent arithmetic evaluator (never uses eval or Function).
 * Supports +, -, *, /, unary +/-, parentheses, and relative leading +N / -N adjustments.
 */
export function evaluateAmountExpressionToCents(
  rawInput: string,
  baseCents: number,
  allowNegative = true,
): number | null {
  const trimmed = rawInput.trim().replace(/[$,\s]/g, "");
  if (!trimmed) return null;

  // Relative adjustment: "+50" adds $50 to baseCents; "-25" subtracts $25 from baseCents
  // (Only when the whole input starts with + or - and baseCents is non-zero or explicit relative)
  let exprToParse = trimmed;
  if (
    (trimmed.startsWith("+") || trimmed.startsWith("-")) &&
    allowNegative &&
    trimmed.length > 1
  ) {
    // Distinguish explicit negative target (e.g. "-50" when baseCents === 0) vs relative ("-25" when baseCents === 50000)
    if (trimmed.startsWith("+") || baseCents !== 0) {
      exprToParse = `${(baseCents / 100).toFixed(2)}${trimmed}`;
    }
  }

  const tokens = tokenizeArithmetic(exprToParse);
  if (!tokens || tokens.length === 0) return null;

  let pos = 0;

  function peek(): Token | undefined {
    return tokens?.[pos];
  }

  function consume(): Token | undefined {
    const tok = tokens?.[pos];
    pos += 1;
    return tok;
  }

  function parseExpression(): number | null {
    let left = parseTerm();
    if (left === null) return null;
    while (true) {
      const next = peek();
      if (next?.kind === "op" && (next.value === "+" || next.value === "-")) {
        consume();
        const right = parseTerm();
        if (right === null) return null;
        left = next.value === "+" ? left + right : left - right;
      } else {
        break;
      }
    }
    return left;
  }

  function parseTerm(): number | null {
    let left = parseUnary();
    if (left === null) return null;
    while (true) {
      const next = peek();
      if (next?.kind === "op" && (next.value === "*" || next.value === "/")) {
        consume();
        const right = parseUnary();
        if (right === null) return null;
        if (next.value === "/") {
          if (right === 0) return null;
          left = left / right;
        } else {
          left = left * right;
        }
      } else {
        break;
      }
    }
    return left;
  }

  function parseUnary(): number | null {
    const next = peek();
    if (next?.kind === "op" && (next.value === "+" || next.value === "-")) {
      consume();
      const val = parseUnary();
      if (val === null) return null;
      return next.value === "-" ? -val : val;
    }
    return parsePrimary();
  }

  function parsePrimary(): number | null {
    const tok = peek();
    if (!tok) return null;
    if (tok.kind === "num") {
      consume();
      return tok.value;
    }
    if (tok.kind === "lparen") {
      consume();
      const inner = parseExpression();
      if (inner === null) return null;
      const close = consume();
      if (close?.kind !== "rparen") return null;
      return inner;
    }
    return null;
  }

  const result = parseExpression();
  if (result === null || pos !== tokens.length || !Number.isFinite(result)) {
    return null;
  }

  const cents = Math.round(result * 100);
  if (!allowNegative && cents < 0) return null;
  return cents;
}

interface InlineAmountInputProps {
  valueCents: number;
  onCommit: (nextCents: number) => void;
  disabled?: boolean;
  allowNegative?: boolean;
  ariaLabel?: string;
  className?: string;
}

export function InlineAmountInput({
  valueCents,
  onCommit,
  disabled = false,
  allowNegative = true,
  ariaLabel = "Amount",
  className = "",
}: InlineAmountInputProps) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [invalid, setInvalid] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (editing && inputRef.current) {
      inputRef.current.focus();
      inputRef.current.select();
    }
  }, [editing]);

  function startEditing() {
    if (disabled) return;
    setDraft(centsToDollarInput(valueCents));
    setInvalid(false);
    setEditing(true);
  }

  function cancel() {
    setEditing(false);
    setInvalid(false);
  }

  function commit() {
    const evaluated = evaluateAmountExpressionToCents(draft, valueCents, allowNegative);
    if (evaluated === null) {
      setInvalid(true);
      return;
    }
    setEditing(false);
    setInvalid(false);
    if (evaluated !== valueCents) {
      onCommit(evaluated);
    }
  }

  function handleKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === "Enter") {
      e.preventDefault();
      commit();
    } else if (e.key === "Escape") {
      e.preventDefault();
      cancel();
    }
  }

  if (!editing) {
    return (
      <button
        type="button"
        disabled={disabled}
        onClick={startEditing}
        aria-label={ariaLabel}
        title="Click to edit (supports +50, -25, 150*2, 500/2)"
        className={`rounded-md border border-transparent hover:border-[#2A3446] hover:bg-[#171C27] px-2 py-1 text-right text-sm tabular-nums transition-colors disabled:opacity-50 ${
          valueCents === 0 ? "text-slate-500" : "text-slate-100 font-medium"
        } ${className}`}
      >
        {formatCents(valueCents)}
      </button>
    );
  }

  return (
    <input
      ref={inputRef}
      type="text"
      inputMode="decimal"
      value={draft}
      aria-label={ariaLabel}
      onChange={(e) => {
        setDraft(e.target.value);
        setInvalid(false);
      }}
      onBlur={commit}
      onKeyDown={handleKeyDown}
      placeholder="e.g. 550 or +50"
      className={`w-28 rounded-md border bg-[#0B0E14] px-2 py-1 text-right text-sm text-slate-100 tabular-nums focus:outline-none ${
        invalid
          ? "border-rose-500 ring-1 ring-rose-500/40"
          : "border-emerald-500/70 ring-1 ring-emerald-500/30"
      } ${className}`}
    />
  );
}
