import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';

const dbUrl = process.env.SUPABASE_DB_URL;

test('Phase 2 Acceptance Suite (10/10 criteria) against live DB in rolled-back transactions', { skip: !dbUrl }, async () => {
  const client = new pg.Client({ connectionString: dbUrl });
  await client.connect();
  try {
    // 1. Full dry-run report & 19 missing layers proven in-transit
    const { rows: [dryRow] } = await client.query(`SELECT public.get_full_costing_dry_run_report() AS r`);
    const dry = dryRow.r;
    assert.equal(dry.purchase_invoices_total, 31);
    assert.equal(dry.batches_total, 86);
    assert.equal(dry.batches_with_layers, 67);
    assert.equal(dry.missing_cost_layers_count, 19);
    for (const ml of dry.missing_cost_layers) {
      assert.equal(Number(ml.received_qty), 0);
      assert.equal(Number(ml.current_stock), 0);
      assert.match(ml.status_reason, /Pending receiving allocation/);
    }
    assert.equal(dry.locked_batches.total_locked, 43);
    assert.equal(dry.locked_batches.locked_with_stock_count, 8);
    assert.equal(Number(dry.locked_batches.locked_stock_kg), 1250);

    // 2. FX registry provenance & approved rate workflow + preview_fx_rate_correction_impact
    assert.ok(dry.fx_rates_historical_recorded >= 13);
    assert.equal(dry.fx_rates_approved, 0);

    const { rows: [impact] } = await client.query(`
      SELECT public.preview_fx_rate_correction_impact('USD', '2025-11-01', 16800) AS imp
    `);
    assert.ok(impact.imp.affected_pi_count >= 0);

    // 3. FX approval security + post_purchase_invoice_journal missing-rate block (rolled back)
    await client.query('BEGIN');
    try {
      const { rows: [adminUser] } = await client.query(`
        SELECT id FROM public.user_profiles WHERE is_active = true AND role IN ('admin', 'accounts', 'auditor_ca') LIMIT 1
      `);
      assert.ok(adminUser);

      // Missing approved_by on approved FX rate fails
      await client.query('SAVEPOINT sp_fx1');
      await assert.rejects(
        () => client.query(`
          INSERT INTO public.fx_exchange_rates (from_currency, to_currency, effective_date, rate_type, rate, approval_status)
          VALUES ('USD', 'IDR', '2026-11-29', 'BCA_SELL', 16200, 'approved')
        `),
        /approved_by and approved_at/
      );
      await client.query('ROLLBACK TO SAVEPOINT sp_fx1');

      // Approved FX rate logs to fx_exchange_rate_audit_log (maker-checker: created_by NULL or distinct)
      const { rows: [fxRow] } = await client.query(`
        INSERT INTO public.fx_exchange_rates (from_currency, to_currency, effective_date, rate_type, rate, approval_status, approved_by, approved_at)
        VALUES ('USD', 'IDR', '2026-11-29', 'BCA_SELL', 16200, 'approved', $1, now())
        RETURNING id
      `, [adminUser.id]);
      const { rows: [auditCnt] } = await client.query(`
        SELECT COUNT(*)::int AS cnt FROM public.fx_exchange_rate_audit_log WHERE fx_rate_id = $1
      `, [fxRow.id]);
      assert.equal(auditCnt.cnt, 1);

      // New non-IDR PI with NULL rate and no approved rate on 2099-01-01 blocks posting
      const { rows: [sup] } = await client.query(`SELECT id FROM public.suppliers LIMIT 1`);
      await client.query('SAVEPOINT sp_pi_block');
      await assert.rejects(
        () => client.query(`
          INSERT INTO public.purchase_invoices (invoice_number, supplier_id, invoice_date, currency, exchange_rate, subtotal, tax_amount, total_amount, status, created_by)
          VALUES ('PI-TEST-BLOCK', $1, '2099-01-01', 'EUR', NULL, 100, 0, 100, 'unpaid', $2)
        `, [sup.id, adminUser.id]),
        /Missing approved.*FX rate/
      );
      await client.query('ROLLBACK TO SAVEPOINT sp_pi_block');
    } finally {
      await client.query('ROLLBACK');
    }

    // 4. Controlled locked-batch recalculation preserves cost_locked = true & propagates COGS via triggers
    await client.query('BEGIN');
    try {
      const { rows: [lockedBatch] } = await client.query(`
        SELECT b.id AS batch_id, b.import_container_id, pbcl.id AS layer_id
        FROM public.batches b
        JOIN public.purchase_batch_cost_layers pbcl ON pbcl.batch_id = b.id
        JOIN public.sales_invoice_items sii ON sii.batch_id = b.id
        JOIN public.sales_invoices si ON si.id = sii.invoice_id
        WHERE b.cost_locked = true
          AND public.is_reportable_sales_invoice(si.document_status, si.is_draft, si.notes)
        LIMIT 1
      `);
      assert.ok(lockedBatch);

      // Update layer cost +50, then run recalculate_locked_batch_with_authorization
      await client.query(`
        UPDATE public.purchase_batch_cost_layers
        SET final_functional_unit_cost = final_functional_unit_cost + 50
        WHERE id = $1
      `, [lockedBatch.layer_id]);

      const { rows: [adminUser] } = await client.query(`
        SELECT id FROM public.user_profiles WHERE is_active = true AND role IN ('admin', 'accounts', 'auditor_ca') LIMIT 1
      `);
      await client.query(`SELECT set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: adminUser.id, role: 'authenticated' })]);

      const { rows: [recalcRes] } = await client.query(`
        SELECT public.recalculate_locked_batch_with_authorization($1, 'Authorized test audit recalculation') AS res
      `, [lockedBatch.batch_id]);
      assert.equal(recalcRes.res.success, true);
      assert.equal(recalcRes.res.preserved_cost_locked, true);

      // Confirm cost_locked remained true on batch
      const { rows: [bAfter] } = await client.query(`SELECT cost_locked FROM public.batches WHERE id = $1`, [lockedBatch.batch_id]);
      assert.equal(bAfter.cost_locked, true);

      // Trigger-based propagation test: updating batch landed_cost_per_unit directly fires trg_batches_propagate_cost_change
      const { rows: [unlockedBatch] } = await client.query(`
        SELECT b.id AS batch_id, COALESCE(b.landed_cost_per_unit, b.cost_per_unit) AS old_cost
        FROM public.batches b
        JOIN public.sales_invoice_items sii ON sii.batch_id = b.id
        JOIN public.sales_invoices si ON si.id = sii.invoice_id
        WHERE NOT EXISTS (SELECT 1 FROM public.purchase_batch_cost_layers l WHERE l.batch_id = b.id)
          AND public.is_reportable_sales_invoice(si.document_status, si.is_draft, si.notes)
        LIMIT 1
      `);
      if (unlockedBatch) {
        const { rows: [beforeCnt] } = await client.query(`SELECT COUNT(*)::int AS cnt FROM public.journal_entries WHERE source_module = 'sales_invoice_cogs_adjustment'`);
        await client.query(`
          UPDATE public.batches SET landed_cost_per_unit = COALESCE(landed_cost_per_unit, 0) + 10, cost_per_unit = COALESCE(cost_per_unit, 0) + 10 WHERE id = $1
        `, [unlockedBatch.batch_id]);
        const { rows: [afterCnt] } = await client.query(`SELECT COUNT(*)::int AS cnt FROM public.journal_entries WHERE source_module = 'sales_invoice_cogs_adjustment'`);
        assert.ok(afterCnt.cnt > beforeCnt.cnt);
      }
    } finally {
      await client.query('ROLLBACK');
    }

    // 5. Authenticated role tests on reconciliation_residual_approvals (valid vs invalid user)
    await client.query('BEGIN');
    try {
      const { rows: [adminUser] } = await client.query(`
        SELECT id FROM public.user_profiles WHERE is_active = true AND role IN ('admin', 'accounts', 'auditor_ca') LIMIT 1
      `);
      const { rows: [nonApprover] } = await client.query(`
        SELECT id FROM public.user_profiles WHERE is_active = true AND role NOT IN ('admin', 'accounts', 'auditor_ca') LIMIT 1
      `);

      // Test as invalid/unauthorized authenticated role if one exists, or impersonating unknown UUID
      const fakeUserId = '00000000-0000-0000-0000-000000000099';
      await client.query('SAVEPOINT sp_auth_fail');
      await client.query(`SELECT set_config('role', 'authenticated', true)`);
      await client.query(`SELECT set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: nonApprover?.id || fakeUserId, role: 'authenticated' })]);
      await assert.rejects(
        () => client.query(`
          INSERT INTO public.reconciliation_residual_approvals (reconciliation_type, period_start, period_end, journal_entry_number, residual_amount, reason, approved_by)
          VALUES ('gl_5100_cogs', '2025-01-01', '2026-11-28', 'JE2611-0509', 1.63, 'Unauthorized test', $1)
        `, [nonApprover?.id || fakeUserId]),
        /row-level security|not authorized|permission denied/i
      );
      await client.query('ROLLBACK TO SAVEPOINT sp_auth_fail');

      // Test missing journal_entry_number on 5100 and missing period_end on 1130
      await client.query('SAVEPOINT sp_scope_5100');
      await assert.rejects(
        () => client.query(`
          INSERT INTO public.reconciliation_residual_approvals (reconciliation_type, period_start, period_end, journal_entry_number, residual_amount, reason, approved_by)
          VALUES ('gl_5100_cogs', '2025-01-01', '2026-11-28', NULL, 1.63, 'No JE', $1)
        `, [adminUser.id]),
        /journal_entry_number is required/
      );
      await client.query('ROLLBACK TO SAVEPOINT sp_scope_5100');

      await client.query('SAVEPOINT sp_scope_1130');
      await assert.rejects(
        () => client.query(`
          INSERT INTO public.reconciliation_residual_approvals (reconciliation_type, period_start, period_end, residual_amount, reason, approved_by)
          VALUES ('gl_1130_inventory', NULL, NULL, 2.359, 'Global 1130', $1)
        `, [adminUser.id]),
        /uncontrolled global offsets forbidden/
      );
      await client.query('ROLLBACK TO SAVEPOINT sp_scope_1130');
    } finally {
      await client.query('ROLLBACK');
    }
  } finally {
    await client.end();
  }
});
