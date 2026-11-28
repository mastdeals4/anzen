// Shared Canonical Source-of-Truth Statuses and Automatic Reconciliation Checks.
// Used across reporting modules, integrity audits, and regression tests.

export type CanonicalDocumentStatus =
  | 'Linked and Verified'
  | 'Awaiting Batch Allocation'
  | 'Awaiting Receiving'
  | 'Awaiting Sales Invoice'
  | 'Awaiting Supplier Payment'
  | 'Missing Purchase Cost'
  | 'Missing Exchange Rate'
  | 'Unresolved Settlement'
  | 'Cancelled'
  | 'Reversed';

export type ReconciliationCheckCode =
  | 'SALES_INVOICE_SUBTOTAL'
  | 'PURCHASE_INVOICE_TOTAL'
  | 'COGS_LAYER_SUM'
  | 'PAYMENT_ALLOCATION_SUM'
  | 'BANK_LEDGER_VS_STATEMENT'
  | 'INVENTORY_QTY_VS_MOVEMENTS'
  | 'INVENTORY_VALUATION_VS_GL'
  | 'JOURNAL_BALANCE'
  | 'FX_SUMMARY_VS_GL'
  | 'CREDIT_NOTE_RETURN_LINK';

export interface ReconciliationException {
  check_code: ReconciliationCheckCode;
  severity: 'error' | 'warning';
  document_id: string;
  document_number: string;
  expected_amount: number;
  actual_amount: number;
  variance: number;
  detail: string;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/** 1. Sales invoice line totals (pre-tax) vs invoice subtotal, with taxes separated. */
export function reconcileSalesInvoiceSubtotals(
  invoices: Array<{
    id: string;
    invoice_number: string;
    subtotal: number;
    tax_amount: number;
    discount_amount?: number;
    stamp_duty_amount?: number;
    total_amount: number;
    is_draft?: boolean;
    document_status?: string | null;
  }>,
  items: Array<{
    invoice_id: string;
    quantity: number;
    unit_price: number;
  }>,
  tolerance = 1
): ReconciliationException[] {
  const lineSumByInv = new Map<string, number>();
  for (const it of items) {
    const preTax = Number(it.quantity || 0) * Number(it.unit_price || 0);
    lineSumByInv.set(it.invoice_id, (lineSumByInv.get(it.invoice_id) || 0) + preTax);
  }

  const exceptions: ReconciliationException[] = [];
  for (const inv of invoices) {
    if (inv.is_draft || inv.document_status === 'cancelled' || inv.document_status === 'draft') continue;
    const expectedSub = round2(lineSumByInv.get(inv.id) || 0);
    const actualSub = round2(Number(inv.subtotal || 0));
    const subDiff = round2(actualSub - expectedSub);
    if (Math.abs(subDiff) > tolerance) {
      exceptions.push({
        check_code: 'SALES_INVOICE_SUBTOTAL',
        severity: 'error',
        document_id: inv.id,
        document_number: inv.invoice_number,
        expected_amount: expectedSub,
        actual_amount: actualSub,
        variance: subDiff,
        detail: `Sales invoice subtotal (${actualSub}) differs from sum of pre-tax line items (${expectedSub})`,
      });
    }
    const expectedTotal = round2(
      actualSub + Number(inv.tax_amount || 0) - Number(inv.discount_amount || 0) + Number(inv.stamp_duty_amount || 0)
    );
    const actualTotal = round2(Number(inv.total_amount || 0));
    const totDiff = round2(actualTotal - expectedTotal);
    if (Math.abs(totDiff) > tolerance) {
      exceptions.push({
        check_code: 'SALES_INVOICE_SUBTOTAL',
        severity: 'error',
        document_id: inv.id,
        document_number: inv.invoice_number,
        expected_amount: expectedTotal,
        actual_amount: actualTotal,
        variance: totDiff,
        detail: `Sales invoice total (${actualTotal}) differs from subtotal + tax - discount + stamp (${expectedTotal})`,
      });
    }
  }
  return exceptions;
}

/** 2. Purchase invoice items vs purchase invoice totals. */
export function reconcilePurchaseInvoiceTotals(
  invoices: Array<{
    id: string;
    invoice_number: string;
    subtotal?: number;
    total_amount: number;
    is_draft?: boolean;
  }>,
  items: Array<{
    purchase_invoice_id: string;
    line_total: number;
  }>,
  tolerance = 0.05
): ReconciliationException[] {
  const sumByPi = new Map<string, number>();
  for (const it of items) {
    sumByPi.set(it.purchase_invoice_id, (sumByPi.get(it.purchase_invoice_id) || 0) + Number(it.line_total || 0));
  }

  const exceptions: ReconciliationException[] = [];
  for (const pi of invoices) {
    if (pi.is_draft) continue;
    const expected = round2(sumByPi.get(pi.id) || 0);
    const actual = round2(Number(pi.total_amount || 0));
    const diff = round2(actual - expected);
    if (Math.abs(diff) > tolerance) {
      exceptions.push({
        check_code: 'PURCHASE_INVOICE_TOTAL',
        severity: 'error',
        document_id: pi.id,
        document_number: pi.invoice_number,
        expected_amount: expected,
        actual_amount: actual,
        variance: diff,
        detail: `Purchase invoice total (${actual}) differs from sum of items (${expected})`,
      });
    }
  }
  return exceptions;
}

/** 3. COGS layer allocations sum vs stored sales_invoice_items.cogs_total_cost. */
export function reconcileCogsLayerAllocations(
  invoiceItems: Array<{
    id: string;
    invoice_number: string;
    cogs_total_cost: number | null;
    cogs_layer_allocations: Array<{ cost?: number; consumed_qty?: number; unit_cost?: number }> | null;
  }>,
  tolerance = 1
): ReconciliationException[] {
  const exceptions: ReconciliationException[] = [];
  for (const item of invoiceItems) {
    if (!item.cogs_layer_allocations || item.cogs_layer_allocations.length === 0) continue;
    if (item.cogs_total_cost == null) continue;
    const layerSum = round2(
      item.cogs_layer_allocations.reduce(
        (s, a) => s + Number(a.cost ?? Number(a.consumed_qty || 0) * Number(a.unit_cost || 0)),
        0
      )
    );
    const stored = round2(Number(item.cogs_total_cost));
    const diff = round2(stored - layerSum);
    if (Math.abs(diff) > tolerance) {
      exceptions.push({
        check_code: 'COGS_LAYER_SUM',
        severity: 'error',
        document_id: item.id,
        document_number: item.invoice_number,
        expected_amount: layerSum,
        actual_amount: stored,
        variance: diff,
        detail: `Stored COGS (${stored}) differs from sum of COGS layer allocations (${layerSum})`,
      });
    }
  }
  return exceptions;
}

/** 4. Voucher allocations sum vs posted payment voucher amount (flags over-allocation). */
export function reconcilePaymentVoucherAllocations(
  vouchers: Array<{ id: string; voucher_number: string; amount: number; is_posted?: boolean }>,
  allocations: Array<{ payment_voucher_id: string; allocated_amount: number }>,
  tolerance = 0.05
): ReconciliationException[] {
  const allocSumByPv = new Map<string, number>();
  for (const a of allocations) {
    allocSumByPv.set(
      a.payment_voucher_id,
      (allocSumByPv.get(a.payment_voucher_id) || 0) + Number(a.allocated_amount || 0)
    );
  }

  const exceptions: ReconciliationException[] = [];
  for (const pv of vouchers) {
    if (pv.is_posted === false) continue;
    const allocated = round2(allocSumByPv.get(pv.id) || 0);
    const voucherAmt = round2(Number(pv.amount || 0));
    if (allocated - voucherAmt > tolerance) {
      exceptions.push({
        check_code: 'PAYMENT_ALLOCATION_SUM',
        severity: 'error',
        document_id: pv.id,
        document_number: pv.voucher_number,
        expected_amount: voucherAmt,
        actual_amount: allocated,
        variance: round2(allocated - voucherAmt),
        detail: `Voucher allocations (${allocated}) exceed payment voucher amount (${voucherAmt})`,
      });
    }
  }
  return exceptions;
}

/** 5. Bank ledger balance vs reconciled statement amounts. */
export function reconcileBankLedgerVsStatements(
  accounts: Array<{
    id: string;
    account_name: string;
    gl_balance: number;
    reconciled_statement_balance: number;
  }>,
  tolerance = 1
): ReconciliationException[] {
  const exceptions: ReconciliationException[] = [];
  for (const acc of accounts) {
    const gl = round2(Number(acc.gl_balance || 0));
    const stmt = round2(Number(acc.reconciled_statement_balance || 0));
    const diff = round2(gl - stmt);
    if (Math.abs(diff) > tolerance) {
      exceptions.push({
        check_code: 'BANK_LEDGER_VS_STATEMENT',
        severity: 'warning',
        document_id: acc.id,
        document_number: acc.account_name,
        expected_amount: stmt,
        actual_amount: gl,
        variance: diff,
        detail: `Bank GL (${gl}) differs from reconciled statement balance (${stmt})`,
      });
    }
  }
  return exceptions;
}

/** 6. Inventory batch current_stock vs net inventory_transactions movements. */
export function reconcileInventoryQtyVsMovements(
  batches: Array<{ id: string; batch_number: string; current_stock: number }>,
  movements: Array<{ batch_id: string; quantity_delta: number }>,
  tolerance = 0.001
): ReconciliationException[] {
  const sumByBatch = new Map<string, number>();
  for (const m of movements) {
    if (!m.batch_id) continue;
    sumByBatch.set(m.batch_id, (sumByBatch.get(m.batch_id) || 0) + Number(m.quantity_delta || 0));
  }

  const exceptions: ReconciliationException[] = [];
  for (const b of batches) {
    const expected = Math.round((sumByBatch.get(b.id) || 0) * 1000) / 1000;
    const actual = Math.round(Number(b.current_stock || 0) * 1000) / 1000;
    const diff = Math.round((actual - expected) * 1000) / 1000;
    if (Math.abs(diff) > tolerance) {
      exceptions.push({
        check_code: 'INVENTORY_QTY_VS_MOVEMENTS',
        severity: 'error',
        document_id: b.id,
        document_number: b.batch_number,
        expected_amount: expected,
        actual_amount: actual,
        variance: diff,
        detail: `Batch stock (${actual}) differs from net inventory movements (${expected})`,
      });
    }
  }
  return exceptions;
}

/** 7. Inventory valuation vs Inventory GL balance. */
export function reconcileInventoryValuationVsGl(
  inventoryValuationIdr: number,
  inventoryGlBalanceIdr: number,
  tolerance = 1
): ReconciliationException[] {
  const val = round2(inventoryValuationIdr);
  const gl = round2(inventoryGlBalanceIdr);
  const diff = round2(val - gl);
  if (Math.abs(diff) <= tolerance) return [];
  return [
    {
      check_code: 'INVENTORY_VALUATION_VS_GL',
      severity: 'warning',
      document_id: 'inventory-gl',
      document_number: 'GL 1130',
      expected_amount: gl,
      actual_amount: val,
      variance: diff,
      detail: `Subledger inventory valuation (${val}) differs from Inventory GL (${gl})`,
    },
  ];
}

/** 8. Posted Journal Entry Debit == Credit equality. */
export function reconcileJournalDebitsCredits(
  lines: Array<{ journal_entry_id: string; entry_number: string; debit: number; credit: number }>,
  tolerance = 0.01
): ReconciliationException[] {
  const totals = new Map<string, { entry_number: string; dr: number; cr: number }>();
  for (const l of lines) {
    const cur = totals.get(l.journal_entry_id) || { entry_number: l.entry_number, dr: 0, cr: 0 };
    cur.dr += Number(l.debit || 0);
    cur.cr += Number(l.credit || 0);
    totals.set(l.journal_entry_id, cur);
  }

  const exceptions: ReconciliationException[] = [];
  for (const [jeId, t] of totals.entries()) {
    const dr = round2(t.dr);
    const cr = round2(t.cr);
    const diff = round2(dr - cr);
    if (Math.abs(diff) > tolerance) {
      exceptions.push({
        check_code: 'JOURNAL_BALANCE',
        severity: 'error',
        document_id: jeId,
        document_number: t.entry_number,
        expected_amount: cr,
        actual_amount: dr,
        variance: diff,
        detail: `Journal ${t.entry_number} is out of balance: Dr ${dr} vs Cr ${cr}`,
      });
    }
  }
  return exceptions;
}

/** 9. FX Report summary net vs Posted GL 4930 - 7300 net. */
export function reconcileFxSummaryVsPostedGl(
  reportedTotalNetFx: number,
  postedGlLines: Array<{ account_code: string; debit: number; credit: number }>,
  tolerance = 0.05
): ReconciliationException[] {
  let glNet = 0;
  for (const l of postedGlLines) {
    if (l.account_code === '4930') glNet += Number(l.credit || 0) - Number(l.debit || 0);
    if (l.account_code === '7300') glNet -= Number(l.debit || 0) - Number(l.credit || 0);
  }
  glNet = round2(glNet);
  const reported = round2(reportedTotalNetFx);
  const diff = round2(reported - glNet);
  if (Math.abs(diff) <= tolerance) return [];
  return [
    {
      check_code: 'FX_SUMMARY_VS_GL',
      severity: 'error',
      document_id: 'fx-summary',
      document_number: 'GL 4930 / 7300',
      expected_amount: glNet,
      actual_amount: reported,
      variance: diff,
      detail: `FX summary (${reported}) differs from posted GL 4930/7300 (${glNet})`,
    },
  ];
}

/** 10. Physical-return Credit Notes must link to a Material Return / Goods Return Receipt / Nota Retur. */
export function reconcileCreditNotePhysicalReturns(
  creditNotes: Array<{
    id: string;
    credit_note_number: string;
    original_invoice_number?: string | null;
    credit_note_type?: string | null;
    is_physical_return?: boolean | null;
    total_amount: number;
    material_return_id?: string | null;
    nota_retur_id?: string | null;
    status?: string | null;
  }>
): ReconciliationException[] {
  const exceptions: ReconciliationException[] = [];
  for (const cn of creditNotes) {
    if ((cn.status || '').toLowerCase() === 'cancelled') continue;
    const isPhysical = Boolean(cn.is_physical_return) || (cn.credit_note_type || '').toLowerCase().includes('return');
    if (!isPhysical) continue;
    if (!cn.material_return_id && !cn.nota_retur_id) {
      exceptions.push({
        check_code: 'CREDIT_NOTE_RETURN_LINK',
        severity: 'warning',
        document_id: cn.id,
        document_number: cn.credit_note_number,
        expected_amount: round2(Number(cn.total_amount || 0)),
        actual_amount: 0,
        variance: round2(Number(cn.total_amount || 0)),
        detail: `Physical return Credit Note ${cn.credit_note_number}${cn.original_invoice_number ? ` (for ${cn.original_invoice_number})` : ''} has no linked Material Return or Nota Retur`,
      });
    }
  }
  return exceptions;
}

export interface BankLineClassificationResult<T> {
  cutoff_date: string;
  matched: T[];
  suggested_for_review: T[];
  unmatched: T[];
  excluded_post_cutoff: T[];
}

/**
 * Classifies bank statement lines strictly up to cutoffDate (inclusive, e.g. '2026-11-20').
 * - Post-cutoff entries (e.g. 22-27 Nov) are excluded from the cutoff reconciliation's outstanding pool.
 * - Suggested-but-linked entries are routed to suggested_for_review, never falsely labelled unmatched.
 */
export function classifyBankStatementLinesWithCutoff<
  T extends {
    id: string;
    transaction_date: string;
    reconciliation_status?: string | null;
    matching_status?: string | null;
    manually_unlinked?: boolean | null;
    allocated_amount?: number | null;
    matched_expense_id?: string | null;
    matched_receipt_id?: string | null;
    matched_payment_id?: string | null;
    matched_petty_cash_id?: string | null;
    matched_entry_id?: string | null;
  }
>(lines: T[], cutoffDate: string): BankLineClassificationResult<T> {
  const matched: T[] = [];
  const suggested_for_review: T[] = [];
  const unmatched: T[] = [];
  const excluded_post_cutoff: T[] = [];

  for (const line of lines) {
    const txDate = String(line.transaction_date || '').slice(0, 10);
    if (txDate > cutoffDate) {
      excluded_post_cutoff.push(line);
      continue;
    }

    const allocated = Number(line.allocated_amount || 0);
    const hasLink =
      !line.manually_unlinked &&
      Boolean(
        line.matched_expense_id ||
        line.matched_receipt_id ||
        line.matched_payment_id ||
        line.matched_petty_cash_id ||
        line.matched_entry_id
      );

    if (line.reconciliation_status === 'matched' || line.reconciliation_status === 'partially_reconciled' || allocated > 0.01) {
      matched.push(line);
    } else if (
      line.matching_status === 'suggested' ||
      line.reconciliation_status === 'suggested' ||
      line.reconciliation_status === 'needs_review' ||
      hasLink
    ) {
      suggested_for_review.push(line);
    } else {
      unmatched.push(line);
    }
  }

  return { cutoff_date: cutoffDate, matched, suggested_for_review, unmatched, excluded_post_cutoff };
}
