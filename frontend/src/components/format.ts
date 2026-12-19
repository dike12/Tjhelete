const SHORT_MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

export function formatCents(cents: number, currency = "CAD", showPlus = false): string {
  const negative = cents < 0;
  const absCents = Math.abs(cents);
  const dollars = Math.floor(absCents / 100);
  const rem = absCents % 100;
  const formatted = `${dollars.toLocaleString("en-CA")}.${String(rem).padStart(2, "0")}`;
  const prefix = negative ? "-" : showPlus && cents > 0 ? "+" : "";
  const code = currency.toUpperCase() === "CAD" ? "$" : `${currency.toUpperCase()} $`;
  return `${prefix}${code}${formatted}`;
}

export function centsToDollarInput(cents: number): string {
  const negative = cents < 0;
  const abs = Math.abs(cents);
  const dollars = Math.floor(abs / 100);
  const rem = abs % 100;
  return `${negative ? "-" : ""}${dollars}.${String(rem).padStart(2, "0")}`;
}

export function parseDollarsToCents(input: string): number | null {
  const cleaned = input.trim().replace(/[$,\s]/g, "");
  if (!cleaned) return null;
  const match = /^([+-]?)(\d+)(?:\.(\d{0,2}))?$/.exec(cleaned);
  if (!match) return null;
  const sign = match[1] === "-" ? -1 : 1;
  const whole = Number.parseInt(match[2] ?? "0", 10);
  const fracRaw = (match[3] ?? "").padEnd(2, "0");
  const frac = Number.parseInt(fracRaw, 10);
  return sign * (whole * 100 + frac);
}

export function formatIsoDate(iso: string | null | undefined): string {
  if (!iso) return "—";
  const parts = iso.slice(0, 10).split("-");
  const monthIdx = Number.parseInt(parts[1] ?? "1", 10) - 1;
  const day = Number.parseInt(parts[2] ?? "1", 10);
  const monthLabel = SHORT_MONTHS[monthIdx] ?? "Jan";
  return `${monthLabel} ${day}`;
}

export function formatIsoDateWithYear(iso: string | null | undefined): string {
  if (!iso) return "—";
  const parts = iso.slice(0, 10).split("-");
  const year = parts[0] ?? "";
  return `${formatIsoDate(iso)}, ${year}`;
}

export function todayIso(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function currentCycleKey(): string {
  const now = new Date();
  let year = now.getFullYear();
  let month = now.getMonth() + 1;
  if (now.getDate() >= 28) {
    if (month === 12) {
      year += 1;
      month = 1;
    } else {
      month += 1;
    }
  }
  return `${year}-${String(month).padStart(2, "0")}`;
}

export function shiftCycleKey(cycleKey: string, deltaMonths: number): string {
  const parts = cycleKey.split("-");
  const year = Number.parseInt(parts[0] ?? "2026", 10);
  const month = Number.parseInt(parts[1] ?? "1", 10);
  const totalMonths = year * 12 + (month - 1) + deltaMonths;
  const nextYear = Math.floor(totalMonths / 12);
  const nextMonth = (totalMonths % 12) + 1;
  return `${nextYear}-${String(nextMonth).padStart(2, "0")}`;
}
