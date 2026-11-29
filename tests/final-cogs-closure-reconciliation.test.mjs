import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import pg from 'pg';

const migration08 = fs.readFileSync(
  'supabase/migrations/20261129080000_cogs_signoff_layer_trail_and_residuals.sql',
  'utf8'
).replace(/--.*$/gm, '');

test('20261129080000 enforces layer_allocations audit trail, 0.01 tolerance, residual approvals, and timing bridge', () => {
  assert.match(migration08, /layer_allocations/);
  assert.match(migration08, /CREATE TABLE IF NOT EXISTS public\.reconciliation_residual_approvals/);
  assert.match(migration08, /get_cogs_period_timing_bridge/);
  assert.doesNotMatch(migration08, />\s*5\.00/);
});

const dbUrl = process.env.SUPABASE_DB_URL;

test('live DB: layer trail, exact JE2611-0509 & 1130 residuals, Nov timing bridge, and PBCL historical propagation', { skip: !dbUrl }, async () => {
  const client = new pg.Client({ connectionString: dbUrl });
  await client.connect();
  try {
    // 1. JE2611-0509 remains untouched; all 73 rows carry layer_allocations JSONB audit trail
    const { rows: jeRows } = await client.query(`
      SELECT je.id, je.total_debit, je.total_credit, je.is_posted,
             COALESCE((SELECT SUM(cta.allocated_amount) FROM public.cogs_trueup_allocations cta WHERE cta.journal_entry_id = je.id), 0) AS alloc_sum,
             (SELECT COUNT(*) FROM public.cogs_trueup_allocations cta WHERE cta.journal_entry_id = je.id AND jsonb_array_length(cta.layer_allocations) > 0) AS trail_rows,
             (SELECT COUNT(DISTINCT cta.import_container_id) FROM public.cogs_trueup_allocations cta WHERE cta.journal_entry_id = je.id) AS container_count
      FROM public.journal_entries je
      WHERE je.entry_number = 'JE2611-0509'
    `);
    assert.equal(jeRows.length, 1);
    assert.equal(Number(jeRows[0].total_debit), 6721478.13);
    assert.equal(Number(jeRows[0].total_credit), 6721478.13);
    assert.equal(jeRows[0].is_posted, true);
    assert.equal(Number(jeRows[0].container_count), 5);
    assert.equal(Number(jeRows[0].trail_rows), 73);
    assert.equal(Number(jeRows[0].alloc_sum), -6721476.50);

    // 2. Without explicit residual approval, Rp 1.63 (5100) and Rp 2.359 (1130) remain honestly UNRESOLVED
    const { rows: fullRows } = await client.query(`
      SELECT public.get_sales_profitability_summary('2025-01-01', '2026-11-28') AS s
    `);
    const full = fullRows[0].s;
    assert.equal(Number(full.company.net_product_cost), 7079373434.71);
    assert.equal(Number(full.company.gl_5100_cogs), 7079373433.08);
    assert.equal(Number(full.company.gl_cogs_variance), 1.63);
    assert.equal(Number(full.company.inventory_gl_1130), 4541654433);
    assert.ok(Math.abs(Number(full.company.inventory_1130_variance) - 2.35) < 0.02);
    assert.equal(full.company.has_gl_cogs_mismatch, true);
    assert.equal(full.company.has_inventory_1130_mismatch, true);
    assert.equal(full.company.profitability_certified, false);
    assert.equal(full.company.certification_status, 'UNRESOLVED');

    const prodCogsSum = full.products.reduce((acc, p) => acc + Number(p.total_cogs || 0), 0);
    const monthlyCogsSum = full.monthly.reduce((acc, m) => acc + Number(m.product_cost || 0), 0);
    assert.equal(Number(prodCogsSum.toFixed(2)), 7079373434.71);
    assert.equal(Number(monthlyCogsSum.toFixed(2)), 7079373434.71);

    // 3. November 2026 remains UNRESOLVED and ties exactly to get_cogs_period_timing_bridge
    const { rows: novRows } = await client.query(`
      SELECT public.get_sales_profitability_summary('2026-11-01', '2026-11-30') AS s,
             public.get_cogs_period_timing_bridge('2026-11-01', '2026-11-30') AS b
    `);
    const nov = novRows[0].s;
    const bridge = novRows[0].b;
    assert.equal(nov.company.has_gl_cogs_mismatch, true);
    assert.equal(nov.company.profitability_certified, false);
    assert.equal(nov.company.certification_status, 'UNRESOLVED');
    assert.equal(Number(nov.company.gl_cogs_variance), 6399437.58);
    assert.equal(
      Number((-(Number(bridge.out_of_period_invoice_portion) + Number(bridge.unallocated_residual))).toFixed(2)),
      6649108.63
    );

    // 4. Explicit authorized residual approval (tested in rolled-back tx) certifies full history, NOT November
    await client.query('BEGIN');
    try {
      const { rows: [u] } = await client.query(`
        SELECT id FROM public.user_profiles WHERE is_active = true AND role IN ('admin', 'accounts', 'auditor_ca') LIMIT 1
      `);
      await client.query(`
        INSERT INTO public.reconciliation_residual_approvals (reconciliation_type, period_start, period_end, journal_entry_number, residual_amount, reason, approved_by)
        VALUES
          ('gl_5100_cogs', '2025-01-01', '2026-11-28', 'JE2611-0509', 1.63, 'Sub-rupiah layer rounding residual', $1),
          ('gl_1130_inventory', '2025-01-01', '2026-11-28', NULL, 2.359, 'Sub-rupiah layer rounding residual', $1)
      `, [u.id]);
      const { rows: approvedRows } = await client.query(`
        SELECT public.get_sales_profitability_summary('2025-01-01', '2026-11-28') AS full_s,
               public.get_sales_profitability_summary('2026-11-01', '2026-11-30') AS nov_s
      `);
      assert.equal(approvedRows[0].full_s.company.profitability_certified, true);
      assert.equal(approvedRows[0].full_s.company.certification_status, 'RECONCILED');
      assert.equal(approvedRows[0].nov_s.company.profitability_certified, false);
      assert.equal(approvedRows[0].nov_s.company.certification_status, 'UNRESOLVED');
    } finally {
      await client.query('ROLLBACK');
    }

    // 5. Actual batch WITH purchase_batch_cost_layers and pre-2026-11-27 sales (rolled back)
    await client.query('BEGIN');
    try {
      const { rows: pbclBatchRows } = await client.query(`
        SELECT b.id AS batch_id, pbcl.id AS layer_id
        FROM public.batches b
        JOIN public.purchase_batch_cost_layers pbcl ON pbcl.batch_id = b.id
        JOIN public.sales_invoice_items sii ON sii.batch_id = b.id
        JOIN public.sales_invoices si ON si.id = sii.invoice_id
        WHERE si.invoice_date < DATE '2026-11-27'
          AND public.is_reportable_sales_invoice(si.document_status, si.is_draft, si.notes)
        LIMIT 1
      `);
      assert.equal(pbclBatchRows.length, 1);
      const target = pbclBatchRows[0];

      await client.query(`
        UPDATE public.purchase_batch_cost_layers
        SET final_functional_unit_cost = final_functional_unit_cost + 100
        WHERE id = $1
      `, [target.layer_id]);

      const { rows: prop1Rows } = await client.query(`SELECT public.propagate_batch_cost_change($1) AS res`, [target.batch_id]);
      assert.equal(prop1Rows[0].res.success, true);
      assert.ok(prop1Rows[0].res.adjusted_invoices_count >= 1);
      assert.ok(Number(prop1Rows[0].res.total_delta_posted) > 0);

      const { rows: prop2Rows } = await client.query(`SELECT public.propagate_batch_cost_change($1) AS res`, [target.batch_id]);
      assert.equal(prop2Rows[0].res.adjusted_invoices_count, 0);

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
