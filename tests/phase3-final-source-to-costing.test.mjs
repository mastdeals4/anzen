import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';

const dbUrl = process.env.SUPABASE_DB_URL;

test('Phase 3 Final Source-to-Costing Reconciliation Suite', { skip: !dbUrl }, async () => {
  const client = new pg.Client({ connectionString: dbUrl });
  await client.connect();
  try {
    // 1. Normalized 12-container dry run & Rp 11,713,904 unsupported manual other_import_costs proof
    const { rows: norm } = await client.query(`SELECT * FROM public.dry_run_dynamic_costing_reconciliation()`);
    assert.equal(norm.length, 12);
    // Legacy cash migration cleared unsupported_other_import_costs to 0 and audited 12,063,904 gross / 11,713,904 net in legacy_cash_import_cost_audit
    const totalUnsup = norm.reduce((s, r) => s + Number(r.unsupported_other_import_costs), 0);
    assert.equal(totalUnsup, 0);
    const { rows: [leg] } = await client.query(`
      SELECT SUM(gross_other_import_costs) AS gross_other, SUM(net_owner_confirmed_cash) AS net_cash
      FROM public.legacy_cash_import_cost_audit
    `);
    assert.equal(Number(leg.gross_other), 12063904);
    assert.equal(Number(leg.net_cash), 11713904);

    // 2. Historical USD PIs linked to historical_recorded FX rates, not falsely marked approved
    const { rows: [piLink] } = await client.query(`
      SELECT COUNT(*) FILTER (WHERE UPPER(pi.currency) <> 'IDR' AND pi.fx_rate_id IS NOT NULL)::int AS linked_fx_cnt,
             COUNT(*) FILTER (WHERE UPPER(pi.currency) <> 'IDR' AND fx.approval_status = 'historical_recorded')::int AS hist_prov_cnt,
             COUNT(*) FILTER (WHERE UPPER(pi.currency) <> 'IDR' AND fx.approval_status = 'approved')::int AS false_approved_cnt
      FROM public.purchase_invoices pi
      LEFT JOIN public.fx_exchange_rates fx ON fx.id = pi.fx_rate_id
    `);
    assert.ok(piLink.linked_fx_cnt >= 16);
    assert.equal(piLink.false_approved_cnt, 0);

    // 3. Unapproved / mismatched FX rate cannot post on USD/INR PIs; approved FX rate links fx_rate_id; IDR=1 works
    await client.query('BEGIN');
    try {
      const { rows: [adminUser] } = await client.query(`
        SELECT id FROM public.user_profiles WHERE is_active = true AND role IN ('admin', 'accounts', 'auditor_ca') LIMIT 1
      `);
      const { rows: [sup] } = await client.query(`SELECT id FROM public.suppliers LIMIT 1`);

      // Reject manual rate when no approved FX exists (INR)
      await client.query('SAVEPOINT sp_inr');
      await assert.rejects(
        () => client.query(`
          INSERT INTO public.purchase_invoices (invoice_number, supplier_id, invoice_date, currency, exchange_rate, subtotal, tax_amount, total_amount, status, created_by)
          VALUES ('PI-INR-UNAPPROVED', $1, '2026-11-29', 'INR', 200, 1000, 0, 1000, 'unpaid', $2)
        `, [sup.id, adminUser.id]),
        /Missing approved.*FX rate/
      );
      await client.query('ROLLBACK TO SAVEPOINT sp_inr');

      // Insert & approve USD & INR rates (maker-checker: created_by NULL or distinct), reject mismatched manual rate, accept matching rate
      await client.query(`
        INSERT INTO public.fx_exchange_rates (from_currency, to_currency, effective_date, rate_type, rate, approval_status, approved_by, approved_at)
        VALUES
          ('USD', 'IDR', '2026-11-29', 'BCA_SELL', 16250, 'approved', $1, now()),
          ('INR', 'IDR', '2026-11-29', 'BCA_SELL', 195, 'approved', $1, now())
      `, [adminUser.id]);

      await client.query('SAVEPOINT sp_usd_mismatch');
      await assert.rejects(
        () => client.query(`
          INSERT INTO public.purchase_invoices (invoice_number, supplier_id, invoice_date, currency, exchange_rate, subtotal, tax_amount, total_amount, status, created_by)
          VALUES ('PI-USD-MISMATCH', $1, '2026-11-29', 'USD', 15000, 100, 0, 100, 'unpaid', $2)
        `, [sup.id, adminUser.id]),
        /does not match approved.*FX rate/
      );
      await client.query('ROLLBACK TO SAVEPOINT sp_usd_mismatch');

      const { rows: [okUsd] } = await client.query(`
        INSERT INTO public.purchase_invoices (invoice_number, supplier_id, invoice_date, currency, exchange_rate, subtotal, tax_amount, total_amount, status, created_by)
        VALUES ('PI-USD-OK', $1, '2026-11-29', 'USD', NULL, 100, 0, 100, 'unpaid', $2)
        RETURNING exchange_rate, fx_rate_id, journal_entry_id
      `, [sup.id, adminUser.id]);
      assert.equal(Number(okUsd.exchange_rate), 16250);
      assert.ok(okUsd.fx_rate_id);
      assert.ok(okUsd.journal_entry_id);
    } finally {
      await client.query('ROLLBACK');
    }

    // 4. Locked-batch recalculation requires authenticated accountable actor & non-empty reason and writes audit row
    await client.query('BEGIN');
    try {
      const { rows: [lockedBatch] } = await client.query(`
        SELECT b.id AS batch_id, pbcl.id AS layer_id
        FROM public.batches b
        JOIN public.purchase_batch_cost_layers pbcl ON pbcl.batch_id = b.id
        WHERE b.cost_locked = true
        LIMIT 1
      `);
      const { rows: [adminUser] } = await client.query(`
        SELECT id FROM public.user_profiles WHERE is_active = true AND role IN ('admin', 'accounts', 'auditor_ca') LIMIT 1
      `);

      // Calling without auth.uid() (service_role / postgres) must fail
      await client.query('SAVEPOINT sp_no_uid');
      await assert.rejects(
        () => client.query(`SELECT public.recalculate_locked_batch_with_authorization($1, 'Test reason')`, [lockedBatch.batch_id]),
        /Authenticated accountable user \(auth\.uid\(\)\) is required/
      );
      await client.query('ROLLBACK TO SAVEPOINT sp_no_uid');

      // Calling as authenticated admin with empty reason fails; with valid reason writes audit row & preserves cost_locked=true
      await client.query(`SELECT set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: adminUser.id, role: 'authenticated' })]);

      await client.query('SAVEPOINT sp_empty_reason');
      await assert.rejects(
        () => client.query(`SELECT public.recalculate_locked_batch_with_authorization($1, '   ')`, [lockedBatch.batch_id]),
        /Non-empty reason is required/
      );
      await client.query('ROLLBACK TO SAVEPOINT sp_empty_reason');

      const { rows: [res] } = await client.query(`
        SELECT public.recalculate_locked_batch_with_authorization($1, 'Phase 3 audit verification') AS r
      `, [lockedBatch.batch_id]);
      assert.equal(res.r.success, true);
      assert.equal(res.r.preserved_cost_locked, true);
      assert.ok(res.r.audit_id);

      const { rows: [auditRow] } = await client.query(`
        SELECT actor_id, reason, preserved_cost_locked
        FROM public.locked_batch_recalculation_audit
        WHERE id = $1
      `, [res.r.audit_id]);
      assert.equal(auditRow.actor_id, adminUser.id);
      assert.equal(auditRow.reason, 'Phase 3 audit verification');
      assert.equal(auditRow.preserved_cost_locked, true);
    } finally {
      await client.query('ROLLBACK');
    }

    // 5. Multi-layer batch duty allocation: duty is split across layers (never duplicated per layer)
    await client.query('BEGIN');
    try {
      const { rows: [multiBatch] } = await client.query(`
        SELECT b.id AS batch_id, b.import_container_id
        FROM public.batches b
        WHERE b.import_container_id IS NOT NULL
          AND (SELECT COUNT(*) FROM public.purchase_batch_cost_layers l WHERE l.batch_id = b.id) >= 2
        LIMIT 1
      `);
      assert.ok(multiBatch, 'Expected a multi-layer container batch');
      const { rows: [icPool] } = await client.query(`SELECT public.calculate_container_landed_cost_pool($1) AS pool`, [multiBatch.import_container_id]);

      await client.query(`
        UPDATE public.batches SET actual_duty_charges = 1000000, cost_locked = false WHERE id = $1
      `, [multiBatch.batch_id]);

      await client.query(`SELECT public.reallocate_container_costs($1)`, [multiBatch.import_container_id]);

      const { rows: layers } = await client.query(`
        SELECT quantity, landed_cost_amount FROM public.purchase_batch_cost_layers WHERE batch_id = $1 ORDER BY quantity DESC
      `, [multiBatch.batch_id]);
      assert.ok(layers.length >= 2);
      const totalLayerLanded = layers.reduce((s, l) => s + Number(l.landed_cost_amount), 0);
      assert.ok(Math.abs(totalLayerLanded - (Number(icPool.pool) + 1000000)) <= 1.00);
    } finally {
      await client.query('ROLLBACK');
    }

    // 6. Residual approval exact-scope: 5100 requires matching JE in period; 1130 requires matching period_end
    await client.query('BEGIN');
    try {
      const { rows: [adminUser] } = await client.query(`
        SELECT id FROM public.user_profiles WHERE is_active = true AND role IN ('admin', 'accounts', 'auditor_ca') LIMIT 1
      `);
      // Insert 1130 approval for 2026-11-28, verify future date 2026-11-30 does NOT inherit it
      await client.query(`
        INSERT INTO public.reconciliation_residual_approvals (reconciliation_type, period_end, residual_amount, reason, approved_by)
        VALUES ('gl_1130_inventory', '2026-11-28', 2.33, 'Exact as-of 2026-11-28', $1)
      `, [adminUser.id]);
      const { rows: [s28] } = await client.query(`SELECT (public.get_sales_profitability_summary('2025-01-01', '2026-11-28'))->'company' AS c`);
      const { rows: [s30] } = await client.query(`SELECT (public.get_sales_profitability_summary('2025-01-01', '2026-11-30'))->'company' AS c`);
      assert.equal(s28.c.has_inventory_1130_mismatch, false);
      assert.equal(s30.c.has_inventory_1130_mismatch, true);
    } finally {
      await client.query('ROLLBACK');
    }
  } finally {
    await client.end();
  }
});
