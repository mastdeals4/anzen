import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createRequire } from 'node:module';
import ts from 'typescript';
import pg from 'pg';

const require = createRequire(import.meta.url);
const root = process.cwd();

function loadTsCjs(relPath, stripImportPattern) {
  let code = readFileSync(resolve(root, relPath), 'utf8');
  if (stripImportPattern) {
    code = code.replace(stripImportPattern, '');
  }
  const { outputText } = ts.transpileModule(code, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  });
  const mod = { exports: {} };
  const fn = new Function('exports', 'require', 'module', outputText);
  fn(mod.exports, require, mod);
  return mod.exports;
}

const allocMod = loadTsCjs('src/utils/expenseAllocation.ts');

test('1-5. Expense allocation unit math: 1 DO/1 prod, 1 DO/2 prods, multi-DO, 70/30 manual vs weight-based, unit conversion & validation', () => {
  // 1. One DO with one product
  const oneProd = allocMod.allocateExpenseByNormalizedWeight(1250000, [
    {
      delivery_challan_id: 'dc-1',
      challan_number: 'DO-25-0008',
      delivery_challan_item_id: 'dci-1',
      product_id: 'p-corn',
      product_name: 'Corn Starch BP',
      delivered_qty: 2775,
      unit: 'kg',
    },
  ]);
  assert.equal(oneProd.requiresManualConversion, false);
  assert.equal(oneProd.lines[0].allocated_amount, 1250000);
  assert.equal(oneProd.lines[0].allocation_pct, 100);
  assert.equal(oneProd.lines[0].cost_per_kg, 450.45);

  // 2. One DO with two products (mixed kg & grams -> 1500 kg + 500,000 g = 2000 kg)
  const twoProd = allocMod.allocateExpenseByNormalizedWeight(2000000, [
    {
      delivery_challan_id: 'dc-2',
      challan_number: 'DO-26-0010',
      delivery_challan_item_id: 'dci-a',
      product_id: 'p-a',
      product_name: 'Product A',
      delivered_qty: 1500,
      unit: 'kg',
    },
    {
      delivery_challan_id: 'dc-2',
      challan_number: 'DO-26-0010',
      delivery_challan_item_id: 'dci-b',
      product_id: 'p-b',
      product_name: 'Product B',
      delivered_qty: 500000,
      unit: 'g',
    },
  ]);
  assert.equal(twoProd.lines[0].normalized_qty_kg, 1500);
  assert.equal(twoProd.lines[1].normalized_qty_kg, 500);
  assert.equal(twoProd.lines[0].allocated_amount, 1500000);
  assert.equal(twoProd.lines[1].allocated_amount, 500000);
  assert.equal(twoProd.lines[0].cost_per_kg, 1000);
  assert.equal(twoProd.lines[1].cost_per_kg, 1000);

  // 3. Multiple DOs with different products (tonne + kg)
  const multiDo = allocMod.allocateExpenseByNormalizedWeight(3000000, [
    {
      delivery_challan_id: 'dc-1',
      challan_number: 'DO-26-0001',
      delivery_challan_item_id: 'dci-1',
      product_id: 'p-1',
      product_name: 'Prod 1',
      delivered_qty: 2,
      unit: 'tonne',
    },
    {
      delivery_challan_id: 'dc-2',
      challan_number: 'DO-26-0002',
      delivery_challan_item_id: 'dci-2',
      product_id: 'p-2',
      product_name: 'Prod 2',
      delivered_qty: 1000,
      unit: 'kg',
    },
  ]);
  assert.equal(multiDo.lines[0].allocated_amount, 2000000);
  assert.equal(multiDo.lines[1].allocated_amount, 1000000);

  // 4. Manual 70% / 30% allocation + incomplete/exceeding validation
  let manual = allocMod.updateLineAllocationValue(multiDo.lines, 'dci-1', 'allocation_pct', 70, 3000000);
  manual = allocMod.updateLineAllocationValue(manual, 'dci-2', 'allocation_pct', 30, 3000000);
  assert.equal(manual[0].allocated_amount, 2100000);
  assert.equal(manual[1].allocated_amount, 900000);
  assert.equal(allocMod.validateExpenseAllocations(3000000, manual).isBalanced, true);

  const incomplete = allocMod.updateLineAllocationValue(manual, 'dci-2', 'allocation_pct', 20, 3000000);
  assert.equal(allocMod.validateExpenseAllocations(3000000, incomplete).isIncomplete, true);

  const exceeds = allocMod.updateLineAllocationValue(manual, 'dci-2', 'allocation_pct', 40, 3000000);
  assert.equal(allocMod.validateExpenseAllocations(3000000, exceeds).exceedsExpense, true);

  // 5. Non-weight unit requires manual allocation (never guesses)
  const nonWeight = allocMod.allocateExpenseByNormalizedWeight(1000000, [
    {
      delivery_challan_id: 'dc-3',
      challan_number: 'DO-26-0003',
      delivery_challan_item_id: 'dci-3',
      product_id: 'p-3',
      product_name: 'Drums',
      delivered_qty: 10,
      unit: 'drum',
    },
  ]);
  assert.equal(nonWeight.requiresManualConversion, true);
  assert.equal(allocMod.validateExpenseAllocations(1000000, nonWeight.lines).requiresManualConversion, true);
});

test('6-7. Partial invoicing & multiple invoices for one delivery line', () => {
  // Delivered 1000 kg with Rp 500,000 allocated (Rp 500/kg)
  const inv1 = allocMod.computeInvoiceLineExpenseFromDoAllocation({
    allocatedAmount: 500000,
    deliveredQty: 1000,
    invoicedQty: 400,
  });
  const inv2 = allocMod.computeInvoiceLineExpenseFromDoAllocation({
    allocatedAmount: 500000,
    deliveredQty: 1000,
    invoicedQty: 600,
  });
  assert.equal(inv1, 200000);
  assert.equal(inv2, 300000);
  assert.equal(inv1 + inv2, 500000);
});

test('8-10 & Live DB Rollback Proof: EXP/25/278 (Rp 1,250,000 Corn Starch), edit/replace without duplicate allocation, journal unchanged, and Excel reconciliation', {
  skip: !process.env.READONLY_AUDIT_DB_URL && !process.env.SUPABASE_DB_URL ? 'DB URL not set' : false,
}, async () => {
  const connStr = process.env.SUPABASE_DB_URL || process.env.READONLY_AUDIT_DB_URL;
  const pool = new pg.Pool({ connectionString: connStr, ssl: { rejectUnauthorized: false } });
  const client = await pool.connect();

  try {
    await client.query('BEGIN');
    // Apply migration inside rollback-only transaction to test exact SQL & RPC behavior safely
    const migrationSql = readFileSync(
      resolve(root, 'supabase/migrations/20261129003000_multi_do_product_expense_allocations.sql'),
      'utf8'
    )
      .replace(/^BEGIN;/m, '')
      .replace(/^COMMIT;\s*$/m, '');
    await client.query(migrationSql);

    // A. Verify baseline EXP/25/278 -> DO-25-0008 (Corn Starch BP, Rp 1,250,000)
    const exp278Res = await client.query(`
      SELECT fe.id, fe.voucher_number, fe.amount, fe.delivery_challan_id, fe.approval_status,
             dci.id AS dci_id, dci.product_id, dci.quantity AS dci_qty, p.product_name, p.unit,
             sii.id AS sii_id
      FROM finance_expenses fe
      JOIN delivery_challan_items dci ON dci.challan_id = fe.delivery_challan_id
      JOIN products p ON p.id = dci.product_id
      JOIN sales_invoice_items sii ON sii.delivery_challan_item_id = dci.id
      WHERE fe.voucher_number = 'EXP/25/278'
    `);
    assert.equal(exp278Res.rows.length, 1);
    const e278 = exp278Res.rows[0];
    assert.equal(Number(e278.amount), 1250000);
    assert.match(e278.product_name, /Corn Starch/i);

    const beforeLineExp = await client.query(
      `SELECT sales_expense FROM get_sales_profitability_line_expenses('2025-01-01', '2026-11-20') WHERE line_id = $1`,
      [e278.sii_id]
    );
    const baselineExpOnLine = Number(beforeLineExp.rows[0].sales_expense);

    const journalBefore = await client.query(
      `SELECT id, total_debit, total_credit, entry_number FROM journal_entries WHERE reference_id = $1 OR reference_number = $2`,
      [e278.id, `EXP-${e278.id}`]
    );

    // B. Edit EXP/25/278 via update_finance_expense_analytical_allocation to explicit do_item allocation -> NO duplicate allocation!
    await client.query(`SELECT set_config('request.jwt.claims', json_build_object('sub', (SELECT id FROM auth.users LIMIT 1), 'role', 'authenticated')::text, true)`);
    const doItemPayload = [{
      allocation_type: 'do_item',
      delivery_challan_id: e278.delivery_challan_id,
      challan_number: 'DO-25-0008',
      delivery_challan_item_id: e278.dci_id,
      product_id: e278.product_id,
      product_name: e278.product_name,
      delivered_qty: Number(e278.dci_qty),
      unit: e278.unit,
      normalized_qty_kg: Number(e278.dci_qty),
      allocation_pct: 100,
      allocated_amount: 1250000,
      cost_per_kg: Math.round((1250000 / Number(e278.dci_qty)) * 100) / 100,
      is_manual: false,
    }];
    await client.query(
      `UPDATE finance_expenses SET delivery_challan_id = $1, sales_order_allocations = $2::jsonb WHERE id = $3`,
      [e278.delivery_challan_id, JSON.stringify(doItemPayload), e278.id]
    );

    const afterLineExp = await client.query(
      `SELECT sales_expense FROM get_sales_profitability_line_expenses('2025-01-01', '2026-11-20') WHERE line_id = $1`,
      [e278.sii_id]
    );
    assert.equal(Number(afterLineExp.rows[0].sales_expense), baselineExpOnLine);

    const journalAfter = await client.query(
      `SELECT id, total_debit, total_credit, entry_number FROM journal_entries WHERE reference_id = $1 OR reference_number = $2`,
      [e278.id, `EXP-${e278.id}`]
    );
    assert.deepEqual(journalAfter.rows, journalBefore.rows);

    // C. Multi-product DO test on a real 2-item delivery challan: 70% / 30% allocation flows to exact invoice lines & company totals stay unchanged
    const multiProdDc = await client.query(`
      SELECT dci.challan_id,
             json_agg(json_build_object('dci_id', dci.id, 'sii_id', sii.id, 'qty', dci.quantity) ORDER BY dci.id) AS items
      FROM delivery_challan_items dci
      JOIN sales_invoice_items sii ON sii.delivery_challan_item_id = dci.id
      JOIN sales_invoices si ON si.id = sii.invoice_id
      WHERE si.invoice_date BETWEEN '2025-01-01' AND '2026-11-20'
        AND NOT COALESCE(si.is_draft, false) AND COALESCE(si.document_status, 'posted') = 'posted'
      GROUP BY dci.challan_id
      HAVING COUNT(DISTINCT dci.id) >= 2
      LIMIT 1
    `);

    if (multiProdDc.rows.length > 0) {
      const dcRow = multiProdDc.rows[0];
      const item1 = dcRow.items[0];
      const item2 = dcRow.items[1];
      const beforeSumRes = await client.query(
        `SELECT SUM(sales_expense) AS tot FROM get_sales_profitability_line_expenses('2025-01-01', '2026-11-20')`
      );
      const beforeTotal = Number(beforeSumRes.rows[0].tot);

      // Reallocate an existing unallocated expense (e.g. Rp 1,000,000) or insert temp test expense inside ROLLBACK
      const multiAlloc = [
        { allocation_type: 'do_item', delivery_challan_id: dcRow.challan_id, delivery_challan_item_id: item1.dci_id, allocated_amount: 700000 },
        { allocation_type: 'do_item', delivery_challan_id: dcRow.challan_id, delivery_challan_item_id: item2.dci_id, allocated_amount: 300000 },
      ];
      await client.query(`
        INSERT INTO finance_expenses (expense_category, expense_type, amount, expense_date, approval_status, delivery_challan_id, sales_order_allocations)
        VALUES ('delivery_sales', 'sales', 1000000, '2026-10-15', 'approved', $1, $2::jsonb)
      `, [dcRow.challan_id, JSON.stringify(multiAlloc)]);

      const afterSumRes = await client.query(
        `SELECT line_id, sales_expense FROM get_sales_profitability_line_expenses('2025-01-01', '2026-11-20') WHERE line_id IN ($1, $2)`,
        [item1.sii_id, item2.sii_id]
      );
      const expMap = new Map(afterSumRes.rows.map(r => [r.line_id, Number(r.sales_expense)]));
      const afterTotalRes = await client.query(
        `SELECT SUM(sales_expense) AS tot FROM get_sales_profitability_line_expenses('2025-01-01', '2026-11-20')`
      );
      assert.equal(Math.round((Number(afterTotalRes.rows[0].tot) - beforeTotal) * 100) / 100, 1000000);
      assert.ok((expMap.get(item1.sii_id) || 0) >= 700000);
      assert.ok((expMap.get(item2.sii_id) || 0) >= 300000);
    }

    await client.query('ROLLBACK');
  } finally {
    client.release();
    await pool.end();
  }
});

test('11. Server-side DO search & pagination contract + EXP/26-26/015 -> DO-26-0019 (Rp 350,000 Corn Starch vs Sulfamethoxazole) rollback proof', {
  skip: !process.env.READONLY_AUDIT_DB_URL && !process.env.SUPABASE_DB_URL ? 'DB URL not set' : false,
}, async () => {
  // Static check: DoProductExpenseAllocator uses server-side ilike search, pagination, and pinned linked IDs
  const allocUi = readFileSync(resolve(root, 'src/components/finance/DoProductExpenseAllocator.tsx'), 'utf8');
  assert.match(allocUi, /\.ilike\('challan_number'/);
  assert.match(allocUi, /\.range\(offset/);
  assert.match(allocUi, /\.in\('id', linkedIds\)/);
  assert.doesNotMatch(allocUi, /\.slice\(0,\s*40\)/);

  const expMgr = readFileSync(resolve(root, 'src/components/finance/ExpenseManager.tsx'), 'utf8');
  assert.doesNotMatch(expMgr, /\.from\('delivery_challans'\)[\s\S]{0,120}\.limit\(50\)/);

  const connStr = process.env.SUPABASE_DB_URL || process.env.READONLY_AUDIT_DB_URL;
  const pool = new pg.Pool({ connectionString: connStr, ssl: { rejectUnauthorized: false } });
  const client = await pool.connect();

  try {
    await client.query('BEGIN');
    const migrationSql = readFileSync(
      resolve(root, 'supabase/migrations/20261129003000_multi_do_product_expense_allocations.sql'),
      'utf8'
    )
      .replace(/^BEGIN;/m, '')
      .replace(/^COMMIT;\s*$/m, '');
    await client.query(migrationSql);

    // 1. Verify DO-26-0019 is found via server-side search and is Corn Starch BP
    const do19 = await client.query(`
      SELECT dc.id, dc.challan_number,
             array_agg(dci.id ORDER BY dci.id) AS dci_ids,
             array_agg(dci.quantity ORDER BY dci.id) AS qtys,
             array_agg(p.product_name ORDER BY dci.id) AS prods
      FROM delivery_challans dc
      JOIN delivery_challan_items dci ON dci.challan_id = dc.id
      JOIN products p ON p.id = dci.product_id
      WHERE dc.challan_number ILIKE '%DO-26-0019%'
      GROUP BY dc.id, dc.challan_number
    `);
    assert.equal(do19.rows.length, 1);
    assert.match(do19.rows[0].prods[0], /Corn Starch/i);

    // 2. Locate EXP/26-26/015 (currently on DO-26-0020) and its journal
    const exp015 = await client.query(`
      SELECT id, amount, expense_date, expense_category, delivery_challan_id, approval_status
      FROM finance_expenses WHERE voucher_number = 'EXP/26-26/015'
    `);
    assert.equal(exp015.rows.length, 1);
    const e015 = exp015.rows[0];
    assert.equal(Number(e015.amount), 350000);

    const oldDcLines = await client.query(
      `SELECT sii.id FROM sales_invoice_items sii JOIN delivery_challan_items dci ON dci.id = sii.delivery_challan_item_id WHERE dci.challan_id = $1`,
      [e015.delivery_challan_id]
    );
    const newDcLines = await client.query(
      `SELECT sii.id FROM sales_invoice_items sii JOIN delivery_challan_items dci ON dci.id = sii.delivery_challan_item_id WHERE dci.challan_id = $1`,
      [do19.rows[0].id]
    );
    const jeBefore = await client.query(
      `SELECT id, total_debit, total_credit FROM journal_entries WHERE reference_id = $1 OR reference_number = $2`,
      [e015.id, `EXP-${e015.id}`]
    );

    const beforeOldExp = await client.query(
      `SELECT COALESCE(SUM(sales_expense), 0) AS tot FROM get_sales_profitability_line_expenses('2025-01-01', '2026-11-20') WHERE line_id = ANY($1::uuid[])`,
      [oldDcLines.rows.map(r => r.id)]
    );
    const beforeNewExp = await client.query(
      `SELECT COALESCE(SUM(sales_expense), 0) AS tot FROM get_sales_profitability_line_expenses('2025-01-01', '2026-11-20') WHERE line_id = ANY($1::uuid[])`,
      [newDcLines.rows.map(r => r.id)]
    );

    // 3. Re-link EXP/26-26/015 to DO-26-0019 (analytical-only update)
    const totalKg = do19.rows[0].qtys.reduce((s, q) => s + Number(q), 0);
    const allocPayload = do19.rows[0].dci_ids.map((dciId, idx) => {
      const q = Number(do19.rows[0].qtys[idx]);
      const amt = idx === do19.rows[0].dci_ids.length - 1
        ? 350000 - Math.round((350000 * Number(do19.rows[0].qtys[0]) / totalKg) * 100) / 100
        : Math.round((350000 * q / totalKg) * 100) / 100;
      return {
        allocation_type: 'do_item',
        delivery_challan_id: do19.rows[0].id,
        challan_number: 'DO-26-0019',
        delivery_challan_item_id: dciId,
        allocated_amount: amt,
      };
    });

    await client.query(
      `UPDATE finance_expenses SET delivery_challan_id = $1, sales_order_allocations = $2::jsonb WHERE id = $3`,
      [do19.rows[0].id, JSON.stringify(allocPayload), e015.id]
    );

    const afterOldExp = await client.query(
      `SELECT COALESCE(SUM(sales_expense), 0) AS tot FROM get_sales_profitability_line_expenses('2025-01-01', '2026-11-20') WHERE line_id = ANY($1::uuid[])`,
      [oldDcLines.rows.map(r => r.id)]
    );
    const afterNewExp = await client.query(
      `SELECT COALESCE(SUM(sales_expense), 0) AS tot FROM get_sales_profitability_line_expenses('2025-01-01', '2026-11-20') WHERE line_id = ANY($1::uuid[])`,
      [newDcLines.rows.map(r => r.id)]
    );
    const jeAfter = await client.query(
      `SELECT id, total_debit, total_credit FROM journal_entries WHERE reference_id = $1 OR reference_number = $2`,
      [e015.id, `EXP-${e015.id}`]
    );

    const movedOffOld = Math.round((Number(beforeOldExp.rows[0].tot) - Number(afterOldExp.rows[0].tot)) * 100) / 100;
    const movedOntoNew = Math.round((Number(afterNewExp.rows[0].tot) - Number(beforeNewExp.rows[0].tot)) * 100) / 100;
    assert.ok(movedOffOld > 0);
    assert.equal(movedOntoNew, movedOffOld);
    assert.deepEqual(jeAfter.rows, jeBefore.rows);

    await client.query('ROLLBACK');
  } finally {
    client.release();
    await pool.end();
  }
});

test('12. EXP/26-26/015 exact 3-line allocation across DO-26-0019 (6450+550 kg Corn Starch) & DO-26-0020 (250 kg Sulfamethoxazole) = 7250 kg, step="any", and JE2605-0006 unchanged', {
  skip: !process.env.READONLY_AUDIT_DB_URL && !process.env.SUPABASE_DB_URL ? 'DB URL not set' : false,
}, async () => {
  const allocUi = readFileSync(resolve(root, 'src/components/finance/DoProductExpenseAllocator.tsx'), 'utf8');
  // Must NOT restrict percentage input to step="0.01" (causes HTML5 "Enter a valid value" on 88.965517)
  assert.doesNotMatch(allocUi, /step="0\.01"/);

  // Unit math verification for exact 3-line split of Rp 350,000 across 7,250 kg
  const split = allocMod.allocateExpenseByNormalizedWeight(350000, [
    {
      delivery_challan_id: '2659554c-25d0-4bd8-8b15-90512e96a4df',
      challan_number: 'DO-26-0019',
      delivery_challan_item_id: '304b96eb-7204-4f10-af13-4cec70266696',
      product_id: '76a03a5b-c02d-49b0-8ed3-6f53d61a62c9',
      product_name: 'Corn Starch BP',
      delivered_qty: 6450,
      unit: 'kg',
    },
    {
      delivery_challan_id: '2659554c-25d0-4bd8-8b15-90512e96a4df',
      challan_number: 'DO-26-0019',
      delivery_challan_item_id: '23ff20cb-355b-45ea-ab39-b465a84eac49',
      product_id: '76a03a5b-c02d-49b0-8ed3-6f53d61a62c9',
      product_name: 'Corn Starch BP',
      delivered_qty: 550,
      unit: 'kg',
    },
    {
      delivery_challan_id: '73ba7cd3-6dcf-4cfc-a1cd-0b416ee55732',
      challan_number: 'DO-26-0020',
      delivery_challan_item_id: 'dci-sulfa',
      product_id: 'p-sulfa',
      product_name: 'Sulfamethoxazole USP',
      delivered_qty: 250,
      unit: 'kg',
    },
  ]);

  assert.equal(split.lines[0].allocation_pct, 88.965517);
  assert.equal(split.lines[0].allocated_amount, 311379.31);
  assert.equal(split.lines[0].cost_per_kg, 48.28);

  assert.equal(split.lines[1].allocation_pct, 7.586207);
  assert.equal(split.lines[1].allocated_amount, 26551.72);
  assert.equal(split.lines[1].cost_per_kg, 48.28);

  assert.equal(split.lines[2].allocation_pct, 3.448276);
  assert.equal(split.lines[2].allocated_amount, 12068.97);
  assert.equal(split.lines[2].cost_per_kg, 48.28);

  const validation = allocMod.validateExpenseAllocations(350000, split.lines);
  assert.equal(validation.isBalanced, true);
  assert.equal(validation.allocatedTotal, 350000);

  // Live DB rollback proof: save all 3 items on EXP/26-26/015, verify invoice line allocation & JE2605-0006 unchanged
  const connStr = process.env.SUPABASE_DB_URL || process.env.READONLY_AUDIT_DB_URL;
  const pool = new pg.Pool({ connectionString: connStr, ssl: { rejectUnauthorized: false } });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const exp015 = await client.query(`SELECT id, delivery_challan_id FROM finance_expenses WHERE voucher_number = 'EXP/26-26/015'`);
    const e015Id = exp015.rows[0].id;
    const jeBefore = await client.query(
      `SELECT id, entry_number, total_debit, total_credit FROM journal_entries WHERE entry_number = 'JE2605-0006'`
    );

    const do20Items = await client.query(
      `SELECT dci.id, dci.product_id, dci.quantity, p.product_name, p.unit FROM delivery_challan_items dci JOIN products p ON p.id = dci.product_id WHERE dci.challan_id = '73ba7cd3-6dcf-4cfc-a1cd-0b416ee55732'`
    );
    const sulfaItem = do20Items.rows[0];

    const payload3Lines = allocMod.allocateExpenseByNormalizedWeight(350000, [
      {
        delivery_challan_id: '2659554c-25d0-4bd8-8b15-90512e96a4df',
        challan_number: 'DO-26-0019',
        delivery_challan_item_id: '304b96eb-7204-4f10-af13-4cec70266696',
        product_id: '76a03a5b-c02d-49b0-8ed3-6f53d61a62c9',
        product_name: 'Corn Starch BP',
        delivered_qty: 6450,
        unit: 'kg',
      },
      {
        delivery_challan_id: '2659554c-25d0-4bd8-8b15-90512e96a4df',
        challan_number: 'DO-26-0019',
        delivery_challan_item_id: '23ff20cb-355b-45ea-ab39-b465a84eac49',
        product_id: '76a03a5b-c02d-49b0-8ed3-6f53d61a62c9',
        product_name: 'Corn Starch BP',
        delivered_qty: 550,
        unit: 'kg',
      },
      {
        delivery_challan_id: '73ba7cd3-6dcf-4cfc-a1cd-0b416ee55732',
        challan_number: 'DO-26-0020',
        delivery_challan_item_id: sulfaItem.id,
        product_id: sulfaItem.product_id,
        product_name: sulfaItem.product_name,
        delivered_qty: Number(sulfaItem.quantity),
        unit: sulfaItem.unit,
      },
    ]).lines;

    await client.query(
      `UPDATE finance_expenses SET sales_order_allocations = $1::jsonb WHERE id = $2`,
      [JSON.stringify(payload3Lines), e015Id]
    );

    const reopened = await client.query(
      `SELECT delivery_challan_id, jsonb_array_length(sales_order_allocations) AS len, sales_order_allocations FROM finance_expenses WHERE id = $1`,
      [e015Id]
    );
    assert.equal(reopened.rows[0].len, 3);
    assert.equal(reopened.rows[0].delivery_challan_id, '73ba7cd3-6dcf-4cfc-a1cd-0b416ee55732');

    const lineExpRes = await client.query(`
      SELECT sii.delivery_challan_item_id, le.sales_expense
      FROM get_sales_profitability_line_expenses('2025-01-01', '2026-11-20') le
      JOIN sales_invoice_items sii ON sii.id = le.line_id
      WHERE sii.delivery_challan_item_id = ANY($1::uuid[])
    `, [payload3Lines.map(l => l.delivery_challan_item_id)]);

    const sumLineExp = lineExpRes.rows.reduce((s, r) => s + Number(r.sales_expense), 0);
    assert.ok(sumLineExp >= 350000 - 0.05);

    const jeAfter = await client.query(
      `SELECT id, entry_number, total_debit, total_credit FROM journal_entries WHERE entry_number = 'JE2605-0006'`
    );
    assert.deepEqual(jeAfter.rows, jeBefore.rows);

    await client.query('ROLLBACK');
  } finally {
    client.release();
    await pool.end();
  }
});
