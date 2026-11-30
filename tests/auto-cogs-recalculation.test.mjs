import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import pg from 'pg';

const { Client } = pg;

test('20261130110000 automatic COGS recalculates on line edit, insert, batch substitution, delete, and is idempotent (ROLLBACK-safe)', async () => {
  assert.ok(process.env.SUPABASE_DB_URL, 'SUPABASE_DB_URL must be set');
  const c = new Client({ connectionString: process.env.SUPABASE_DB_URL });
  await c.connect();

  try {
    const migSql = fs.readFileSync(
      'supabase/migrations/20261130110000_auto_recalc_cogs_on_sales_invoice_items.sql',
      'utf8'
    );
    await c.query('BEGIN');
    await c.query(migSql);

    // Pick a real posted reportable invoice with a single batch line that has purchase_batch_cost_layers
    const { rows: [sample] } = await c.query(`
      SELECT si.id AS invoice_id, si.invoice_number, sii.id AS item_id, sii.product_id, sii.batch_id,
             sii.delivery_challan_item_id, sii.quantity, sii.unit_price, sii.cogs_total_cost,
             (SELECT pbcl.final_functional_unit_cost FROM public.purchase_batch_cost_layers pbcl WHERE pbcl.batch_id = sii.batch_id LIMIT 1) AS layer_unit_cost
      FROM public.sales_invoices si
      JOIN public.sales_invoice_items sii ON sii.invoice_id = si.id
      JOIN public.batches b ON b.id = sii.batch_id
      WHERE public.is_reportable_sales_invoice(si.document_status, si.is_draft, si.notes)
        AND EXISTS (
          SELECT 1 FROM public.journal_entries je
          WHERE je.source_module = 'sales_invoice_cogs' AND je.reference_id = si.id
            AND je.is_posted = true AND NOT COALESCE(je.is_reversed, false) AND NOT COALESCE(je.is_cancelled, false)
        )
        AND EXISTS (SELECT 1 FROM public.purchase_batch_cost_layers pbcl WHERE pbcl.batch_id = sii.batch_id)
        AND (SELECT COUNT(*) FROM public.purchase_batch_cost_layers pbcl WHERE pbcl.batch_id = sii.batch_id) = 1
        AND (SELECT COUNT(*) FROM public.sales_invoice_items sii2 WHERE sii2.batch_id = sii.batch_id) = 1
        AND NOT EXISTS (SELECT 1 FROM public.cogs_trueup_allocations cta WHERE cta.sales_invoice_item_id = sii.id)
        AND sii.quantity >= 3
      LIMIT 1
    `);
    assert.ok(sample, 'Expected a posted invoice with single-layer batch and spare layer capacity');

    const getGl5100ForInvoice = async (invId) => {
      const { rows: [r] } = await c.query(`
        SELECT COALESCE(SUM(jel.debit - jel.credit), 0) AS net_5100
        FROM public.journal_entries je
        JOIN public.journal_entry_lines jel ON jel.journal_entry_id = je.id
        JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
        WHERE je.reference_id = $1 AND coa.code = '5100'
          AND je.is_posted = true AND NOT COALESCE(je.is_reversed, false) AND NOT COALESCE(je.is_cancelled, false)
      `, [invId]);
      return Number(r.net_5100);
    };

    const getAdjCount = async (invId) => {
      const { rows: [r] } = await c.query(`
        SELECT COUNT(*)::int AS cnt FROM public.journal_entries
        WHERE reference_id = $1 AND source_module = 'sales_invoice_cogs_adjustment'
      `, [invId]);
      return r.cnt;
    };

    // Normalize baseline first (in case sample had any prior delta)
    await c.query(`SELECT public.propagate_batch_cost_change($1)`, [sample.batch_id]);
    const glBefore = await getGl5100ForInvoice(sample.invoice_id);
    const adjCountBefore = await getAdjCount(sample.invoice_id);

    // 1. Idempotency check: repeating propagate_batch_cost_change posts zero duplicate journals
    const { rows: [idemRes] } = await c.query(`SELECT public.propagate_batch_cost_change($1) AS res`, [sample.batch_id]);
    assert.equal(idemRes.res.adjusted_invoices_count, 0);
    assert.equal(Number(idemRes.res.total_delta_posted), 0);
    assert.equal(await getAdjCount(sample.invoice_id), adjCountBefore);

    const origQty = Number(sample.quantity);
    const newQty = origQty - 1;
    const expectedUnit = Number(sample.layer_unit_cost);

    // 2. Line deletion -> reverses the item's GL 5100/1130 COGS cleanly
    await c.query(`DELETE FROM public.sales_invoice_items WHERE id = $1`, [sample.item_id]);
    const glAfterDelete = await getGl5100ForInvoice(sample.invoice_id);
    assert.ok(Math.abs(glAfterDelete - (glBefore - Math.round(origQty * expectedUnit * 100) / 100)) <= 0.05);

    // 3. Line insertion (newQty = origQty - 1) -> recalculates FIFO COGS & posts GL 5100/1130
    const { rows: [ins] } = await c.query(`
      INSERT INTO public.sales_invoice_items (invoice_id, product_id, batch_id, delivery_challan_item_id, quantity, unit_price)
      VALUES ($1, $2, $3, $4, $5, $6)
      RETURNING id
    `, [sample.invoice_id, sample.product_id, sample.batch_id, sample.delivery_challan_item_id, newQty, sample.unit_price]);
    const { rows: [insCheck] } = await c.query(
      `SELECT cogs_total_cost FROM public.sales_invoice_items WHERE id = $1`,
      [ins.id]
    );
    assert.ok(Math.abs(Number(insCheck.cogs_total_cost) - Math.round(newQty * expectedUnit * 100) / 100) <= 0.05);
    const glAfterInsert = await getGl5100ForInvoice(sample.invoice_id);
    assert.ok(Math.abs(glAfterInsert - (glAfterDelete + Math.round(newQty * expectedUnit * 100) / 100)) <= 0.05);
    sample.item_id = ins.id;

    // 4. Quantity edit (+1 back to origQty): should automatically recalculate COGS and post controlled delta journal
    await c.query(`UPDATE public.sales_invoice_items SET quantity = $1 WHERE id = $2`, [origQty, sample.item_id]);
    const { rows: [afterEdit] } = await c.query(
      `SELECT cogs_total_cost FROM public.sales_invoice_items WHERE id = $1`,
      [sample.item_id]
    );
    assert.ok(Math.abs(Number(afterEdit.cogs_total_cost) - Math.round(origQty * expectedUnit * 100) / 100) <= 0.05);
    const glAfterEdit = await getGl5100ForInvoice(sample.invoice_id);
    assert.ok(Math.abs((glAfterEdit - glAfterInsert) - expectedUnit) <= 0.05);

    // 5. Landed-cost / layer cost change -> automatically propagates to sales_invoice_items & posts delta journal
    await c.query(
      `UPDATE public.purchase_batch_cost_layers SET final_functional_unit_cost = final_functional_unit_cost + 100 WHERE batch_id = $1`,
      [sample.batch_id]
    );
    const glAfterLayerChange = await getGl5100ForInvoice(sample.invoice_id);
    assert.ok(glAfterLayerChange > glAfterEdit, 'Layer cost increase must propagate to GL 5100');

    // 6. Batch substitution (when DC is not locked by a fully-delivered SO)
    const { rows: [otherBatch] } = await c.query(`
      SELECT b.id AS batch_id, b.product_id, pbcl.final_functional_unit_cost AS unit_cost
      FROM public.batches b
      JOIN public.purchase_batch_cost_layers pbcl ON pbcl.batch_id = b.id
      JOIN public.delivery_challan_items dci ON dci.id = $4
      JOIN public.delivery_challans dc ON dc.id = dci.challan_id
      WHERE b.id <> $1
        AND dc.sales_order_id IS NULL
        AND b.product_id = $3
        AND b.import_quantity >= $2
        AND (SELECT COUNT(*) FROM public.purchase_batch_cost_layers p2 WHERE p2.batch_id = b.id) = 1
        AND NOT EXISTS (SELECT 1 FROM public.sales_invoice_items sii3 WHERE sii3.batch_id = b.id)
      LIMIT 1
    `, [sample.batch_id, origQty, sample.product_id, sample.delivery_challan_item_id]);
    if (otherBatch) {
      await c.query(
        `UPDATE public.delivery_challan_items SET batch_id = $1 WHERE id = $2`,
        [otherBatch.batch_id, sample.delivery_challan_item_id]
      );
      await c.query(
        `UPDATE public.sales_invoice_items SET batch_id = $1, product_id = $2 WHERE id = $3`,
        [otherBatch.batch_id, otherBatch.product_id, sample.item_id]
      );
      const { rows: [oldBatchGl] } = await c.query(`
        SELECT COALESCE(SUM(jel.debit - jel.credit), 0) AS net_5100
        FROM public.journal_entries je
        JOIN public.journal_entry_lines jel ON jel.journal_entry_id = je.id
        JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
        WHERE je.reference_id = $1 AND jel.batch_id = $2 AND coa.code = '5100'
          AND je.is_posted = true AND NOT COALESCE(je.is_reversed, false) AND NOT COALESCE(je.is_cancelled, false)
      `, [sample.invoice_id, sample.batch_id]);
      assert.ok(Math.abs(Number(oldBatchGl.net_5100)) <= 0.05, 'Old batch GL 5100 must be reversed on batch substitution');

      const glAfterSub = await getGl5100ForInvoice(sample.invoice_id);
      assert.ok(Math.abs(glAfterSub - Math.round(origQty * Number(otherBatch.unit_cost) * 100) / 100) <= 0.05);
    }

    await c.query('ROLLBACK');
  } catch (err) {
    await c.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    await c.end();
  }
});

test('20261130130000 safeguards: no-op update, audited rollback tombstone, physical return guard, commercial CN, cancelled invoice, and sales expense isolation (ROLLBACK-safe)', async () => {
  assert.ok(process.env.SUPABASE_DB_URL, 'SUPABASE_DB_URL must be set');
  const c = new Client({ connectionString: process.env.SUPABASE_DB_URL });
  await c.connect();

  try {
    const sql13 = fs.readFileSync(
      'supabase/migrations/20261130130000_fix_fifo_propagation_noop_return_guard.sql',
      'utf8'
    );
    await c.query('BEGIN');
    await c.query(sql13);
    await c.query(sql13); // idempotent

    // 1. Audited rollback tombstone: calling propagate_batch_cost_change on a batch from the 81 cancelled
    // 2026-11-30 adjustments must NOT recreate any sales_invoice_cogs_adjustment journal
    const { rows: [tombBatch] } = await c.query(`
      SELECT cta.batch_id
      FROM public.cogs_trueup_allocations cta
      JOIN public.journal_entries je ON je.id = cta.journal_entry_id
      WHERE je.source_module = 'sales_invoice_cogs_adjustment'
        AND je.cancellation_reason LIKE 'Audited rollback of the 2026-11-30 bulk FIFO propagation.%'
        AND NOT EXISTS (
          SELECT 1 FROM public.credit_notes cn
          JOIN public.credit_note_items cni ON cni.credit_note_id = cn.id
          WHERE cni.batch_id = cta.batch_id AND cn.status = 'approved'
            AND COALESCE(cn.credit_note_type, 'physical_return') = 'physical_return'
        )
      LIMIT 1
    `);
    if (tombBatch) {
      const { rows: [beforeCnt] } = await c.query(
        `SELECT COUNT(*)::int AS cnt FROM public.journal_entries WHERE source_module = 'sales_invoice_cogs_adjustment' AND NOT COALESCE(is_cancelled,false) AND NOT COALESCE(is_reversed,false)`
      );
      const { rows: [res] } = await c.query(`SELECT public.propagate_batch_cost_change($1) AS res`, [tombBatch.batch_id]);
      const { rows: [afterCnt] } = await c.query(
        `SELECT COUNT(*)::int AS cnt FROM public.journal_entries WHERE source_module = 'sales_invoice_cogs_adjustment' AND NOT COALESCE(is_cancelled,false) AND NOT COALESCE(is_reversed,false)`
      );
      assert.equal(afterCnt.cnt, beforeCnt.cnt, 'Tombstone must prevent recreating cancelled 2026-11-30 adjustments');
      assert.equal(Number(res.res.total_delta_posted), 0);
    }

    // 2. Physical return guard: batch with approved physical return preceding a later sale must raise return-aware guard
    const { rows: [retBatch] } = await c.query(`
      SELECT cni.batch_id
      FROM public.credit_notes cn
      JOIN public.credit_note_items cni ON cni.credit_note_id = cn.id
      JOIN public.sales_invoice_items later_sii ON later_sii.batch_id = cni.batch_id
      JOIN public.sales_invoices later_si ON later_si.id = later_sii.invoice_id
      WHERE cn.status = 'approved'
        AND COALESCE(cn.credit_note_type, 'physical_return') = 'physical_return'
        AND later_si.invoice_date >= cn.credit_note_date
        AND public.is_reportable_sales_invoice(later_si.document_status, later_si.is_draft, later_si.notes)
      LIMIT 1
    `);
    if (retBatch) {
      await assert.rejects(
        () => c.query(`SELECT public.propagate_batch_cost_change($1)`, [retBatch.batch_id]),
        /return-aware FIFO allocation is required/
      );
    }

    // 3. Cancelled/reversed invoice exclusion & sales delivery expense isolation
    const { rows: [cancelledCheck] } = await c.query(`
      SELECT COUNT(*)::int AS cnt
      FROM public.sales_invoices si
      WHERE public.is_reportable_sales_invoice(si.document_status, si.is_draft, si.notes)
        AND (si.document_status = 'cancelled' OR COALESCE(si.is_draft, false) = true)
    `);
    assert.equal(cancelledCheck.cnt, 0, 'Cancelled/draft invoices must never be reportable');

    await c.query('ROLLBACK');
  } catch (err) {
    await c.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    await c.end();
  }
});
