export interface DoProductAllocationLine {
  allocation_type: 'do_item';
  delivery_challan_id: string;
  challan_number: string;
  challan_date?: string;
  customer_name?: string;
  so_number?: string | null;
  sales_order_id?: string | null;
  delivery_challan_item_id: string;
  product_id: string;
  product_name: string;
  delivered_qty: number;
  unit: string;
  normalized_qty_kg: number | null;
  convertible_to_kg: boolean;
  allocation_pct: number;
  allocated_amount: number;
  cost_per_kg: number | null;
  is_manual: boolean;
}

export interface AllocationValidationSummary {
  totalExpense: number;
  allocatedTotal: number;
  remainingAmount: number;
  isBalanced: boolean;
  exceedsExpense: boolean;
  isIncomplete: boolean;
  requiresManualConversion: boolean;
  warningMessage: string | null;
}

const round2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;
const round6 = (n: number) => Math.round((Number(n) || 0) * 1000000) / 1000000;

const KG_FACTORS: Record<string, number> = {
  kg: 1,
  kgs: 1,
  kilogram: 1,
  kilograms: 1,
  g: 0.001,
  gr: 0.001,
  gm: 0.001,
  gram: 0.001,
  grams: 0.001,
  mg: 0.000001,
  t: 1000,
  ton: 1000,
  tons: 1000,
  tonne: 1000,
  tonnes: 1000,
  mt: 1000,
  lb: 0.45359237,
  lbs: 0.45359237,
};

/**
 * Converts a delivered quantity in `unit` to kilograms when a reliable conversion exists.
 * Never guesses for non-weight units (e.g. pcs, drum, bag); returns convertible=false instead.
 */
export function normalizeQtyToKg(
  quantity: number,
  unit: string | null | undefined
): { kg: number | null; convertible: boolean } {
  const qty = Number(quantity || 0);
  const key = String(unit || '').trim().toLowerCase();
  const factor = KG_FACTORS[key];
  if (!factor || !Number.isFinite(qty) || qty <= 0) {
    return { kg: null, convertible: false };
  }
  return { kg: round6(qty * factor), convertible: true };
}

/**
 * Computes additional delivery cost per kg for a line allocation.
 */
export function computeCostPerKg(allocatedAmount: number, normalizedQtyKg: number | null): number | null {
  if (normalizedQtyKg == null || normalizedQtyKg <= 0) return null;
  return round2((Number(allocatedAmount) || 0) / normalizedQtyKg);
}

/**
 * Allocates `totalExpense` proportionally across selected DO product lines by normalized kg weight.
 * Ensures exact cent reconciliation on the final line.
 * If any line lacks a reliable kg conversion, returns requiresManualConversion=true without guessing.
 */
export function allocateExpenseByNormalizedWeight(
  totalExpense: number,
  lines: Array<Omit<DoProductAllocationLine, 'allocation_type' | 'normalized_qty_kg' | 'convertible_to_kg' | 'allocation_pct' | 'allocated_amount' | 'cost_per_kg' | 'is_manual'>>
): { lines: DoProductAllocationLine[]; requiresManualConversion: boolean } {
  const total = round2(totalExpense);
  if (lines.length === 0) {
    return { lines: [], requiresManualConversion: false };
  }

  const enriched = lines.map((l) => {
    const conv = normalizeQtyToKg(l.delivered_qty, l.unit);
    return { ...l, normalized_qty_kg: conv.kg, convertible_to_kg: conv.convertible };
  });

  const requiresManual = enriched.some((l) => !l.convertible_to_kg || l.normalized_qty_kg == null || l.normalized_qty_kg <= 0);
  if (requiresManual) {
    return {
      requiresManualConversion: true,
      lines: enriched.map((l) => ({
        ...l,
        allocation_type: 'do_item',
        allocation_pct: 0,
        allocated_amount: 0,
        cost_per_kg: null,
        is_manual: true,
      })),
    };
  }

  const totalKg = enriched.reduce((s, l) => s + (l.normalized_qty_kg || 0), 0);
  let runningAllocated = 0;
  let runningPct = 0;

  const result: DoProductAllocationLine[] = enriched.map((l, idx) => {
    const kg = l.normalized_qty_kg || 0;
    const isLast = idx === enriched.length - 1;
    const amount = totalKg > 0 && total > 0
      ? (isLast ? round2(total - runningAllocated) : round2((total * kg) / totalKg))
      : 0;
    runningAllocated = round2(runningAllocated + amount);
    const pct = totalKg > 0 && total > 0
      ? (isLast ? round6(100 - runningPct) : round6((kg / totalKg) * 100))
      : 0;
    runningPct = round6(runningPct + pct);

    return {
      ...l,
      allocation_type: 'do_item',
      allocation_pct: pct,
      allocated_amount: amount,
      cost_per_kg: computeCostPerKg(amount, kg),
      is_manual: false,
    };
  });

  return { lines: result, requiresManualConversion: false };
}

/**
 * Updates a single line's allocation either by percentage or amount and recalculates cost/kg.
 */
export function updateLineAllocationValue(
  lines: DoProductAllocationLine[],
  deliveryChallanItemId: string,
  field: 'allocation_pct' | 'allocated_amount',
  rawValue: number,
  totalExpense: number
): DoProductAllocationLine[] {
  const total = round2(totalExpense);
  const val = Math.max(0, Number(rawValue) || 0);

  return lines.map((l) => {
    if (l.delivery_challan_item_id !== deliveryChallanItemId) return l;
    const allocated_amount = field === 'allocation_pct'
      ? round2((val / 100) * total)
      : round2(val);
    const allocation_pct = field === 'allocation_pct'
      ? round6(val)
      : (total > 0 ? round6((allocated_amount / total) * 100) : 0);

    return {
      ...l,
      allocation_pct,
      allocated_amount,
      cost_per_kg: computeCostPerKg(allocated_amount, l.normalized_qty_kg),
      is_manual: true,
    };
  });
}

/**
 * Validates that selected allocations match `totalExpense` without under- or over-allocation.
 */
export function validateExpenseAllocations(
  totalExpense: number,
  lines: DoProductAllocationLine[]
): AllocationValidationSummary {
  const total = round2(totalExpense);
  const hasNegative = lines.some(
    (l) => !Number.isFinite(Number(l.allocated_amount)) || Number(l.allocated_amount) < 0 || Number(l.allocation_pct) < 0
  );
  const allocatedTotal = round2(lines.reduce((s, l) => s + (Number(l.allocated_amount) || 0), 0));
  const pctTotal = round6(lines.reduce((s, l) => s + (Number(l.allocation_pct) || 0), 0));
  const remainingAmount = round2(total - allocatedTotal);
  const pctBalanced = lines.length === 0 || total <= 0 || Math.abs(100 - pctTotal) <= 0.05;
  const isBalanced = !hasNegative && (lines.length === 0 || (Math.abs(remainingAmount) <= 0.01 && pctBalanced));
  const exceedsExpense = lines.length > 0 && remainingAmount < -0.01;
  const isIncomplete = lines.length > 0 && remainingAmount > 0.01;
  const requiresManualConversion = lines.some((l) => !l.convertible_to_kg);

  let warningMessage: string | null = null;
  if (hasNegative) {
    warningMessage = 'All allocation amounts and percentages must be non-negative.';
  } else if (requiresManualConversion && isIncomplete) {
    warningMessage = 'One or more selected products lack a reliable kg conversion. Enter manual allocation amounts/percentages.';
  } else if (exceedsExpense) {
    warningMessage = `Allocated total exceeds expense amount by Rp ${Math.abs(remainingAmount).toLocaleString('id-ID')}.`;
  } else if (isIncomplete) {
    warningMessage = `Allocation incomplete: Rp ${remainingAmount.toLocaleString('id-ID')} remaining to allocate.`;
  } else if (!pctBalanced) {
    warningMessage = `Allocation percentages total ${pctTotal.toFixed(4)}% instead of 100%.`;
  }

  return {
    totalExpense: total,
    allocatedTotal,
    remainingAmount,
    isBalanced,
    exceedsExpense,
    isIncomplete,
    requiresManualConversion,
    warningMessage,
  };
}

/**
 * Computes invoice-line attributable expense from a DO-item allocation:
 * Additional delivery cost per kg * Invoiced quantity in kg (or proportional invoiced_qty / delivered_qty).
 */
export function computeInvoiceLineExpenseFromDoAllocation(params: {
  allocatedAmount: number;
  deliveredQty: number;
  invoicedQty: number;
}): number {
  const { allocatedAmount, deliveredQty, invoicedQty } = params;
  if (deliveredQty <= 0 || invoicedQty <= 0 || allocatedAmount <= 0) return 0;
  return round2((allocatedAmount / deliveredQty) * invoicedQty);
}

/**
 * Determines whether the Multi-DO / Multi-Product Allocation section should be
 * shown in Petty Cash. Only sales-type expenses (or existing transactions that
 * already carry DO allocations / delivery_challan_id) are eligible.
 */
export function shouldShowPettyCashDoAllocation(params: {
  transactionType: string;
  categoryType?: string | null;
  existingAllocationsCount?: number;
  deliveryChallanId?: string | null;
}): boolean {
  if (params.transactionType !== 'expense') return false;
  if (params.categoryType === 'sales') return true;
  if ((params.existingAllocationsCount || 0) > 0) return true;
  if (params.deliveryChallanId) return true;
  return false;
}

/**
 * Formats a compact summary string for collapsed Multi-DO allocation headers.
 */
export function formatDoAllocationSummary(
  allocations: Array<{ delivery_challan_id?: string | null }>
): string {
  if (!Array.isArray(allocations) || allocations.length === 0) {
    return '0 allocations';
  }
  const uniqueDoCount = new Set(
    allocations.map((a) => a.delivery_challan_id).filter(Boolean)
  ).size;
  return `${uniqueDoCount} DO${uniqueDoCount === 1 ? '' : 's'} · ${allocations.length} product line${allocations.length === 1 ? '' : 's'}`;
}
