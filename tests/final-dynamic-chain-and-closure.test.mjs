import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';

const dbUrl = process.env.SUPABASE_DB_URL;

test('Final Dynamic Chain & Closure: FX -> PI -> Container -> Batch/FIFO -> Sales -> Inventory/COGS/P&L (rolled-back tx + live invariants)', { skip: !dbUrl }, async () => {
  const client = new pg.Client({ connectionString: dbUrl });
  await client.connect();
  try {
    // 1. Live closure invariants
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

    // 2. TRANS EXIS JAYA EXP/26/317 paid_amount synchronized; customer underpayments kept open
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

    // 3. Historical date filters reproduce point-in-time TB/BS integrity
    for (const dt of ['2026-10-31', '2026-11-28', '2026-11-29']) {
      const { rows: [snap] } = await client.query(
        `SELECT public.get_accounting_subledger_reconciliation($1::date) AS s`,
        [dt]
      );
      assert.equal(Number(snap.s.trial_balance.difference), 0, `TB diff on ${dt} must be 0`);
      assert.equal(Number(snap.s.balance_sheet.difference), 0, `BS diff on ${dt} must be 0`);
    }

    // 4. Isolated rolled-back propagation test: source FX change -> PBCL -> Inventory Valuation & Batch Cost
    await client.query('BEGIN');
    try {
      const { rows: [sample] } = await client.query(`
        SELECT pbcl.id AS layer_id, pbcl.batch_id, pbcl.quantity, pbcl.transaction_unit_cost,
               pbcl.exchange_rate, pbcl.landed_cost_amount, b.current_stock
        FROM public.purchase_batch_cost_layers pbcl
        JOIN public.batches b ON b.id = pbcl.batch_id
        WHERE b.current_stock > 0 AND pbcl.quantity > 0 AND pbcl.currency = 'USD'
        ORDER BY b.current_stock DESC
        LIMIT 1
      `);
      assert.ok(sample, 'Need at least one active USD batch layer with stock');

      const { rows: [beforeInv] } = await client.query(
        `SELECT physical_batch_valuation_as_of AS val FROM public.get_inventory_valuation_as_of('2026-11-29'::date)`
      );

      const newFx = Number(sample.exchange_rate) + 100;
      const expectedLayerDelta = Number(
        (Number(sample.quantity) * Number(sample.transaction_unit_cost) * 100).toFixed(2)
      );
      const expectedStockDelta = Number(
        (expectedLayerDelta * (Number(sample.current_stock) / Number(sample.quantity))).toFixed(2)
      );

      await client.query(`
        UPDATE public.purchase_batch_cost_layers
        SET exchange_rate = $1,
            functional_unit_cost = ROUND(transaction_unit_cost * $1, 2),
            functional_total_cost = ROUND(quantity * transaction_unit_cost * $1, 2),
            final_functional_unit_cost = ROUND((quantity * transaction_unit_cost * $1 + COALESCE(landed_cost_amount, 0)) / NULLIF(quantity, 0), 8)
        WHERE id = $2
      `, [newFx, sample.layer_id]);

      await client.query(`
        UPDATE public.batches b
        SET cost_per_unit = ROUND(pbcl.final_functional_unit_cost, 2)
        FROM public.purchase_batch_cost_layers pbcl
        WHERE pbcl.id = $1 AND b.id = pbcl.batch_id
      `, [sample.layer_id]);

      const { rows: [afterInv] } = await client.query(
        `SELECT physical_batch_valuation_as_of AS val FROM public.get_inventory_valuation_as_of('2026-11-29'::date)`
      );

      const actualDelta = Number((Number(afterInv.val) - Number(beforeInv.val)).toFixed(2));
      assert.ok(
        Math.abs(actualDelta - expectedStockDelta) <= 1.0,
        `Inventory valuation must propagate FX delta dynamically: expected ~${expectedStockDelta}, got ${actualDelta}`
      );
    } finally {
      await client.query('ROLLBACK');
    }
  } finally {
    await client.end();
  }
});
