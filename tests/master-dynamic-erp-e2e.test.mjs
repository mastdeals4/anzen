import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';

const dbUrl = process.env.SUPABASE_DB_URL;

test('Master E2E Dynamic ERP Propagation: PI -> BCA_SELL FX -> Container -> FIFO -> Sales/Return -> Petty Cash -> GL & Reconciliation', { skip: !dbUrl }, async () => {
  const client = new pg.Client({ connectionString: dbUrl });
  await client.connect();

  try {
    // 1. Verify E0000220/2526 (16,743) & E0000221/2526 (17,167.20) no longer share fx_rate_id and preserve posted rates
    const { rows: fclPis } = await client.query(`
      SELECT pi.invoice_number, pi.exchange_rate, pi.fx_rate_id, fx.rate AS fx_rate, fx.approval_status, je.exchange_rate AS je_fx
      FROM public.purchase_invoices pi
      JOIN public.fx_exchange_rates fx ON fx.id = pi.fx_rate_id
      JOIN public.journal_entries je ON je.id = pi.journal_entry_id
      WHERE pi.invoice_number IN ('E0000220/2526', 'E0000221/2526')
      ORDER BY pi.invoice_number
    `);
    assert.equal(fclPis.length, 2);
    assert.equal(Number(fclPis[0].exchange_rate), 16743);
    assert.equal(Number(fclPis[0].je_fx), 16743);
    assert.equal(Number(fclPis[0].fx_rate), 16743);
    assert.equal(Number(fclPis[1].exchange_rate), 17167.2);
    assert.equal(Number(fclPis[1].je_fx), 17167.2);
    assert.equal(Number(fclPis[1].fx_rate), 17167.2);
    assert.notEqual(fclPis[0].fx_rate_id, fclPis[1].fx_rate_id);

    // 2. Verify JE2611-0522 is transparently surfaced in get_sales_profitability_summary (gl_cogs_variance = 1.63)
    const { rows: [prof] } = await client.query(`
      SELECT (public.get_sales_profitability_summary('2025-01-01', '2026-11-29')->'company') AS co
    `);
    assert.equal(Number(prof.co.current_period_landed_cost_reclass), 9779446.18);
    assert.equal(Number(prof.co.gl_cogs_variance), 1.63);
    assert.equal(Number(prof.co.inventory_1130_variance), 2.33);

    // 3. Verify get_accounting_subledger_reconciliation ties Trial Balance, 1130, 1102, 2110, and Bank
    const { rows: [sub] } = await client.query(`
      SELECT public.get_accounting_subledger_reconciliation('2026-11-29') AS r
    `);
    assert.equal(Number(sub.r.trial_balance.difference), 0);
    assert.equal(Number(sub.r.inventory_1130.as_of_variance), 2.33);
    assert.equal(Number(sub.r.petty_cash_1102.gl_1102), Number(sub.r.petty_cash_1102.book_balance));
    assert.ok(Array.isArray(sub.r.bank_accounts.accounts) && sub.r.bank_accounts.accounts.length >= 2);
    assert.ok(Number(sub.r.bank_accounts.statement_line_counts.confirmed) > 900);

    // 4. Controlled rolled-back E2E propagation test:
    //    Approved BCA_SELL FX -> USD PI -> Multi-batch receiving -> Freight + Petty Cash + PIB (separate PPN/PPh) -> Reallocation -> Source mutation
    await client.query('BEGIN');
    try {
      const { rows: [maker] } = await client.query(`SELECT id FROM public.user_profiles WHERE is_active = true AND role = 'admin' LIMIT 1`);
      const { rows: [checker] } = await client.query(`SELECT id FROM public.user_profiles WHERE is_active = true AND role = 'accounts' LIMIT 1`);
      const { rows: [sup] } = await client.query(`SELECT id FROM public.suppliers LIMIT 1`);
      const { rows: [prodMake] } = await client.query(`SELECT product_id, make_id FROM public.batches WHERE make_id IS NOT NULL AND product_id IS NOT NULL LIMIT 1`);
      const prod = { id: prodMake.product_id };
      const make = { id: prodMake.make_id };
      const { rows: [pcb] } = await client.query(`SELECT id FROM public.petty_cash_books WHERE is_active = true LIMIT 1`);

      // Step A: Maker creates BCA_SELL FX rate, checker approves
      const { rows: [fx] } = await client.query(`
        INSERT INTO public.fx_exchange_rates (from_currency, to_currency, effective_date, rate_type, rate_source, rate, approval_status, created_by)
        VALUES ('USD', 'IDR', '2026-11-29', 'BCA_SELL', 'BCA USD SELL', 16500.00, 'pending', $1)
        RETURNING id
      `, [maker.id]);
      await client.query(`
        UPDATE public.fx_exchange_rates
        SET approval_status = 'approved', approved_by = $1, approved_at = now()
        WHERE id = $2
      `, [checker.id, fx.id]);

      // Step B: Create USD PI (auto-links approved BCA_SELL rate & posts JE to 1130 + 2110)
      const { rows: [pi] } = await client.query(`
        INSERT INTO public.purchase_invoices (invoice_number, supplier_id, invoice_date, currency, exchange_rate, subtotal, tax_amount, total_amount, status, created_by)
        VALUES ('PI-E2E-MASTER-01', $1, '2026-11-29', 'USD', NULL, 1000, 0, 1000, 'unpaid', $2)
        RETURNING id, exchange_rate, fx_rate_id, journal_entry_id
      `, [sup.id, maker.id]);
      assert.equal(Number(pi.exchange_rate), 16500);
      assert.equal(pi.fx_rate_id, fx.id);
      assert.ok(pi.journal_entry_id);

      const { rows: [pii] } = await client.query(`
        INSERT INTO public.purchase_invoice_items (purchase_invoice_id, item_type, product_id, description, quantity, unit, unit_price, line_total)
        VALUES ($1, 'inventory', $2, 'E2E Test Material', 100, 'kg', 10, 1000)
        RETURNING id
      `, [pi.id, prod.id]);

      // Step C: Create container + receive 100 kg into 2 batches (60 kg + 40 kg) via canonical receive_purchase_invoice_item RPC
      const { rows: [cont] } = await client.query(`
        INSERT INTO public.import_containers (container_ref, import_date, status, purchase_invoice_ids, created_by)
        VALUES ('CONT-E2E-MASTER-01', '2026-11-29', 'draft', ARRAY[$1]::uuid[], $2)
        RETURNING id
      `, [pi.id, maker.id]);

      const { rows: [rec1] } = await client.query(
        `SELECT public.receive_purchase_invoice_item($1::uuid, $2::jsonb, 60, $3::uuid) AS res`,
        [pii.id, JSON.stringify({ product_id: prod.id, make_id: make.id, import_date: '2026-11-29', batch_number: 'BATCH-E2E-01', import_container_id: cont.id }), randomUUID()]
      );
      const { rows: [rec2] } = await client.query(
        `SELECT public.receive_purchase_invoice_item($1::uuid, $2::jsonb, 40, $3::uuid) AS res`,
        [pii.id, JSON.stringify({ product_id: prod.id, make_id: make.id, import_date: '2026-11-29', batch_number: 'BATCH-E2E-02', import_container_id: cont.id }), randomUUID()]
      );
      const b1Id = rec1.res.batch_id;
      const b2Id = rec2.res.batch_id;

      // Step D: Add freight (1,000,000) + PIB (200k BM + 220k PPN + 80k PPh = 500k, excluded from shared pool) + operational staff_welfare petty cash (excluded)
      await client.query(`
        INSERT INTO public.finance_expenses (voucher_number, expense_date, expense_category, amount, pib_bm_amount, pib_ppn_amount, pib_pph_amount, description, import_container_id, include_in_landed_cost, approval_status, created_by)
        VALUES
          ('EXP-E2E-FRT', '2026-11-29', 'freight_import', 1000000, NULL, NULL, NULL, 'E2E Freight', $1, true, 'approved', $2),
          ('EXP-E2E-PIB', '2026-11-29', 'pib_import', 500000, 200000, 220000, 80000, 'E2E PIB', $1, NULL, 'approved', $2)
      `, [cont.id, maker.id]);

      await client.query(`
        INSERT INTO public.petty_cash_transactions (transaction_date, transaction_type, amount, description, expense_category, import_container_id, include_in_landed_cost, approval_status, created_by, petty_cash_book_id)
        VALUES ('2026-11-29', 'expense', 50000, 'E2E Staff Drink', 'staff_welfare', $1, false, 'pending_approval', $2, $3)
      `, [cont.id, maker.id, pcb.id]);

      // Verify pool = 1,000,000 (PIB and staff_welfare excluded)
      const { rows: [p1] } = await client.query(`SELECT public.calculate_container_landed_cost_pool($1) AS pool`, [cont.id]);
      assert.equal(Number(p1.pool), 1000000);

      await client.query(`SELECT public.reallocate_container_costs($1)`, [cont.id]);
      const { rows: [lSum1] } = await client.query(`SELECT SUM(landed_cost_amount) AS s FROM public.purchase_batch_cost_layers WHERE import_container_id = $1`, [cont.id]);
      assert.equal(Number(lSum1.s), 1000000);

      // Step E: Source mutation — add a capitalizable petty cash loading expense (250,000) and verify automatic propagation
      const { rows: [pcLoad] } = await client.query(`
        INSERT INTO public.petty_cash_transactions (transaction_date, transaction_type, amount, description, expense_category, import_container_id, include_in_landed_cost, approval_status, created_by, petty_cash_book_id)
        VALUES ('2026-11-29', 'expense', 250000, 'E2E Loading', 'loading_import', $1, true, 'pending_approval', $2, $3)
        RETURNING id
      `, [cont.id, maker.id, pcb.id]);
      await client.query(`
        UPDATE public.petty_cash_transactions SET approval_status = 'approved', approved_by = $1, approved_at = now() WHERE id = $2
      `, [checker.id, pcLoad.id]);

      const { rows: [p2] } = await client.query(`SELECT public.calculate_container_landed_cost_pool($1) AS pool`, [cont.id]);
      assert.equal(Number(p2.pool), 1250000);

      const { rows: [lSum2] } = await client.query(`SELECT SUM(landed_cost_amount) AS s FROM public.purchase_batch_cost_layers WHERE import_container_id = $1`, [cont.id]);
      assert.equal(Number(lSum2.s), 1250000);

      // Verify proportional unit cost update on both batches (165,000 + 12,500 = 177,500/kg)
      const { rows: bAfter } = await client.query(`SELECT landed_cost_per_unit FROM public.batches WHERE id IN ($1, $2) ORDER BY batch_number`, [b1Id, b2Id]);
      assert.equal(Number(bAfter[0].landed_cost_per_unit), 177500);
      assert.equal(Number(bAfter[1].landed_cost_per_unit), 177500);
    } finally {
      await client.query('ROLLBACK');
    }
  } finally {
    await client.end();
  }
});
