import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import pg from 'pg';

const MIGRATION_PATH =
  'supabase/migrations/20261130010000_fix_auto_layer_propagation_and_unlinked_sales_petty_cash.sql';

test('1. Migration file exists and contains both Defect 1 and Defect 2 fixes', () => {
  const sql = fs.readFileSync(MIGRATION_PATH, 'utf8');
  assert.match(sql, /CREATE OR REPLACE FUNCTION public\.sync_batch_cost_summary_from_layers/);
  assert.match(sql, /PERFORM public\.propagate_batch_cost_change\(p_batch_id\)/);
  assert.match(sql, /CREATE OR REPLACE FUNCTION public\.get_sales_profitability_summary/);
  assert.match(sql, /pct\.delivery_challan_id IS NULL/);
  assert.match(sql, /unallocated_sales_expense_items/);
});

test('2. Rollback-safe integration: ordinary layer edit auto-propagates & 55 unlinked petty cash (Rp 3,594,500) included once', async (t) => {
  const dbUrl = process.env.SUPABASE_DB_URL;
  if (!dbUrl) {
    t.skip('SUPABASE_DB_URL not set');
    return;
  }

  const migrationSql = fs.readFileSync(MIGRATION_PATH, 'utf8');
  const client = new pg.Client({ connectionString: dbUrl });
  await client.connect();

  try {
    await client.query('BEGIN');

    // Capture BEFORE summary at 2025-01-29..2026-11-20
    const { rows: [beforeCut] } = await client.query(
      "SELECT public.get_sales_profitability_summary('2025-01-29'::date, '2026-11-20'::date) AS s"
    );
    assert.equal(Number(beforeCut.s.company.sales_expenses), 71106021);
    assert.equal(Number(beforeCut.s.company.unallocated_sales_expenses), 2749890);

    // Apply migration inside rolled-back transaction ONLY
    await client.query(migrationSql);

    // ─── DEFECT 2: 55 unlinked sales petty cash (Rp 3,594,500) ────────────────
    const { rows: [afterCut] } = await client.query(
      "SELECT public.get_sales_profitability_summary('2025-01-29'::date, '2026-11-20'::date) AS s"
    );
    const coAfter = afterCut.s.company;
    assert.equal(Number(coAfter.sales_expenses), 74700521); // 71,106,021 + 3,594,500
    assert.equal(Number(coAfter.unallocated_sales_expenses), 6344390); // 2,749,890 + 3,594,500

    const unallocItems = coAfter.unallocated_sales_expense_items || [];
    const beforeUnallocRefs = new Set(['PC-202610-018', 'PC-202611-021']);
    const pcItems = unallocItems.filter(
      (i) => i.source_type === 'petty_cash' && !beforeUnallocRefs.has(i.reference_number)
    );
    const pcSum = Math.round(pcItems.reduce((s, i) => s + Number(i.amount), 0) * 100) / 100;
    assert.equal(pcItems.length, 55, 'Must include exact 55 newly added unlinked sales petty cash entries');
    assert.equal(pcSum, 3594500, '55 unlinked sales petty cash entries must total Rp 3,594,500');
    for (const item of pcItems) {
      assert.ok(item.reference_number && item.expense_date && Number(item.amount) > 0);
    }

    // Verify date boundaries & approval/mirror rules with synthetic rows in rolled-back tx
    const { rows: [book] } = await client.query('SELECT id FROM public.petty_cash_books LIMIT 1');
    assert.ok(book, 'petty_cash_books must have at least 1 row');

    // (a) Approved unlinked sales petty cash on 2026-11-15 -> included in 1-20 Nov, excluded in 1-10 Nov
    await client.query(
      `INSERT INTO public.petty_cash_transactions
         (petty_cash_book_id, transaction_number, transaction_date, transaction_type, expense_category, amount, description, approval_status)
       VALUES
         ($1, 'PC-TEST-UNLINKED-01', '2026-11-15', 'expense', 'delivery_sales', 123000, 'Test unlinked sales PC', 'approved'),
         ($1, 'PC-TEST-REJECTED-01', '2026-11-15', 'expense', 'delivery_sales', 99000, 'Test rejected sales PC', 'rejected')`,
      [book.id]
    );

    const { rows: [nov20] } = await client.query(
      "SELECT public.get_sales_profitability_summary('2026-11-01'::date, '2026-11-20'::date) AS s"
    );
    const nov20Refs = (nov20.s.company.unallocated_sales_expense_items || []).map((i) => i.reference_number);
    assert.ok(nov20Refs.includes('PC-TEST-UNLINKED-01'), 'Approved unlinked PC must be included in 1-20 Nov');
    assert.ok(!nov20Refs.includes('PC-TEST-REJECTED-01'), 'Rejected PC must be excluded');

    const { rows: [nov10] } = await client.query(
      "SELECT public.get_sales_profitability_summary('2026-11-01'::date, '2026-11-10'::date) AS s"
    );
    const nov10Refs = (nov10.s.company.unallocated_sales_expense_items || []).map((i) => i.reference_number);
    assert.ok(!nov10Refs.includes('PC-TEST-UNLINKED-01'), 'Date boundary 1-10 Nov must exclude 2026-11-15 PC');

    // (b) Mirror record (finance_expense_id NOT NULL) must NOT be included
    const { rows: [anyFe] } = await client.query('SELECT id FROM public.finance_expenses LIMIT 1');
    if (anyFe) {
      await client.query(
        `INSERT INTO public.petty_cash_transactions
           (petty_cash_book_id, transaction_number, transaction_date, transaction_type, expense_category, amount, description, approval_status, finance_expense_id)
         VALUES
           ($1, 'PC-TEST-MIRROR-01', '2026-11-15', 'expense', 'delivery_sales', 77000, 'Test FE mirror', 'approved', $2)`,
        [book.id, anyFe.id]
      );
      const { rows: [nov20Mirror] } = await client.query(
        "SELECT public.get_sales_profitability_summary('2026-11-01'::date, '2026-11-20'::date) AS s"
      );
      const mirrorRefs = (nov20Mirror.s.company.unallocated_sales_expense_items || []).map((i) => i.reference_number);
      assert.ok(!mirrorRefs.includes('PC-TEST-MIRROR-01'), 'FE mirror PC must NOT be double-counted');
    }

    // ─── DEFECT 1: Automatic layer-cost propagation via ordinary UPDATE ──────
    const { rows: [target] } = await client.query(`
      SELECT pbcl.id AS layer_id, pbcl.batch_id, b.batch_number, b.product_id,
             pbcl.final_functional_unit_cost, b.cost_per_unit, b.final_landed_cost,
             sii.id AS sii_id, sii.quantity AS sold_qty, sii.cogs_unit_cost, sii.cogs_total_cost
      FROM public.purchase_batch_cost_layers pbcl
      JOIN public.batches b ON b.id = pbcl.batch_id
      JOIN public.sales_invoice_items sii ON sii.batch_id = b.id
      JOIN public.sales_invoices si ON si.id = sii.invoice_id
      WHERE b.batch_number = '2610712'
        AND si.invoice_number = 'SAPJ-26-080'
      LIMIT 1
    `);
    assert.ok(target, 'Target batch 2610712 / SAPJ-26-080 must exist');

    const { rows: [beforePropSum] } = await client.query(
      "SELECT public.get_sales_profitability_summary('2026-01-01'::date, '2026-11-20'::date) AS s"
    );

    // Ordinary UPDATE on purchase_batch_cost_layers (+100/kg) — NO manual propagate_batch_cost_change()!
    const newLayerUnit = Number(target.final_functional_unit_cost) + 100;
    await client.query(
      'UPDATE public.purchase_batch_cost_layers SET final_functional_unit_cost = $1 WHERE id = $2',
      [newLayerUnit, target.layer_id]
    );

    const { rows: [batchAfter] } = await client.query(
      'SELECT cost_per_unit, landed_cost_per_unit, final_landed_cost FROM public.batches WHERE id = $1',
      [target.batch_id]
    );
    const { rows: [siiAfter] } = await client.query(
      'SELECT cogs_unit_cost, cogs_total_cost FROM public.sales_invoice_items WHERE id = $1',
      [target.sii_id]
    );

    assert.equal(Number(batchAfter.cost_per_unit), Number(target.cost_per_unit) + 100);
    assert.equal(Number(batchAfter.final_landed_cost), Number(target.final_landed_cost) + 50000);
    assert.equal(Number(siiAfter.cogs_unit_cost), Number(target.cogs_unit_cost) + 100);
    assert.equal(Number(siiAfter.cogs_total_cost), Number(target.cogs_total_cost) + 25000);

    const { rows: [afterPropSum] } = await client.query(
      "SELECT public.get_sales_profitability_summary('2026-01-01'::date, '2026-11-20'::date) AS s"
    );
    assert.equal(
      Number((afterPropSum.s.company.net_product_cost - beforePropSum.s.company.net_product_cost).toFixed(2)),
      25000
    );
    assert.equal(
      Number(
        (
          afterPropSum.s.company.inventory_supported_valuation -
          beforePropSum.s.company.inventory_supported_valuation
        ).toFixed(2)
      ),
      25000
    );

    // Repeat identical layer update -> idempotent, zero duplicate adjustments
    await client.query(
      'UPDATE public.purchase_batch_cost_layers SET final_functional_unit_cost = $1 WHERE id = $2',
      [newLayerUnit, target.layer_id]
    );
    const { rows: [siiAfterRepeat] } = await client.query(
      'SELECT cogs_total_cost FROM public.sales_invoice_items WHERE id = $1',
      [target.sii_id]
    );
    assert.equal(Number(siiAfterRepeat.cogs_total_cost), Number(siiAfter.cogs_total_cost));

    await client.query('ROLLBACK');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    await client.end();
  }
});
