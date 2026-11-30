-- Migration: Reconcile Historical Invoice Layer COGS & Reclassify Cefixime PC-202606-013
--
-- 1. Reconcile all historical sales_invoice_items whose stored cogs_total_cost differed from
--    their FIFO purchase_batch_cost_layers (total delta Rp 2,750,821.68 already posted to
--    GL 5100 via JE2611-0522 and JE2611-0524), updating cogs_unit_cost, cogs_total_cost,
--    and cogs_layer_allocations without posting duplicate GL 5100/1130 journals.
-- 2. Reclassify PC-202606-013 (Rp 100,000, Cefixime XMEP260054 / E0000041/2627) from
--    delivery_sales to loading_import with include_in_landed_cost = true, posting a balanced
--    reclassification JE (DR 1130 / CR 6510) in an open period and allowing the trigger chain
--    to recalculate XMEP260054 and propagate +Rp 100,000 to SAPJ-26-023, SAPJ-26-029, SAPJ-26-048.

DO $$
DECLARE
  v_batch record;
  v_inv record;
  v_item record;
  v_layer record;
  v_rem numeric;
  v_take numeric;
  v_item_cogs numeric;
  v_item_alloc jsonb;
  v_delta numeric;
  v_je_0522_id uuid;
  v_je_0522_line_id uuid;
  v_je_0524_id uuid;
  v_je_0524_line_id uuid;
  v_target_je_id uuid;
  v_target_je_line_id uuid;
  v_pc_id uuid;
  v_pc_cat text;
  v_pc_inc boolean;
  v_inv_acc_id uuid;
  v_del_acc_id uuid;
  v_open_period_id uuid;
  v_reclass_je_id uuid;
  v_je_number text;
BEGIN
  SELECT je.id, jel.id
    INTO v_je_0522_id, v_je_0522_line_id
    FROM public.journal_entries je
    JOIN public.journal_entry_lines jel ON jel.journal_entry_id = je.id
    JOIN public.chart_of_accounts coa ON coa.id = jel.account_id AND coa.code = '5100'
   WHERE je.entry_number = 'JE2611-0522'
     AND je.is_posted = true
     AND NOT COALESCE(je.is_reversed, false)
     AND NOT COALESCE(je.is_cancelled, false)
   LIMIT 1;

  SELECT je.id, jel.id
    INTO v_je_0524_id, v_je_0524_line_id
    FROM public.journal_entries je
    JOIN public.journal_entry_lines jel ON jel.journal_entry_id = je.id
    JOIN public.chart_of_accounts coa ON coa.id = jel.account_id AND coa.code = '5100'
   WHERE je.entry_number = 'JE2611-0524'
     AND je.is_posted = true
     AND NOT COALESCE(je.is_reversed, false)
     AND NOT COALESCE(je.is_cancelled, false)
   LIMIT 1;

  DROP TABLE IF EXISTS tmp_before_auth;
  CREATE TEMP TABLE tmp_before_auth ON COMMIT DROP AS
    SELECT line_id, COALESCE(authoritative_cogs, 0) AS auth_cogs
    FROM public.get_authoritative_sales_line_cogs(DATE '2025-01-01', DATE '2026-12-31');

  -- Step 1: Sync all historical invoice lines whose stored COGS differs from current FIFO layers
  -- (excluding PC-202606-013 which is reclassified in Step 2).
  FOR v_batch IN
    WITH batch_cost AS (
      SELECT pbcl.batch_id,
             ROUND(SUM(pbcl.quantity * COALESCE(pbcl.final_functional_unit_cost, pbcl.functional_unit_cost)) / NULLIF(SUM(pbcl.quantity), 0), 8) AS layer_unit_cost
      FROM public.purchase_batch_cost_layers pbcl
      GROUP BY pbcl.batch_id
    )
    SELECT DISTINCT b.id, b.batch_number, ic.container_ref, bc.layer_unit_cost
      FROM public.sales_invoice_items sii
      JOIN public.sales_invoices si ON si.id = sii.invoice_id
      JOIN public.batches b ON b.id = sii.batch_id
      JOIN batch_cost bc ON bc.batch_id = b.id
      LEFT JOIN public.import_containers ic ON ic.id = b.import_container_id
     WHERE NOT COALESCE(si.is_draft, false)
       AND public.is_reportable_sales_invoice(si.document_status, si.is_draft, si.notes)
       AND ABS(ROUND(sii.quantity * bc.layer_unit_cost, 2) - COALESCE(sii.cogs_total_cost, 0)) > 0.05
       AND NOT EXISTS (
         SELECT 1
         FROM public.credit_notes cn
         JOIN public.credit_note_items cni ON cni.credit_note_id = cn.id
         WHERE cni.batch_id = b.id
           AND cn.status = 'approved'
           AND COALESCE(cn.credit_note_type, 'physical_return') = 'physical_return'
       )
     ORDER BY b.batch_number
  LOOP
    DROP TABLE IF EXISTS tmp_reconcile_layers;
    CREATE TEMP TABLE tmp_reconcile_layers ON COMMIT DROP AS
      SELECT pbcl.id AS layer_id,
             pbcl.quantity AS remaining_qty,
             COALESCE(pbcl.final_functional_unit_cost, pbcl.functional_unit_cost) AS unit_cost,
             pi.invoice_number AS pi_number,
             COALESCE(pira.received_at, pi.invoice_date::timestamp, pbcl.created_at) AS receipt_date
        FROM public.purchase_batch_cost_layers pbcl
        LEFT JOIN public.purchase_invoices pi ON pi.id = pbcl.purchase_invoice_id
        LEFT JOIN public.purchase_invoice_receiving_allocations pira ON pira.id = pbcl.receiving_allocation_id
       WHERE pbcl.batch_id = v_batch.id
       ORDER BY receipt_date ASC, pbcl.id ASC;

    FOR v_inv IN
      SELECT si.id, si.invoice_number, si.invoice_date
        FROM public.sales_invoices si
       WHERE NOT COALESCE(si.is_draft, false)
         AND public.is_reportable_sales_invoice(si.document_status, si.is_draft, si.notes)
         AND EXISTS (
           SELECT 1 FROM public.sales_invoice_items sii
            WHERE sii.invoice_id = si.id AND sii.batch_id = v_batch.id
         )
       ORDER BY si.invoice_date ASC, si.id ASC
    LOOP
      FOR v_item IN
        SELECT sii.id, sii.product_id, sii.quantity, COALESCE(sii.cogs_total_cost, 0) AS old_cogs
          FROM public.sales_invoice_items sii
         WHERE sii.invoice_id = v_inv.id
           AND sii.batch_id = v_batch.id
         ORDER BY sii.id
      LOOP
        v_rem := COALESCE(v_item.quantity, 0);
        v_item_cogs := 0;
        v_item_alloc := '[]'::jsonb;

        FOR v_layer IN
          SELECT * FROM tmp_reconcile_layers
           WHERE remaining_qty > 0.00001
           ORDER BY receipt_date ASC, layer_id ASC
        LOOP
          EXIT WHEN v_rem <= 0.00001;
          v_take := LEAST(v_layer.remaining_qty, v_rem);
          v_item_cogs := v_item_cogs + (v_take * v_layer.unit_cost);
          UPDATE tmp_reconcile_layers
             SET remaining_qty = remaining_qty - v_take
           WHERE layer_id = v_layer.layer_id;

          v_item_alloc := v_item_alloc || jsonb_build_object(
            'layer_id', v_layer.layer_id,
            'pi_number', v_layer.pi_number,
            'receipt_date', v_layer.receipt_date,
            'consumed_qty', v_take,
            'unit_cost', v_layer.unit_cost,
            'cost', ROUND(v_take * v_layer.unit_cost, 2)
          );
          v_rem := v_rem - v_take;
        END LOOP;

        IF v_rem > 0.00001 THEN
          v_item_cogs := v_item_cogs + (v_rem * v_batch.layer_unit_cost);
          v_item_alloc := v_item_alloc || jsonb_build_object(
            'layer_id', NULL,
            'pi_number', NULL,
            'receipt_date', NULL,
            'consumed_qty', v_rem,
            'unit_cost', v_batch.layer_unit_cost,
            'cost', ROUND(v_rem * v_batch.layer_unit_cost, 2)
          );
          v_rem := 0;
        END IF;

        v_item_cogs := ROUND(v_item_cogs, 2);
        v_delta := ROUND(v_item_cogs - v_item.old_cogs, 2);

        IF ABS(v_delta) >= 0.01 THEN
          UPDATE public.sales_invoice_items
             SET cogs_unit_cost = CASE WHEN v_item.quantity > 0 THEN ROUND(v_item_cogs / v_item.quantity, 4) ELSE 0 END,
                 cogs_total_cost = v_item_cogs,
                 cogs_layer_allocations = v_item_alloc
           WHERE id = v_item.id;

          IF v_batch.container_ref IN (
            '3rd FCL corn starch',
            'E0000041/2627 -LCL - CEFIXIME',
            'E0000120/2627 - Jul26 Everest Corn Starch',
            'E0000117/2627 - Air - Pregabalin',
            'E0000167/2627 - LCL CEFIXIME'
          ) OR v_batch.batch_number IN ('B108/2026', 'B109/2026') THEN
            v_target_je_id := v_je_0522_id;
            v_target_je_line_id := v_je_0522_line_id;
          ELSE
            v_target_je_id := v_je_0524_id;
            v_target_je_line_id := v_je_0524_line_id;
          END IF;

          IF v_target_je_id IS NOT NULL THEN
            INSERT INTO public.historical_layer_cogs_reconciliations (
              sales_invoice_item_id, sales_invoice_id, batch_id, journal_entry_id,
              old_cogs, new_cogs, delta
            )
            SELECT v_item.id,
                   v_inv.id,
                   v_batch.id,
                   v_target_je_id,
                   v_item.old_cogs,
                   v_item_cogs,
                   ROUND(COALESCE(ar.authoritative_cogs, 0) - COALESCE(ba.auth_cogs, 0), 2)
              FROM public.get_authoritative_sales_line_cogs(v_inv.invoice_date, v_inv.invoice_date) ar
              LEFT JOIN tmp_before_auth ba ON ba.line_id = ar.line_id
             WHERE ar.line_id = v_item.id
               AND ABS(COALESCE(ar.authoritative_cogs, 0) - COALESCE(ba.auth_cogs, 0)) >= 0.01
            ON CONFLICT (sales_invoice_item_id) DO NOTHING;
          END IF;
        END IF;
      END LOOP;
    END LOOP;
  END LOOP;

  -- Step 2: Reclassify PC-202606-013 (Rp 100,000 Cefixime unloading) to loading_import + include_in_landed_cost = true
  SELECT id, expense_category, COALESCE(include_in_landed_cost, false)
    INTO v_pc_id, v_pc_cat, v_pc_inc
    FROM public.petty_cash_transactions
   WHERE transaction_number = 'PC-202606-013'
   FOR UPDATE;

  IF v_pc_id IS NOT NULL AND (v_pc_cat IS DISTINCT FROM 'loading_import' OR v_pc_inc IS DISTINCT FROM true) THEN
    -- Post balanced reclassification JE (DR 1130 Inventory / CR 6510 Delivery Expenses) in an open period
    -- so that trigger-driven propagate_batch_cost_change (DR 5100 / CR 1130) nets 1130 to zero.
    IF NOT EXISTS (
      SELECT 1 FROM public.journal_entries
       WHERE source_module = 'petty_cash_landed_cost_reclass'
         AND reference_number = 'PC-202606-013-RECLASS'
         AND NOT COALESCE(is_reversed, false)
         AND NOT COALESCE(is_cancelled, false)
    ) THEN
      SELECT id INTO v_inv_acc_id FROM public.chart_of_accounts WHERE code = '1130' LIMIT 1;
      SELECT id INTO v_del_acc_id FROM public.chart_of_accounts WHERE code = '6510' LIMIT 1;
      SELECT id INTO v_open_period_id
        FROM public.accounting_periods
       WHERE status = 'open'
         AND start_date <= DATE '2026-11-30'
         AND end_date >= DATE '2026-11-30'
       ORDER BY start_date DESC LIMIT 1;

      IF v_open_period_id IS NULL THEN
        SELECT id INTO v_open_period_id
          FROM public.accounting_periods
         WHERE status = 'open'
         ORDER BY end_date DESC LIMIT 1;
      END IF;

      v_je_number := public.next_journal_entry_number();
      INSERT INTO public.journal_entries (
        entry_number, entry_date, period_id, source_module, reference_id, reference_number,
        description, total_debit, total_credit, is_posted
      ) VALUES (
        v_je_number, DATE '2026-11-30', v_open_period_id, 'petty_cash_landed_cost_reclass',
        v_pc_id, 'PC-202606-013-RECLASS',
        'Reclassify PC-202606-013 (Cefixime 500kg coolie/unloading) from 6510 Delivery Expenses to 1130 Inventory landed cost',
        100000.00, 100000.00, true
      ) RETURNING id INTO v_reclass_je_id;

      INSERT INTO public.journal_entry_lines (journal_entry_id, line_number, account_id, description, debit, credit)
      VALUES
        (v_reclass_je_id, 1, v_inv_acc_id, 'Reclassify PC-202606-013 to Inventory landed cost (E0000041/2627)', 100000.00, 0),
        (v_reclass_je_id, 2, v_del_acc_id, 'Reverse Delivery Expense 6510 for PC-202606-013', 0, 100000.00);
    END IF;

    UPDATE public.petty_cash_transactions
       SET expense_category = 'loading_import',
           include_in_landed_cost = true,
           updated_at = now()
     WHERE id = v_pc_id;
  END IF;
END $$;
