/**
 * Deal calculation logic for the in-app settlement tool.
 *
 * IMPORTANT — DELIBERATELY INCOMPLETE.
 *
 * This is the existing Greenroom settlement engine. It was built early in
 * the company's life, when most deals were flat guarantees. It currently
 * handles three deal types end-to-end:
 *
 *   1. flat                 — $X guaranteed, optional sellout bonus
 *   2. percentage_of_gross  — X% of gross, no expense deductions, optional sellout bonus
 *   3. vs (standard)        — max(guarantee, % of net after fees and capped eligible expenses)
 *
 * For supported types, it reads `bonusesJson` and applies bonuses where it can — but
 * only the structured ones. Bonuses that exist only in `dealNotesFreetext`
 * are invisible to this engine.
 *
 * It does NOT handle:
 *
 *   - non-standard vs variants (vs-gross, walkout pots, tier ratchets in prose only, etc.)
 *   - percentage_of_net deals (with expense deductions)
 *   - door deals
 *   - recoups (those flow separately through the settlement record)
 *   - tier ratchets (would need vs-deal support first)
 *   - comps that count toward gross
 *
 * For unsupported deals, the tool returns { supported: false } and the UI
 * shows the "this deal type isn't yet supported" empty state. About 82% of
 * Greenroom's customers default to spreadsheets because of this.
 */

import type { Deal, Expense, TicketSale, Bonus } from "@/db/schema";

export type SettlementCalculation =
  | {
      supported: true;
      grossBoxOffice: number;
      netBoxOffice: number;
      totalExpenses: number;
      totalToArtist: number;
      steps: { label: string; value: number; note?: string }[];
      finalFormula: string;
      // Bonuses that were applied. Empty array if no bonuses on the deal,
      // or if no bonuses triggered.
      bonusesApplied: { label: string; amount: number; reason: string }[];
      // Bonuses that exist on the deal but didn't trigger (helpful context).
      bonusesNotTriggered: { label: string; amount: number; reason: string }[];
      /** Free-text deal-note risk flags (e.g. recoup language not modeled here). */
      warnings?: string[];
    }
  | {
      supported: false;
      reason: string;
      dealType: Deal["dealType"];
    };

interface CalcInput {
  deal: Deal;
  ticketSales: TicketSale[];
  expenses: Expense[];
  // Capacity is needed to evaluate sellout bonuses. Optional — if omitted,
  // sellout bonuses are reported as "can't determine".
  venueCapacity?: number;
  ticketsSold?: number;
}

export function parseBonuses(deal: Deal): Bonus[] {
  if (!deal.bonusesJson) return [];
  try {
    const parsed = JSON.parse(deal.bonusesJson);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/**
 * Surfaces phrases in `dealNotesFreetext` that often need human judgment
 * beyond what this engine models.
 */
export function getDealRiskWarnings(deal: Deal): string[] {
  const text = (deal.dealNotesFreetext ?? "").toLowerCase();
  if (!text) return [];

  const warnings: string[] = [];

  if (text.includes("recoup")) {
    warnings.push(
      "Deal notes mention a recoup — recoups are tracked separately and are not included in this payout calculation.",
    );
  }
  if (text.includes("marketing")) {
    warnings.push(
      "Deal notes mention marketing — confirm whether those costs sit inside the expense cap or are handled as recoups.",
    );
  }
  if (text.includes("against gross")) {
    warnings.push(
      'Deal notes mention settlement "against gross" — this tool uses fees and eligible expenses on the net side; verify the written deal.',
    );
  }
  if (text.includes("outside cap")) {
    warnings.push(
      "Deal notes mention costs outside the cap — those line items are not split out in this worksheet.",
    );
  } else if (text.includes("cap")) {
    warnings.push(
      "Deal notes mention a cap — confirm expense, hospitality, and other caps match the structured deal fields.",
    );
  }

  return warnings;
}

export function calculateSettlement(input: CalcInput): SettlementCalculation {
  const { deal, ticketSales, expenses, venueCapacity, ticketsSold } = input;

  const grossBoxOffice = ticketSales.reduce((sum, t) => sum + t.gross, 0);
  const totalFees = ticketSales.reduce((sum, t) => sum + t.fees, 0);
  const netBoxOffice = grossBoxOffice - totalFees;
  const totalExpenses = expenses
    .filter((e) => !e.absorbedByVenue)
    .reduce((sum, e) => sum + e.amount, 0);

  const tickets =
    ticketsSold ?? ticketSales.reduce((sum, t) => sum + (t.qty ?? 0), 0);

  // ---------- flat guarantee ----------
  if (deal.dealType === "flat") {
    if (deal.guaranteeAmount == null) {
      return {
        supported: false,
        reason: "Flat deal is missing a guarantee amount.",
        dealType: deal.dealType,
      };
    }
    const bonusResult = applyBonuses(parseBonuses(deal), {
      gross: grossBoxOffice,
      tickets,
      capacity: venueCapacity,
    });

    return {
      supported: true,
      grossBoxOffice,
      netBoxOffice,
      totalExpenses,
      totalToArtist: deal.guaranteeAmount + bonusResult.totalApplied,
      steps: [
        {
          label: "Flat guarantee",
          value: deal.guaranteeAmount,
          note: "No expense deductions. The guarantee is the floor.",
        },
        ...bonusResult.applied.map((b) => ({
          label: b.label,
          value: b.amount,
          note: b.reason,
        })),
      ],
      finalFormula: bonusResult.applied.length
        ? `flat ${deal.guaranteeAmount} + bonuses ${bonusResult.totalApplied} = ${(deal.guaranteeAmount + bonusResult.totalApplied).toFixed(2)}`
        : `flat guarantee = ${deal.guaranteeAmount}`,
      bonusesApplied: bonusResult.applied,
      bonusesNotTriggered: bonusResult.notTriggered,
    };
  }

  // ---------- percentage of gross ----------
  if (deal.dealType === "percentage_of_gross") {
    if (deal.percentage == null) {
      return {
        supported: false,
        reason: "Percentage-of-gross deal is missing a percentage.",
        dealType: deal.dealType,
      };
    }
    const payout = grossBoxOffice * deal.percentage;
    const bonusResult = applyBonuses(parseBonuses(deal), {
      gross: grossBoxOffice,
      tickets,
      capacity: venueCapacity,
    });

    return {
      supported: true,
      grossBoxOffice,
      netBoxOffice,
      totalExpenses,
      totalToArtist: payout + bonusResult.totalApplied,
      steps: [
        { label: "Gross box office", value: grossBoxOffice },
        {
          label: `× ${(deal.percentage * 100).toFixed(0)}%`,
          value: payout,
          note: "Percentage of gross — no expense deductions.",
        },
        ...bonusResult.applied.map((b) => ({
          label: b.label,
          value: b.amount,
          note: b.reason,
        })),
      ],
      finalFormula: bonusResult.applied.length
        ? `gross × ${deal.percentage} + bonuses = ${(payout + bonusResult.totalApplied).toFixed(2)}`
        : `gross × ${deal.percentage} = ${payout.toFixed(2)}`,
      bonusesApplied: bonusResult.applied,
      bonusesNotTriggered: bonusResult.notTriggered,
    };
  }

  // ---------- vs (standard: guarantee vs % of net after fees & capped expenses) ----------
  if (deal.dealType === "vs") {
    if (deal.guaranteeAmount == null) {
      return {
        supported: false,
        reason: "Vs deal is missing a guarantee amount.",
        dealType: deal.dealType,
      };
    }
    if (deal.percentage == null) {
      return {
        supported: false,
        reason: "Vs deal is missing a percentage.",
        dealType: deal.dealType,
      };
    }

    const uncappedEligibleExpenses = expenses
      .filter((e) => !e.absorbedByVenue)
      .reduce((sum, e) => sum + e.amount, 0);
    const cappedExpenses =
      deal.expenseCap != null
        ? Math.min(uncappedEligibleExpenses, deal.expenseCap)
        : uncappedEligibleExpenses;

    const netAfterFeesAndExpenses = grossBoxOffice - totalFees - cappedExpenses;
    const percentagePayout = netAfterFeesAndExpenses * deal.percentage;
    const winningPayout = Math.max(deal.guaranteeAmount, percentagePayout);

    const bonusResult = applyBonuses(parseBonuses(deal), {
      gross: grossBoxOffice,
      tickets,
      capacity: venueCapacity,
    });

    const pctLabel = `${(deal.percentage * 100).toFixed(0)}%`;
    const winnerNote =
      percentagePayout >= deal.guaranteeAmount
        ? `Percentage of net (${pctLabel}) is greater than or equal to the guarantee.`
        : "Guarantee floor is greater than the percentage of net.";

    const expenseStepNote =
      deal.expenseCap != null && uncappedEligibleExpenses > deal.expenseCap
        ? `Uncapped eligible expenses ${uncappedEligibleExpenses.toFixed(2)}; expense cap ${deal.expenseCap.toFixed(2)} applied.`
        : "Eligible expenses exclude items absorbed by the venue.";

    const warnings = getDealRiskWarnings(deal);

    return {
      supported: true,
      grossBoxOffice,
      netBoxOffice,
      totalExpenses: uncappedEligibleExpenses,
      totalToArtist: winningPayout + bonusResult.totalApplied,
      steps: [
        { label: "Gross box office", value: grossBoxOffice },
        {
          label: "Less ticketing / card fees",
          value: totalFees,
          note: `Subtotal after fees: ${(grossBoxOffice - totalFees).toFixed(2)}`,
        },
        {
          label: "Less eligible expenses",
          value: cappedExpenses,
          note: expenseStepNote,
        },
        {
          label: "Net after fees and expenses",
          value: netAfterFeesAndExpenses,
        },
        {
          label: "Percentage of net",
          value: percentagePayout,
          note: `${pctLabel} of ${netAfterFeesAndExpenses.toFixed(2)}`,
        },
        {
          label: "Guarantee floor",
          value: deal.guaranteeAmount,
        },
        {
          label: "Winner",
          value: winningPayout,
          note: winnerNote,
        },
        ...bonusResult.applied.map((b) => ({
          label: b.label,
          value: b.amount,
          note: b.reason,
        })),
      ],
      finalFormula:
        bonusResult.applied.length > 0
          ? `max(guarantee ${deal.guaranteeAmount}, ${pctLabel} of net) + bonuses ${bonusResult.totalApplied} = ${(winningPayout + bonusResult.totalApplied).toFixed(2)}`
          : `max(guarantee ${deal.guaranteeAmount}, ${pctLabel} of net) = ${winningPayout.toFixed(2)}`,
      bonusesApplied: bonusResult.applied,
      bonusesNotTriggered: bonusResult.notTriggered,
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }

  // ---------- everything else: not supported ----------
  const friendlyName: Record<Deal["dealType"], string> = {
    flat: "Flat guarantee",
    percentage_of_gross: "Percentage of gross",
    percentage_of_net: "Percentage of net",
    vs: "Vs deal (guarantee vs %)",
    door: "Door deal",
  };

  return {
    supported: false,
    dealType: deal.dealType,
    reason:
      `${friendlyName[deal.dealType]} deals aren't supported in the in-app tool yet. ` +
      `Power users at venues like The Crescent default to spreadsheets for these.`,
  };
}

/** Evaluate a list of bonuses against the show's actual numbers. */
function applyBonuses(
  bonuses: Bonus[],
  ctx: { gross: number; tickets: number; capacity?: number },
) {
  const applied: { label: string; amount: number; reason: string }[] = [];
  const notTriggered: { label: string; amount: number; reason: string }[] = [];

  for (const b of bonuses) {
    if (b.type === "gross_threshold") {
      if (ctx.gross >= b.threshold) {
        applied.push({
          label: b.label,
          amount: b.amount,
          reason: `Gross ${ctx.gross.toLocaleString()} ≥ ${b.threshold.toLocaleString()}`,
        });
      } else {
        notTriggered.push({
          label: b.label,
          amount: b.amount,
          reason: `Gross ${ctx.gross.toLocaleString()} < ${b.threshold.toLocaleString()}`,
        });
      }
    } else if (b.type === "sellout") {
      if (ctx.capacity != null && ctx.tickets >= ctx.capacity * 0.95) {
        applied.push({
          label: b.label,
          amount: b.amount,
          reason: `${ctx.tickets} of ${ctx.capacity} sold`,
        });
      } else {
        notTriggered.push({
          label: b.label,
          amount: b.amount,
          reason:
            ctx.capacity != null
              ? `${ctx.tickets} of ${ctx.capacity} sold (sellout = ≥95%)`
              : `Capacity unknown — can't evaluate`,
        });
      }
    } else if (b.type === "attendance_threshold") {
      if (ctx.tickets >= b.threshold) {
        applied.push({
          label: b.label,
          amount: b.amount,
          reason: `${ctx.tickets} ≥ ${b.threshold}`,
        });
      } else {
        notTriggered.push({
          label: b.label,
          amount: b.amount,
          reason: `${ctx.tickets} < ${b.threshold}`,
        });
      }
    } else if (b.type === "tier_ratchet") {
      // Tier ratchets fundamentally change the percentage structure. The
      // current engine only supports flat % of gross — we can't apply a
      // ratcheting structure on top of it without knowing which deal type
      // it's modifying. Report as not-applicable.
      notTriggered.push({
        label: b.label,
        amount: 0,
        reason:
          "Tier ratchets need vs-deal or % of net support — not yet handled",
      });
    }
  }

  return {
    applied,
    notTriggered,
    totalApplied: applied.reduce((s, b) => s + b.amount, 0),
  };
}
