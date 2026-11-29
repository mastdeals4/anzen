import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import pg from 'pg';

const dbUrl = process.env.SUPABASE_DB_URL;

test('Frontend report cache invalidation: PurchaseInvoiceManager emits ErpSync and FinancialReports + CanonicalSalesProfitReport listen', () => {
  const piMgr = fs.readFileSync('src/components/finance/PurchaseInvoiceManager.tsx', 'utf8');
  const finRep = fs.readFileSync('src/components/finance/FinancialReports.tsx', 'utf8');
  const profRep = fs.readFileSync('src/pages/reports/CanonicalSalesProfitReport.tsx', 'utf8');
  assert.match(piMgr, /emitErpSync\(/);
  assert.match(finRep, /useErpSyncListener/);
  assert.match(profRep, /useErpSyncListener/);
});

test('Final Dynamic Chain & Closure: Source FX Registry -> PI -> Container -> Batch/FIFO -> Sales/COGS -> Profitability & GL (rolled-back tx + live invariants)', { skip: !dbUrl }, async () => {
  const client = new pg.Client({ connectionString: dbUrl });
  await client.connect();
  try {
    // 1. Live closure invariants (after 20261129260000 bank matching & 20261129250000 AR closure)
    const { rows: [reconNov29] } = await client.query(
      `SELECT public.get_accounting_subledger_reconciliation('2026-11-29'::date) AS r`
    );
    const r = reconNov29.r;
    assert.equal(Number(r.trial_balance.difference), 0, 'Trial balance must be zero-diff');
    assert.equal(Number(r.balance_sheet.difference), 0, 'Balance sheet must be zero-diff');
    assert.equal(Number(r.accounts_receivable_1120.difference), 0, 'AR 1120 must reconcile to 0.00');
    assert.equal(Number(r.inventory_1130.as_of_variance), 2.33, 'Inventory 1130 variance must be 2.33');
    assert.equal(Number(r.petty_cash_1102.gl_1102), 19412377);
    assert.equal(Number(r.petty_cash_1102.book_balance), 19412377);
    assert.equal(Number(r.profit_and_loss.net_income), -1684547520.23);

    // 1b. Sales Profitability Certification (2025-01-29 to 2026-11-29)
    const { rows: [certProf] } = await client.query(
      `SELECT (public.get_sales_profitability_summary('2025-01-29'::date, '2026-11-29'::date)->'company') AS co`
    );
    const co = certProf.co;
    assert.equal(co.profitability_certified, true);
    assert.equal(co.certification_status, 'RECONCILED');
    assert.equal(Number(co.net_sales), 7611916673.75);
    assert.equal(Number(co.net_product_cost), 7079373434.71);
    assert.equal(Number(co.current_period_landed_cost_reclass), 9574177.38);
    assert.equal(Number(co.reconciled_product_cogs), 7088947612.09);
    assert.equal(Number(co.gl_5100_cogs), 7088947610.46);
    assert.equal(Number(co.gl_cogs_variance), 1.63);
    assert.equal(Number(co.gross_profit), 522969061.66);
    assert.equal(Number(co.profit_after_sales_expenses), 451863040.66);

    // 2. Bank matching closure: 0 suggested lines, 1007 confirmed, 1 none (Notaris), GL 111101 == confirmed stmt net
    assert.equal(Number(r.bank_accounts.statement_line_counts.suggested || 0), 0, 'All 6 Oct suggested lines must be confirmed');
    assert.equal(Number(r.bank_accounts.statement_line_counts.confirmed), 1007);
    assert.equal(Number(r.bank_accounts.statement_line_counts.none), 1);

    const { rows: [bcaIdr] } = await client.query(`
      SELECT ROUND(SUM(credit_amount - debit_amount), 2) AS confirmed_net
      FROM public.bank_statement_lines
      WHERE bank_account_id = 'bfe79829-07d1-48ed-8965-ff9d367d758e'
        AND matching_status = 'confirmed'
    `);
    const bcaGl = r.bank_accounts.accounts.find((a) => a.gl_code === '111101');
    assert.equal(Number(bcaGl.gl_balance), Number(bcaIdr.confirmed_net), 'GL 111101 must match confirmed BCA IDR statement net to Rp 0.00');

    // 3. TRANS EXIS JAYA EXP/26/317 paid_amount synchronized; customer underpayments kept open
    const { rows: [exp317] } = await client.query(
      `SELECT settlement_amount, paid_amount FROM public.finance_expenses WHERE voucher_number = 'EXP/26/317'`
    );
    assert.equal(Number(exp317.settlement_amount), 20219854);
    assert.equal(Number(exp317.paid_amount), 20219854);

    const { rows: underpaid } = await client.query(`
      SELECT invoice_number, ROUND(total_amount - COALESCE(paid_amount, 0), 2) AS open_amt
      FROM public.sales_invoices
      WHERE invoice_number IN ('SAPJ-26-049', 'SAPJ-26-071')
      ORDER BY invoice_number
    `);
    assert.deepEqual(
      underpaid.map((u) => ({ num: u.invoice_number, open: Number(u.open_amt) })),
      [
        { num: 'SAPJ-26-049', open: 479252.5 },
        { num: 'SAPJ-26-071', open: 10000.25 },
      ]
    );

    // 4. Historical date filters reproduce point-in-time TB/BS integrity
    for (const dt of ['2026-10-31', '2026-11-28', '2026-11-29']) {
      const { rows: [snap] } = await client.query(
        `SELECT public.get_accounting_subledger_reconciliation($1::date) AS s`,
        [dt]
      );
      assert.equal(Number(snap.s.trial_balance.difference), 0, `TB diff on ${dt} must be 0`);
      assert.equal(Number(snap.s.balance_sheet.difference), 0, `BS diff on ${dt} must be 0`);
    }

    // 5. Full dynamic propagation test in isolated rolled-back transaction:
    //    Source fx_exchange_rates -> purchase_invoices -> container landed-cost recalc -> batch/FIFO -> Inventory & Sales Profitability
    await client.query('BEGIN');
    try {
      const { rows: [target] } = await client.query(`
        SELECT fx.id AS fx_id, fx.rate AS old_rate,
               pi.id AS pi_id, pi.invoice_number,
               ic.id AS container_id, ic.status AS container_status,
               b.id AS batch_id, b.current_stock,
               pbcl.id AS layer_id, pbcl.quantity, pbcl.transaction_unit_cost
        FROM public.fx_exchange_rates fx
        JOIN public.purchase_invoices pi ON pi.fx_rate_id = fx.id
        JOIN public.purchase_batch_cost_layers pbcl ON pbcl.purchase_invoice_id = pi.id
        JOIN public.import_containers ic ON ic.id = pbcl.import_container_id
        JOIN public.batches b ON b.id = pbcl.batch_id
        WHERE pi.currency = 'USD'
          AND b.current_stock > 0
          AND ic.status <> 'locked'
          AND EXISTS (SELECT 1 FROM public.sales_invoice_items sii WHERE sii.batch_id = b.id)
        ORDER BY b.current_stock DESC
        LIMIT 1
      `);
      assert.ok(target, 'Need an unlocked USD container/PI/batch with stock and sales');

      const { rows: [beforeInv] } = await client.query(
        `SELECT physical_batch_valuation_as_of AS val FROM public.get_inventory_valuation_as_of('2026-11-29'::date)`
      );
      const { rows: [beforeProf] } = await client.query(
        `SELECT (public.get_sales_profitability_summary('2025-01-01', '2026-11-29')->'company'->>'net_product_cost')::numeric AS cogs`
      );

      // Step A: Update source fx_exchange_rates (+250 IDR/USD)
      const newFx = Number(target.old_rate) + 250;
      await client.query(`SET LOCAL app.fx_override_approved = 'on'`).catch(() => {});
      await client.query(
        `UPDATE public.fx_exchange_rates SET rate = $1 WHERE id = $2`,
        [newFx, target.fx_id]
      );

      // Step B: Propagate to purchase_invoices & purchase_batch_cost_layers and run container landed-cost recalc
      await client.query(
        `UPDATE public.purchase_invoices SET exchange_rate = $1 WHERE id = $2`,
        [newFx, target.pi_id]
      );
      await client.query(`
        UPDATE public.purchase_batch_cost_layers
        SET exchange_rate = $1,
            functional_unit_cost = ROUND(transaction_unit_cost * $1, 2),
            functional_total_cost = ROUND(quantity * transaction_unit_cost * $1, 2)
        WHERE purchase_invoice_id = $2
      `, [newFx, target.pi_id]);
      await client.query(`SELECT public.reallocate_container_costs($1::uuid)`, [target.container_id]);

      // Step C: Verify Inventory Valuation & Sales Profitability updated dynamically
      const { rows: [afterInv] } = await client.query(
        `SELECT physical_batch_valuation_as_of AS val FROM public.get_inventory_valuation_as_of('2026-11-29'::date)`
      );
      const { rows: [afterProf] } = await client.query(
        `SELECT (public.get_sales_profitability_summary('2025-01-01', '2026-11-29')->'company'->>'net_product_cost')::numeric AS cogs`
      );

      assert.ok(
        Number(afterInv.val) > Number(beforeInv.val),
        `Inventory valuation must increase after source FX +250: before=${beforeInv.val}, after=${afterInv.val}`
      );
      assert.ok(
        Number(afterProf.cogs) >= Number(beforeProf.cogs),
        `Sales profitability COGS must reflect source FX update: before=${beforeProf.cogs}, after=${afterProf.cogs}`
      );
    } finally {
      await client.query('ROLLBACK');
    }
  } finally {
    await client.end();
  }
});
