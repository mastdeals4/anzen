import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import pg from 'pg';

test('1. Migration SQL contains deferred bulk propagation, cogs_trueup_allocations linkage, and idempotent GL check', () => {
  const sql = fs.readFileSync('supabase/migrations/20261130030000_fix_cogs_bulk_propagation_and_1130_cutoff.sql', 'utf8');
  assert.match(sql, /app\.defer_cogs_propagation/);
  assert.match(sql, /INSERT INTO public\.cogs_trueup_allocations/);
  assert.match(sql, /fifo_layer_propagation/);
  assert.match(sql, /je\.source_module = 'cogs_landed_cost_trueup'/);
  assert.match(sql, /rra\.period_end::date <= p_end_date/);
  assert.match(sql, /inv_1130_asof_gl/);
});

test('2. Rollback-safe simulation: single batch, 5-batch invoice (SAPJ-26-076), shared batch (26CTH018 -> 071 & 078), and idempotency', async (t) => {
  const dbUrl = process.env.SUPABASE_DB_URL;
  if (!dbUrl) {
    t.skip('SUPABASE_DB_URL not set');
    return;
  }

  const client = new pg.Client({ connectionString: dbUrl });
  await client.connect();
  try {
    await client.query('BEGIN');

    const { rows: [adminProfile] } = await client.query(`SELECT id FROM public.user_profiles WHERE role = 'admin' LIMIT 1`);
    if (adminProfile) {
      await client.query(
        `SELECT set_config('request.jwt.claim.sub', $1, true), set_config('request.jwt.claim.role', 'authenticated', true)`,
        [adminProfile.id]
      );
    }

    // Apply migration inside this rollback-only transaction
    const migrationSql = fs.readFileSync('supabase/migrations/20261130030000_fix_cogs_bulk_propagation_and_1130_cutoff.sql', 'utf8');
    await client.query(migrationSql);

    // A. Single batch cost change (+100/unit on 100 kg = +10,000) -> updates item, JE, and cogs_trueup_allocations
    const { rows: [singleBatch] } = await client.query(`
      SELECT b.id AS batch_id, b.batch_number, sii.invoice_id, sii.id AS item_id, sii.quantity::numeric,
             pbcl.id AS layer_id, pbcl.final_functional_unit_cost::numeric, pbcl.quantity::numeric AS layer_qty
      FROM public.batches b
      JOIN public.purchase_batch_cost_layers pbcl ON pbcl.batch_id = b.id
      JOIN public.sales_invoice_items sii ON sii.batch_id = b.id
      JOIN public.sales_invoices si ON si.id = sii.invoice_id
      WHERE b.batch_number = '26CTH018'
        AND public.is_reportable_sales_invoice(si.document_status, si.is_draft, si.notes)
      LIMIT 1
    `);
    assert.ok(singleBatch);

    const jeBeforeRes = await client.query(`SELECT COUNT(*)::int AS cnt FROM public.journal_entries`);
    const ctaBeforeRes = await client.query(`SELECT COUNT(*)::int AS cnt FROM public.cogs_trueup_allocations`);

    // Update 26CTH018 (shared across SAPJ-26-071 and SAPJ-26-078, 75 kg each = 150 kg sold) by +100/kg -> +7,500 on each invoice (+15,000 total)
    await client.query(`
      UPDATE public.purchase_batch_cost_layers
         SET final_functional_unit_cost = final_functional_unit_cost + 100
       WHERE id = $1
    `, [singleBatch.layer_id]);

    const { rows: sharedInvs } = await client.query(`
      SELECT si.invoice_number, sii.cogs_total_cost::numeric
      FROM public.sales_invoice_items sii
      JOIN public.sales_invoices si ON si.id = sii.invoice_id
      WHERE sii.batch_id = $1
        AND si.invoice_number IN ('SAPJ-26-071', 'SAPJ-26-078')
      ORDER BY si.invoice_number
    `, [singleBatch.batch_id]);
    assert.equal(sharedInvs.length, 2);
    assert.equal(Number(sharedInvs[0].cogs_total_cost), Number((44432730.08 + 7500).toFixed(2)));
    assert.equal(Number(sharedInvs[1].cogs_total_cost), Number((44432730.08 + 7500).toFixed(2)));

    // Verify cogs_trueup_allocations were created for both invoices with allocation_basis = 'fifo_layer_propagation'
    const { rows: newCtas } = await client.query(`
      SELECT si.invoice_number, cta.allocated_amount::numeric, cta.allocation_basis, je.entry_number
      FROM public.cogs_trueup_allocations cta
      JOIN public.sales_invoices si ON si.id = cta.sales_invoice_id
      JOIN public.journal_entries je ON je.id = cta.journal_entry_id
      WHERE cta.batch_id = $1
        AND cta.allocation_basis = 'fifo_layer_propagation'
      ORDER BY si.invoice_number
    `, [singleBatch.batch_id]);
    assert.equal(newCtas.length, 2);
    assert.equal(Number(newCtas[0].allocated_amount), 7500);
    assert.equal(Number(newCtas[1].allocated_amount), 7500);

    // B. Idempotency: re-running propagate_batch_cost_change must create ZERO duplicate journals or allocations
    const jeMidRes = await client.query(`SELECT COUNT(*)::int AS cnt FROM public.journal_entries`);
    const ctaMidRes = await client.query(`SELECT COUNT(*)::int AS cnt FROM public.cogs_trueup_allocations`);
    assert.ok(jeMidRes.rows[0].cnt > jeBeforeRes.rows[0].cnt);
    assert.equal(ctaMidRes.rows[0].cnt, ctaBeforeRes.rows[0].cnt + 2);

    const { rows: [reRun] } = await client.query(
      `SELECT public.propagate_batch_cost_change($1::uuid) AS res`,
      [singleBatch.batch_id]
    );
    assert.equal(reRun.res.adjusted_invoices_count, 0);
    assert.equal(reRun.res.adjusted_items_count, 0);

    const jeAfterRes = await client.query(`SELECT COUNT(*)::int AS cnt FROM public.journal_entries`);
    const ctaAfterRes = await client.query(`SELECT COUNT(*)::int AS cnt FROM public.cogs_trueup_allocations`);
    assert.equal(jeAfterRes.rows[0].cnt, jeMidRes.rows[0].cnt);
    assert.equal(ctaAfterRes.rows[0].cnt, ctaMidRes.rows[0].cnt);

    // C. Bulk 5-batch simulation on SAPJ-26-076 with app.defer_cogs_propagation = 'on':
    // Updating all 5 batches (FFM/26030461..65) by +50/kg (1,000 kg each = +50,000/batch, +250,000 total)
    const { rows: fiveBatches } = await client.query(`
      SELECT b.id AS batch_id, b.batch_number, pbcl.id AS layer_id
      FROM public.batches b
      JOIN public.purchase_batch_cost_layers pbcl ON pbcl.batch_id = b.id
      WHERE b.batch_number IN ('FFM/26030461','FFM/26030462','FFM/26030463','FFM/26030464','FFM/26030465')
      ORDER BY b.batch_number
    `);
    assert.equal(fiveBatches.length, 5);

    await client.query(`SELECT set_config('app.defer_cogs_propagation', 'on', true)`);
    for (const fb of fiveBatches) {
      await client.query(
        `UPDATE public.purchase_batch_cost_layers SET final_functional_unit_cost = final_functional_unit_cost + 50 WHERE id = $1`,
        [fb.layer_id]
      );
    }
    await client.query(`SELECT set_config('app.defer_cogs_propagation', 'off', true)`);

    // Reconcile all 5 batches after bulk layer update: each posts +50,000 (total +250,000, zero oscillation!)
    let combinedDelta = 0;
    for (const fb of fiveBatches) {
      const { rows: [r] } = await client.query(
        `SELECT public.propagate_batch_cost_change($1::uuid) AS res`,
        [fb.batch_id]
      );
      assert.equal(Number(r.res.total_delta_posted), 50000);
      combinedDelta += Number(r.res.total_delta_posted);
    }
    assert.equal(combinedDelta, 250000);

    // Re-running propagation on any of the 5 batches must post 0 additional delta
    const { rows: [bulkRes2] } = await client.query(
      `SELECT public.propagate_batch_cost_change($1::uuid) AS res`,
      [fiveBatches[1].batch_id]
    );
    assert.equal(Number(bulkRes2.res.total_delta_posted), 0);

    await client.query('ROLLBACK');
  } finally {
    await client.end();
  }
});
