// Pure calculation and data-resolution helpers for the Product-Level FX Loss Report.
// Strictly separates Commercial FX (product cost-layer & supplier settlement) from Accounting FX (GL 4930/7300).

export interface CostLayerRecord {
  id: string;
  purchase_invoice_id: string;
  purchase_invoice_item_id: string;
  batch_id: string;
  quantity: number;
  currency: string;
  exchange_rate: number;
  transaction_unit_cost: number;
  functional_unit_cost: number;
  final_functional_unit_cost: number;
}

export interface PurchaseInvoiceRecord {
  id: string;
  invoice_number: string;
  invoice_date: string;
  currency: string;
  exchange_rate: number;
  total_amount: number;
  paid_amount: number;
  balance_amount: number;
  supplier_id?: string | null;
  supplier_name?: string;
}

export interface PurchaseInvoiceItemRecord {
  id: string;
  purchase_invoice_id: string;
  product_id: string | null;
  batch_id: string | null;
  quantity: number;
  unit_price: number;
  line_total: number;
}

export interface VoucherAllocationRecord {
  id: string;
  purchase_invoice_id: string;
  payment_voucher_id: string;
  allocated_amount: number;
  allocated_currency?: string;
  voucher_number: string;
  voucher_date: string;
  payment_currency: string;
  exchange_rate: number;
  amount: number;
  bank_currency: string;
  is_posted?: boolean;
  journal_entry_id?: string | null;
}

export interface ResolvedPaymentInfo {
  pv_id: string;
  pv_number: string;
  pv_date: string;
  bank_currency: string;
  usd_allocated: number;
  effective_rate: number | null; // IDR/USD
  functional_idr: number | null;
  evidence_status: 'resolved' | 'unresolved';
  evidence_source: 'idr_voucher' | 'usd_bank_journal' | 'unresolved';
}

export interface PiPaymentSummary {
  pi_id: string;
  pi_total_usd: number;
  total_usd_allocated: number;
  resolved_usd_settled: number;
  unresolved_usd_settled: number;
  resolved_idr_paid: number;
  weighted_payment_rate: number | null;
  payments: ResolvedPaymentInfo[];
}

export interface ResolvedCostLayerDetail {
  layer_id: string | null;
  pi_id: string | null;
  pi_number: string;
  supplier_name: string;
  consumed_qty: number;
  purchase_currency: string;
  transaction_unit_cost_usd: number | null;
  usd_cost: number;
  recognition_rate: number | null;
  functional_cogs_idr: number;
  weighted_payment_rate: number | null;
  usd_cost_settled: number;
  awaiting_payment_usd: number;
  unresolved_usd_settled: number;
  payment_vouchers: ResolvedPaymentInfo[];
}

export type FxSettlementStatus =
  | 'FX Not Applicable'
  | 'Resolved'
  | 'Awaiting Payment'
  | 'Partial / Awaiting Payment'
  | 'Missing Settlement Evidence'
  | 'Missing Cost Layer';

export interface ProductFxDetailRow {
  id: string;
  si_id: string;
  si_number: string;
  si_date: string;
  so_id: string | null;
  so_number: string | null;
  actual_invoice_currency: 'IDR';
  so_currency: 'USD' | 'IDR';
  so_rate: number | null;
  so_usd_quote_equivalent: number | null; // Reference only (never actual USD sales/receipts)
  customer_name: string;
  product_id: string;
  product_name: string;
  product_unit: string;
  batch_id?: string | null;
  batch_number?: string | null;
  invoiced_qty: number;
  selling_price_per_unit: number; // IDR
  invoiced_revenue_idr: number; // invoiced_qty * selling_price_per_unit (excluding PPN)
  actual_purchase_price_usd: number | null; // Weighted USD/unit across consumed layers
  purchase_invoice_number: string; // Primary or summary e.g. "E0000333/2526" or "E0000333/2526 (+1)"
  purchase_recognition_rate: number | null; // USD-weighted recognition rate
  supplier_payment_rate_weighted: number | null; // USD-weighted payment rate across layers/payments
  usd_cost_total: number;
  usd_cost_settled: number;
  awaiting_payment_usd_amount: number;
  unresolved_usd_amount: number;
  commercial_fx_gain_loss_idr: number | null; // Commercial FX Rate Effect (IDR): + = favorable, - = unfavorable
  actual_cogs_idr: number | null;
  product_gross_profit_idr: number | null; // invoiced_revenue_idr - actual_cogs_idr
  cost_resolution_status: 'layer_resolved' | 'single_batch_fallback' | 'unresolved';
  fx_settlement_status: FxSettlementStatus;
  layers: ResolvedCostLayerDetail[];
}

export interface PendingFxItem {
  id: string;
  so_id: string;
  so_number: string;
  so_date: string;
  so_status: string;
  customer_name: string;
  product_id: string;
  product_name: string;
  product_unit: string;
  batch_id?: string | null;
  batch_number?: string | null;
  ordered_qty: number;
  invoiced_qty: number;
  pending_qty: number;
  pending_status: 'Awaiting Batch Allocation' | 'Shortage' | 'Reserved (Uninvoiced)' | 'Pending Delivery';
  planned_po_number: string | null;
  planned_po_status: string | null;
  planned_po_qty: number | null;
  planned_po_note: string | null;
}

const round2 = (n: number) => Math.round(n * 100) / 100;
const round4 = (n: number) => Math.round(n * 10000) / 10000;

/**
 * Resolves authoritative supplier payment rates for each Purchase Invoice.
 * - IDR bank payments: uses posted voucher settlement rate (> 1).
 * - USD bank payments: derives IDR functional settlement value from posted, non-reversed,
 *   non-cancelled bank/journal evidence (never mixes USD amount with IDR rate, and never guesses).
 */
export function resolvePiPaymentSummaries(params: {
  allocations: VoucherAllocationRecord[];
  piMap: Map<string, PurchaseInvoiceRecord>;
  usdBankOutflowByVoucherId: Map<string, number>;
}): Map<string, PiPaymentSummary> {
  const { allocations, piMap, usdBankOutflowByVoucherId } = params;

  // Group total allocated USD per voucher so multi-PI vouchers prorate bank outflow accurately
  const totalAllocatedByPv = new Map<string, number>();
  for (const a of allocations) {
    if (a.is_posted === false) continue;
    totalAllocatedByPv.set(
      a.payment_voucher_id,
      (totalAllocatedByPv.get(a.payment_voucher_id) || 0) + Number(a.allocated_amount || 0)
    );
  }

  const byPi = new Map<string, VoucherAllocationRecord[]>();
  for (const a of allocations) {
    if (a.is_posted === false) continue;
    const list = byPi.get(a.purchase_invoice_id) || [];
    list.push(a);
    byPi.set(a.purchase_invoice_id, list);
  }

  const result = new Map<string, PiPaymentSummary>();
  for (const [piId, piAllocs] of byPi.entries()) {
    const pi = piMap.get(piId);
    const piTotalUsd = Number(pi?.total_amount || 0);
    let totalUsdAllocated = 0;
    let resolvedUsdSettled = 0;
    let unresolvedUsdSettled = 0;
    let resolvedIdrPaid = 0;
    const payments: ResolvedPaymentInfo[] = [];

    for (const alloc of piAllocs) {
      const usdAllocated = Number(alloc.allocated_amount || 0);
      if (usdAllocated <= 0) continue;
      totalUsdAllocated += usdAllocated;

      const bankCurr = (alloc.bank_currency || '').toUpperCase();
      const rawRate = Number(alloc.exchange_rate || 1);
      const isUsdBank = bankCurr === 'USD' || rawRate <= 1;

      if (!isUsdBank && rawRate > 1) {
        const functionalIdr = round2(usdAllocated * rawRate);
        resolvedUsdSettled += usdAllocated;
        resolvedIdrPaid += functionalIdr;
        payments.push({
          pv_id: alloc.payment_voucher_id,
          pv_number: alloc.voucher_number,
          pv_date: alloc.voucher_date,
          bank_currency: bankCurr || 'IDR',
          usd_allocated: round2(usdAllocated),
          effective_rate: round2(rawRate),
          functional_idr: functionalIdr,
          evidence_status: 'resolved',
          evidence_source: 'idr_voucher',
        });
      } else {
        // USD bank payment: require posted journal functional IDR outflow
        const pvOutflowIdr = usdBankOutflowByVoucherId.get(alloc.payment_voucher_id) || 0;
        const pvTotalUsd = Math.max(Number(alloc.amount || 0), totalAllocatedByPv.get(alloc.payment_voucher_id) || 0);
        if (pvOutflowIdr > usdAllocated && pvTotalUsd > 0) {
          const shareIdr = round2(pvOutflowIdr * (usdAllocated / pvTotalUsd));
          const effRate = round2(shareIdr / usdAllocated);
          resolvedUsdSettled += usdAllocated;
          resolvedIdrPaid += shareIdr;
          payments.push({
            pv_id: alloc.payment_voucher_id,
            pv_number: alloc.voucher_number,
            pv_date: alloc.voucher_date,
            bank_currency: 'USD',
            usd_allocated: round2(usdAllocated),
            effective_rate: effRate,
            functional_idr: shareIdr,
            evidence_status: 'resolved',
            evidence_source: 'usd_bank_journal',
          });
        } else {
          unresolvedUsdSettled += usdAllocated;
          payments.push({
            pv_id: alloc.payment_voucher_id,
            pv_number: alloc.voucher_number,
            pv_date: alloc.voucher_date,
            bank_currency: bankCurr || 'USD',
            usd_allocated: round2(usdAllocated),
            effective_rate: null,
            functional_idr: null,
            evidence_status: 'unresolved',
            evidence_source: 'unresolved',
          });
        }
      }
    }

    result.set(piId, {
      pi_id: piId,
      pi_total_usd: round2(piTotalUsd),
      total_usd_allocated: round2(totalUsdAllocated),
      resolved_usd_settled: round2(resolvedUsdSettled),
      unresolved_usd_settled: round2(unresolvedUsdSettled),
      resolved_idr_paid: round2(resolvedIdrPaid),
      weighted_payment_rate: resolvedUsdSettled > 0 ? round2(resolvedIdrPaid / resolvedUsdSettled) : null,
      payments,
    });
  }

  return result;
}

/**
 * Resolves a single sales_invoice_items row against its authoritative cogs_layer_allocations
 * and purchase_batch_cost_layers, calculating weighted purchase price, weighted recognition rate,
 * weighted supplier payment rate, Commercial FX Gain/Loss, and Product Gross Profit.
 */
export function buildProductFxDetailRow(params: {
  si: {
    id: string;
    invoice_number: string;
    invoice_date: string;
    sales_order_id: string | null;
    customer_name: string;
  };
  sii: {
    id: string;
    product_id: string;
    product_name: string;
    product_unit: string;
    batch_id: string | null;
    quantity: number;
    unit_price: number;
    cogs_total_cost: number | null;
    cogs_layer_allocations: unknown;
  };
  so: {
    id: string;
    so_number: string;
    currency: string;
    commercial_usd_to_idr_rate: number | null;
    quoted_usd_unit_price?: number | null;
    so_unit_price?: number | null;
  } | null;
  layersById: Map<string, CostLayerRecord>;
  layersByBatchId: Map<string, CostLayerRecord[]>;
  batchMap: Map<string, { id: string; batch_number: string; import_price_usd: number | null; purchase_invoice_id: string | null }>;
  piMap: Map<string, PurchaseInvoiceRecord>;
  piItemsByPiAndProduct: Map<string, PurchaseInvoiceItemRecord>;
  piPaymentsMap: Map<string, PiPaymentSummary>;
}): ProductFxDetailRow {
  const { si, sii, so, layersById, layersByBatchId, batchMap, piMap, piItemsByPiAndProduct, piPaymentsMap } = params;

  const invoicedQty = Number(sii.quantity || 0);
  const sellingPricePerUnit = Number(sii.unit_price || 0);
  const invoicedRevenueIdr = round2(invoicedQty * sellingPricePerUnit);

  const soCurrency: 'USD' | 'IDR' = (so?.currency || 'IDR').toUpperCase() === 'USD' ? 'USD' : 'IDR';
  const soRate = so?.commercial_usd_to_idr_rate != null && Number(so.commercial_usd_to_idr_rate) > 0
    ? Number(so.commercial_usd_to_idr_rate)
    : null;
  const quotedUsdUnit = so?.quoted_usd_unit_price != null && Number(so.quoted_usd_unit_price) > 0
    ? Number(so.quoted_usd_unit_price)
    : (soCurrency === 'USD' && so?.so_unit_price != null && Number(so.so_unit_price) > 0
        ? Number(so.so_unit_price)
        : null);
  const soUsdQuoteEquivalent = quotedUsdUnit != null && invoicedQty > 0
    ? round2(quotedUsdUnit * invoicedQty)
    : null;

  // Parse cogs_layer_allocations
  let rawAllocs: Array<{
    layer_id?: string;
    pi_number?: string;
    consumed_qty?: number;
    quantity?: number;
    unit_cost?: number;
    cost?: number;
  }> = [];
  if (Array.isArray(sii.cogs_layer_allocations)) {
    rawAllocs = sii.cogs_layer_allocations;
  } else if (typeof sii.cogs_layer_allocations === 'string' && sii.cogs_layer_allocations.trim()) {
    try {
      const parsed = JSON.parse(sii.cogs_layer_allocations);
      if (Array.isArray(parsed)) rawAllocs = parsed;
    } catch {
      rawAllocs = [];
    }
  }

  const batchLayers = sii.batch_id ? (layersByBatchId.get(sii.batch_id) || []) : [];
  const resolvedLayers: ResolvedCostLayerDetail[] = [];
  let costResolutionStatus: ProductFxDetailRow['cost_resolution_status'] = 'unresolved';

  const pushLayer = (
    layer: CostLayerRecord | undefined,
    pi: PurchaseInvoiceRecord | undefined,
    consumedQty: number,
    fallbackUnitCostIdr: number,
    fallbackCostIdr: number,
    fallbackPiNumber?: string
  ) => {
    const piId = layer?.purchase_invoice_id || pi?.id || null;
    const resolvedPi = pi || (piId ? piMap.get(piId) : undefined);
    const piItem = piId ? piItemsByPiAndProduct.get(`${piId}:${sii.product_id}`) : undefined;
    const purchaseCurrency = (layer?.currency || resolvedPi?.currency || 'USD').toUpperCase();

    let txUnitCostUsd: number | null = null;
    if (purchaseCurrency === 'USD') {
      if (layer && Number(layer.transaction_unit_cost) > 0) {
        txUnitCostUsd = Number(layer.transaction_unit_cost);
      } else if (piItem && Number(piItem.unit_price) > 0) {
        txUnitCostUsd = Number(piItem.unit_price);
      }
    }

    const recRate = purchaseCurrency === 'IDR'
      ? 1
      : (Number(layer?.exchange_rate || resolvedPi?.exchange_rate || 0) || null);

    const usdCost = txUnitCostUsd != null ? round4(consumedQty * txUnitCostUsd) : 0;
    const paySummary = piId ? piPaymentsMap.get(piId) : undefined;
    const piTotalUsd = Number(resolvedPi?.total_amount || paySummary?.pi_total_usd || 0);
    const resolvedShare = piTotalUsd > 0 && paySummary
      ? Math.min(1, paySummary.resolved_usd_settled / piTotalUsd)
      : 0;
    const unresolvedShare = piTotalUsd > 0 && paySummary
      ? Math.min(1, paySummary.unresolved_usd_settled / piTotalUsd)
      : 0;

    const paidShare = Math.min(1, resolvedShare + unresolvedShare);
    const awaitingShare = purchaseCurrency === 'IDR' ? 0 : Math.max(0, 1 - paidShare);

    const usdSettled = round4(usdCost * resolvedShare);
    const awaitingPaymentUsd = round4(usdCost * awaitingShare);
    const unresolvedUsd = round4(usdCost * unresolvedShare);
    const funcCogs = fallbackCostIdr > 0
      ? fallbackCostIdr
      : round2(consumedQty * Number(layer?.final_functional_unit_cost || fallbackUnitCostIdr || 0));

    resolvedLayers.push({
      layer_id: layer?.id || null,
      pi_id: piId,
      pi_number: resolvedPi?.invoice_number || fallbackPiNumber || 'Unlinked PI',
      supplier_name: resolvedPi?.supplier_name || 'Supplier',
      consumed_qty: consumedQty,
      purchase_currency: purchaseCurrency,
      transaction_unit_cost_usd: txUnitCostUsd,
      usd_cost: usdCost,
      recognition_rate: recRate,
      functional_cogs_idr: funcCogs,
      weighted_payment_rate: paySummary?.weighted_payment_rate ?? null,
      usd_cost_settled: usdSettled,
      awaiting_payment_usd: awaitingPaymentUsd,
      unresolved_usd_settled: unresolvedUsd,
      payment_vouchers: paySummary?.payments || [],
    });
  };

  if (rawAllocs.length > 0) {
    costResolutionStatus = 'layer_resolved';
    for (const alloc of rawAllocs) {
      const qty = Number(alloc.consumed_qty || alloc.quantity || 0);
      if (qty <= 0) continue;
      let layer = alloc.layer_id ? layersById.get(alloc.layer_id) : undefined;
      if (!layer && alloc.pi_number) {
        layer = batchLayers.find((bl) => piMap.get(bl.purchase_invoice_id)?.invoice_number === alloc.pi_number);
      }
      const pi = layer ? piMap.get(layer.purchase_invoice_id) : undefined;
      pushLayer(layer, pi, qty, Number(alloc.unit_cost || 0), Number(alloc.cost || 0), alloc.pi_number);
    }
  } else if (sii.batch_id) {
    if (batchLayers.length === 1) {
      costResolutionStatus = 'layer_resolved';
      const singleLayer = batchLayers[0];
      pushLayer(singleLayer, piMap.get(singleLayer.purchase_invoice_id), invoicedQty, singleLayer.final_functional_unit_cost, Number(sii.cogs_total_cost || 0));
    } else if (batchLayers.length === 0) {
      const batch = batchMap.get(sii.batch_id);
      const pi = batch?.purchase_invoice_id ? piMap.get(batch.purchase_invoice_id) : undefined;
      if (pi) {
        costResolutionStatus = 'single_batch_fallback';
        const piItem = piItemsByPiAndProduct.get(`${pi.id}:${sii.product_id}`);
        const fallbackUsd = piItem && Number(piItem.unit_price) > 0
          ? Number(piItem.unit_price)
          : (batch?.import_price_usd ? Number(batch.import_price_usd) : 0);
        const recRate = (pi.currency || 'USD').toUpperCase() === 'IDR' ? 1 : Number(pi.exchange_rate || 0);
        const syntheticLayer: CostLayerRecord | undefined = fallbackUsd > 0 ? {
          id: `batch-fallback-${sii.batch_id}`,
          purchase_invoice_id: pi.id,
          purchase_invoice_item_id: piItem?.id || '',
          batch_id: sii.batch_id,
          quantity: invoicedQty,
          currency: pi.currency || 'USD',
          exchange_rate: recRate,
          transaction_unit_cost: fallbackUsd,
          functional_unit_cost: round2(fallbackUsd * recRate),
          final_functional_unit_cost: round2(fallbackUsd * recRate),
        } : undefined;
        pushLayer(syntheticLayer, pi, invoicedQty, 0, Number(sii.cogs_total_cost || 0), pi.invoice_number);
      }
    }
  }

  // Weighted aggregation across resolved layers
  const totalLayerQty = resolvedLayers.reduce((s, l) => s + l.consumed_qty, 0);
  const totalUsdCost = round4(resolvedLayers.reduce((s, l) => s + l.usd_cost, 0));
  const totalUsdSettled = round4(resolvedLayers.reduce((s, l) => s + l.usd_cost_settled, 0));
  const totalAwaitingPaymentUsd = round4(resolvedLayers.reduce((s, l) => s + l.awaiting_payment_usd, 0));
  const totalUnresolvedUsd = round4(resolvedLayers.reduce((s, l) => s + l.unresolved_usd_settled, 0));

  let fxSettlementStatus: FxSettlementStatus = 'Missing Cost Layer';
  if (resolvedLayers.length > 0) {
    if (resolvedLayers.every((l) => l.purchase_currency === 'IDR')) {
      fxSettlementStatus = 'FX Not Applicable';
    } else if (totalUnresolvedUsd > 0.005) {
      fxSettlementStatus = 'Missing Settlement Evidence';
    } else if (totalUsdSettled > 0 && totalAwaitingPaymentUsd > 0.005) {
      fxSettlementStatus = 'Partial / Awaiting Payment';
    } else if (totalUsdSettled > 0) {
      fxSettlementStatus = 'Resolved';
    } else {
      fxSettlementStatus = 'Awaiting Payment';
    }
  }

  const actualPurchasePriceUsd = totalLayerQty > 0 && totalUsdCost > 0
    ? round4(totalUsdCost / totalLayerQty)
    : null;

  const recWeightedSum = resolvedLayers.reduce(
    (s, l) => (l.recognition_rate != null && l.usd_cost > 0 ? s + l.usd_cost * l.recognition_rate : s),
    0
  );
  const recWeight = resolvedLayers.reduce(
    (s, l) => (l.recognition_rate != null && l.usd_cost > 0 ? s + l.usd_cost : s),
    0
  );
  const purchaseRecognitionRate = recWeight > 0 ? round2(recWeightedSum / recWeight) : null;

  const payWeightedSum = resolvedLayers.reduce(
    (s, l) => (l.weighted_payment_rate != null && l.usd_cost_settled > 0 ? s + l.usd_cost_settled * l.weighted_payment_rate : s),
    0
  );
  const supplierPaymentRateWeighted = totalUsdSettled > 0 ? round2(payWeightedSum / totalUsdSettled) : null;

  // Commercial FX Gain/Loss (IDR):
  // Compare reference rate (SO commercial rate for USD SOs when present, otherwise purchase recognition rate)
  // against weighted supplier payment rate on the USD cost settled.
  let commercialFxGainLossIdr: number | null = null;
  if (totalUsdSettled > 0 && supplierPaymentRateWeighted != null) {
    let fxSum = 0;
    let hasFx = false;
    for (const l of resolvedLayers) {
      if (l.usd_cost_settled <= 0 || l.weighted_payment_rate == null) continue;
      const refRate = (soCurrency === 'USD' && soRate != null) ? soRate : l.recognition_rate;
      if (refRate != null && refRate > 0) {
        fxSum += l.usd_cost_settled * (refRate - l.weighted_payment_rate);
        hasFx = true;
      }
    }
    if (hasFx) commercialFxGainLossIdr = round2(fxSum);
  }

  const actualCogsIdr = sii.cogs_total_cost != null
    ? round2(Number(sii.cogs_total_cost))
    : (resolvedLayers.length > 0 ? round2(resolvedLayers.reduce((s, l) => s + l.functional_cogs_idr, 0)) : null);

  const productGrossProfitIdr = actualCogsIdr != null ? round2(invoicedRevenueIdr - actualCogsIdr) : null;

  const uniquePiNumbers = Array.from(new Set(resolvedLayers.map((l) => l.pi_number).filter(Boolean)));
  const purchaseInvoiceNumber = uniquePiNumbers.length === 0
    ? 'Unresolved'
    : uniquePiNumbers.length === 1
      ? uniquePiNumbers[0]
      : `${uniquePiNumbers[0]} (+${uniquePiNumbers.length - 1})`;

  return {
    id: sii.id,
    si_id: si.id,
    si_number: si.invoice_number,
    si_date: si.invoice_date,
    so_id: si.sales_order_id,
    so_number: so?.so_number || null,
    actual_invoice_currency: 'IDR',
    so_currency: soCurrency,
    so_rate: soRate,
    so_usd_quote_equivalent: soUsdQuoteEquivalent,
    customer_name: si.customer_name,
    product_id: sii.product_id,
    product_name: sii.product_name,
    product_unit: sii.product_unit,
    batch_id: sii.batch_id || null,
    batch_number: sii.batch_id ? (batchMap.get(sii.batch_id)?.batch_number || null) : null,
    invoiced_qty: invoicedQty,
    selling_price_per_unit: sellingPricePerUnit,
    invoiced_revenue_idr: invoicedRevenueIdr,
    actual_purchase_price_usd: actualPurchasePriceUsd,
    purchase_invoice_number: purchaseInvoiceNumber,
    purchase_recognition_rate: purchaseRecognitionRate,
    supplier_payment_rate_weighted: supplierPaymentRateWeighted,
    usd_cost_total: round2(totalUsdCost),
    usd_cost_settled: round2(totalUsdSettled),
    awaiting_payment_usd_amount: round2(totalAwaitingPaymentUsd),
    unresolved_usd_amount: round2(totalUnresolvedUsd),
    commercial_fx_gain_loss_idr: commercialFxGainLossIdr,
    actual_cogs_idr: actualCogsIdr,
    product_gross_profit_idr: productGrossProfitIdr,
    cost_resolution_status: costResolutionStatus,
    fx_settlement_status: fxSettlementStatus,
    layers: resolvedLayers,
  };
}

/**
 * Classifies non-cancelled, uninvoiced/partially-invoiced Sales Orders into the Pending section.
 * - Cancelled orders (e.g. SO-2026-0024) are excluded completely.
 * - stock_reserved orders without batch assignment -> 'Awaiting Batch Allocation'.
 * - shortage orders -> 'Shortage' with linked draft/open PO shown as planned procurement, never actual cost.
 */
export function buildPendingFxItems(params: {
  salesOrders: Array<{
    id: string;
    so_number: string;
    so_date: string;
    status: string;
    customer_name: string;
    items: Array<{
      id: string;
      product_id: string;
      product_name: string;
      product_unit: string;
      quantity: number;
    }>;
  }>;
  invoicedQtyBySoProduct: Map<string, number>;
  reservationsBySoItemId: Map<string, Array<{ batch_id: string | null; reserved_quantity: number; status: string; is_released: boolean }>>;
  draftPoByProductId: Map<string, { po_number: string; status: string; quantity: number }>;
}): { pendingItems: PendingFxItem[]; excludedCancelledCount: number } {
  const { salesOrders, invoicedQtyBySoProduct, reservationsBySoItemId, draftPoByProductId } = params;
  const pendingItems: PendingFxItem[] = [];
  let excludedCancelledCount = 0;

  for (const so of salesOrders) {
    const status = (so.status || '').toLowerCase();
    if (status === 'cancelled' || status === 'rejected') {
      excludedCancelledCount += 1;
      continue;
    }
    if (status === 'closed' || status === 'delivered') continue;

    for (const item of so.items) {
      const orderedQty = Number(item.quantity || 0);
      const invoicedQty = invoicedQtyBySoProduct.get(`${so.id}:${item.product_id}`) || 0;
      const pendingQty = round4(Math.max(0, orderedQty - invoicedQty));
      if (pendingQty <= 0.0001) continue;

      const activeReservations = (reservationsBySoItemId.get(item.id) || []).filter(
        (r) => !r.is_released && r.status === 'active'
      );
      const hasAssignedBatch = activeReservations.some((r) => Boolean(r.batch_id));
      const draftPo = draftPoByProductId.get(item.product_id);

      let pendingStatus: PendingFxItem['pending_status'];
      if (status === 'shortage') {
        pendingStatus = 'Shortage';
      } else if (status === 'stock_reserved' && !hasAssignedBatch) {
        pendingStatus = 'Awaiting Batch Allocation';
      } else if (activeReservations.length > 0 || status === 'stock_reserved') {
        pendingStatus = 'Reserved (Uninvoiced)';
      } else {
        pendingStatus = 'Pending Delivery';
      }

      pendingItems.push({
        id: `${so.id}:${item.id}`,
        so_id: so.id,
        so_number: so.so_number,
        so_date: so.so_date,
        so_status: so.status,
        customer_name: so.customer_name,
        product_id: item.product_id,
        product_name: item.product_name,
        product_unit: item.product_unit,
        ordered_qty: orderedQty,
        invoiced_qty: invoicedQty,
        pending_qty: pendingQty,
        pending_status: pendingStatus,
        planned_po_number: draftPo?.po_number || null,
        planned_po_status: draftPo?.status || null,
        planned_po_qty: draftPo?.quantity ?? null,
        planned_po_note: draftPo
          ? `Planned procurement (${draftPo.status.toUpperCase()} PO ${draftPo.po_number}) — not actual received cost`
          : null,
      });
    }
  }

  return { pendingItems, excludedCancelledCount };
}
