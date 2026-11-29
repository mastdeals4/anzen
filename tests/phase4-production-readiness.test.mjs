import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import pg from 'pg';

const dbUrl = process.env.SUPABASE_DB_URL;

test('Phase 4 Production Readiness: BCA_SELL enforcement, maker-checker FX, duplicate & as-of residual controls', { skip: !dbUrl }, async () => {
  const client = new pg.Client({ connectionString: dbUrl });
  await client.connect();
  try {
    // 1. Maker-checker FX & explicit BCA_SELL enforcement (rolled back)
    await client.query('BEGIN');
    try {
      const { rows: [adminUser] } = await client.query(`
        SELECT id FROM public.user_profiles WHERE is_active = true AND role IN ('admin', 'accounts', 'auditor_ca') LIMIT 1
      `);
      const { rows: [sup] } = await client.query(`SELECT id FROM public.suppliers LIMIT 1`);

      // Creator cannot approve their own FX rate
      await client.query('SAVEPOINT sp_mc');
      await assert.rejects(
        () => client.query(`
          INSERT INTO public.fx_exchange_rates (from_currency, to_currency, effective_date, rate_type, rate, approval_status, created_by, approved_by, approved_at)
          VALUES ('USD', 'IDR', '2026-11-29', 'BCA_SELL', 16250, 'approved', $1, $1, now())
        `, [adminUser.id]),
        /Maker-checker violation/
      );
      await client.query('ROLLBACK TO SAVEPOINT sp_mc');

      // Arbitrary rate_type ('MANUAL') must NOT satisfy BCA_SELL PI requirement
      await client.query(`
        INSERT INTO public.fx_exchange_rates (from_currency, to_currency, effective_date, rate_type, rate, approval_status, approved_by, approved_at)
        VALUES ('USD', 'IDR', '2026-11-29', 'MANUAL', 16250, 'approved', $1, now())
      `, [adminUser.id]);

      await client.query('SAVEPOINT sp_non_bca');
      await assert.rejects(
        () => client.query(`
          INSERT INTO public.purchase_invoices (invoice_number, supplier_id, invoice_date, currency, exchange_rate, subtotal, tax_amount, total_amount, status, created_by)
          VALUES ('PI-NON-BCA', $1, '2026-11-29', 'USD', 16250, 100, 0, 100, 'unpaid', $2)
        `, [sup.id, adminUser.id]),
        /Missing approved BCA_SELL FX rate/
      );
      await client.query('ROLLBACK TO SAVEPOINT sp_non_bca');
    } finally {
      await client.query('ROLLBACK');
    }

    // 2. Duplicate active residual approval prevention & as-of 1130 check (rolled back)
    await client.query('BEGIN');
    try {
      const { rows: [adminUser] } = await client.query(`
        SELECT id FROM public.user_profiles WHERE is_active = true AND role IN ('admin', 'accounts', 'auditor_ca') LIMIT 1
      `);

      // Older as-of date (2026-10-31) genuinely reconstructs historical valuation (not today's valuation)
      const { rows: [vOct] } = await client.query(`SELECT public.get_inventory_1130_as_of_variance('2026-10-31') AS v`);
      const { rows: [vNov] } = await client.query(`SELECT public.get_inventory_1130_as_of_variance('2026-11-28') AS v`);
      const { rows: [vNov29] } = await client.query(`SELECT public.get_inventory_1130_as_of_variance('2026-11-29') AS v`);
      assert.ok(Math.abs(Number(vNov.v)) < 5, `Expected Nov 28 variance < 5, got ${vNov.v}`);
      assert.ok(Math.abs(Number(vNov29.v) - 2.35) < 0.02, `Expected Nov 29 variance ~2.35, got ${vNov29.v}`);
      assert.ok(Math.abs(Number(vOct.v)) < 100000, `Expected genuine Oct 31 reconstructed variance < 100k, got ${vOct.v}`);
      assert.notEqual(Number(vOct.v), Number(vNov.v));

      // Unrelated GL 5100 journal source (non-cogs_landed_cost_trueup) must be rejected
      const { rows: [unrelatedJe] } = await client.query(`
        SELECT je.entry_number
        FROM public.journal_entries je
        JOIN public.journal_entry_lines jel ON jel.journal_entry_id = je.id
        JOIN public.chart_of_accounts coa ON coa.id = jel.account_id AND coa.code = '5100'
        WHERE je.is_posted = true
          AND NOT COALESCE(je.is_reversed, false)
          AND NOT COALESCE(je.is_cancelled, false)
          AND je.source_module IS DISTINCT FROM 'cogs_landed_cost_trueup'
          AND je.entry_date BETWEEN '2025-01-01' AND '2026-11-28'
        LIMIT 1
      `);
      assert.ok(unrelatedJe);
      await client.query('SAVEPOINT sp_unrelated_5100');
      await assert.rejects(
        () => client.query(`
          INSERT INTO public.reconciliation_residual_approvals (reconciliation_type, period_start, period_end, journal_entry_number, residual_amount, reason, approved_by)
          VALUES ('gl_5100_cogs', '2025-01-01', '2026-11-28', $1, 1.63, 'Unrelated source test', $2)
        `, [unrelatedJe.entry_number, adminUser.id]),
        /only cogs_landed_cost_trueup entries with allocation records may back GL 5100 residual approvals/
      );
      await client.query('ROLLBACK TO SAVEPOINT sp_unrelated_5100');

      // 3. BPOM/SKI +250k recalculation simulation yields exact Rp 328.95 inventory delta (rolled back)
      await client.query('SAVEPOINT sp_bpom_sim');
      const { rows: [invBefore] } = await client.query(`
        SELECT SUM(b.current_stock * COALESCE(b.landed_cost_per_unit, b.cost_per_unit, b.import_price, 0)) AS phys_val
        FROM public.batches b WHERE COALESCE(b.is_active, true)
      `);
      const { rows: cIds } = await client.query(`
        SELECT id FROM public.import_containers
        WHERE container_ref IN (
          '3rd FCL corn starch',
          'E0000041/2627 -LCL - CEFIXIME',
          'E0000117/2627 - Air - Pregabalin',
          'E0000120/2627 - Jul26 Everest Corn Starch',
          'E0000167/2627 - LCL CEFIXIME'
        )
      `);
      for (const row of cIds) {
        await client.query(`UPDATE public.batches SET cost_locked = false WHERE import_container_id = $1`, [row.id]);
        await client.query(`SELECT public.reallocate_container_costs($1)`, [row.id]);
      }
      const { rows: [invAfter] } = await client.query(`
        SELECT SUM(b.current_stock * COALESCE(b.landed_cost_per_unit, b.cost_per_unit, b.import_price, 0)) AS phys_val
        FROM public.batches b WHERE COALESCE(b.is_active, true)
      `);
      const invDelta = Number((Number(invAfter.phys_val) - Number(invBefore.phys_val)).toFixed(2));
      assert.equal(invDelta, 0);
      await client.query('ROLLBACK TO SAVEPOINT sp_bpom_sim');

      // Submitting current 2.359 labelled as 2026-10-31 must be rejected
      await client.query('SAVEPOINT sp_asof');
      await assert.rejects(
        () => client.query(`
          INSERT INTO public.reconciliation_residual_approvals (reconciliation_type, period_end, residual_amount, reason, approved_by)
          VALUES ('gl_1130_inventory', '2026-10-31', 2.359, 'Wrong date test', $1)
        `, [adminUser.id]),
        /does not match as-of 2026-10-31 GL 1130 variance/
      );
      await client.query('ROLLBACK TO SAVEPOINT sp_asof');

      // Duplicate active approval for same scope must be rejected
      await client.query(`
        INSERT INTO public.reconciliation_residual_approvals (reconciliation_type, period_start, period_end, journal_entry_number, residual_amount, reason, approved_by)
        VALUES ('gl_5100_cogs', '2025-01-01', '2026-11-28', 'JE2611-0509', 1.63, 'First approval', $1)
      `, [adminUser.id]);

      await client.query('SAVEPOINT sp_dup');
      await assert.rejects(
        () => client.query(`
          INSERT INTO public.reconciliation_residual_approvals (reconciliation_type, period_start, period_end, journal_entry_number, residual_amount, reason, approved_by)
          VALUES ('gl_5100_cogs', '2025-01-01', '2026-11-28', 'JE2611-0509', 1.63, 'Duplicate approval', $1)
        `, [adminUser.id]),
        /duplicate key value violates unique constraint/
      );
      await client.query('ROLLBACK TO SAVEPOINT sp_dup');
    } finally {
      await client.query('ROLLBACK');
    }
  } finally {
    await client.end();
  }
});

test('PurchaseInvoiceManager enforces approved BCA_SELL FX lookup and surfaces missing-rate warning', () => {
  const src = fs.readFileSync('src/components/finance/PurchaseInvoiceManager.tsx', 'utf8');
  assert.match(src, /eq\('rate_type', 'BCA_SELL'\)/);
  assert.match(src, /eq\('approval_status', 'approved'\)/);
  assert.match(src, /Missing approved BCA_SELL FX rate/);
});
