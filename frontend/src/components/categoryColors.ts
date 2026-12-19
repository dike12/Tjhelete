const NAMED_CATEGORY_COLORS: Record<string, string> = {
  rent: "#34D399",
  housing: "#34D399",
  mortgage: "#34D399",
  groceries: "#38BDF8",
  food: "#38BDF8",
  dining: "#A78BFA",
  entertainment: "#A78BFA",
  transit: "#818CF8",
  transport: "#818CF8",
  internet: "#60A5FA",
  phone: "#60A5FA",
  hydro: "#FBBF24",
  utilities: "#FBBF24",
  household: "#2DD4BF",
  hair: "#F59E0B",
  skin: "#F472B6",
  misc: "#FB7185",
  "emergency fund": "#34D399",
  savings: "#34D399",
  gemini: "#818CF8",
  "open router": "#818CF8",
  infrastructure: "#60A5FA",
};

const FALLBACK_PALETTE = [
  "#38BDF8",
  "#34D399",
  "#A78BFA",
  "#818CF8",
  "#FBBF24",
  "#2DD4BF",
  "#F472B6",
  "#60A5FA",
] as const;

export function getCategoryDotColor(name: string | null | undefined): string {
  if (!name) return "#64748B";
  const key = name.trim().toLowerCase();
  const direct = NAMED_CATEGORY_COLORS[key];
  if (direct) return direct;
  let hash = 0;
  for (let i = 0; i < key.length; i += 1) {
    hash = (hash * 31 + key.charCodeAt(i)) >>> 0;
  }
  return FALLBACK_PALETTE[hash % FALLBACK_PALETTE.length] ?? "#38BDF8";
}
