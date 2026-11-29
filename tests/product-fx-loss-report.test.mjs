import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';

const root = process.cwd();

async function loadProductFxModule() {
  const tsSource = readFileSync(resolve(root, 'src/utils/productFxLossReport.ts'), 'utf8');
  const { outputText } = ts.transpileModule(tsSource, {
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
    },
  });
  return import(`data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`);
}

test('1. SAPJ-26-016 / SO-2026-0018: uses actual COGS layer E0000333/2526 (USD 107.31, Rp 17,775) instead of batch E0000311/2526 (USD 112), keeps IDR invoice currency, and prorates PV/26-26/034', async () => {
  const { resolvePiPaymentSummaries, buildProductFxDetailRow } = await loadProductFxModule();

  const piE311 = {
    id: 'pi-e311',
    invoice_number: 'E0000311/2526',
    invoice_date: '2026-09-15',
    currency: 'USD',
    exchange_rate: 17500,
    total_amount: 56000,
    paid_amount: 56000,
    balance_amount: 0,
    supplier_name: 'Nectar Lifesciences',
  };
  const piE333 = {
    id: 'pi-e333',
    invoice_number: 'E0000333/2526',
    invoice_date: '2026-10-10',
    currency: 'USD',
    exchange_rate: 17775,
    total_amount: 21462,
    paid_amount: 21462,
    balance_amount: 0,
    supplier_name: 'Nectar Lifesciences',
  };
  const piMap = new Map([
    [piE311.id, piE311],
    [piE333.id, piE333],
  ]);

  // PV/26-26/034 settles multiple PIs (E0000333/2526 gets USD 21,462; another PI gets USD 34,390.40)
  const piPaymentsMap = resolvePiPaymentSummaries({
    allocations: [
      {
        id: 'va-1',
        purchase_invoice_id: 'pi-e333',
        payment_voucher_id: 'pv-034',
        allocated_amount: 21462,
        voucher_number: 'PV/26-26/034',
        voucher_date: '2026-11-04',
        payment_currency: 'USD',
        exchange_rate: 18136,
        amount: 55852.4,
        bank_currency: 'IDR',
        is_posted: true,
      },
      {
        id: 'va-2',
        purchase_invoice_id: 'pi-other',
        payment_voucher_id: 'pv-034',
        allocated_amount: 34390.4,
        voucher_number: 'PV/26-26/034',
        voucher_date: '2026-11-04',
        payment_currency: 'USD',
        exchange_rate: 18136,
        amount: 55852.4,
        bank_currency: 'IDR',
        is_posted: true,
      },
    ],
    piMap,
    usdBankOutflowByVoucherId: new Map(),
  });

  const layerE311 = {
    id: 'layer-e311',
    purchase_invoice_id: 'pi-e311',
    purchase_invoice_item_id: 'pii-e311',
    batch_id: 'batch-xmep',
    quantity: 500,
    currency: 'USD',
    exchange_rate: 17500,
    transaction_unit_cost: 112,
    functional_unit_cost: 1960000,
    final_functional_unit_cost: 1960000,
  };
  const layerE333 = {
    id: 'layer-e333',
    purchase_invoice_id: 'pi-e333',
    purchase_invoice_item_id: 'pii-e333',
    batch_id: 'batch-xmep',
    quantity: 200,
    currency: 'USD',
    exchange_rate: 17775,
    transaction_unit_cost: 107.31,
    functional_unit_cost: 1907435.25,
    final_functional_unit_cost: 1919879.58,
  };

  const row = buildProductFxDetailRow({
    si: {
      id: 'si-016',
      invoice_number: 'SAPJ-26-016',
      invoice_date: '2026-10-20',
      sales_order_id: 'so-018',
      customer_name: 'PT Pharma Customer',
    },
    sii: {
      id: 'sii-016',
      product_id: 'prod-cefixime',
      product_name: 'Cefixime USP',
      product_unit: 'kg',
      batch_id: 'batch-xmep',
      quantity: 200,
      unit_price: 2069100,
      cogs_total_cost: 383975915.06,
      cogs_layer_allocations: [
        {
          layer_id: 'layer-e333',
          pi_number: 'E0000333/2526',
          consumed_qty: 200,
          unit_cost: 1919879.58,
          cost: 383975915.06,
        },
      ],
    },
    so: {
      id: 'so-018',
      so_number: 'SO-2026-0018',
      currency: 'USD',
      commercial_usd_to_idr_rate: 17100,
      quoted_usd_unit_price: 121,
      so_unit_price: 121,
    },
    layersById: new Map([
      [layerE311.id, layerE311],
      [layerE333.id, layerE333],
    ]),
    layersByBatchId: new Map([['batch-xmep', [layerE311, layerE333]]]),
    // Batch points to E0000311/2526 @ USD 112/kg — must NOT be used over cogs_layer_allocations!
    batchMap: new Map([
      ['batch-xmep', { id: 'batch-xmep', batch_number: 'XMEP250178', import_price_usd: 112, purchase_invoice_id: 'pi-e311' }],
    ]),
    piMap,
    piItemsByPiAndProduct: new Map(),
    piPaymentsMap,
  });

  assert.equal(row.actual_invoice_currency, 'IDR');
  assert.equal(row.invoiced_revenue_idr, 413820000);
  assert.equal(row.so_usd_quote_equivalent, 24200);
  assert.equal(row.so_rate, 17100);
  assert.equal(row.purchase_invoice_number, 'E0000333/2526');
  assert.equal(row.actual_purchase_price_usd, 107.31);
  assert.equal(row.purchase_recognition_rate, 17775);
  assert.equal(row.supplier_payment_rate_weighted, 18136);
  assert.equal(row.usd_cost_settled, 21462);
  assert.equal(row.actual_cogs_idr, 383975915.06);
  assert.equal(row.product_gross_profit_idr, 29844084.94);
  assert.equal(row.commercial_fx_gain_loss_idr, -22234632); // 21,462 * (17,100 - 18,136)
});

test('2. USD-bank settlement rate evidence (PV/25-26/003 -> Rp 16,736) and missing journal fail-closed', async () => {
  const { resolvePiPaymentSummaries } = await loadProductFxModule();

  const piMap = new Map([
    ['pi-1', { id: 'pi-1', invoice_number: 'PI-001', invoice_date: '2026-10-01', currency: 'USD', exchange_rate: 16743, total_amount: 40000, paid_amount: 40000, balance_amount: 0 }],
    ['pi-2', { id: 'pi-2', invoice_number: 'PI-002', invoice_date: '2026-10-05', currency: 'USD', exchange_rate: 16800, total_amount: 5308.68, paid_amount: 5308.68, balance_amount: 0 }],
  ]);

  const summaryMap = resolvePiPaymentSummaries({
    allocations: [
      {
        id: 'va-usd-ok',
        purchase_invoice_id: 'pi-1',
        payment_voucher_id: 'pv-003',
        allocated_amount: 40000,
        voucher_number: 'PV/25-26/003',
        voucher_date: '2026-11-10',
        payment_currency: 'USD',
        exchange_rate: 1,
        amount: 40000,
        bank_currency: 'USD',
        is_posted: true,
      },
      {
        id: 'va-usd-missing-je',
        purchase_invoice_id: 'pi-2',
        payment_voucher_id: 'pv-missing',
        allocated_amount: 5308.68,
        voucher_number: 'PV/25-26/999',
        voucher_date: '2026-11-12',
        payment_currency: 'USD',
        exchange_rate: 1,
        amount: 5308.68,
        bank_currency: 'USD',
        is_posted: true,
      },
    ],
    piMap,
    usdBankOutflowByVoucherId: new Map([['pv-003', 669440000]]), // 40,000 * 16,736
  });

  const s1 = summaryMap.get('pi-1');
  assert.equal(s1.weighted_payment_rate, 16736);
  assert.equal(s1.resolved_usd_settled, 40000);
  assert.equal(s1.unresolved_usd_settled, 0);

  const s2 = summaryMap.get('pi-2');
  assert.equal(s2.weighted_payment_rate, null);
  assert.equal(s2.resolved_usd_settled, 0);
  assert.equal(s2.unresolved_usd_settled, 5308.68);
});

test('3. Weighted purchase price & weighted payment rate across multiple cost layers and multiple payments', async () => {
  const { resolvePiPaymentSummaries, buildProductFxDetailRow } = await loadProductFxModule();

  const piA = { id: 'pi-a', invoice_number: 'PI-A', invoice_date: '2026-10-01', currency: 'USD', exchange_rate: 16000, total_amount: 1000, paid_amount: 1000, balance_amount: 0, supplier_name: 'Sup A' };
  const piB = { id: 'pi-b', invoice_number: 'PI-B', invoice_date: '2026-10-15', currency: 'USD', exchange_rate: 17000, total_amount: 2000, paid_amount: 2000, balance_amount: 0, supplier_name: 'Sup B' };
  const piMap = new Map([[piA.id, piA], [piB.id, piB]]);

  const piPaymentsMap = resolvePiPaymentSummaries({
    allocations: [
      { id: 'va-a1', purchase_invoice_id: 'pi-a', payment_voucher_id: 'pv-a1', allocated_amount: 500, voucher_number: 'PV-1', voucher_date: '2026-10-10', payment_currency: 'USD', exchange_rate: 16200, amount: 500, bank_currency: 'IDR', is_posted: true },
      { id: 'va-a2', purchase_invoice_id: 'pi-a', payment_voucher_id: 'pv-a2', allocated_amount: 500, voucher_number: 'PV-2', voucher_date: '2026-10-20', payment_currency: 'USD', exchange_rate: 16600, amount: 500, bank_currency: 'IDR', is_posted: true },
      { id: 'va-b1', purchase_invoice_id: 'pi-b', payment_voucher_id: 'pv-b1', allocated_amount: 2000, voucher_number: 'PV-3', voucher_date: '2026-10-25', payment_currency: 'USD', exchange_rate: 17200, amount: 2000, bank_currency: 'IDR', is_posted: true },
    ],
    piMap,
    usdBankOutflowByVoucherId: new Map(),
  });

  // PI-A weighted payment rate = (500*16200 + 500*16600)/1000 = 16400
  assert.equal(piPaymentsMap.get('pi-a').weighted_payment_rate, 16400);

  const lA = { id: 'l-a', purchase_invoice_id: 'pi-a', purchase_invoice_item_id: 'pii-a', batch_id: 'b-1', quantity: 100, currency: 'USD', exchange_rate: 16000, transaction_unit_cost: 10, functional_unit_cost: 160000, final_functional_unit_cost: 160000 };
  const lB = { id: 'l-b', purchase_invoice_id: 'pi-b', purchase_invoice_item_id: 'pii-b', batch_id: 'b-1', quantity: 100, currency: 'USD', exchange_rate: 17000, transaction_unit_cost: 20, functional_unit_cost: 340000, final_functional_unit_cost: 340000 };

  const row = buildProductFxDetailRow({
    si: { id: 'si-m', invoice_number: 'SAPJ-26-099', invoice_date: '2026-10-28', sales_order_id: null, customer_name: 'Cust' },
    sii: {
      id: 'sii-m',
      product_id: 'prod-1',
      product_name: 'Product M',
      product_unit: 'kg',
      batch_id: 'b-1',
      quantity: 200,
      unit_price: 400000,
      cogs_total_cost: 50000000,
      cogs_layer_allocations: [
        { layer_id: 'l-a', consumed_qty: 100, unit_cost: 160000, cost: 16000000 },
        { layer_id: 'l-b', consumed_qty: 100, unit_cost: 340000, cost: 34000000 },
      ],
    },
    so: null,
    layersById: new Map([[lA.id, lA], [lB.id, lB]]),
    layersByBatchId: new Map([['b-1', [lA, lB]]]),
    batchMap: new Map(),
    piMap,
    piItemsByPiAndProduct: new Map(),
    piPaymentsMap,
  });

  // Weighted purchase USD/kg = (100*10 + 100*20) / 200 = 15
  assert.equal(row.actual_purchase_price_usd, 15);
  // Weighted rec rate = (1000*16000 + 2000*17000)/3000 = 16666.67
  assert.equal(row.purchase_recognition_rate, 16666.67);
  // Weighted pay rate = (1000*16400 + 2000*17200)/3000 = 16933.33
  assert.equal(row.supplier_payment_rate_weighted, 16933.33);
  assert.equal(row.purchase_invoice_number, 'PI-A (+1)');
});

test('4. Cancelled SO exclusion, Awaiting Batch Allocation, Shortage + Draft PO, and Missing Purchase Price fail-closed', async () => {
  const { buildPendingFxItems, buildProductFxDetailRow } = await loadProductFxModule();

  const { pendingItems, excludedCancelledCount } = buildPendingFxItems({
    salesOrders: [
      {
        id: 'so-24',
        so_number: 'SO-2026-0024',
        so_date: '2026-10-05',
        status: 'cancelled',
        customer_name: 'Cancelled Cust',
        items: [{ id: 'soi-24', product_id: 'p1', product_name: 'Prod 1', product_unit: 'kg', quantity: 100 }],
      },
      {
        id: 'so-13',
        so_number: 'SO-2026-0013',
        so_date: '2026-10-10',
        status: 'stock_reserved',
        customer_name: 'Reserved Cust',
        items: [{ id: 'soi-13', product_id: 'p2', product_name: 'Prod 2', product_unit: 'kg', quantity: 50 }],
      },
      {
        id: 'so-27',
        so_number: 'SO-2026-0027',
        so_date: '2026-11-01',
        status: 'shortage',
        customer_name: 'Shortage Cust',
        items: [{ id: 'soi-27', product_id: 'p3', product_name: 'Prod 3', product_unit: 'kg', quantity: 5000 }],
      },
    ],
    invoicedQtyBySoProduct: new Map(),
    reservationsBySoItemId: new Map([
      ['soi-13', [{ batch_id: null, reserved_quantity: 50, status: 'active', is_released: false }]],
    ]),
    draftPoByProductId: new Map([
      ['p3', { po_number: 'PO-2611-0002', status: 'draft', quantity: 5000 }],
    ]),
  });

  assert.equal(excludedCancelledCount, 1);
  assert.equal(pendingItems.length, 2);
  assert.equal(pendingItems[0].so_number, 'SO-2026-0013');
  assert.equal(pendingItems[0].pending_status, 'Awaiting Batch Allocation');
  assert.equal(pendingItems[1].so_number, 'SO-2026-0027');
  assert.equal(pendingItems[1].pending_status, 'Shortage');
  assert.equal(pendingItems[1].planned_po_number, 'PO-2611-0002');
  assert.match(pendingItems[1].planned_po_note, /not actual received cost/i);

  // Unallocated invoice item without batch or layers must NEVER invent a purchase price
  const unallocRow = buildProductFxDetailRow({
    si: { id: 'si-u', invoice_number: 'SAPJ-26-U', invoice_date: '2026-11-01', sales_order_id: null, customer_name: 'Cust' },
    sii: { id: 'sii-u', product_id: 'p2', product_name: 'Prod 2', product_unit: 'kg', batch_id: null, quantity: 50, unit_price: 100000, cogs_total_cost: null, cogs_layer_allocations: null },
    so: null,
    layersById: new Map(),
    layersByBatchId: new Map(),
    batchMap: new Map(),
    piMap: new Map(),
    piItemsByPiAndProduct: new Map(),
    piPaymentsMap: new Map(),
  });
  assert.equal(unallocRow.actual_purchase_price_usd, null);
  assert.equal(unallocRow.cost_resolution_status, 'unresolved');
});

test('5. UI & Excel export contract: 3 sheets, exact column names, separate Accounting FX, and on-screen/export agreement', () => {
  const dash = readFileSync(resolve(root, 'src/components/finance/FXBusinessDashboard.tsx'), 'utf8');
  assert.match(dash, /buildProductFxWorkbook/);
  assert.match(dash, /Net Accounting FX \(Separate\)/);

  const exp = readFileSync(resolve(root, 'src/utils/productFxExcelExport.ts'), 'utf8');
  assert.match(exp, /'FX Summary'/);
  assert.match(exp, /'Product FX Detail'/);
  assert.match(exp, /'Pending - Unmatched Items'/);
  assert.match(exp, /'Actual Invoice Currency'/);
  assert.match(exp, /'SO USD Quote Equivalent \(reference only\)'/);
  assert.match(exp, /'Commercial FX Rate Effect \(IDR, Resolved Only\)'/);
  assert.match(exp, /'FX Settlement Status'/);
  assert.match(exp, /filteredRows/);
});

test('6. Automatic Update & P&L GL Consistency: all core finance and profitability reports subscribe to useErpSyncListener and P&L uses pnlModel consistently', () => {
  const filesWithSync = [
    'src/components/finance/FXBusinessDashboard.tsx',
    'src/components/finance/FXReport.tsx',
    'src/components/finance/FinancialReports.tsx',
    'src/pages/reports/CanonicalSalesProfitReport.tsx',
    'src/components/finance/PayablesManager.tsx',
    'src/components/finance/PartyLedger.tsx',
    'src/components/finance/AccountLedger.tsx',
    'src/components/finance/BankLedger.tsx',
    'src/components/finance/CAReports.tsx',
  ];
  for (const rel of filesWithSync) {
    const content = readFileSync(resolve(root, rel), 'utf8');
    assert.match(content, /useErpSyncListener\(/, `Expected useErpSyncListener in ${rel}`);
  }

  const finRep = readFileSync(resolve(root, 'src/components/finance/FinancialReports.tsx'), 'utf8');
  // FinancialReports KPI cards, table, and Excel export all read from pnlModel (Trial Balance GL)
  assert.match(finRep, /buildPnLWorkbook\(pnlModel/);
  assert.doesNotMatch(finRep, /detailedPnL\?\.net_commercial_sales \?\?/);
  assert.doesNotMatch(finRep, /detailedPnL\?\.net_income \?\?/);
  assert.match(finRep, /GL Reconciliation Notice/);
});

test('7. Domestic IDR purchases classify as FX Not Applicable; unpaid USD as Awaiting Payment; paid USD missing JE as Missing Settlement Evidence', async () => {
  const { resolvePiPaymentSummaries, buildProductFxDetailRow } = await loadProductFxModule();

  // 7a. Domestic IDR purchase -> FX Not Applicable
  const piIdr = {
    id: 'pi-idr',
    invoice_number: 'DOM-2026-001',
    invoice_date: '2026-10-01',
    currency: 'IDR',
    exchange_rate: 1,
    total_amount: 50000000,
    paid_amount: 50000000,
    balance_amount: 0,
    supplier_name: 'Local Supplier',
  };
  const layerIdr = {
    id: 'layer-idr',
    purchase_invoice_id: 'pi-idr',
    purchase_invoice_item_id: 'pii-idr',
    batch_id: 'batch-idr',
    quantity: 100,
    currency: 'IDR',
    exchange_rate: 1,
    transaction_unit_cost: 500000,
    functional_unit_cost: 500000,
    final_functional_unit_cost: 500000,
  };
  const idrRow = buildProductFxDetailRow({
    si: { id: 'si-idr', invoice_number: 'SAPJ-26-DOM', invoice_date: '2026-10-15', sales_order_id: null, customer_name: 'Cust IDR' },
    sii: {
      id: 'sii-idr',
      product_id: 'p-idr',
      product_name: 'Local Product',
      product_unit: 'kg',
      batch_id: 'batch-idr',
      quantity: 10,
      unit_price: 700000,
      cogs_total_cost: 5000000,
      cogs_layer_allocations: [{ layer_id: 'layer-idr', consumed_qty: 10, cost: 5000000 }],
    },
    so: null,
    layersById: new Map([['layer-idr', layerIdr]]),
    layersByBatchId: new Map([['batch-idr', [layerIdr]]]),
    batchMap: new Map([['batch-idr', { id: 'batch-idr', purchase_invoice_id: 'pi-idr', import_price_usd: null }]]),
    piMap: new Map([['pi-idr', piIdr]]),
    piItemsByPiAndProduct: new Map(),
    piPaymentsMap: new Map(),
  });
  assert.equal(idrRow.fx_settlement_status, 'FX Not Applicable');
  assert.equal(idrRow.awaiting_payment_usd_amount, 0);
  assert.equal(idrRow.unresolved_usd_amount, 0);
  assert.equal(idrRow.commercial_fx_gain_loss_idr, null);

  // 7b. Unpaid USD purchase -> Awaiting Payment (not Missing Settlement Evidence)
  const piUnpaidUsd = {
    id: 'pi-unpaid',
    invoice_number: 'E0000999/2627',
    invoice_date: '2026-11-01',
    currency: 'USD',
    exchange_rate: 16800,
    total_amount: 10000,
    paid_amount: 0,
    balance_amount: 10000,
    supplier_name: 'Overseas Supplier',
  };
  const layerUnpaid = {
    id: 'layer-unpaid',
    purchase_invoice_id: 'pi-unpaid',
    purchase_invoice_item_id: 'pii-unpaid',
    batch_id: 'batch-unpaid',
    quantity: 100,
    currency: 'USD',
    exchange_rate: 16800,
    transaction_unit_cost: 100,
    functional_unit_cost: 1680000,
    final_functional_unit_cost: 1680000,
  };
  const unpaidRow = buildProductFxDetailRow({
    si: { id: 'si-unpaid', invoice_number: 'SAPJ-26-UNP', invoice_date: '2026-11-10', sales_order_id: null, customer_name: 'Cust' },
    sii: {
      id: 'sii-unpaid',
      product_id: 'p-usd',
      product_name: 'USD Product',
      product_unit: 'kg',
      batch_id: 'batch-unpaid',
      quantity: 20,
      unit_price: 2000000,
      cogs_total_cost: 33600000,
      cogs_layer_allocations: [{ layer_id: 'layer-unpaid', consumed_qty: 20, cost: 33600000 }],
    },
    so: null,
    layersById: new Map([['layer-unpaid', layerUnpaid]]),
    layersByBatchId: new Map([['batch-unpaid', [layerUnpaid]]]),
    batchMap: new Map([['batch-unpaid', { id: 'batch-unpaid', purchase_invoice_id: 'pi-unpaid', import_price_usd: 100 }]]),
    piMap: new Map([['pi-unpaid', piUnpaidUsd]]),
    piItemsByPiAndProduct: new Map(),
    piPaymentsMap: new Map(),
  });
  assert.equal(unpaidRow.fx_settlement_status, 'Awaiting Payment');
  assert.equal(unpaidRow.awaiting_payment_usd_amount, 2000);
  assert.equal(unpaidRow.unresolved_usd_amount, 0);

  // 7c. Paid USD purchase missing bank JE evidence -> Missing Settlement Evidence
  const missingEvPayments = resolvePiPaymentSummaries({
    allocations: [
      {
        id: 'va-miss',
        purchase_invoice_id: 'pi-unpaid',
        payment_voucher_id: 'pv-miss',
        allocated_amount: 2000,
        voucher_number: 'PV/26-26/999',
        voucher_date: '2026-11-12',
        payment_currency: 'USD',
        exchange_rate: 1,
        amount: 2000,
        bank_currency: 'USD',
        is_posted: true,
      },
    ],
    piMap: new Map([['pi-unpaid', piUnpaidUsd]]),
    usdBankOutflowByVoucherId: new Map(),
  });
  const missingEvRow = buildProductFxDetailRow({
    si: { id: 'si-miss', invoice_number: 'SAPJ-26-MISS', invoice_date: '2026-11-15', sales_order_id: null, customer_name: 'Cust' },
    sii: {
      id: 'sii-miss',
      product_id: 'p-usd',
      product_name: 'USD Product',
      product_unit: 'kg',
      batch_id: 'batch-unpaid',
      quantity: 20,
      unit_price: 2000000,
      cogs_total_cost: 33600000,
      cogs_layer_allocations: [{ layer_id: 'layer-unpaid', consumed_qty: 20, cost: 33600000 }],
    },
    so: null,
    layersById: new Map([['layer-unpaid', layerUnpaid]]),
    layersByBatchId: new Map([['batch-unpaid', [layerUnpaid]]]),
    batchMap: new Map([['batch-unpaid', { id: 'batch-unpaid', purchase_invoice_id: 'pi-unpaid', import_price_usd: 100 }]]),
    piMap: new Map([['pi-unpaid', piUnpaidUsd]]),
    piItemsByPiAndProduct: new Map(),
    piPaymentsMap: missingEvPayments,
  });
  assert.equal(missingEvRow.fx_settlement_status, 'Missing Settlement Evidence');
  assert.equal(missingEvRow.unresolved_usd_amount, 400);
  assert.equal(missingEvRow.awaiting_payment_usd_amount, 1600);
});

test('8. FX Dashboard -CORR/reference_id matching & Sales Profitability global dateRange + P&L separation', () => {
  const fxDash = readFileSync(resolve(root, 'src/components/finance/FXBusinessDashboard.tsx'), 'utf8');
  assert.match(fxDash, /-CORR/);
  assert.match(fxDash, /reference_id/);
  assert.match(fxDash, /buildProductFxWorkbook/);

  const fxExp = readFileSync(resolve(root, 'src/utils/productFxExcelExport.ts'), 'utf8');
  assert.match(fxExp, /Commercial FX Rate Effect \(Sold USD Layers, IDR\)/);
  assert.match(fxExp, /Awaiting Payment USD \(Sold Unpaid USD Cost\)/);

  const salesRep = readFileSync(resolve(root, 'src/pages/reports/CanonicalSalesProfitReport.tsx'), 'utf8');
  assert.match(salesRep, /useFinance\(\)/);
  assert.match(salesRep, /Separate from Full-Company GL P&amp;L/);

  const salesExcel = readFileSync(resolve(root, 'src/utils/salesProfitabilityExcelExport.ts'), 'utf8');
  assert.match(salesExcel, /SEPARATE FROM FULL-COMPANY GL P&L/);
});

test('9. adaptBatchOrdersResponse maps RPC sales_expense to line_sales_expense and erpSyncBus maps cross-user postgres_changes', async () => {
  const normSource = readFileSync(resolve(root, 'src/utils/salesProfitReportNormalizers.ts'), 'utf8');
  const { outputText: normOut } = ts.transpileModule(normSource, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  });
  const normMod = await import(`data:text/javascript;base64,${Buffer.from(normOut).toString('base64')}`);
  const adapted = normMod.adaptBatchOrdersResponse([{ line_id: 'l1', sales_expense: 69230.77 }]);
  assert.equal(adapted[0].line_sales_expense, 69230.77);

  const busSource = readFileSync(resolve(root, 'src/utils/erpSyncBus.ts'), 'utf8');
  assert.match(busSource, /postgres_changes/);
  assert.match(busSource, /handlePostgresChangePayload/);
  assert.match(busSource, /purchase_batch_cost_layers/);
  assert.match(busSource, /fx_revaluations/);
});

test('10. buildProductFxWorkbook outputs Batch Number, Source Line ID, TOTAL row, and reconciliation bridges', async () => {
  const { execFileSync } = await import('node:child_process');
  execFileSync('npx', [
    'esbuild',
    'src/utils/productFxExcelExport.ts',
    '--bundle',
    '--platform=node',
    '--format=esm',
    '--packages=external',
    '--outfile=node_modules/.cache/product_fx_excel_test.mjs',
  ]);
  const { buildProductFxWorkbook } = await import('../node_modules/.cache/product_fx_excel_test.mjs');

  const wb = buildProductFxWorkbook({
    startDate: '2025-01-29',
    endDate: '2026-11-20',
    summary: {
      netCommercialFxIdr: -42100000,
      approxCommercialFxUsd: -2500,
      totalUsdSettled: 10000,
      avgWeightedPayRate: 16840,
      totalAwaitingPaymentUsd: 2000,
      totalUnresolvedUsd: 0,
      totalGrossProfitIdr: 50000000,
      totalRevenueIdr: 200000000,
      totalCogsIdr: 150000000,
      pendingCount: 0,
      salesReturnsIdr: 5000000,
      netSalesIdr: 195000000,
      cogsTrueupIdr: 3000000,
      preReturnCogsIdr: 153000000,
      returnCogsReversalIdr: 4000000,
      netProductCogsIdr: 149000000,
      totalOpenUsdExposure: 7000,
    },
    accountingFx: {
      totalNetAccountingFx: -244137985,
      netRealized: -137341496.8,
      netUnrealized: -106796488.2,
    },
    excludedCancelledCount: 0,
    filteredRows: [
      {
        id: 'sii-1',
        si_id: 'si-1',
        si_number: 'SAPJ-26-076',
        si_date: '2026-10-15',
        actual_invoice_currency: 'IDR',
        product_id: 'p-1',
        product_name: 'Polyol A',
        product_unit: 'kg',
        invoiced_qty: 1000,
        selling_price_per_unit: 100000,
        invoiced_revenue_idr: 100000000,
        so_usd_quote_equivalent: null,
        so_rate: null,
        purchase_invoice_number: 'PI-1',
        fx_settlement_status: 'FX Settled',
        actual_purchase_price_usd: 5,
        purchase_recognition_rate: 16400,
        supplier_payment_rate_weighted: 16840,
        usd_cost_settled: 5000,
        actual_cogs_idr: 75000000,
        commercial_fx_gain_loss_idr: -21050000,
        product_gross_profit_idr: 25000000,
        batch_id: 'b-1',
        batch_number: 'BATCH-001',
        awaiting_payment_usd_amount: 0,
        unresolved_usd_amount: 0,
      },
      {
        id: 'sii-2',
        si_id: 'si-1',
        si_number: 'SAPJ-26-076',
        si_date: '2026-10-15',
        actual_invoice_currency: 'IDR',
        product_id: 'p-1',
        product_name: 'Polyol A',
        product_unit: 'kg',
        invoiced_qty: 1000,
        selling_price_per_unit: 100000,
        invoiced_revenue_idr: 100000000,
        so_usd_quote_equivalent: null,
        so_rate: null,
        purchase_invoice_number: 'PI-2',
        fx_settlement_status: 'FX Settled',
        actual_purchase_price_usd: 5,
        purchase_recognition_rate: 16400,
        supplier_payment_rate_weighted: 16840,
        usd_cost_settled: 5000,
        actual_cogs_idr: 75000000,
        commercial_fx_gain_loss_idr: -21050000,
        product_gross_profit_idr: 25000000,
        batch_id: 'b-2',
        batch_number: 'BATCH-002',
        awaiting_payment_usd_amount: 0,
        unresolved_usd_amount: 0,
      },
    ],
    filteredPendingItems: [],
    unmatchedPiExposures: [
      {
        supplier_name: 'Supplier X',
        pi_number: 'PI-OPEN-1',
        unsold_unmatched_usd: 5000,
        unallocated_share_pct: 100,
        pi_unpaid_usd: 5000,
      },
    ],
  });

  const wsSummary = wb.getWorksheet('FX Summary');
  const summaryMetrics = new Map();
  wsSummary.eachRow((row) => {
    summaryMetrics.set(String(row.getCell(1).value || ''), row.getCell(2).value);
  });
  assert.equal(summaryMetrics.get('Historical COGS True-Up (Selected Period, IDR)'), 3000000);
  assert.equal(summaryMetrics.get('Return COGS Reversal (IDR)'), -4000000);
  assert.equal(summaryMetrics.get('Net Product COGS (Reconciled to Sales Profitability, IDR)'), 149000000);
  assert.equal(summaryMetrics.get('Awaiting Payment USD (Sold Unpaid USD Cost)'), 2000);
  assert.equal(summaryMetrics.get('Unallocated / Unsold USD Purchase Exposure'), 5000);
  assert.equal(summaryMetrics.get('Total Open USD Exposure (AP Ledger)'), 7000);
  assert.equal(summaryMetrics.get('Scope Diff: GL Realised FX minus Commercial FX (IDR)'), -95241496.8);

  const wsDetail = wb.getWorksheet('Product FX Detail');
  const headerRow = wsDetail.getRow(1).values;
  assert.equal(headerRow[19], 'Batch Number');
  assert.equal(headerRow[20], 'Source Line ID');

  const row1 = wsDetail.getRow(2).values;
  assert.equal(row1[19], 'BATCH-001');
  assert.equal(row1[20], 'sii-1');

  const totalRow = wsDetail.getRow(4).values;
  assert.equal(totalRow[1], 'TOTAL');
  assert.equal(totalRow[3], '1 Distinct Invoices (2 Lines)');
  // Non-additive unit/rate cells must stay blank
  assert.equal(totalRow[5], '');
  assert.equal(totalRow[6], '');
  assert.equal(totalRow[12], '');
  assert.equal(totalRow[13], '');
  assert.equal(totalRow[14], '');
  // Additive totals
  assert.equal(totalRow[7], 200000000);
  assert.equal(totalRow[15], 10000);
  assert.equal(totalRow[16], 150000000);
  assert.equal(totalRow[17], -42100000);
  assert.equal(totalRow[18], 50000000);
});
