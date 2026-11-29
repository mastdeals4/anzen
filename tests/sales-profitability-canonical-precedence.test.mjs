import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import pg from 'pg';

// Bundle pure TS helpers for Node execution
fs.mkdirSync('node_modules/.cache', { recursive: true });
execFileSync('npx', [
  'esbuild',
  'src/services/salesProfitabilityEngine.ts',
  '--bundle',
  '--platform=node',
  '--format=esm',
  '--external:@supabase/supabase-js',
  '--outfile=node_modules/.cache/sp_engine_test.mjs',
]);
execFileSync('npx', [
  'esbuild',
  'src/utils/salesProfitReportNormalizers.ts',
  '--bundle',
  '--platform=node',
  '--format=esm',
  '--outfile=node_modules/.cache/sp_norm_test.mjs',
]);
execFileSync('npx', [
  'esbuild',
  'src/utils/salesProfitabilityExcelExport.ts',
  '--bundle',
  '--platform=node',
  '--format=esm',
  '--external:exceljs',
  '--external:@supabase/supabase-js',
  '--outfile=node_modules/.cache/sp_export_test.mjs',
]);

const { resolveAuthoritativeInvoiceItemCOGS } = await import('../node_modules/.cache/sp_engine_test.mjs');
const { adaptProfitabilitySummaryResponse } = await import('../node_modules/.cache/sp_norm_test.mjs');
const { buildSalesProfitabilityWorkbook } = await import('../node_modules/.cache/sp_export_test.mjs');

test('A. Canonical COGS precedence: RPC line_cost (95,000) overrides old snapshot (100,000)', () => {
  const res = resolveAuthoritativeInvoiceItemCOGS(
    {
      line_id: 'line-1',
      invoice_id: 'inv-1',
      invoice_number: 'SAPJ-26-001',
      invoice_date: '2026-01-15',
      customer_id: 'cust-1',
      customer_name: 'Test',
      sales_order_id: null,
      so_number: null,
      dc_id: null,
      dc_number: null,
      quantity: 10,
      selling_price: 15000,
      gross_sales: 150000,
      unit_cost: 9500,
      line_cost: 95000,
      line_sales_expense: 0,
      net_selling_realization: 150000,
      gross_profit: 55000,
      profit: 55000,
      profit_margin_pct: 36.67,
      expenses: [],
    },
    {
      id: 'line-1',
      cogs_total_cost: 100000,
      cogs_unit_cost: 10000,
      cogs_layer_allocations: [{ layer_id: 'l1', consumed_qty: 10, unit_cost: 9500, cost: 95000 }],
    },
    12000
  );
  assert.equal(res.unresolved, false);
  assert.equal(res.lineCost, 95000);
  assert.equal(res.unitCost, 9500);
  assert.equal(res.allocations.length, 1);
});

test('B. Unresolved cost: NULL canonical RPC cost stays NULL even when old snapshot or batch cost exists', () => {
  const res = resolveAuthoritativeInvoiceItemCOGS(
    {
      line_id: 'line-2',
      invoice_id: 'inv-2',
      invoice_number: 'SAPJ-26-002',
      invoice_date: '2026-01-16',
      customer_id: 'cust-1',
      customer_name: 'Test',
      sales_order_id: null,
      so_number: null,
      dc_id: null,
      dc_number: null,
      quantity: 10,
      selling_price: 15000,
      gross_sales: 150000,
      unit_cost: null,
      line_cost: null,
      line_sales_expense: 0,
      net_selling_realization: 150000,
      gross_profit: null,
      profit: null,
      profit_margin_pct: null,
      expenses: [],
    },
    {
      id: 'line-2',
      cogs_total_cost: 100000,
      cogs_unit_cost: 10000,
      cogs_layer_allocations: [],
    },
    12000
  );
  assert.equal(res.unresolved, true);
  assert.equal(res.lineCost, null);
  assert.equal(res.unitCost, null);
});

test('C & G. Date-range stability & redundant snapshot fetch removal in CanonicalSalesProfitReport', () => {
  const src = fs.readFileSync('src/pages/reports/CanonicalSalesProfitReport.tsx', 'utf8');
  assert.match(src, /summaryReqIdRef/);
  assert.match(src, /activePeriodKeyRef/);
  assert.match(src, /cacheGenRef/);
  assert.match(src, /inFlightBatchesRef/);
  assert.match(src, /inFlightOrdersRef/);
  assert.doesNotMatch(src, /\.select\(['"]id,\s*quantity,\s*unit_price,\s*cogs_unit_cost/);
});

const dbUrl = process.env.SUPABASE_DB_URL;

test('D, E, F & H. Live read-only audit: all 26 products, all 115 lines, returns, and 3-sheet Excel parity (2025-01-29..2026-11-29)', { skip: !dbUrl }, async () => {
  const client = new pg.Client({ connectionString: dbUrl });
  await client.connect();
  try {
    const { rows: [sRow] } = await client.query(
      `SELECT public.get_sales_profitability_summary('2025-01-29'::date, '2026-11-29'::date) AS s`
    );
    const adapted = adaptProfitabilitySummaryResponse(sRow.s);
    const { company, products, monthly } = adapted;

    // H. All 26 products: resolved, trimmed names, loss-making preserved
    assert.equal(products.length, 26);
    for (const p of products) {
      assert.equal(p.has_unreported_cost, false, `${p.product_name} must have resolved cost`);
      assert.equal(p.product_name, p.product_name.trim(), `${p.product_name} must be trimmed`);
      assert.ok(p.product_cost != null && Number.isFinite(p.product_cost));
    }
    const lossNames = [
      'Ferrous Fumarate USP',
      'Ibuprofen USP',
      'Ketoconazole USP',
      'Piperazine Phosphate',
      'Piroxicam USP',
    ];
    for (const name of lossNames) {
      const row = products.find((p) => p.product_name === name);
      assert.ok(row, `Missing product ${name}`);
      assert.ok((row.gross_profit ?? 0) < 0, `${name} must preserve negative margin`);
    }

    // D. All 115 canonical lines via get_sales_profitability_batch_orders
    const { rows: batches } = await client.query(`
      SELECT DISTINCT batch_id
      FROM public.get_authoritative_sales_line_cogs('2025-01-29'::date, '2026-11-29'::date)
      WHERE batch_id IS NOT NULL
    `);
    const batchOrdersMap = new Map();
    const prodBatchesMap = new Map();
    let lineCount = 0;
    let detailCogsSum = 0;

    for (const b of batches) {
      const { rows: [oRow] } = await client.query(
        `SELECT public.get_sales_profitability_batch_orders($1::uuid, '2025-01-29'::date, '2026-11-29'::date) AS o`,
        [b.batch_id]
      );
      const rawOrders = oRow.o || [];
      const resolved = rawOrders.map((ord) => {
        lineCount++;
        const cr = resolveAuthoritativeInvoiceItemCOGS(ord, undefined);
        assert.equal(cr.unresolved, false, `Line ${ord.line_id} must be resolved`);
        detailCogsSum += cr.lineCost ?? 0;
        if (!prodBatchesMap.has(ord.product_id || b.batch_id)) {
          // Track batch under its product via summary lookup below
        }
        return {
          ...ord,
          line_cost: cr.lineCost,
          unit_cost: cr.unitCost,
          line_sales_expense: Number(ord.line_sales_expense ?? 0),
          gross_sales: Number(ord.gross_sales ?? 0),
        };
      });
      batchOrdersMap.set(String(b.batch_id), resolved);
    }

    assert.equal(lineCount, 115, 'Must have exactly 115 active invoice detail lines');
    assert.equal(
      Number(detailCogsSum.toFixed(2)),
      Number(company.product_cost.toFixed(2)),
      'Sum of 115 canonical invoice lines must equal pre-return product_cost'
    );

    // E. Returns: CN-26-0001 physical return reduces Net Sales and Net COGS
    assert.equal(Number(company.sales_returns), 1572375);
    assert.equal(Number(company.return_cogs), 1227102.5);
    assert.equal(
      Number((company.product_cost - company.return_cogs).toFixed(2)),
      Number(company.net_product_cost.toFixed(2))
    );

    // F. Excel 3-sheet parity with zero JE2611-0509 double-counting
    const { rows: batchProds } = await client.query(`
      SELECT id AS batch_id, product_id, batch_number FROM public.batches
      WHERE id = ANY($1::uuid[])
    `, [batches.map((b) => b.batch_id)]);
    for (const bp of batchProds) {
      if (!prodBatchesMap.has(bp.product_id)) prodBatchesMap.set(bp.product_id, []);
      prodBatchesMap.get(bp.product_id).push({ batch_id: bp.batch_id, batch_number: bp.batch_number });
    }
    const productsWithBatches = products.map((p) => ({
      product: p,
      batches: prodBatchesMap.get(p.product_id) || [],
    }));

    const wb = buildSalesProfitabilityWorkbook(
      {
        company,
        products,
        monthly,
        unitTotals: [{ unit: 'kg', quantity: company.total_qty_sold }],
        productsWithBatches,
        batchOrdersMap,
      },
      { startDate: '2025-01-29', endDate: '2026-11-29', label: 'Full History', exportFormat: 'detailed' }
    );
    assert.deepEqual(wb.worksheets.map((w) => w.name), ['SUMMARY', 'PRODUCT PROFITABILITY', 'SALES DETAIL']);

    const wsDetail = wb.getWorksheet('SALES DETAIL');
    const detailText = [];
    wsDetail.eachRow((row) => detailText.push(String(row.getCell(1).value || '')));
    assert.ok(!detailText.includes('JE2611-0509'), 'SALES DETAIL must NOT double-count JE2611-0509 when canonical line costs are used');
  } finally {
    await client.end();
  }
});
