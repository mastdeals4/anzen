import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import pg from 'pg';

const migrationSql = fs.readFileSync(
  'supabase/migrations/20261129140000_dynamic_costing_engine_unification.sql',
  'utf8'
).replace(/--.*$/gm, '');

const payablesSrc = fs.readFileSync('src/components/finance/PayablesManager.tsx', 'utf8');

test('20261129140000 removes hard-coded batch numbers and 2026-11-27 historical blocks', () => {
  assert.doesNotMatch(migrationSql, /4002\/1101\/25\/A-0512B/);
  assert.doesNotMatch(migrationSql, /4001\/1101\/25\/A-4276/);
  assert.doesNotMatch(migrationSql, /app\.approved_historical_batch_id/);
  assert.match(migrationSql, /get_approved_fx_rate/);
  assert.match(migrationSql, /get_financial_pnl_and_fx_reconciliation/);
  assert.match(migrationSql, /trg_enforce_residual_approval_security/);
  assert.match(migrationSql, /dry_run_dynamic_costing_reconciliation/);
  assert.doesNotMatch(payablesSrc, /Number\(invoice\.exchange_rate\)\s*\|\|\s*1/);
  assert.doesNotMatch(payablesSrc, /Number\(i\.exchange_rate\)\s*\|\|\s*1/);
});

const dbUrl = process.env.SUPABASE_DB_URL;

test('live DB: FX guard, dynamic reallocation, P&L/FX reconciliation, approval security, and 12-container dry run', { skip: !dbUrl }, async () => {
  const client = new pg.Client({ connectionString: dbUrl });
  await client.connect();
  try {
    // 1. Dry run covers all 12 containers
    const { rows: dryRun } = await client.query(`SELECT * FROM public.dry_run_dynamic_costing_reconciliation()`);
    assert.equal(dryRun.length, 12);
    const hm = dryRun.find(r => r.container_ref.includes('HM000004'));
    assert.ok(hm);
    assert.equal(Number(hm.shared_eligible_pool), 1250000);

    // 2. FX rate registry: IDR = 1, missing USD raises error, approved USD returns exact rate (rolled back)
    const { rows: idrRate } = await client.query(`SELECT public.get_approved_fx_rate('IDR', '2026-11-28') AS r`);
    assert.equal(Number(idrRate[0].r), 1);

    await assert.rejects(
      () => client.query(`SELECT public.get_approved_fx_rate('USD', '2026-11-28')`),
      /Missing approved BCA_SELL FX rate/
    );

    await client.query('BEGIN');
    try {
      const { rows: [approver] } = await client.query(`
        SELECT id FROM public.user_profiles WHERE is_active = true AND role IN ('admin', 'accounts', 'auditor_ca') LIMIT 1
      `);
      await client.query(`
        INSERT INTO public.fx_exchange_rates (from_currency, to_currency, effective_date, rate_type, rate_source, rate, approval_status, approved_by, approved_at)
        VALUES ('USD', 'IDR', '2026-11-28', 'BCA_SELL', 'BCA USD SELL', 16250.00, 'approved', $1, now())
      `, [approver.id]);
      const { rows: usdRate } = await client.query(`SELECT public.get_approved_fx_rate('USD', '2026-11-28') AS r`);
      assert.equal(Number(usdRate[0].r), 16250);
    } finally {
      await client.query('ROLLBACK');
    }

    // 3. Dynamic container reallocation on pre-cutover container works without 2026-11-27 block (rolled back)
    await client.query('BEGIN');
    try {
      const targetContainer = dryRun.find(r => r.container_ref.includes('3rd FCL'));
      assert.ok(targetContainer);
      await client.query(`UPDATE public.batches SET cost_locked = false WHERE import_container_id = $1`, [targetContainer.container_id]);
      await client.query(`SELECT public.reallocate_container_costs($1)`, [targetContainer.container_id]);
      const { rows: afterRealloc } = await client.query(`
        SELECT COALESCE(SUM(landed_cost_amount), 0) AS layer_sum
        FROM public.purchase_batch_cost_layers
        WHERE import_container_id = $1
      `, [targetContainer.container_id]);
      assert.equal(Number(afterRealloc[0].layer_sum), Number(targetContainer.shared_eligible_pool));
    } finally {
      await client.query('ROLLBACK');
    }

    // 4. Full P&L & FX reconciliation ties to GL
    const { rows: pnlRows } = await client.query(`
      SELECT public.get_financial_pnl_and_fx_reconciliation('2025-01-01', '2026-11-30') AS p
    `);
    const p = pnlRows[0].p;
    assert.equal(Number(p.fx_gain_4930_gl), 21993637.20);
    assert.equal(Number(p.fx_loss_7300_gl), 266131622.20);
    assert.equal(Number(p.net_fx_gl), -244137985.00);
    assert.equal(Number(p.posted_fx_revaluations_total), -106796488.20);
    const computedNet =
      Number(p.sales_revenue_gl) -
      Number(p.cogs_5100_gl) -
      Number(p.other_cost_of_sales_5xxx_gl) -
      Number(p.operating_expenses_6xxx_gl) +
      Number(p.fx_gain_4930_gl) -
      Number(p.fx_loss_7300_gl) -
      Number(p.other_expenses_7xxx_gl);
    assert.equal(Number(computedNet.toFixed(2)), Number(p.gl_net_income));

    // 5. Residual approval security enforcement (rolled back)
    await client.query('BEGIN');
    try {
      const { rows: [u] } = await client.query(`
        SELECT id FROM public.user_profiles WHERE is_active = true AND role IN ('admin', 'accounts', 'auditor_ca') LIMIT 1
      `);
      const expectReject = async (fn, regex) => {
        await client.query('SAVEPOINT sp_sec');
        try {
          await assert.rejects(fn, regex);
        } finally {
          await client.query('ROLLBACK TO SAVEPOINT sp_sec');
        }
      };

      await expectReject(
        () => client.query(`
          INSERT INTO public.reconciliation_residual_approvals (reconciliation_type, period_start, period_end, residual_amount, reason)
          VALUES ('gl_5100_cogs', '2025-01-01', '2026-11-28', 1.63, 'test')
        `),
        /approved_by|null value/i
      );
      await expectReject(
        () => client.query(`
          INSERT INTO public.reconciliation_residual_approvals (reconciliation_type, period_start, period_end, residual_amount, reason, approved_by)
          VALUES ('gl_5100_cogs', NULL, NULL, 1.63, 'test', $1)
        `, [u.id]),
        /global offsets are forbidden/
      );
      await expectReject(
        () => client.query(`
          INSERT INTO public.reconciliation_residual_approvals (reconciliation_type, period_start, period_end, journal_entry_number, residual_amount, reason, approved_by)
          VALUES ('gl_5100_cogs', '2025-01-01', '2026-11-28', 'JE2611-0509', 999.99, 'test', $1)
        `, [u.id]),
        /does not match journal .* specific residual|does not match live calculated GL 5100 variance/
      );
      // Valid insert succeeds (with journal_entry_number), and subsequent UPDATE/DELETE is blocked (immutable audit trail)
      const { rows: [inserted] } = await client.query(`
        INSERT INTO public.reconciliation_residual_approvals (reconciliation_type, period_start, period_end, journal_entry_number, residual_amount, reason, approved_by)
        VALUES ('gl_5100_cogs', '2025-01-01', '2026-11-28', 'JE2611-0509', 1.63, 'Exact rounding residual', $1)
        RETURNING id
      `, [u.id]);
      await expectReject(
        () => client.query(`UPDATE public.reconciliation_residual_approvals SET residual_amount = 0 WHERE id = $1`, [inserted.id]),
        /immutable/
      );
      await expectReject(
        () => client.query(`DELETE FROM public.reconciliation_residual_approvals WHERE id = $1`, [inserted.id]),
        /immutable/
      );
    } finally {
      await client.query('ROLLBACK');
    }
  } finally {
    await client.end();
  }
});
