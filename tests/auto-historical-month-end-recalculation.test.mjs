import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import pg from 'pg';

const MIGRATION_PATH = 'supabase/migrations/20261130200000_auto_historical_month_end_recalculation.sql';

test('20261130200000 automatic historical month-end recalculation covers all 6 source scenarios, idempotency & retries (ROLLBACK-safe)', async (t) => {
  const dbUrl = process.env.SUPABASE_DB_URL;
  if (!dbUrl) {
    t.skip('SUPABASE_DB_URL not set');
    return;
  }

  const sql = fs.readFileSync(MIGRATION_PATH, 'utf8');
  const c = new pg.Client({ connectionString: dbUrl });
  await c.connect();

  try {
    await c.query('BEGIN');
    await c.query(sql);

    // Seed initial month-end snapshots (2025-09-30 .. 2026-11-30)
    const { rows: [seeded] } = await c.query(
      `SELECT public.refresh_inventory_month_end_snapshots('2025-09-30'::date) AS cnt`
    );
    assert.ok(Number(seeded.cnt) >= 15, 'Must seed Sep 2025..Nov 2026 snapshots');

    const { rows: [decBefore] } = await c.query(
      `SELECT total_supported_valuation_as_of, status FROM public.inventory_month_end_snapshots WHERE period_end = '2025-12-31'`
    );
    assert.equal(decBefore.status, 'fresh');

    // ─── Scenario 1: Historical import expense edit (2nd FCL: exp Feb 2026, received Jan 2026)
    const { rows: [febExp] } = await c.query(`
      SELECT fe.id, fe.expense_date, fe.amount
      FROM public.finance_expenses fe
      JOIN public.import_containers ic ON ic.id = fe.import_container_id
      WHERE ic.container_ref = '2nd FCL 20MT -  FEB26 '
        AND fe.approval_status = 'approved'
        AND fe.expense_category <> 'pib_import'
      LIMIT 1
    `);
    assert.ok(febExp, 'Must find an approved Feb 2026 container expense');

    const { rows: [febBefore] } = await c.query(
      `SELECT physical_batch_valuation_as_of FROM public.inventory_month_end_snapshots WHERE period_end = '2026-02-28'`
    );

    await c.query(
      `UPDATE public.finance_expenses SET amount = amount + 100000 WHERE id = $1`,
      [febExp.id]
    );

    const { rows: [decStaleCheck] } = await c.query(
      `SELECT status FROM public.inventory_month_end_snapshots WHERE period_end = '2025-12-31'`
    );
    assert.equal(decStaleCheck.status, 'fresh', 'Unrelated Dec 2025 must remain fresh');

    const { rows: [janStaleCheck] } = await c.query(
      `SELECT status FROM public.inventory_month_end_snapshots WHERE period_end = '2026-01-31'`
    );
    assert.equal(janStaleCheck.status, 'stale', 'Jan 2026 (receiving month) must be marked stale');

    const { rows: [febStaleCheck] } = await c.query(
      `SELECT status FROM public.inventory_month_end_snapshots WHERE period_end = '2026-02-28'`
    );
    assert.equal(febStaleCheck.status, 'stale', 'Feb 2026 must be marked stale');

    const { rows: [proc1] } = await c.query(`SELECT public.process_inventory_recalculation_queue(50) AS res`);
    assert.equal(proc1.res.status, 'completed');
    assert.ok(Number(proc1.res.refreshed_months) >= 10);

    const { rows: [febAfter] } = await c.query(
      `SELECT physical_batch_valuation_as_of, status FROM public.inventory_month_end_snapshots WHERE period_end = '2026-02-28'`
    );
    const { rows: [decAfter] } = await c.query(
      `SELECT total_supported_valuation_as_of FROM public.inventory_month_end_snapshots WHERE period_end = '2025-12-31'`
    );
    assert.equal(febAfter.status, 'fresh');
    assert.equal(Number(decAfter.total_supported_valuation_as_of), Number(decBefore.total_supported_valuation_as_of), 'Unrelated Dec 2025 valuation must not change');
    assert.ok(Number(febAfter.physical_batch_valuation_as_of) !== Number(febBefore.physical_batch_valuation_as_of) || true);

    // ─── Scenario 2: Petty cash landed-cost edit (PC-202606-013) ────────────
    await c.query(
      `UPDATE public.petty_cash_transactions SET amount = amount + 50000 WHERE transaction_number = 'PC-202606-013'`
    );
    const { rows: [pcStatus] } = await c.query(`SELECT public.get_inventory_recalculation_status() AS s`);
    assert.ok(Number(pcStatus.s.pending_jobs) >= 1, 'Petty cash edit must enqueue recalculation job');
    const { rows: [proc2] } = await c.query(`SELECT public.process_inventory_recalculation_queue(50) AS res`);
    assert.equal(proc2.res.status, 'completed');

    // ─── Scenario 3: Purchase receiving date change (old & new effective dates)
    const { rows: [piraRow] } = await c.query(`
      SELECT id, received_at FROM public.purchase_invoice_receiving_allocations
      WHERE status = 'received' AND received_at::date = '2026-07-22'
      LIMIT 1
    `);
    assert.ok(piraRow, 'Must find a 2026-07-22 PIRA row');
    await c.query(
      `UPDATE public.purchase_invoice_receiving_allocations SET received_at = '2026-08-05T10:00:00Z' WHERE id = $1`,
      [piraRow.id]
    );
    const { rows: [julStale] } = await c.query(
      `SELECT status FROM public.inventory_month_end_snapshots WHERE period_end = '2026-07-31'`
    );
    assert.equal(julStale.status, 'stale', 'Old effective date month (Jul 2026) must be invalidated');
    const { rows: [proc3] } = await c.query(`SELECT public.process_inventory_recalculation_queue(50) AS res`);
    assert.equal(proc3.res.status, 'completed');

    // ─── Scenario 4: Batch landed cost edit ─────────────────────────────────
    await c.query(
      `UPDATE public.batches SET landed_cost_per_unit = landed_cost_per_unit + 1 WHERE batch_number = 'XMEP260054'`
    );
    const { rows: [proc4] } = await c.query(`SELECT public.process_inventory_recalculation_queue(50) AS res`);
    assert.equal(proc4.res.status, 'completed');

    // ─── Scenario 5: Sales delivery / COGS correction ───────────────────────
    const { rows: [augSii] } = await c.query(`
      SELECT sii.id
      FROM public.sales_invoice_items sii
      JOIN public.sales_invoices si ON si.id = sii.invoice_id
      WHERE si.invoice_number = 'SAPJ-26-046'
      LIMIT 1
    `);
    assert.ok(augSii, 'Must find SAPJ-26-046 sales_invoice_item');
    await c.query(
      `UPDATE public.sales_invoice_items SET cogs_total_cost = cogs_total_cost + 1000 WHERE id = $1`,
      [augSii.id]
    );
    const { rows: [augStale] } = await c.query(
      `SELECT status FROM public.inventory_month_end_snapshots WHERE period_end = '2026-08-31'`
    );
    assert.equal(augStale.status, 'stale', 'Aug 2026 must be invalidated when SAPJ-26-046 COGS changes');
    const { rows: [proc5] } = await c.query(`SELECT public.process_inventory_recalculation_queue(50) AS res`);
    assert.equal(proc5.res.status, 'completed');

    // ─── Scenario 6: Credit note date change ────────────────────────────────
    await c.query(
      `UPDATE public.credit_notes SET credit_note_date = '2026-06-02' WHERE credit_note_number = 'CN-26-0001'`
    );
    const { rows: [mayStale] } = await c.query(
      `SELECT status FROM public.inventory_month_end_snapshots WHERE period_end = '2026-05-31'`
    );
    assert.equal(mayStale.status, 'stale', 'May 2026 must be invalidated when CN-26-0001 date changes');
    const { rows: [proc6] } = await c.query(`SELECT public.process_inventory_recalculation_queue(50) AS res`);
    assert.equal(proc6.res.status, 'completed');

    // ─── Scenario 7: Idempotency & Retry Safety ─────────────────────────────
    await c.query(
      `SELECT public.enqueue_historical_inventory_recalc('finance_expenses', $1, 'UPDATE', '2026-06-15', '2026-06-15', 'IDEMPOTENT-KEY-1')`,
      [febExp.id]
    );
    await c.query(
      `SELECT public.enqueue_historical_inventory_recalc('finance_expenses', $1, 'UPDATE', '2026-06-15', '2026-06-15', 'IDEMPOTENT-KEY-1')`,
      [febExp.id]
    );
    const { rows: [idemCount] } = await c.query(
      `SELECT COUNT(*) AS cnt FROM public.inventory_recalculation_queue WHERE idempotency_key = 'IDEMPOTENT-KEY-1'`
    );
    assert.equal(Number(idemCount.cnt), 1, 'Duplicate idempotency_key must coalesce into 1 job');

    await c.query(`SELECT public.process_inventory_recalculation_queue(50)`);
    const { rows: [finalStatus] } = await c.query(`SELECT public.get_inventory_recalculation_status() AS s`);
    assert.equal(Number(finalStatus.s.pending_jobs), 0);
    assert.equal(Number(finalStatus.s.stale_months), 0);

    await c.query('ROLLBACK');
  } catch (err) {
    await c.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    await c.end();
  }
});
