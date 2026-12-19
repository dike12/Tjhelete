export const LEGEND_SECTION_IDS = {
  ROLLOVER_POLICIES: "rollover-policies",
  CATEGORY_TARGETS: "category-targets",
  GROUPS_AND_PLAN: "groups-and-plan",
  CYCLES_AND_INCOME: "cycles-and-income",
  RESERVES_AND_BADGES: "reserves-and-badges",
} as const;

export type LegendSectionId = (typeof LEGEND_SECTION_IDS)[keyof typeof LEGEND_SECTION_IDS];

export interface LegendBadge {
  label: string;
  className?: string;
  dotClassName?: string;
}

export interface LegendItem {
  id: string;
  term: string;
  badges?: LegendBadge[];
  description: string;
  example?: string;
  note?: string;
  keywords: string[];
}

export interface LegendSection {
  id: LegendSectionId;
  shortLabel: string;
  title: string;
  subtitle: string;
  items: LegendItem[];
}

export const BUDGET_LEGEND_SECTIONS: LegendSection[] = [
  {
    id: LEGEND_SECTION_IDS.ROLLOVER_POLICIES,
    shortLabel: "Rollovers",
    title: "Rollover Policies (Accumulate vs. Sweep)",
    subtitle: "Control what happens to unused positive envelope cash when a 28th–27th cycle closes.",
    items: [
      {
        id: "rollover-accumulate",
        term: "Accumulate",
        badges: [
          {
            label: "Accumulate",
            className: "bg-indigo-500/10 text-indigo-300 border-indigo-500/20",
          },
        ],
        description:
          "Unused positive cash automatically carries forward into the next 28th–27th cycle's Available balance. Best for sinking funds, Travel, Emergency Fund, and irregular expenses.",
        example:
          "You put $200/cycle into Travel and spend $0 in November → December starts with $200 rolled over, so adding another $200 gives you $400 available.",
        keywords: ["accumulate", "rollover", "carry forward", "sinking fund", "travel", "emergency"],
      },
      {
        id: "rollover-sweep",
        term: "Sweep",
        badges: [
          {
            label: "Sweep",
            className: "bg-amber-500/10 text-amber-300 border-amber-500/20",
          },
        ],
        description:
          "Unused positive cash is surfaced in the cycle Closeout Checklist so you can move leftovers in 1 click into a Savings/Investing envelope at cycle close. Best for monthly caps like Groceries, Dining Out, and Fixed Bills.",
        example:
          "Your Groceries budget is $500 and you only spend $420 by the 27th → the $80 leftover is flagged so you can sweep it straight into Savings or Emergency Fund.",
        note: "Sweep never silently deletes money—if you don't sweep it at closeout, it safely carries forward until you do.",
        keywords: [
          "sweep",
          "rollover",
          "closeout",
          "leftover",
          "groceries",
          "dining",
          "bills",
          "cap",
        ],
      },
    ],
  },
  {
    id: LEGEND_SECTION_IDS.CATEGORY_TARGETS,
    shortLabel: "Targets",
    title: "Category Targets & Envelope Progress",
    subtitle: "Drive each envelope's progress bar, Paid / Over cues, and Cycle Spend Pacing ceiling.",
    items: [
      {
        id: "target-none",
        term: "None",
        badges: [
          {
            label: "None",
            className: "bg-white/[0.04] text-slate-300 border-white/[0.08]",
          },
        ],
        description: "No monthly spending cap or progress bar; expenses still track in Activity.",
        example:
          "A Misc or One-Off category where spending varies wildly each month—transactions still show up in Activity without triggering an Over warning.",
        keywords: ["none", "no target", "manual", "target_type"],
      },
      {
        id: "target-refill",
        term: "Cycle Refill (refill)",
        badges: [
          {
            label: "Refill",
            className: "bg-sky-500/10 text-sky-300 border-sky-500/20",
          },
        ],
        description:
          "Sets a recurring monthly budget ceiling that tops up Rollover + Activity toward your target amount.",
        example:
          "Groceries has a $500 Refill target and $60 rolled over from last cycle → you only need $440 more to sit back at $500 for this cycle.",
        keywords: ["refill", "cycle refill", "top up", "underfunded", "target"],
      },
      {
        id: "target-fixed",
        term: "Fixed Contribution (fixed)",
        badges: [
          {
            label: "Fixed",
            className: "bg-emerald-500/10 text-emerald-300 border-emerald-500/20",
          },
        ],
        description:
          "Tracks a fixed dollar amount every cycle regardless of existing rollover—ideal for Rent, Internet, Phone, Emergency Fund, or TFSA contributions.",
        example:
          "Rent is Fixed $1,800 → once your $1,800 Acme Property Mgmt payment is categorized as Rent, the bar hits 100% and shows Paid. A $300 Fixed TFSA target adds $300 every cycle on top of whatever rolled over.",
        keywords: ["fixed", "contribution", "tfsa", "savings", "emergency fund", "rent"],
      },
      {
        id: "target-by-date",
        term: "Target by Date (by_date)",
        badges: [
          {
            label: "By Date",
            className: "bg-amber-500/10 text-amber-300 border-amber-500/20",
          },
        ],
        description:
          "Divides your remaining goal gap — max(0, target − rollover) — evenly across the remaining 28th–27th cycles through the target date.",
        example:
          "You want $1,200 saved for a flight in 6 cycles and already have $300 rolled over → Tjhelete sets this cycle's pace to $150 ($900 ÷ 6).",
        keywords: ["by_date", "by date", "sinking fund", "goal", "deadline", "ceiling"],
      },
    ],
  },
  {
    id: LEGEND_SECTION_IDS.GROUPS_AND_PLAN,
    shortLabel: "Groups & Plan",
    title: "Category Groups & 12-Cycle Annual Plan",
    subtitle: "How category folders organize your envelopes and map to the 12-cycle blueprint.",
    items: [
      {
        id: "category-groups",
        term: "Category Groups",
        badges: [
          {
            label: "Expenses",
            className: "bg-rose-500/10 text-rose-300 border-rose-500/20",
          },
          {
            label: "Savings",
            className: "bg-amber-500/10 text-amber-300 border-amber-500/20",
          },
        ],
        description:
          "Customizable containers (create, rename, reorder, archive). Each group maps to a plan_section—either Expenses or Savings—controlling where its categories appear in the Annual Plan grid.",
        example:
          "Put Rent, Internet, and Phone in a Fixed Expenses group (Expenses), and Emergency Fund or Travel in Sinking Funds (Savings) so the Annual Plan totals spending and savings separately.",
        keywords: ["group", "category group", "folder", "plan_section", "expenses", "savings"],
      },
      {
        id: "plan-isolation",
        term: "Annual Plan vs. Active Cycle",
        badges: [
          {
            label: "Annual Plan",
            className: "bg-sky-500/10 text-sky-300 border-sky-500/20",
          },
          {
            label: "Active Cycle",
            className: "bg-emerald-500/10 text-emerald-300 border-emerald-500/20",
          },
        ],
        description:
          "The 12-Cycle Annual Plan is your forward-looking blueprint with a 1-cycle income lag and Fill Forward → Dec editing. Editing the Annual Plan never alters real cash or ledger balances—categorized transactions automatically light up Active Cycle envelope progress bars against your targets.",
        example:
          "You raise Groceries from $500 to $550 for Jan–Dec in the Annual Plan to forecast next year → your December Active Cycle cash and transaction ledger stay completely untouched.",
        keywords: [
          "annual plan",
          "blueprint",
          "fill forward",
          "active cycle",
          "lag",
          "isolation",
          "delta",
          "actual",
        ],
      },
    ],
  },
  {
    id: LEGEND_SECTION_IDS.CYCLES_AND_INCOME,
    shortLabel: "Cycles & Pacing",
    title: "28th–27th Cycles, Spend Pacing & Accounts",
    subtitle: "How cycles track daily spend velocity, lagged income, and pre-cutover history.",
    items: [
      {
        id: "cycle-boundary",
        term: "28th–27th Cycle Boundary",
        badges: [
          {
            label: "2026-12 · Nov 28 – Dec 27",
            className: "bg-white/[0.05] text-slate-200 border-white/[0.08]",
          },
        ],
        description:
          "Half-open cycles run from the 28th through the 27th of the following month.",
        example:
          "A charge on Nov 28 belongs to cycle 2026-12 (Nov 28 – Dec 27); a charge on Nov 27 still belongs to 2026-11.",
        keywords: ["28th", "27th", "cycle", "boundary", "billing cycle", "month"],
      },
      {
        id: "cycle-spend-pacing",
        term: "Cycle Spend Pacing",
        badges: [
          {
            label: "Under Pace",
            dotClassName: "bg-emerald-400",
          },
          {
            label: "Over Pace",
            dotClassName: "bg-amber-400",
          },
          {
            label: "Exclude Fixed",
            className: "bg-white/[0.05] text-slate-300 border-white/[0.08]",
          },
        ],
        description:
          "Plots your cumulative categorized spending across the 28th–27th cycle against an ideal linear pace to your total budget target. Toggle Exclude Fixed to filter out Rent, Bills, and Housing so front-loaded rent doesn't distort your day-to-day discretionary pace.",
        example:
          "Halfway through the cycle (day 15 of 30) with $1,500 in discretionary targets, ideal pace is $750. Spending $620 shows Under Pace (−$130); spending $900 shows Over Pace (+$150).",
        keywords: [
          "pacing",
          "spend pacing",
          "curve",
          "chart",
          "exclude fixed",
          "discretionary",
          "under pace",
          "over pace",
          "velocity",
        ],
      },
      {
        id: "next-cycle-holding",
        term: "Prior Cycle Income & Next-Cycle Holding",
        badges: [
          {
            label: "Next-Cycle Holding",
            className: "bg-sky-500/10 text-sky-300 border-sky-500/20",
          },
        ],
        description:
          "Tjhelete uses a 1-cycle income lag: paychecks earned in the prior cycle fund the current cycle, while earned income arriving during the current cycle is parked in Next-Cycle Holding and unlocks on the 28th.",
        example:
          "Your Dec 10 and Dec 24 paychecks land in Scotiabank Chequing → they accumulate in Next-Cycle Holding during December and fund your January (2027-01) budget starting Dec 28.",
        keywords: ["next-cycle holding", "prior income", "holding", "lagged income", "paycheck", "28th", "unlock"],
      },
      {
        id: "opening-balance-cutover",
        term: "Starting Balance & Cutover Date",
        badges: [
          {
            label: "Starting Balance",
            className: "bg-sky-500/10 text-sky-300 border-sky-500/20",
          },
        ],
        description:
          "One-time Starting Balances anchor pre-existing chequing, savings, cash, and credit card balances on a cutover date. They are excluded from Earned Income and fence out older historical statement rows dated on or before the cutover date.",
        example:
          "You start tracking on Nov 27 with $2,500.00 in Scotiabank Chequing and −$250.00 on CIBC Credit → statements uploaded later with rows from Nov 27 or earlier are safely ignored so balances aren't double-counted.",
        keywords: [
          "opening balance",
          "starting balance",
          "cutover",
          "cutover_date",
          "fence",
          "hisa",
          "chequing",
        ],
      },
      {
        id: "on-budget-vs-tracking",
        term: "On-Budget vs. Tracking Accounts",
        badges: [
          {
            label: "On-Budget",
            className: "bg-emerald-500/10 text-emerald-300 border-emerald-500/20",
          },
          {
            label: "Tracking",
            className: "bg-white/[0.04] text-slate-300 border-white/[0.08]",
          },
        ],
        description:
          "On-Budget accounts (Chequing, HISA, Cash, active Credit Cards) participate in your cycle budget and card payment reserves. Tracking accounts (TFSA, RRSP, brokerage, loans) sit outside the active cycle budget; transfers from On-Budget into a Tracking account count as savings/spending activity.",
        example:
          "Moving $200 from Scotiabank Chequing (On-Budget) to CIBC Chequing (On-Budget) is a neutral transfer ($0 spend). Moving $500 to a TFSA (Tracking) counts as $500 toward your Investing category.",
        note: "You can switch an account between On-Budget and Tracking anytime from its card on the Statements page—card reserves and budget totals recalculate automatically.",
        keywords: [
          "on-budget",
          "on budget",
          "tracking",
          "off-budget",
          "account_scope",
          "scope",
          "tfsa",
          "rrsp",
          "investment",
          "savings",
        ],
      },
    ],
  },
  {
    id: LEGEND_SECTION_IDS.RESERVES_AND_BADGES,
    shortLabel: "Reserves & Statuses",
    title: "Credit Card Reserves & Ledger Statuses",
    subtitle: "How card spending reserves cash for bill payments and what every ledger status dot means.",
    items: [
      {
        id: "card-payment-reserves",
        term: "Credit Card Payment Reserves",
        badges: [
          {
            label: "100% Covered",
            className: "bg-emerald-500/10 text-emerald-400 border-emerald-500/20",
          },
          {
            label: "Short $X",
            className: "bg-rose-500/10 text-rose-300 border-rose-500/20",
          },
        ],
        description:
          "Budgeted credit-card spending automatically earmarks cash into that card's reserve (100% Covered when Reserve Available matches your card balance). Unfunded opening debt or overspent categories show as Short $X until covered.",
        example:
          "You put $64.50 of Groceries on Amex Cobalt → $64.50 is automatically reserved to pay Amex. If Amex started with −$900.00 in opening debt that hasn't been assigned yet, it shows Short $900.00 until you allocate funds toward it.",
        keywords: [
          "credit card",
          "reserve",
          "payment reserve",
          "covered",
          "short",
          "shortfall",
          "overspend",
          "amex",
        ],
      },
      {
        id: "status-reconciled",
        term: "Reconciled",
        badges: [
          {
            label: "Reconciled",
            dotClassName: "bg-emerald-400",
          },
        ],
        description:
          "Local receipt or manual entry matched and merged with a cleared bank statement row.",
        example:
          "You upload a $64.50 Uber Eats grocery PDF receipt and match it to the Dec 13 Amex Cobalt charge → both merge into one Reconciled row with line items attached.",
        keywords: ["reconciled", "status", "badge", "dot", "merged", "receipt"],
      },
      {
        id: "status-cleared-bank",
        term: "Cleared Bank",
        badges: [
          {
            label: "Cleared",
            dotClassName: "bg-sky-400",
          },
        ],
        description:
          "Imported directly from a Scotiabank, TD, CIBC, or Amex CSV/OFX/QFX statement with no separate local receipt merged.",
        example:
          "A $50.00 PRESTO reload imported from your Amex CSV where you didn't upload a paper/PDF receipt.",
        keywords: ["cleared", "cleared bank", "status", "badge", "dot", "statement", "csv", "ofx"],
      },
      {
        id: "status-unmatched-local",
        term: "Unmatched Local",
        badges: [
          {
            label: "Unmatched",
            dotClassName: "bg-amber-400",
          },
        ],
        description:
          "Receipt or manual entry awaiting a matching cleared transaction on your next bank statement upload.",
        example:
          "You snap a coffee shop receipt today before uploading this week's Amex CSV → it sits as Unmatched until the statement arrives and merges on the Reconcile page.",
        keywords: ["unmatched", "unmatched local", "status", "badge", "dot", "pending", "receipt", "manual"],
      },
      {
        id: "status-stale",
        term: "Stale (>14d)",
        badges: [
          {
            label: "Stale",
            dotClassName: "bg-amber-400",
          },
        ],
        description:
          "Unmatched local entry older than 14 days—review to confirm whether it was cash, voided, or missed on a statement.",
        example:
          "A $18 lunch receipt logged 3 weeks ago that never appeared on any bank CSV → open it to mark Cash / Final if paid in cash, or Void if it was a duplicate.",
        keywords: ["stale", "14d", "old", "unmatched", "status", "badge"],
      },
      {
        id: "status-manual-final",
        term: "Manual Final",
        badges: [
          {
            label: "Cash / Final",
            dotClassName: "bg-slate-400",
          },
        ],
        description:
          "Settled cash entry, starting balance, or manually finalized transaction that does not expect a bank statement row.",
        example:
          "A $20 cash haircut you log manually, or an account's Starting Balance—it counts in your budget and never nags you in Reconcile.",
        keywords: ["manual final", "cash", "final", "status", "badge", "dot"],
      },
      {
        id: "status-voided",
        term: "Voided",
        badges: [
          {
            label: "Voided",
            dotClassName: "bg-rose-400",
            className: "line-through text-slate-500",
          },
        ],
        description:
          "Soft-deleted entry kept for audit history and excluded from all ledger totals and budget calculations.",
        example:
          "You accidentally logged a manual entry twice → voiding the duplicate removes its dollar amount from Net Spend and envelopes while keeping an audit trail.",
        keywords: ["voided", "void", "deleted", "excluded", "status", "badge", "dot"],
      },
    ],
  },
];
