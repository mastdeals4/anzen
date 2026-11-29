import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import pg from 'pg';

test('1. Migration SQL contains trg_batches_propagate_cost_change deferral, get_inventory_valuation_as_of, and allocation linkage', () => {
  const sql = fs.readFileSync('supabase/migrations/20261130030000_fix_cogs_bulk_propagation_and_1130_cutoff.sql', 'utf8');
  assert.match(sql, /CREATE OR REPLACE FUNCTION public\.trg_batches_propagate_cost_change/);
  assert.match(sql, /app\.defer_cogs_propagation/);
  assert.match(sql, /INSERT INTO public\.cogs_trueup_allocations/);
  assert.match(sql, /fifo_layer_propagation/);
  assert.match(sql, /je\.source_module = 'cogs_landed_cost_trueup'/);
  assert.match(sql, /rra\.period_end::date <= p_end_date/);
  assert.match(sql, /public\.get_inventory_valuation_as_of\(p_end_date\)/);
  assert.doesNotMatch(sql, /inv_1130_asof_gl/);
});

test('2. Rollback-safe simulation: actual reallocate_container_costs on 5-batch invoice (SAPJ-26-076), shared batch, allocation=GL sum, idempotency, and 1130 as-of', async (t) => {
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

    // 0. Verify historical 1130 cutoff does NOT force variance to 0 or certify using a future approval
    const { rows: [s20] } = await client.query(
      `SELECT public.get_sales_profitability_summary('2025-01-29'::date, '2026-11-20'::date) AS s`
    );
    assert.equal(Number(s20.s.company.inventory_1130_variance), 632427.26);
    assert.equal(s20.s.company.has_inventory_1130_mismatch, true);
    assert.equal(s20.s.company.profitability_certified, false);

    // A. Shared batch 26CTH018 (sold across SAPJ-26-071 and SAPJ-26-078, 75 kg each):
    // +100/kg -> +7,500 on each invoice, exact allocation = GL 5100 sum, and idempotent re-run
    const { rows: [sharedBatch] } = await client.query(`
      SELECT b.id AS batch_id, pbcl.id AS layer_id
      FROM public.batches b
      JOIN public.purchase_batch_cost_layers pbcl ON pbcl.batch_id = b.id
      WHERE b.batch_number = '26CTH018'
      LIMIT 1
    `);
    assert.ok(sharedBatch);

    await client.query(`
      UPDATE public.purchase_batch_cost_layers
         SET final_functional_unit_cost = final_functional_unit_cost + 100
       WHERE id = $1
    `, [sharedBatch.layer_id]);

    const { rows: ctas26 } = await client.query(`
      SELECT cta.journal_entry_id, cta.allocated_amount::numeric,
             (SELECT SUM(jel.debit - jel.credit)::numeric
                FROM public.journal_entry_lines jel
                JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
               WHERE jel.journal_entry_id = cta.journal_entry_id AND coa.code = '5100') AS je_5100
      FROM public.cogs_trueup_allocations cta
      WHERE cta.batch_id = $1 AND cta.allocation_basis = 'fifo_layer_propagation'
    `, [sharedBatch.batch_id]);
    assert.equal(ctas26.length, 2);
    for (const row of ctas26) {
      assert.equal(Number(row.allocated_amount), 7500);
      assert.equal(Number(row.allocated_amount), Number(row.je_5100));
    }

    // Idempotency check
    const { rows: [reRun] } = await client.query(
      `SELECT public.propagate_batch_cost_change($1::uuid) AS res`,
      [sharedBatch.batch_id]
    );
    assert.equal(reRun.res.adjusted_invoices_count, 0);

    // B. Exercise actual reallocate_container_costs on the container holding SAPJ-26-076's 5 batches (FFM/26030461..65)
    const { rows: [containerInfo] } = await client.query(`
      SELECT DISTINCT b.import_container_id
      FROM public.batches b
      WHERE b.batch_number = 'FFM/26030461'
        AND b.import_container_id IS NOT NULL
      LIMIT 1
    `);
    assert.ok(containerInfo?.import_container_id);

    const jeBeforeCount = (await client.query(`SELECT COUNT(*)::int AS cnt FROM public.journal_entries`)).rows[0].cnt;

    // Insert a simulated approved container expense (+500,000 IDR) and call the real reallocate_container_costs()
    await client.query(`
      INSERT INTO public.finance_expenses (
        voucher_number, expense_date, expense_category, expense_type,
        amount, import_container_id, include_in_landed_cost, payment_method, approval_status, description
      ) VALUES (
        'EXP/TEST/REALLOC-5B', '2026-11-29', 'freight_import', 'import',
        500000, $1, true, NULL, 'approved', 'Simulated container cost increase for 5-batch test'
      )
    `, [containerInfo.import_container_id]);

    await client.query(`SELECT public.reallocate_container_costs($1::uuid)`, [containerInfo.import_container_id]);

    // Verify new adjustment journals + allocations for SAPJ-26-076:
    // Every new journal must be positive (no negative oscillation!), and SUM(allocated_amount) === SUM(je_5100)
    const { rows: containerNewJes } = await client.query(`
      SELECT je.id AS journal_entry_id, je.entry_number,
             SUM(jel.debit - jel.credit)::numeric AS je_5100
      FROM public.journal_entries je
      JOIN public.journal_entry_lines jel ON jel.journal_entry_id = je.id
      JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
      WHERE je.source_module = 'sales_invoice_cogs_adjustment'
        AND coa.code = '5100'
        AND je.id IN (SELECT id FROM public.journal_entries ORDER BY created_at DESC LIMIT 20)
        AND je.reference_number LIKE 'SAPJ-26-076%'
        AND je.id NOT IN (
          SELECT id FROM public.journal_entries WHERE entry_number <= 'JE2611-0547'
        )
      GROUP BY je.id, je.entry_number
    `);
    assert.ok(containerNewJes.length >= 1);
    for (const j of containerNewJes) {
      assert.ok(Number(j.je_5100) > 0, `No negative oscillation journal expected; got ${j.je_5100}`);
      const { rows: [allocSum] } = await client.query(`
        SELECT COALESCE(SUM(allocated_amount), 0)::numeric AS alloc_sum
        FROM public.cogs_trueup_allocations
        WHERE journal_entry_id = $1
      `, [j.journal_entry_id]);
      assert.equal(Number(allocSum.alloc_sum), Number(j.je_5100));
    }

    // Re-running reallocate_container_costs must be idempotent (0 new journals)
    const jeAfterFirstRealloc = (await client.query(`SELECT COUNT(*)::int AS cnt FROM public.journal_entries`)).rows[0].cnt;
    assert.ok(jeAfterFirstRealloc > jeBeforeCount);
    await client.query(`SELECT public.reallocate_container_costs($1::uuid)`, [containerInfo.import_container_id]);
    const jeAfterSecondRealloc = (await client.query(`SELECT COUNT(*)::int AS cnt FROM public.journal_entries`)).rows[0].cnt;
    assert.equal(jeAfterSecondRealloc, jeAfterFirstRealloc);

    await client.query('ROLLBACK');
  } finally {
    await client.end();
  }
});
