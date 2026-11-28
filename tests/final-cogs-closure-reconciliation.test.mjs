import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import pg from 'pg';

const migrationSql = fs.readFileSync(
  'supabase/migrations/20261129060000_final_cogs_closure.sql',
  'utf8'
);

const migrationSqlNoComments = migrationSql.replace(/--.*$/gm, '');

test('20261129060000 migration defines cogs_trueup_allocations and removes historical propagation gate', () => {
  assert.match(migrationSqlNoComments, /CREATE TABLE IF NOT EXISTS public\.cogs_trueup_allocations/);
  assert.match(migrationSqlNoComments, /JE2611-0509/);
  assert.match(migrationSqlNoComments, /cogs_landed_cost_trueup/);
  assert.match(migrationSqlNoComments, /trueup_item_cogs/);
  assert.doesNotMatch(migrationSqlNoComments, /app\.allow_historical_cogs_adjustment/);
  assert.doesNotMatch(migrationSqlNoComments, /DATE '2026-11-27'/);
  assert.match(migrationSqlNoComments, /has_gl_cogs_mismatch/);
  assert.match(migrationSqlNoComments, /unallocated_trueup_count/);
});

const dbUrl = process.env.SUPABASE_DB_URL;

test('live DB: JE2611-0509 bridge, GL 5100 reconciliation, certification, and historical propagation', { skip: !dbUrl }, async () => {
  const client = new pg.Client({ connectionString: dbUrl });
  await client.connect();
  try {
    // 1. JE2611-0509 remains untouched and cogs_trueup_allocations sums to -6,721,478.13
    const { rows: jeRows } = await client.query(`
      SELECT je.id, je.total_debit, je.total_credit, je.is_posted,
             COALESCE((SELECT SUM(cta.allocated_amount) FROM public.cogs_trueup_allocations cta WHERE cta.journal_entry_id = je.id), 0) AS alloc_sum,
             (SELECT COUNT(DISTINCT cta.import_container_id) FROM public.cogs_trueup_allocations cta WHERE cta.journal_entry_id = je.id) AS container_count
      FROM public.journal_entries je
      WHERE je.entry_number = 'JE2611-0509'
    `);
    assert.equal(jeRows.length, 1);
    assert.equal(Number(jeRows[0].total_debit), 6721478.13);
    assert.equal(Number(jeRows[0].total_credit), 6721478.13);
    assert.equal(jeRows[0].is_posted, true);
    assert.equal(Number(jeRows[0].alloc_sum), -6721478.13);
    assert.equal(Number(jeRows[0].container_count), 5);

    // 2. Company, products, monthly, and GL 5100 reconcile to the exact cent
    const { rows: summaryRows } = await client.query(`
      SELECT public.get_sales_profitability_summary('2025-01-01', '2026-11-28') AS s
    `);
    const summary = summaryRows[0].s;
    assert.equal(Number(summary.company.net_product_cost), 7079373433.08);
    assert.equal(Number(summary.company.gl_5100_cogs), 7079373433.08);
    assert.equal(Number(summary.company.gl_cogs_variance), 0);
    assert.equal(summary.company.unallocated_trueup_count, 0);
    assert.equal(summary.company.has_gl_cogs_mismatch, false);
    assert.equal(summary.company.profitability_certified, true);
    assert.equal(summary.company.certification_status, 'RECONCILED');

    const prodCogsSum = summary.products.reduce((acc, p) => acc + Number(p.total_cogs || 0), 0);
    const monthlyCogsSum = summary.monthly.reduce((acc, m) => acc + Number(m.product_cost || 0), 0);
    assert.equal(Number(prodCogsSum.toFixed(2)), 7079373433.08);
    assert.equal(Number(monthlyCogsSum.toFixed(2)), 7079373433.08);

    // 3. Certification fails when an unallocated true-up / GL 5100 mismatch exists (rolled back)
    await client.query('BEGIN');
    try {
      await client.query(`
        DELETE FROM public.cogs_trueup_allocations
        WHERE id = (SELECT id FROM public.cogs_trueup_allocations ORDER BY ABS(allocated_amount) DESC LIMIT 1)
      `);
      const { rows: brokenRows } = await client.query(`
        SELECT public.get_sales_profitability_summary('2025-01-01', '2026-11-28') AS s
      `);
      const broken = brokenRows[0].s;
      assert.equal(broken.company.profitability_certified, false);
      assert.equal(broken.company.certification_status, 'UNRESOLVED');
      assert.equal(broken.company.has_gl_cogs_mismatch, true);
      assert.ok(broken.company.unallocated_trueup_count >= 1);
      assert.ok(Math.abs(Number(broken.company.gl_cogs_variance)) > 1);
    } finally {
      await client.query('ROLLBACK');
    }

    // 4. Historical propagate_batch_cost_change recalculates earlier-period invoices without 2026-11-27 gate (rolled back)
    await client.query('BEGIN');
    try {
      const { rows: histBatchRows } = await client.query(`
        SELECT b.id, b.batch_number, COALESCE(b.landed_cost_per_unit, b.cost_per_unit) AS old_cost
        FROM public.batches b
        JOIN public.sales_invoice_items sii ON sii.batch_id = b.id
        JOIN public.sales_invoices si ON si.id = sii.invoice_id
        WHERE si.invoice_date < DATE '2026-11-27'
          AND public.is_reportable_sales_invoice(si.document_status, si.is_draft, si.notes)
          AND NOT EXISTS (SELECT 1 FROM public.purchase_batch_cost_layers pbcl WHERE pbcl.batch_id = b.id)
        LIMIT 1
      `);
      if (histBatchRows.length > 0) {
        const hb = histBatchRows[0];
        const newCost = Number(hb.old_cost) + 100;
        await client.query(`
          UPDATE public.batches
          SET landed_cost_per_unit = $1, cost_per_unit = $1
          WHERE id = $2
        `, [newCost, hb.id]);

        const { rows: propRows } = await client.query(`
          SELECT public.propagate_batch_cost_change($1) AS res
        `, [hb.id]);
        const propRes = propRows[0].res;
        assert.equal(propRes.success, true);
        assert.ok(propRes.adjusted_invoices_count >= 1);
        assert.ok(propRes.adjusted_items_count >= 1);
        assert.ok(Math.abs(Number(propRes.total_delta_posted)) > 0);
      }
    } finally {
      await client.query('ROLLBACK');
    }
  } finally {
    await client.end();
  }
});
