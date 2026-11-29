import test from 'node:test';
import assert from 'node:assert/strict';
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

      // Older as-of date (2026-10-31) has a different as-of GL 1130 variance than 2026-11-28
      const { rows: [vOct] } = await client.query(`SELECT public.get_inventory_1130_as_of_variance('2026-10-31') AS v`);
      const { rows: [vNov] } = await client.query(`SELECT public.get_inventory_1130_as_of_variance('2026-11-28') AS v`);
      assert.equal(Number(vNov.v), 2.359);
      assert.notEqual(Number(vOct.v), Number(vNov.v));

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
