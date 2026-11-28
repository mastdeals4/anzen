import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import pg from 'pg';

const migration06 = fs.readFileSync(
  'supabase/migrations/20261129060000_final_cogs_closure.sql',
  'utf8'
).replace(/--.*$/gm, '');

const migration07 = fs.readFileSync(
  'supabase/migrations/20261129070000_cogs_closure_review_fixes.sql',
  'utf8'
).replace(/--.*$/gm, '');

test('20261129060000 and 20261129070000 enforce layer-level FIFO bridge, open-period guard, and 1130/5100 certification', () => {
  assert.match(migration06, /CREATE TABLE IF NOT EXISTS public\.cogs_trueup_allocations/);
  assert.match(migration07, /tmp_layer_fifo_recon/);
  assert.match(migration07, /original_unit_cost/);
  assert.match(migration07, /corrected_unit_cost/);
  assert.match(migration07, /quantity_sold/);
  assert.doesNotMatch(migration07, /app\.allow_historical_cogs_adjustment/);
  assert.doesNotMatch(migration07, /DATE '2026-11-27'/);
  assert.doesNotMatch(migration07, /first_reportable_sale/);
  assert.match(migration07, /no open accounting period exists/);
  assert.match(migration07, /has_inventory_1130_mismatch/);
});

const dbUrl = process.env.SUPABASE_DB_URL;

test('live DB: layer-level JE2611-0509 bridge, 1130 & 5100 certification (full & Nov 2026), and PBCL historical propagation', { skip: !dbUrl }, async () => {
  const client = new pg.Client({ connectionString: dbUrl });
  await client.connect();
  try {
    // 1. JE2611-0509 remains untouched; cogs_trueup_allocations has layer-level audit columns and no forced normalization
    const { rows: jeRows } = await client.query(`
      SELECT je.id, je.total_debit, je.total_credit, je.is_posted,
             COALESCE((SELECT SUM(cta.allocated_amount) FROM public.cogs_trueup_allocations cta WHERE cta.journal_entry_id = je.id), 0) AS alloc_sum,
             (SELECT COUNT(*) FROM public.cogs_trueup_allocations cta WHERE cta.journal_entry_id = je.id AND cta.original_unit_cost IS NOT NULL AND cta.corrected_unit_cost IS NOT NULL AND cta.quantity_sold > 0) AS audited_rows,
             (SELECT COUNT(DISTINCT cta.import_container_id) FROM public.cogs_trueup_allocations cta WHERE cta.journal_entry_id = je.id) AS container_count
      FROM public.journal_entries je
      WHERE je.entry_number = 'JE2611-0509'
    `);
    assert.equal(jeRows.length, 1);
    assert.equal(Number(jeRows[0].total_debit), 6721478.13);
    assert.equal(Number(jeRows[0].total_credit), 6721478.13);
    assert.equal(jeRows[0].is_posted, true);
    assert.equal(Number(jeRows[0].container_count), 5);
    assert.equal(Number(jeRows[0].audited_rows), 73);
    assert.equal(Number(jeRows[0].alloc_sum), -6721475.54);

    // 2. Full history reconciles 5100 and 1130 within Rp 5 rounding
    const { rows: fullRows } = await client.query(`
      SELECT public.get_sales_profitability_summary('2025-01-01', '2026-11-28') AS s
    `);
    const full = fullRows[0].s;
    assert.equal(Number(full.company.net_product_cost), 7079373435.67);
    assert.equal(Number(full.company.gl_5100_cogs), 7079373433.08);
    assert.equal(Number(full.company.gl_cogs_variance), 2.59);
    assert.equal(Number(full.company.inventory_gl_1130), 4540404104.05);
    assert.equal(Number(full.company.inventory_1130_variance), 2.359);
    assert.equal(full.company.has_gl_cogs_mismatch, false);
    assert.equal(full.company.has_inventory_1130_mismatch, false);
    assert.equal(full.company.profitability_certified, true);
    assert.equal(full.company.certification_status, 'RECONCILED');

    const prodCogsSum = full.products.reduce((acc, p) => acc + Number(p.total_cogs || 0), 0);
    const monthlyCogsSum = full.monthly.reduce((acc, m) => acc + Number(m.product_cost || 0), 0);
    assert.equal(Number(prodCogsSum.toFixed(2)), 7079373435.67);
    assert.equal(Number(monthlyCogsSum.toFixed(2)), 7079373435.67);

    // 3. November 2026 detects the Rp 6,649,108.83 period-timing mismatch and reports UNRESOLVED
    const { rows: novRows } = await client.query(`
      SELECT public.get_sales_profitability_summary('2026-11-01', '2026-11-30') AS s
    `);
    const nov = novRows[0].s;
    assert.equal(nov.company.has_gl_cogs_mismatch, true);
    assert.equal(nov.company.profitability_certified, false);
    assert.equal(nov.company.certification_status, 'UNRESOLVED');
    assert.ok(Math.abs(Number(nov.company.gl_cogs_variance)) > 6000000);

    // 4. Inventory 1130 mismatch fails certification (rolled back)
    await client.query('BEGIN');
    try {
      await client.query(`
        UPDATE public.batches
        SET landed_cost_per_unit = COALESCE(landed_cost_per_unit, 0) + 1000
        WHERE id = (SELECT id FROM public.batches WHERE current_stock > 10 AND is_active = true LIMIT 1)
      `);
      const { rows: bad1130Rows } = await client.query(`
        SELECT public.get_sales_profitability_summary('2025-01-01', '2026-11-28') AS s
      `);
      const bad1130 = bad1130Rows[0].s;
      assert.equal(bad1130.company.has_inventory_1130_mismatch, true);
      assert.equal(bad1130.company.profitability_certified, false);
      assert.equal(bad1130.company.certification_status, 'UNRESOLVED');
    } finally {
      await client.query('ROLLBACK');
    }

    // 5. Actual batch WITH purchase_batch_cost_layers and pre-2026-11-27 sales (rolled back)
    await client.query('BEGIN');
    try {
      const { rows: pbclBatchRows } = await client.query(`
        SELECT b.id AS batch_id, b.batch_number, pbcl.id AS layer_id, pbcl.final_functional_unit_cost
        FROM public.batches b
        JOIN public.purchase_batch_cost_layers pbcl ON pbcl.batch_id = b.id
        JOIN public.sales_invoice_items sii ON sii.batch_id = b.id
        JOIN public.sales_invoices si ON si.id = sii.invoice_id
        WHERE si.invoice_date < DATE '2026-11-27'
          AND public.is_reportable_sales_invoice(si.document_status, si.is_draft, si.notes)
        LIMIT 1
      `);
      assert.equal(pbclBatchRows.length, 1, 'Expected at least one batch with PBCL and pre-cutoff sales');
      const target = pbclBatchRows[0];

      // Increase layer cost by Rp 100/unit
      await client.query(`
        UPDATE public.purchase_batch_cost_layers
        SET final_functional_unit_cost = final_functional_unit_cost + 100
        WHERE id = $1
      `, [target.layer_id]);

      const { rows: prop1Rows } = await client.query(`
        SELECT public.propagate_batch_cost_change($1) AS res
      `, [target.batch_id]);
      const prop1 = prop1Rows[0].res;
      assert.equal(prop1.success, true);
      assert.ok(prop1.adjusted_invoices_count >= 1);
      assert.ok(prop1.adjusted_items_count >= 1);
      assert.ok(Number(prop1.total_delta_posted) > 0);

      // Idempotency: second call with no layer change must NOT create duplicate adjustment journals
      const { rows: prop2Rows } = await client.query(`
        SELECT public.propagate_batch_cost_change($1) AS res
      `, [target.batch_id]);
      const prop2 = prop2Rows[0].res;
      assert.equal(prop2.success, true);
      assert.equal(prop2.adjusted_invoices_count, 0);
      assert.equal(Number(prop2.total_delta_posted), 0);

      // Closed-period guard: if all periods are closed, closed-period adjustment must fail safely
      await client.query(`UPDATE public.accounting_periods SET status = 'closed' WHERE status = 'open'`);
      await client.query(`
        UPDATE public.purchase_batch_cost_layers
        SET final_functional_unit_cost = final_functional_unit_cost + 50
        WHERE id = $1
      `, [target.layer_id]);
      await assert.rejects(
        () => client.query(`SELECT public.propagate_batch_cost_change($1)`, [target.batch_id]),
        /no open accounting period exists/
      );
    } finally {
      await client.query('ROLLBACK');
    }
  } finally {
    await client.end();
  }
});
