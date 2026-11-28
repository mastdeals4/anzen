import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createRequire } from 'node:module';
import ts from 'typescript';
import ExcelJS from 'exceljs';
import pg from 'pg';

const require = createRequire(import.meta.url);
const root = process.cwd();

function loadTsCjs(relPath, stripImportPattern, extraScope = {}) {
  let code = readFileSync(resolve(root, relPath), 'utf8');
  if (stripImportPattern) {
    code = code.replace(stripImportPattern, '');
  }
  const { outputText } = ts.transpileModule(code, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  });
  const mod = { exports: {} };
  const keys = Object.keys(extraScope);
  const fn = new Function('exports', 'require', 'module', ...keys, outputText);
  fn(mod.exports, require, mod, ...keys.map((k) => extraScope[k]));
  return mod.exports;
}

test('1. Realtime subscription & migration contract: petty_cash_transactions included in erpSyncBus & CanonicalSalesProfitReport', () => {
  const mig = readFileSync(resolve(root, 'supabase/migrations/20261129034500_petty_cash_sales_profitability_inclusion.sql'), 'utf8');
  assert.match(mig, /ADD COLUMN IF NOT EXISTS sales_order_allocations jsonb/i);
  assert.match(mig, /pct\.delivery_challan_id IS NOT NULL/);
  assert.match(mig, /pct\.finance_expense_id IS NULL/);
  assert.match(mig, /fe_pc\.petty_cash_transaction_id = pct\.id/);

  const bus = readFileSync(resolve(root, 'src/utils/erpSyncBus.ts'), 'utf8');
  assert.match(bus, /petty_cash_transactions:\s*\['petty_cash'/);

  const report = readFileSync(resolve(root, 'src/pages/reports/CanonicalSalesProfitReport.tsx'), 'utf8');
  assert.match(report, /'petty_cash'/);
});

test('2. Live DB Rollback Acceptance: DO-26-0068, DO-26-0024, DO-26-0030, DO-26-0049, PC-202610-018, multi-DO isolation, FE mirror exclusion, & Excel reconciliation', {
  skip: !process.env.READONLY_AUDIT_DB_URL && !process.env.SUPABASE_DB_URL ? 'DB URL not set' : false,
}, async () => {
  const connStr = process.env.SUPABASE_DB_URL || process.env.READONLY_AUDIT_DB_URL;
  const pool = new pg.Pool({ connectionString: connStr, ssl: { rejectUnauthorized: false } });
  const client = await pool.connect();

  try {
    await client.query('BEGIN');
    const migSql = readFileSync(
      resolve(root, 'supabase/migrations/20261129034500_petty_cash_sales_profitability_inclusion.sql'),
      'utf8'
    )
      .replace(/^BEGIN;/m, '')
      .replace(/^COMMIT;\s*$/m, '');
    await client.query(migSql);

    // Helper to get total allocated line expenses for a given DO challan_number
    async function getDoLineExpenseTotal(challanNumber) {
      const res = await client.query(`
        SELECT COALESCE(SUM(le.sales_expense), 0) AS tot
        FROM get_sales_profitability_line_expenses('2025-01-01', '2026-11-28') le
        JOIN sales_invoice_items sii ON sii.id = le.line_id
        JOIN delivery_challan_items dci ON dci.id = sii.delivery_challan_item_id
        JOIN delivery_challans dc ON dc.id = dci.challan_id
        WHERE dc.challan_number = $1
      `, [challanNumber]);
      return Math.round(Number(res.rows[0].tot) * 100) / 100;
    }

    // Benchmark 1: DO-26-0068: EXP/26/272 Rp360,000 + PC-202610-001 Rp101,500 = Rp461,500
    assert.equal(await getDoLineExpenseTotal('DO-26-0068'), 461500);

    // Benchmark 2: DO-26-0024: include PC-202606-019 Rp400,000
    assert.equal(await getDoLineExpenseTotal('DO-26-0024'), 400000);

    // Benchmark 3: DO-26-0030: include PC-202607-026 Rp100,000
    assert.equal(await getDoLineExpenseTotal('DO-26-0030'), 100000);

    // Benchmark 4: DO-26-0049: PC-202608-038 Rp100,000 + PC-202609-002 Rp101,500 + PC-202609-004 share Rp20,000 = Rp221,500
    assert.equal(await getDoLineExpenseTotal('DO-26-0049'), 221500);

    // Multi-DO Sanbe (EXP/25/263 + PCMIG-2512-0001 across DO-25-0001 & DO-25-0002, excluding DO-25-0003)
    assert.equal(await getDoLineExpenseTotal('DO-25-0001'), 23360.65);
    assert.equal(await getDoLineExpenseTotal('DO-25-0002'), 1401639.35);

    // Benchmark 5: PC-202610-018: retain Rp575,000 allocated to DO-26-0072 and Rp320,000 unallocated
    assert.equal(await getDoLineExpenseTotal('DO-26-0072'), 575000);

    const sumRes = await client.query(`SELECT get_sales_profitability_summary('2025-01-01', '2026-11-28') AS res`);
    const norm = loadTsCjs('src/utils/salesProfitReportNormalizers.ts');
    const adapted = norm.adaptProfitabilitySummaryResponse(sumRes.rows[0].res, new Map());
    // Unallocated includes PC-202610-018's Rp320,000 remainder
    assert.ok(adapted.company.unallocated_sales_expenses >= 320000);

    // Benchmark 6: Multi-DO PC voucher with sales_order_allocations must NOT charge entire voucher to primary delivery_challan_id
    const do30Id = (await client.query(`SELECT id FROM delivery_challans WHERE challan_number = 'DO-26-0030'`)).rows[0].id;
    const do30Dci = (await client.query(`SELECT id FROM delivery_challan_items WHERE challan_id = $1 LIMIT 1`, [do30Id])).rows[0].id;
    const multiPcAlloc = [{
      allocation_type: 'do_item',
      delivery_challan_id: do30Id,
      delivery_challan_item_id: do30Dci,
      allocated_amount: 150000,
    }];
    await client.query(`
      INSERT INTO petty_cash_transactions (
        transaction_number, transaction_date, transaction_type, amount, description,
        expense_category, approval_status, delivery_challan_id, sales_order_allocations
      ) VALUES (
        'PC-TEST-MULTI', '2026-10-15', 'expense', 500000, 'Multi-DO test',
        'travel_conveyance', 'approved', $1, $2::jsonb
      )
    `, [do30Id, JSON.stringify(multiPcAlloc)]);
    // DO-26-0030 must increase by 150,000 (100,000 + 150,000 = 250,000), NOT 500,000!
    assert.equal(await getDoLineExpenseTotal('DO-26-0030'), 250000);

    // Benchmark 7: No duplicate inclusion when a Petty Cash transaction has a Finance Expense mirror
    await client.query(`
      INSERT INTO petty_cash_transactions (
        transaction_number, transaction_date, transaction_type, amount, description,
        expense_category, approval_status, delivery_challan_id, finance_expense_id
      ) VALUES (
        'PC-TEST-MIRROR', '2026-10-15', 'expense', 200000, 'Mirror test',
        'delivery_sales', 'approved', $1, (SELECT id FROM finance_expenses WHERE pph_tax_period_id IS NULL LIMIT 1)
      )
    `, [do30Id]);
    assert.equal(await getDoLineExpenseTotal('DO-26-0030'), 250000);

    // Benchmark 8: Product totals, invoice lines, company summary, and Excel export reconcile exactly
    const productsWithBatches = [];
    const batchOrdersMap = new Map();
    for (const prod of adapted.products) {
      const bRes = await client.query(`SELECT get_sales_profitability_product_batches($1, '2025-01-01', '2026-11-28') AS res`, [prod.product_id]);
      const env = norm.adaptProductBatchEnvelope(bRes.rows[0].res, prod.product_code);
      productsWithBatches.push({ product: prod, batches: env.batches });
      for (const b of env.batches) {
        if (!b.batch_id) continue;
        const oRes = await client.query(`SELECT get_sales_profitability_batch_orders($1, '2025-01-01', '2026-11-28') AS res`, [b.batch_id]);
        batchOrdersMap.set(b.batch_id, norm.adaptBatchOrdersResponse(oRes.rows[0].res, b.batch_number));
      }
    }

    const allocMod = loadTsCjs('src/utils/expenseAllocation.ts');
    const spMod = loadTsCjs(
      'src/utils/salesProfitabilityExcelExport.ts',
      /import\s+\{[\s\S]*?salesProfitabilityEngine[\s\S]*?;|import\s+\{[\s\S]*?expenseAllocation[\s\S]*?;/g,
      { computeCostPerKg: allocMod.computeCostPerKg, normalizeQtyToKg: allocMod.normalizeQtyToKg }
    );
    const unitTotals = norm.summarizeQuantitiesByUnit(adapted.products.map(p => ({ unit: p.product_unit, quantity: p.sold_qty })));
    const wb = spMod.buildSalesProfitabilityWorkbook({
      company: adapted.company,
      products: adapted.products,
      monthly: adapted.monthly,
      unitTotals,
      productsWithBatches,
      batchOrdersMap,
    }, { startDate: '2025-01-01', endDate: '2026-11-28', label: 'Full Period', exportFormat: 'detailed' });

    const buf = await wb.xlsx.writeBuffer();
    const loaded = new ExcelJS.Workbook();
    await loaded.xlsx.load(buf);
    const wsDet = loaded.getWorksheet('SALES DETAIL');

    let sumDetExp = 0;
    let totalRowExp = 0;
    let netCompanyTotalExp = 0;
    wsDet.eachRow((row, idx) => {
      if (idx <= 5) return;
      const c1 = String(row.getCell(1).value || '');
      if (c1 === 'TOTAL') totalRowExp = Number(row.getCell(13).value || 0);
      else if (c1 === 'NET COMPANY TOTAL') netCompanyTotalExp = Number(row.getCell(13).value || 0);
      else if (c1 !== 'CREDIT NOTES' && c1 !== 'UNALLOCATED') sumDetExp += Number(row.getCell(13).value || 0);
    });

    const lineExpSumRes = await client.query(`SELECT ROUND(SUM(sales_expense), 2) AS tot FROM get_sales_profitability_line_expenses('2025-01-01', '2026-11-28')`);
    const dbLineExpTot = Number(lineExpSumRes.rows[0].tot);

    assert.ok(Math.abs(Math.round(sumDetExp * 100) / 100 - dbLineExpTot) <= 0.05);
    assert.ok(Math.abs(Math.round(totalRowExp * 100) / 100 - dbLineExpTot) <= 0.05);
    assert.ok(Math.abs(netCompanyTotalExp - adapted.company.sales_expenses) <= 0.05);

    await client.query('ROLLBACK');
  } finally {
    client.release();
    await pool.end();
  }
});
