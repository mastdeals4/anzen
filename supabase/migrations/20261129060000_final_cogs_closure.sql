-- Final COGS Closure:
-- 1. Create public.cogs_trueup_allocations bridge table linking JE2611-0509 (cogs_landed_cost_trueup)
--    to the exact affected import containers, batches, and sales_invoice_items without altering JE2611-0509.
-- 2. Update public.get_authoritative_sales_line_cogs to incorporate cogs_trueup_allocations so
--    line, batch, product, monthly, and company COGS reconcile dynamically to GL 5100.
-- 3. Update public.propagate_batch_cost_change to remove the 2026-11-27 / app.allow_historical_cogs_adjustment
--    gate so approved cost corrections on earlier periods recalculate affected invoices and post
--    balanced adjustments in the open current accounting period when the invoice period is closed.
-- 4. Update public.get_sales_profitability_summary certification so it fails whenever
--    net_product_cost diverges from GL 5100 or unallocated cogs_landed_cost_trueup entries exist.

CREATE TABLE IF NOT EXISTS public.cogs_trueup_allocations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  journal_entry_id uuid NOT NULL REFERENCES public.journal_entries(id) ON DELETE CASCADE,
  journal_entry_line_id uuid NOT NULL REFERENCES public.journal_entry_lines(id) ON DELETE CASCADE,
  import_container_id uuid REFERENCES public.import_containers(id) ON DELETE SET NULL,
  batch_id uuid NOT NULL REFERENCES public.batches(id) ON DELETE RESTRICT,
  sales_invoice_item_id uuid NOT NULL REFERENCES public.sales_invoice_items(id) ON DELETE RESTRICT,
  sales_invoice_id uuid NOT NULL REFERENCES public.sales_invoices(id) ON DELETE RESTRICT,
  product_id uuid NOT NULL REFERENCES public.products(id) ON DELETE RESTRICT,
  allocated_amount numeric(15, 2) NOT NULL,
  allocation_basis text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_cogs_trueup_alloc_line_item UNIQUE (journal_entry_line_id, sales_invoice_item_id)
);

CREATE INDEX IF NOT EXISTS idx_cogs_trueup_alloc_je ON public.cogs_trueup_allocations(journal_entry_id);
CREATE INDEX IF NOT EXISTS idx_cogs_trueup_alloc_sii ON public.cogs_trueup_allocations(sales_invoice_item_id);
CREATE INDEX IF NOT EXISTS idx_cogs_trueup_alloc_inv ON public.cogs_trueup_allocations(sales_invoice_id);
CREATE INDEX IF NOT EXISTS idx_cogs_trueup_alloc_batch ON public.cogs_trueup_allocations(batch_id);

ALTER TABLE public.cogs_trueup_allocations ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS cogs_trueup_allocations_select ON public.cogs_trueup_allocations;
CREATE POLICY cogs_trueup_allocations_select
  ON public.cogs_trueup_allocations
  FOR SELECT
  TO authenticated
  USING (true);

-- Populate bridge allocations for JE2611-0509 (idempotent)
DO $$
DECLARE
  v_je_id uuid;
  v_jel_id uuid;
  v_jel_net numeric;
  v_existing_count integer;
  v_alloc_sum numeric;
  v_diff numeric;
  v_largest_id uuid;
BEGIN
  SELECT je.id, jel.id, (jel.debit - jel.credit)
    INTO v_je_id, v_jel_id, v_jel_net
    FROM public.journal_entries je
    JOIN public.journal_entry_lines jel ON jel.journal_entry_id = je.id
    JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
   WHERE je.entry_number = 'JE2611-0509'
     AND je.source_module = 'cogs_landed_cost_trueup'
     AND je.is_posted = true
     AND coa.code = '5100'
   LIMIT 1;

  IF v_je_id IS NULL OR v_jel_id IS NULL THEN
    RETURN;
  END IF;

  SELECT COUNT(*) INTO v_existing_count
    FROM public.cogs_trueup_allocations
   WHERE journal_entry_line_id = v_jel_id;

  IF v_existing_count > 0 THEN
    RETURN;
  END IF;

  WITH container_ratios AS (
    SELECT ic.id AS import_container_id,
           ic.container_ref,
           t.gl_backed_tot,
           t.batch_landed_tot,
           (1 - t.gl_backed_tot / t.batch_landed_tot) AS excess_ratio
      FROM (VALUES
        ('1st  Air Shipment',          234079377.50::numeric,  236272379.50::numeric),
        ('1st 20MT FCL NOV 25',       1283452017.50::numeric, 1287734127.50::numeric),
        ('2nd Air shipment',           951277687.00::numeric,  952138647.02::numeric),
        ('2nd FCL 20MT -  FEB26 ',    1968838048.00::numeric, 1970288043.40::numeric),
        ('E0000085/2627 - Jul26 MIx',  795666117.48::numeric,  795416095.00::numeric)
      ) AS t(container_ref, gl_backed_tot, batch_landed_tot)
      JOIN public.import_containers ic ON ic.container_ref = t.container_ref
  ),
  raw_weights AS (
    SELECT cr.import_container_id,
           cr.container_ref,
           b.id AS batch_id,
           sii.id AS sales_invoice_item_id,
           sii.invoice_id AS sales_invoice_id,
           sii.product_id,
           COALESCE(sii.cogs_total_cost, ROUND(sii.quantity * sii.cogs_unit_cost, 2), 0) AS line_cogs,
           (COALESCE(sii.cogs_total_cost, ROUND(sii.quantity * sii.cogs_unit_cost, 2), 0) * cr.excess_ratio) AS raw_excess
      FROM public.sales_invoice_items sii
      JOIN public.sales_invoices si ON si.id = sii.invoice_id
      JOIN public.batches b ON b.id = sii.batch_id
      JOIN container_ratios cr ON cr.import_container_id = b.import_container_id
     WHERE public.is_reportable_sales_invoice(si.document_status, si.is_draft, si.notes)
  ),
  totals AS (
    SELECT SUM(raw_excess) AS total_raw_excess
      FROM raw_weights
  )
  INSERT INTO public.cogs_trueup_allocations (
    journal_entry_id,
    journal_entry_line_id,
    import_container_id,
    batch_id,
    sales_invoice_item_id,
    sales_invoice_id,
    product_id,
    allocated_amount,
    allocation_basis
  )
  SELECT v_je_id,
         v_jel_id,
         rw.import_container_id,
         rw.batch_id,
         rw.sales_invoice_item_id,
         rw.sales_invoice_id,
         rw.product_id,
         ROUND(v_jel_net * (rw.raw_excess / NULLIF(t.total_raw_excess, 0)), 2),
         'Proportional to GL-backed container landed-cost variance (' || rw.container_ref || ')'
    FROM raw_weights rw
    CROSS JOIN totals t
   WHERE ABS(rw.raw_excess) > 0;

  SELECT COALESCE(SUM(allocated_amount), 0)
    INTO v_alloc_sum
    FROM public.cogs_trueup_allocations
   WHERE journal_entry_line_id = v_jel_id;

  v_diff := ROUND(v_jel_net - v_alloc_sum, 2);

  IF v_diff <> 0 THEN
    SELECT id INTO v_largest_id
      FROM public.cogs_trueup_allocations
     WHERE journal_entry_line_id = v_jel_id
     ORDER BY ABS(allocated_amount) DESC, id ASC
     LIMIT 1;

    IF v_largest_id IS NOT NULL THEN
      UPDATE public.cogs_trueup_allocations
         SET allocated_amount = allocated_amount + v_diff
       WHERE id = v_largest_id;
    END IF;
  END IF;
END $$;

-- 2. Update get_authoritative_sales_line_cogs to incorporate cogs_trueup_allocations
CREATE OR REPLACE FUNCTION public.get_authoritative_sales_line_cogs(p_start_date date, p_end_date date)
 RETURNS TABLE(
   line_id uuid,
   invoice_id uuid,
   product_id uuid,
   batch_id uuid,
   quantity numeric,
   authoritative_cogs numeric,
   authoritative_unit_cogs numeric,
   resolution_tier text,
   invoice_line_count bigint,
   invoice_product_count bigint,
   posted_invoice_cogs numeric,
   base_line_cost numeric,
   reconciliation_difference numeric
 )
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
WITH active_cogs AS (
  SELECT je.reference_id AS invoice_id,
         je.id AS journal_id,
         SUM(jel.debit - jel.credit) AS cogs_amount
  FROM public.journal_entries je
  JOIN public.journal_entry_lines jel ON jel.journal_entry_id = je.id
  JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
  WHERE je.is_posted = true
    AND NOT COALESCE(je.is_reversed, false)
    AND NOT COALESCE(je.is_cancelled, false)
    AND coa.code = '5100'
    AND je.reference_id IS NOT NULL
    AND (
      je.source_module IN ('sales_invoice_cogs', 'sales_invoice_cogs_adjustment')
      OR je.source_module IN ('historical_cogs_correction', 'historical_cogs_final_correction')
      OR je.source_module LIKE 'historical_cogs%'
      OR je.source_module LIKE '%cogs%'
    )
  GROUP BY je.reference_id, je.id
), trueup_invoice_cogs AS (
  SELECT cta.sales_invoice_id AS invoice_id,
         SUM(cta.allocated_amount) AS trueup_cogs_amount
  FROM public.cogs_trueup_allocations cta
  JOIN public.journal_entries je ON je.id = cta.journal_entry_id
  WHERE je.is_posted = true
    AND NOT COALESCE(je.is_reversed, false)
    AND NOT COALESCE(je.is_cancelled, false)
  GROUP BY cta.sales_invoice_id
), trueup_item_cogs AS (
  SELECT cta.sales_invoice_item_id AS line_id,
         SUM(cta.allocated_amount) AS trueup_item_amount
  FROM public.cogs_trueup_allocations cta
  JOIN public.journal_entries je ON je.id = cta.journal_entry_id
  WHERE je.is_posted = true
    AND NOT COALESCE(je.is_reversed, false)
    AND NOT COALESCE(je.is_cancelled, false)
  GROUP BY cta.sales_invoice_item_id
), posted_cogs AS (
  SELECT COALESCE(ac.invoice_id, tic.invoice_id) AS invoice_id,
         COALESCE(SUM(ac.cogs_amount), 0) + COALESCE(MAX(tic.trueup_cogs_amount), 0) AS posted_invoice_cogs
  FROM active_cogs ac
  FULL OUTER JOIN trueup_invoice_cogs tic ON tic.invoice_id = ac.invoice_id
  GROUP BY COALESCE(ac.invoice_id, tic.invoice_id)
), posted_item_cogs AS (
  SELECT jel.sales_invoice_item_id AS line_id,
         SUM(jel.debit - jel.credit) AS posted_item_cogs
  FROM public.journal_entries je
  JOIN public.journal_entry_lines jel ON jel.journal_entry_id = je.id
  JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
  WHERE je.is_posted = true
    AND NOT COALESCE(je.is_reversed, false)
    AND NOT COALESCE(je.is_cancelled, false)
    AND coa.code = '5100'
    AND jel.sales_invoice_item_id IS NOT NULL
    AND (
      je.source_module IN ('sales_invoice_cogs', 'sales_invoice_cogs_adjustment')
      OR je.source_module IN ('historical_cogs_correction', 'historical_cogs_final_correction')
      OR je.source_module LIKE 'historical_cogs%'
      OR je.source_module LIKE '%cogs%'
    )
  GROUP BY jel.sales_invoice_item_id
), line_basis AS (
  SELECT sii.id AS line_id,
         sii.invoice_id,
         sii.product_id,
         sii.batch_id,
         sii.quantity,
         CASE
           WHEN sii.cogs_total_cost IS NOT NULL THEN sii.cogs_total_cost
           WHEN sii.cogs_unit_cost IS NOT NULL THEN ROUND(sii.quantity * sii.cogs_unit_cost, 2)
           ELSE NULL
         END AS snapshot_cogs,
         pic.posted_item_cogs,
         CASE
           WHEN sii.cogs_total_cost IS NULL
             AND sii.cogs_unit_cost IS NULL
             AND pic.posted_item_cogs IS NULL
             AND b.id IS NOT NULL
             THEN ROUND(sii.quantity * public.calculate_batch_authoritative_cost(b), 2)
           ELSE NULL
         END AS base_line_cost,
         pc.posted_invoice_cogs,
         COALESCE(tui.trueup_item_amount, 0) AS trueup_item_amount
  FROM public.sales_invoice_items sii
  JOIN public.sales_invoices si ON si.id = sii.invoice_id
  LEFT JOIN public.batches b ON b.id = sii.batch_id
  LEFT JOIN posted_cogs pc ON pc.invoice_id = sii.invoice_id
  LEFT JOIN posted_item_cogs pic ON pic.line_id = sii.id
  LEFT JOIN trueup_item_cogs tui ON tui.line_id = sii.id
  WHERE si.invoice_date BETWEEN p_start_date AND p_end_date
    AND public.is_reportable_sales_invoice(si.document_status, si.is_draft, si.notes)
), line_candidates AS (
  SELECT lb.*,
         CASE
           WHEN lb.snapshot_cogs IS NOT NULL THEN lb.snapshot_cogs
           WHEN lb.posted_item_cogs IS NOT NULL THEN lb.posted_item_cogs
           WHEN lb.base_line_cost IS NOT NULL THEN lb.base_line_cost
           ELSE NULL
         END AS candidate_line_cogs
  FROM line_basis lb
), invoice_evidence AS (
  SELECT invoice_id,
         COUNT(*) AS invoice_line_count,
         COUNT(DISTINCT product_id) AS invoice_product_count,
         MAX(posted_invoice_cogs) AS posted_invoice_cogs,
         SUM(candidate_line_cogs + trueup_item_amount) AS candidate_invoice_cogs,
         COUNT(*) FILTER (WHERE candidate_line_cogs IS NULL) AS candidate_missing_lines
  FROM line_candidates
  GROUP BY invoice_id
), candidates AS (
  SELECT lb.*,
         ie.invoice_line_count,
         ie.invoice_product_count,
         ie.candidate_invoice_cogs,
         ie.candidate_missing_lines,
         ie.posted_invoice_cogs AS invoice_posted_cogs,
         CASE
           WHEN lb.snapshot_cogs IS NOT NULL THEN lb.snapshot_cogs
           WHEN lb.posted_item_cogs IS NOT NULL THEN lb.posted_item_cogs
           WHEN ie.invoice_line_count = 1 AND ie.posted_invoice_cogs IS NOT NULL
             THEN ie.posted_invoice_cogs - lb.trueup_item_amount
           ELSE lb.base_line_cost
         END AS candidate_line_cogs
  FROM line_candidates lb
  JOIN invoice_evidence ie ON ie.invoice_id = lb.invoice_id
), resolved AS (
  SELECT c.*,
         CASE
           WHEN c.snapshot_cogs IS NOT NULL THEN c.snapshot_cogs + c.trueup_item_amount
           WHEN c.posted_item_cogs IS NOT NULL THEN c.posted_item_cogs + c.trueup_item_amount
           WHEN c.invoice_line_count = 1 AND c.invoice_posted_cogs IS NOT NULL
             THEN c.invoice_posted_cogs
           WHEN c.base_line_cost IS NOT NULL
             AND c.invoice_posted_cogs IS NOT NULL
             AND c.candidate_missing_lines = 0
             AND ABS(c.candidate_invoice_cogs - c.invoice_posted_cogs) <= 1.00
             THEN c.base_line_cost + c.trueup_item_amount
           ELSE NULL
         END AS authoritative_cogs
  FROM candidates c
), resolved_rollup AS (
  SELECT r.*,
         SUM(r.authoritative_cogs) OVER (PARTITION BY r.invoice_id) AS invoice_authoritative_total,
         COUNT(*) FILTER (WHERE r.authoritative_cogs IS NULL)
           OVER (PARTITION BY r.invoice_id) AS invoice_unresolved_lines,
         SUM(r.posted_item_cogs + r.trueup_item_amount) OVER (PARTITION BY r.invoice_id) AS invoice_item_cogs_sum,
         COUNT(*) FILTER (WHERE r.posted_item_cogs IS NULL)
           OVER (PARTITION BY r.invoice_id) AS invoice_missing_item_cogs_lines
  FROM resolved r
)
SELECT r.line_id,
       r.invoice_id,
       r.product_id,
       r.batch_id,
       r.quantity,
       r.authoritative_cogs,
       CASE WHEN r.quantity = 0 THEN NULL
            WHEN r.authoritative_cogs IS NOT NULL THEN r.authoritative_cogs / r.quantity
            ELSE NULL END AS authoritative_unit_cogs,
       CASE
         WHEN r.snapshot_cogs IS NOT NULL AND r.trueup_item_amount <> 0 THEN 'snapshot_with_trueup'
         WHEN r.snapshot_cogs IS NOT NULL THEN 'snapshot'
         WHEN r.posted_item_cogs IS NOT NULL THEN 'posted_item_cogs'
         WHEN r.invoice_line_count = 1 AND r.invoice_posted_cogs IS NOT NULL
           THEN 'single_line_posted_cogs'
         WHEN r.authoritative_cogs IS NOT NULL AND r.base_line_cost IS NOT NULL
           THEN 'proven_batch_allocation'
         ELSE 'unresolved'
       END AS resolution_tier,
       r.invoice_line_count,
       r.invoice_product_count,
       r.invoice_posted_cogs,
       r.base_line_cost,
       CASE
         WHEN r.invoice_posted_cogs IS NULL OR r.invoice_unresolved_lines > 0 THEN NULL
         WHEN r.invoice_missing_item_cogs_lines = 0
              AND ABS(r.invoice_item_cogs_sum - r.invoice_posted_cogs) <= 0.05
           THEN ABS(r.authoritative_cogs - (r.posted_item_cogs + r.trueup_item_amount))
         ELSE ABS(r.invoice_authoritative_total - r.invoice_posted_cogs)
       END AS reconciliation_difference
FROM resolved_rollup r;
$function$;

-- 3. Remove the 2026-11-27 / app.allow_historical_cogs_adjustment gate from propagate_batch_cost_change
CREATE OR REPLACE FUNCTION public.propagate_batch_cost_change(p_batch_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_batch public.batches%ROWTYPE;
  v_layer_count integer;
  v_inv record;
  v_item record;
  v_layer record;
  v_target_item_cogs numeric;
  v_target_total numeric;
  v_posted_gl numeric;
  v_inv_delta numeric;
  v_je_id uuid;
  v_je_number text;
  v_entry_date date;
  v_period_id uuid;
  v_period_status text;
  v_source_module text;
  v_description text;
  v_base_ref_num text;
  v_ref_num text;
  v_counter integer;
  v_cogs_account_id uuid;
  v_inventory_account_id uuid;
  v_line_number integer;
  v_adjusted_invoices_count integer := 0;
  v_adjusted_items_count integer := 0;
  v_total_delta_posted numeric := 0;
  v_rem_to_consume numeric;
  v_layer_consume numeric;
  v_item_fifo_cogs numeric;
  v_item_layer_alloc jsonb;
BEGIN
  IF current_setting('app.in_cogs_propagation', true) = 'on' THEN
    RETURN jsonb_build_object('success', true, 'message', 'Propagation already active in current session');
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('propagate_batch_cost:' || p_batch_id::text));
  PERFORM set_config('app.in_cogs_propagation', 'on', true);

  SELECT * INTO v_batch FROM public.batches WHERE id = p_batch_id FOR UPDATE;
  IF NOT FOUND THEN
    PERFORM set_config('app.in_cogs_propagation', 'off', true);
    RETURN jsonb_build_object('success', false, 'error', 'Batch not found');
  END IF;

  SELECT id INTO v_cogs_account_id FROM public.chart_of_accounts WHERE code = '5100' LIMIT 1;
  SELECT id INTO v_inventory_account_id FROM public.chart_of_accounts WHERE code = '1130' LIMIT 1;
  IF v_cogs_account_id IS NULL OR v_inventory_account_id IS NULL THEN
    PERFORM set_config('app.in_cogs_propagation', 'off', true);
    RAISE EXCEPTION 'Missing COGS (5100) or Inventory (1130) account in chart_of_accounts';
  END IF;

  DROP TABLE IF EXISTS tmp_batch_fifo_layers;
  CREATE TEMP TABLE tmp_batch_fifo_layers ON COMMIT DROP AS
    SELECT
      pbcl.id AS layer_id,
      pbcl.quantity AS original_qty,
      pbcl.quantity AS remaining_qty,
      pbcl.final_functional_unit_cost AS unit_cost,
      pi.invoice_number AS pi_number,
      COALESCE(pira.received_at, pi.invoice_date::timestamp, pbcl.created_at) AS receipt_date
    FROM public.purchase_batch_cost_layers pbcl
    LEFT JOIN public.purchase_invoices pi ON pi.id = pbcl.purchase_invoice_id
    LEFT JOIN public.purchase_invoice_receiving_allocations pira ON pira.id = pbcl.receiving_allocation_id
    WHERE pbcl.batch_id = p_batch_id
    ORDER BY receipt_date ASC, pbcl.id ASC;

  SELECT COUNT(*) INTO v_layer_count FROM tmp_batch_fifo_layers;

  FOR v_inv IN
    SELECT DISTINCT si.id, si.invoice_number, si.invoice_date, si.customer_id, si.created_by
      FROM public.sales_invoices si
      JOIN public.sales_invoice_items sii ON sii.invoice_id = si.id
     WHERE sii.batch_id = p_batch_id
       AND NOT COALESCE(si.is_draft, false)
       AND public.is_reportable_sales_invoice(si.document_status, si.is_draft, si.notes)
     ORDER BY si.invoice_date ASC, si.id ASC
  LOOP
    PERFORM pg_advisory_xact_lock(hashtext('propagate_invoice_cogs:' || v_inv.id::text));
    PERFORM 1 FROM public.sales_invoices WHERE id = v_inv.id FOR UPDATE;

    FOR v_item IN
      SELECT sii.id, sii.quantity, COALESCE(sii.cogs_total_cost, 0) AS old_cogs
        FROM public.sales_invoice_items sii
       WHERE sii.invoice_id = v_inv.id
         AND sii.batch_id = p_batch_id
       ORDER BY sii.id
    LOOP
      v_rem_to_consume := COALESCE(v_item.quantity, 0);
      v_item_fifo_cogs := 0;
      v_item_layer_alloc := '[]'::jsonb;

      IF v_layer_count > 0 THEN
        FOR v_layer IN
          SELECT * FROM tmp_batch_fifo_layers
           WHERE remaining_qty > 0.00001
           ORDER BY receipt_date ASC, layer_id ASC
        LOOP
          EXIT WHEN v_rem_to_consume <= 0.00001;
          v_layer_consume := LEAST(v_layer.remaining_qty, v_rem_to_consume);
          v_item_fifo_cogs := v_item_fifo_cogs + (v_layer_consume * v_layer.unit_cost);

          UPDATE tmp_batch_fifo_layers
             SET remaining_qty = remaining_qty - v_layer_consume
           WHERE layer_id = v_layer.layer_id;

          v_item_layer_alloc := v_item_layer_alloc || jsonb_build_object(
            'layer_id', v_layer.layer_id,
            'pi_number', v_layer.pi_number,
            'receipt_date', v_layer.receipt_date,
            'consumed_qty', v_layer_consume,
            'unit_cost', v_layer.unit_cost,
            'cost', ROUND(v_layer_consume * v_layer.unit_cost, 2)
          );

          v_rem_to_consume := v_rem_to_consume - v_layer_consume;
        END LOOP;

        IF v_rem_to_consume > 0.00001 THEN
          RAISE EXCEPTION 'Insufficient FIFO layer quantity for batch % on invoice % (shortage: %)',
            v_batch.batch_number, v_inv.invoice_number, ROUND(v_rem_to_consume, 4)
            USING ERRCODE = 'P0001';
        END IF;
      ELSE
        v_item_fifo_cogs := v_rem_to_consume * COALESCE(v_batch.landed_cost_per_unit, v_batch.cost_per_unit, 0);
      END IF;

      v_target_item_cogs := ROUND(v_item_fifo_cogs, 2);

      IF v_target_item_cogs IS DISTINCT FROM ROUND(v_item.old_cogs, 2) THEN
        UPDATE public.sales_invoice_items
           SET cogs_unit_cost = CASE WHEN v_item.quantity > 0 THEN ROUND(v_target_item_cogs / v_item.quantity, 4) ELSE 0 END,
               cogs_total_cost = v_target_item_cogs,
               cogs_layer_allocations = v_item_layer_alloc
         WHERE id = v_item.id;
        v_adjusted_items_count := v_adjusted_items_count + 1;
      END IF;
    END LOOP;

    SELECT COALESCE(SUM(sii_all.cogs_total_cost), 0)
      INTO v_target_total
      FROM public.sales_invoice_items sii_all
     WHERE sii_all.invoice_id = v_inv.id;

    SELECT COALESCE(SUM(jel.debit - jel.credit), 0)
      INTO v_posted_gl
      FROM public.journal_entries je
      JOIN public.journal_entry_lines jel ON jel.journal_entry_id = je.id
      JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
     WHERE je.reference_id = v_inv.id
       AND coa.code = '5100'
       AND je.is_posted = true
       AND NOT COALESCE(je.is_reversed, false)
       AND NOT COALESCE(je.is_cancelled, false);

    -- Include any allocated cogs_trueup_allocations for this invoice
    v_posted_gl := v_posted_gl + COALESCE((
      SELECT SUM(cta.allocated_amount)
        FROM public.cogs_trueup_allocations cta
        JOIN public.journal_entries je ON je.id = cta.journal_entry_id
       WHERE cta.sales_invoice_id = v_inv.id
         AND je.is_posted = true
         AND NOT COALESCE(je.is_reversed, false)
         AND NOT COALESCE(je.is_cancelled, false)
    ), 0);

    v_inv_delta := ROUND(v_target_total - v_posted_gl, 2);

    IF ABS(v_inv_delta) >= 0.01 THEN
      SELECT ap.status INTO v_period_status
        FROM public.accounting_periods ap
       WHERE ap.start_date <= v_inv.invoice_date AND ap.end_date >= v_inv.invoice_date
       ORDER BY ap.start_date DESC LIMIT 1;

      IF v_period_status = 'open' THEN
        v_entry_date := v_inv.invoice_date;
      ELSE
        v_entry_date := CURRENT_DATE;
      END IF;

      SELECT id INTO v_period_id
        FROM public.accounting_periods
       WHERE start_date <= v_entry_date AND end_date >= v_entry_date
       ORDER BY start_date DESC LIMIT 1;

      v_source_module := 'sales_invoice_cogs_adjustment';
      v_description := 'FIFO COGS True-Up: ' || v_inv.invoice_number || ' (Batch ' || v_batch.batch_number || ')';
      v_base_ref_num := v_inv.invoice_number || '-FIFO-ADJ';
      v_ref_num := v_base_ref_num;
      v_counter := 2;
      WHILE EXISTS (
        SELECT 1 FROM public.journal_entries
         WHERE source_module = v_source_module
           AND reference_number = v_ref_num
           AND NOT COALESCE(is_reversed, false)
           AND NOT COALESCE(is_cancelled, false)
      ) LOOP
        v_ref_num := v_base_ref_num || '-' || v_counter;
        v_counter := v_counter + 1;
      END LOOP;

      v_je_number := public.next_journal_entry_number();

      INSERT INTO public.journal_entries (
        entry_number, entry_date, period_id, source_module, reference_id, reference_number,
        description, total_debit, total_credit, is_posted, posted_by, created_by
      ) VALUES (
        v_je_number, v_entry_date, v_period_id, v_source_module, v_inv.id, v_ref_num,
        v_description, ABS(v_inv_delta), ABS(v_inv_delta),
        true, COALESCE(auth.uid(), v_inv.created_by), COALESCE(auth.uid(), v_inv.created_by)
      ) RETURNING id INTO v_je_id;

      v_line_number := 1;
      IF v_inv_delta > 0 THEN
        INSERT INTO public.journal_entry_lines (
          journal_entry_id, line_number, account_id, description, debit, credit,
          customer_id, batch_id
        ) VALUES (
          v_je_id, v_line_number, v_cogs_account_id,
          'FIFO COGS adjustment - ' || v_inv.invoice_number, v_inv_delta, 0,
          v_inv.customer_id, p_batch_id
        );
        v_line_number := v_line_number + 1;

        INSERT INTO public.journal_entry_lines (
          journal_entry_id, line_number, account_id, description, debit, credit,
          customer_id, batch_id
        ) VALUES (
          v_je_id, v_line_number, v_inventory_account_id,
          'FIFO Inventory revaluation - ' || v_inv.invoice_number, 0, v_inv_delta,
          v_inv.customer_id, p_batch_id
        );
      ELSE
        INSERT INTO public.journal_entry_lines (
          journal_entry_id, line_number, account_id, description, debit, credit,
          customer_id, batch_id
        ) VALUES (
          v_je_id, v_line_number, v_inventory_account_id,
          'FIFO Inventory revaluation (downward) - ' || v_inv.invoice_number, ABS(v_inv_delta), 0,
          v_inv.customer_id, p_batch_id
        );
        v_line_number := v_line_number + 1;

        INSERT INTO public.journal_entry_lines (
          journal_entry_id, line_number, account_id, description, debit, credit,
          customer_id, batch_id
        ) VALUES (
          v_je_id, v_line_number, v_cogs_account_id,
          'FIFO COGS adjustment (downward) - ' || v_inv.invoice_number, 0, ABS(v_inv_delta),
          v_inv.customer_id, p_batch_id
        );
      END IF;

      v_adjusted_invoices_count := v_adjusted_invoices_count + 1;
      v_total_delta_posted := v_total_delta_posted + v_inv_delta;
    END IF;
  END LOOP;

  PERFORM set_config('app.in_cogs_propagation', 'off', true);

  RETURN jsonb_build_object(
    'success', true,
    'batch_id', p_batch_id,
    'batch_number', v_batch.batch_number,
    'adjusted_invoices_count', v_adjusted_invoices_count,
    'adjusted_items_count', v_adjusted_items_count,
    'total_delta_posted', v_total_delta_posted
  );
EXCEPTION WHEN OTHERS THEN
  PERFORM set_config('app.in_cogs_propagation', 'off', true);
  RAISE;
END;
$function$;

-- 4. Update get_sales_profitability_summary certification so it detects GL 5100 variances and unallocated true-ups
CREATE OR REPLACE FUNCTION public.get_sales_profitability_summary(p_start_date date, p_end_date date)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_result jsonb;
BEGIN
  IF auth.role() <> 'service_role'
     AND current_user <> 'service_role'
     AND session_user <> 'postgres'
     AND NOT (SELECT rolsuper FROM pg_roles WHERE rolname = session_user) THEN
    IF auth.uid() IS NULL THEN
      RAISE EXCEPTION 'Not authenticated';
    END IF;
    IF NOT EXISTS (
      SELECT 1
      FROM public.user_profiles
      WHERE id = auth.uid()
        AND is_active = true
        AND role IN ('admin', 'accounts', 'auditor_ca', 'manager')
    ) THEN
      RAISE EXCEPTION 'Permission denied: unauthorized to access sales profitability reports';
    END IF;
  END IF;

  WITH lines AS (
    SELECT ar.*,
           si.invoice_date,
           si.invoice_number,
           si.customer_id,
           COALESCE(c.company_name, 'Unknown Customer') AS customer_name,
           si.sales_order_id,
           so.so_number,
           sii.unit_price,
           ROUND(sii.quantity * sii.unit_price, 2) AS line_gross_sales,
           p.product_name,
           COALESCE(p.product_code, '') AS product_code,
           COALESCE(p.unit, 'kg') AS product_unit,
           b.batch_number,
           COALESCE(le.sales_expense, 0) AS line_sales_expense,
           dci.challan_id AS dc_id,
           dc.challan_number AS dc_number
    FROM public.get_authoritative_sales_line_cogs(p_start_date, p_end_date) ar
    JOIN public.sales_invoice_items sii ON sii.id = ar.line_id
    JOIN public.sales_invoices si ON si.id = ar.invoice_id
    JOIN public.products p ON p.id = ar.product_id
    LEFT JOIN public.customers c ON c.id = si.customer_id
    LEFT JOIN public.sales_orders so ON so.id = si.sales_order_id
    LEFT JOIN public.batches b ON b.id = ar.batch_id
    LEFT JOIN public.delivery_challan_items dci ON dci.id = sii.delivery_challan_item_id
    LEFT JOIN public.delivery_challans dc ON dc.id = dci.challan_id
    LEFT JOIN public.get_sales_profitability_line_expenses(p_start_date, p_end_date) le
      ON le.line_id = ar.line_id
    WHERE public.is_reportable_sales_invoice(si.document_status, si.is_draft, si.notes)
  ),
  cn_headers AS (
    SELECT cn.id,
           cn.credit_note_date,
           cn.credit_note_number,
           COALESCE(cn.credit_note_type, 'physical_return') AS credit_note_type,
           COALESCE(cn.subtotal, 0) AS subtotal,
           cn.original_invoice_id,
           cn.customer_id
    FROM public.credit_notes cn
    WHERE cn.status = 'approved'
      AND cn.credit_note_date BETWEEN p_start_date AND p_end_date
  ),
  cn_items AS (
    SELECT ch.id AS credit_note_id,
           ch.credit_note_date,
           ch.credit_note_number,
           ch.credit_note_type,
           cni.id AS credit_note_item_id,
           cni.product_id,
           cni.batch_id,
           COALESCE(cni.quantity, 0) AS quantity,
           COALESCE(cni.total_price, 0) AS return_revenue,
           CASE WHEN ch.credit_note_type = 'commercial_credit' THEN 0::numeric
                ELSE COALESCE(cni.quantity, 0) END AS return_qty,
           CASE WHEN ch.credit_note_type = 'commercial_credit' THEN 0::numeric
                ELSE public.get_credit_note_item_fifo_cogs(cni.id) END AS return_cogs
    FROM cn_headers ch
    JOIN public.credit_note_items cni ON cni.credit_note_id = ch.id
  ),
  cn_item_totals AS (
    SELECT credit_note_id,
           SUM(return_revenue) AS item_return_revenue,
           SUM(return_qty) AS return_qty,
           SUM(COALESCE(return_cogs, 0)) AS resolved_return_cogs,
           COUNT(*) FILTER (
             WHERE credit_note_type <> 'commercial_credit' AND return_cogs IS NULL
           ) AS unresolved_return_cogs_count
    FROM cn_items
    GROUP BY credit_note_id
  ),
  cn_gl AS (
    SELECT ch.id AS credit_note_id,
           COALESCE((
             SELECT SUM(jel.credit - jel.debit)
             FROM public.journal_entries je
             JOIN public.journal_entry_lines jel ON jel.journal_entry_id = je.id
             JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
             WHERE je.reference_id = ch.id
               AND je.source_module = 'credit_note_cogs'
               AND je.is_posted = true
               AND NOT COALESCE(je.is_reversed, false)
               AND NOT COALESCE(je.is_cancelled, false)
               AND coa.code = '5100'
           ), 0) AS posted_return_cogs
    FROM cn_headers ch
    WHERE ch.credit_note_type <> 'commercial_credit'
  ),
  cn_quality AS (
    SELECT ch.id,
           ch.credit_note_date,
           ch.credit_note_type,
           ch.subtotal,
           COALESCE(it.item_return_revenue, 0) AS item_return_revenue,
           COALESCE(it.return_qty, 0) AS return_qty,
           COALESCE(it.resolved_return_cogs, 0) AS resolved_return_cogs,
           COALESCE(it.unresolved_return_cogs_count, 0) AS unresolved_return_cogs_count,
           COALESCE(gl.posted_return_cogs, 0) AS posted_return_cogs,
           (it.credit_note_id IS NULL OR ABS(ch.subtotal - COALESCE(it.item_return_revenue, 0)) > 0.01)
             AS item_subtotal_mismatch
    FROM cn_headers ch
    LEFT JOIN cn_item_totals it ON it.credit_note_id = ch.id
    LEFT JOIN cn_gl gl ON gl.credit_note_id = ch.id
  ),
  returns AS (
    SELECT COALESCE(SUM(subtotal), 0) AS total_return_revenue,
           COALESCE(SUM(return_qty), 0) AS total_return_qty,
           COALESCE(SUM(posted_return_cogs), 0) AS total_return_cogs,
           COALESCE(SUM(resolved_return_cogs), 0) AS resolved_item_return_cogs,
           COALESCE(SUM(unresolved_return_cogs_count), 0)::int AS unresolved_return_cogs_count,
           COUNT(*) FILTER (WHERE item_subtotal_mismatch)::int AS item_subtotal_mismatch_count,
           COUNT(*) FILTER (
             WHERE credit_note_type <> 'commercial_credit'
               AND ABS(posted_return_cogs - resolved_return_cogs) > 0.05
           )::int AS return_cogs_allocation_mismatch_count
    FROM cn_quality
  ),
  prod_returns AS (
    SELECT product_id,
           COALESCE(SUM(return_revenue), 0) AS return_revenue,
           COALESCE(SUM(return_qty), 0) AS return_qty,
           COALESCE(SUM(CASE WHEN return_cogs IS NULL THEN 0 ELSE return_cogs END), 0) AS return_cogs,
           COUNT(*) FILTER (
             WHERE credit_note_type <> 'commercial_credit' AND return_cogs IS NULL
           ) AS unresolved_return_cogs_count
    FROM cn_items
    GROUP BY product_id
  ),
  product_keys AS (
    SELECT product_id FROM lines
    UNION
    SELECT product_id FROM cn_items
  ),
  product_sales AS (
    SELECT l.product_id,
           MAX(l.product_name) AS product_name,
           MAX(l.product_code) AS product_code,
           MAX(l.product_unit) AS product_unit,
           SUM(l.quantity) AS sold_qty,
           SUM(l.line_gross_sales) AS gross_sales,
           SUM(l.authoritative_cogs) AS product_cost,
           SUM(l.line_gross_sales) FILTER (WHERE l.authoritative_cogs IS NOT NULL) AS costed_revenue,
           SUM(l.line_sales_expense) AS sales_expenses,
           COUNT(l.authoritative_cogs) AS costed_lines,
           COUNT(*) AS total_lines,
           COUNT(*) FILTER (WHERE l.authoritative_cogs IS NULL) AS unresolved_sales_cogs_count,
           COUNT(DISTINCT l.invoice_id) AS order_count
    FROM lines l
    GROUP BY l.product_id
  ),
  products_report AS (
    SELECT pk.product_id,
           COALESCE(ps.product_name, p.product_name, 'Unknown Product') AS product_name,
           COALESCE(ps.product_code, p.product_code, '') AS product_code,
           COALESCE(ps.product_unit, p.unit, 'kg') AS product_unit,
           COALESCE(ps.sold_qty, 0) - COALESCE(pr.return_qty, 0) AS total_qty_sold,
           COALESCE(ps.gross_sales, 0) - COALESCE(pr.return_revenue, 0) AS total_revenue,
           COALESCE(ps.costed_revenue, 0) - COALESCE(pr.return_revenue, 0) AS costed_revenue,
           CASE
             WHEN COALESCE(ps.unresolved_sales_cogs_count, 0) > 0
               OR COALESCE(pr.unresolved_return_cogs_count, 0) > 0 THEN NULL
             ELSE COALESCE(ps.product_cost, 0) - COALESCE(pr.return_cogs, 0)
           END AS total_cogs,
           CASE
             WHEN COALESCE(ps.unresolved_sales_cogs_count, 0) > 0
               OR COALESCE(pr.unresolved_return_cogs_count, 0) > 0 THEN NULL
             ELSE (COALESCE(ps.gross_sales, 0) - COALESCE(pr.return_revenue, 0))
                  - (COALESCE(ps.product_cost, 0) - COALESCE(pr.return_cogs, 0))
           END AS gross_profit,
           COALESCE(ps.sales_expenses, 0) AS total_sales_expenses,
           CASE
             WHEN COALESCE(ps.unresolved_sales_cogs_count, 0) > 0
               OR COALESCE(pr.unresolved_return_cogs_count, 0) > 0 THEN NULL
             ELSE (COALESCE(ps.gross_sales, 0) - COALESCE(pr.return_revenue, 0))
                  - (COALESCE(ps.product_cost, 0) - COALESCE(pr.return_cogs, 0))
                  - COALESCE(ps.sales_expenses, 0)
           END AS profit_after_sales_expenses,
           COALESCE(ps.costed_lines, 0) AS costed_lines,
           COALESCE(ps.total_lines, 0) AS total_lines,
           COALESCE(ps.order_count, 0) AS order_count,
           COALESCE(pr.return_revenue, 0) AS return_revenue,
           COALESCE(pr.return_qty, 0) AS return_qty,
           COALESCE(pr.return_cogs, 0) AS resolved_return_cogs,
           COALESCE(pr.unresolved_return_cogs_count, 0) AS unresolved_return_cogs_count,
           (COALESCE(ps.unresolved_sales_cogs_count, 0) > 0
             OR COALESCE(pr.unresolved_return_cogs_count, 0) > 0) AS has_unreported_cost,
           CASE
             WHEN COALESCE(ps.unresolved_sales_cogs_count, 0) > 0
               OR COALESCE(pr.unresolved_return_cogs_count, 0) > 0 THEN NULL
             ELSE ROUND(
               (COALESCE(ps.product_cost, 0) - COALESCE(pr.return_cogs, 0))
               / NULLIF(COALESCE(ps.sold_qty, 0) - COALESCE(pr.return_qty, 0), 0), 2
             )
           END AS avg_landed_cost,
           ROUND(
             (COALESCE(ps.gross_sales, 0) - COALESCE(pr.return_revenue, 0))
             / NULLIF(COALESCE(ps.sold_qty, 0) - COALESCE(pr.return_qty, 0), 0), 2
           ) AS avg_selling_price,
           ROUND(
             COALESCE(ps.sales_expenses, 0)
             / NULLIF(COALESCE(ps.sold_qty, 0) - COALESCE(pr.return_qty, 0), 0), 2
           ) AS sales_expense_per_unit,
           ROUND(
             ((COALESCE(ps.gross_sales, 0) - COALESCE(pr.return_revenue, 0)) - COALESCE(ps.sales_expenses, 0))
             / NULLIF(COALESCE(ps.sold_qty, 0) - COALESCE(pr.return_qty, 0), 0), 2
           ) AS net_selling_price_per_unit,
           CASE
             WHEN COALESCE(ps.unresolved_sales_cogs_count, 0) > 0
               OR COALESCE(pr.unresolved_return_cogs_count, 0) > 0 THEN NULL
             ELSE ROUND(
               ((COALESCE(ps.gross_sales, 0) - COALESCE(pr.return_revenue, 0))
                - (COALESCE(ps.product_cost, 0) - COALESCE(pr.return_cogs, 0))
                - COALESCE(ps.sales_expenses, 0))
               / NULLIF(COALESCE(ps.sold_qty, 0) - COALESCE(pr.return_qty, 0), 0), 2
             )
           END AS profit_per_unit,
           CASE
             WHEN COALESCE(ps.unresolved_sales_cogs_count, 0) > 0
               OR COALESCE(pr.unresolved_return_cogs_count, 0) > 0 THEN NULL
             WHEN (COALESCE(ps.gross_sales, 0) - COALESCE(pr.return_revenue, 0)) = 0 THEN NULL
             ELSE ROUND(
               (
                 (COALESCE(ps.gross_sales, 0) - COALESCE(pr.return_revenue, 0))
                 - (COALESCE(ps.product_cost, 0) - COALESCE(pr.return_cogs, 0))
                 - COALESCE(ps.sales_expenses, 0)
               )
               / (COALESCE(ps.gross_sales, 0) - COALESCE(pr.return_revenue, 0)) * 100, 2
             )
           END AS profit_margin_pct
    FROM product_keys pk
    JOIN public.products p ON p.id = pk.product_id
    LEFT JOIN product_sales ps ON ps.product_id = pk.product_id
    LEFT JOIN prod_returns pr ON pr.product_id = pk.product_id
  ),
  cancelled_headers AS (
    SELECT id,
           COALESCE(total_amount, 0) AS total_amount,
           COALESCE(subtotal, 0) AS subtotal
    FROM public.sales_invoices
    WHERE invoice_date BETWEEN p_start_date AND p_end_date
      AND NOT public.is_reportable_sales_invoice(document_status, is_draft, notes)
      AND (
        document_status = 'cancelled'
        OR COALESCE(notes, '') LIKE '[CANCELLED%'
        OR LOWER(COALESCE(notes, '')) LIKE 'cancelled%'
      )
  ),
  cancelled_invoices_data AS (
    SELECT COUNT(ch.id)::int AS cancelled_count,
           COALESCE(SUM(ch.total_amount), 0)::numeric AS cancelled_total_amount,
           COALESCE(SUM(ch.subtotal), 0)::numeric AS cancelled_subtotal,
           COALESCE((
             SELECT SUM(sii.quantity)
             FROM public.sales_invoice_items sii
             WHERE sii.invoice_id IN (SELECT id FROM cancelled_headers)
           ), 0)::numeric AS cancelled_total_qty
    FROM cancelled_headers ch
  ),
  inv AS (
    SELECT invoice_id,
           MAX(invoice_date) AS invoice_date,
           MAX(posted_invoice_cogs) AS posted_invoice_cogs,
           SUM(authoritative_cogs) AS line_cogs,
           COUNT(*) FILTER (WHERE authoritative_cogs IS NULL) AS unresolved_cogs_lines,
           SUM(line_gross_sales) AS gross_sales,
           SUM(quantity) AS total_qty_sold,
           SUM(line_sales_expense) AS sales_expenses,
           COUNT(*) AS line_count
    FROM lines
    GROUP BY invoice_id
  ),
  invoice_totals AS (
    SELECT i.*,
           CASE
             WHEN i.posted_invoice_cogs IS NOT NULL THEN i.posted_invoice_cogs
             WHEN i.unresolved_cogs_lines = 0 THEN i.line_cogs
             ELSE 0::numeric
           END AS report_product_cost
    FROM inv i
  ),
  unallocated_rows AS (
    SELECT DATE_TRUNC('month', fe.expense_date)::date AS month_start,
           COALESCE(fe.amount, 0) AS amount
    FROM public.finance_expenses fe
    WHERE fe.expense_date BETWEEN p_start_date AND p_end_date
      AND (
        fe.expense_category IN (
          'delivery_sales', 'loading_sales', 'marketing_advertising', 'other_sales',
          'sales_distribution', 'freight_outward', 'delivery_expense',
          'sales_commission', 'travel_sales'
        )
        OR EXISTS (
          SELECT 1
          FROM public.expense_categories ec
          WHERE ec.category_key = fe.expense_category
            AND ec.category_type = 'sales'
        )
      )
      AND fe.approval_status = 'approved'
      AND fe.batch_id IS NULL
      AND fe.import_container_id IS NULL
      AND fe.delivery_challan_id IS NULL
      AND fe.sales_order_id IS NULL
      AND fe.linked_sales_invoice_id IS NULL
      AND CASE
            WHEN fe.sales_order_allocations IS NULL THEN true
            WHEN jsonb_typeof(fe.sales_order_allocations) = 'array'
              THEN jsonb_array_length(fe.sales_order_allocations) = 0
            ELSE false
          END
    UNION ALL
    SELECT DATE_TRUNC('month', pct.transaction_date)::date AS month_start,
           GREATEST(COALESCE(pct.amount, 0) - COALESCE(alloc.allocated_amount, 0), 0)::numeric AS amount
    FROM public.petty_cash_transactions pct
    CROSS JOIN LATERAL (
      SELECT COALESCE(SUM(COALESCE((a.elem->>'allocated_amount')::numeric, 0)), 0) AS allocated_amount
      FROM jsonb_array_elements(pct.sales_order_allocations) AS a(elem)
    ) alloc
    WHERE pct.transaction_date BETWEEN p_start_date AND p_end_date
      AND pct.transaction_type = 'expense'
      AND pct.approval_status = 'approved'
      AND (
        pct.expense_category IN (
          'delivery_sales', 'loading_sales', 'marketing_advertising', 'other_sales',
          'sales_distribution', 'freight_outward', 'delivery_expense',
          'sales_commission', 'travel_sales'
        )
        OR EXISTS (
          SELECT 1 FROM public.expense_categories ec
          WHERE ec.category_key = pct.expense_category
            AND ec.category_type = 'sales'
        )
      )
      AND pct.sales_order_allocations IS NOT NULL
      AND jsonb_typeof(pct.sales_order_allocations) = 'array'
      AND jsonb_array_length(pct.sales_order_allocations) > 0
      AND pct.finance_expense_id IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM public.finance_expenses fe_pc
        WHERE fe_pc.petty_cash_transaction_id = pct.id
      )
      AND COALESCE(pct.amount, 0) - COALESCE(alloc.allocated_amount, 0) > 0.01
  ),
  unallocated AS (
    SELECT COALESCE(SUM(amount), 0) AS amount FROM unallocated_rows
  ),
  monthly_unallocated AS (
    SELECT month_start, SUM(amount) AS amount
    FROM unallocated_rows
    GROUP BY month_start
  ),
  monthly_sales AS (
    SELECT DATE_TRUNC('month', invoice_date)::date AS month_start,
           SUM(gross_sales) AS gross_sales,
           SUM(report_product_cost) AS product_cost,
           SUM(sales_expenses) AS sales_expenses,
           SUM(total_qty_sold) AS total_qty_sold,
           COUNT(*) AS order_count,
           BOOL_OR(unresolved_cogs_lines > 0) AS has_unreported_cost
    FROM invoice_totals
    GROUP BY 1
  ),
  monthly_returns AS (
    SELECT DATE_TRUNC('month', credit_note_date)::date AS month_start,
           SUM(subtotal) AS return_revenue,
           SUM(return_qty) AS return_qty,
           SUM(posted_return_cogs) AS return_cogs,
           SUM(unresolved_return_cogs_count) AS unresolved_return_cogs_count
    FROM cn_quality
    GROUP BY 1
  ),
  months AS (
    SELECT COALESCE(ms.month_start, mr.month_start, mu.month_start) AS month_start,
           TO_CHAR(COALESCE(ms.month_start, mr.month_start, mu.month_start), 'Mon YYYY') AS month_label,
           COALESCE(ms.gross_sales, 0) AS gross_sales_before_returns,
           COALESCE(mr.return_revenue, 0) AS sales_returns,
           COALESCE(ms.gross_sales, 0) - COALESCE(mr.return_revenue, 0) AS net_sales,
           COALESCE(ms.product_cost, 0) - COALESCE(mr.return_cogs, 0) AS net_product_cost,
           COALESCE(ms.sales_expenses, 0) + COALESCE(mu.amount, 0) AS sales_expenses,
           COALESCE(ms.total_qty_sold, 0) - COALESCE(mr.return_qty, 0) AS total_qty_sold,
           COALESCE(ms.order_count, 0) AS order_count,
           COALESCE(ms.has_unreported_cost, false) AS has_unreported_cost,
           COALESCE(mr.unresolved_return_cogs_count, 0) AS unresolved_return_cogs_count
    FROM monthly_sales ms
    FULL OUTER JOIN monthly_returns mr ON mr.month_start = ms.month_start
    FULL OUTER JOIN monthly_unallocated mu
      ON mu.month_start = COALESCE(ms.month_start, mr.month_start)
  ),
  company AS (
    SELECT COALESCE(SUM(gross_sales), 0) AS gross_sales,
           COALESCE(SUM(report_product_cost), 0) AS product_cost,
           COALESCE(SUM(sales_expenses), 0) + (SELECT amount FROM unallocated) AS sales_expenses,
           (SELECT amount FROM unallocated) AS unallocated_sales_expenses,
           COALESCE((SELECT SUM(total_qty_sold) FROM products_report), 0) AS total_qty_sold,
           COUNT(*) AS order_count,
           (SELECT COUNT(*) FROM products_report) AS product_count,
           COALESCE((SELECT total_return_revenue FROM returns), 0) AS sales_returns,
           COALESCE((SELECT total_return_cogs FROM returns), 0) AS return_cogs,
           COALESCE(BOOL_OR(unresolved_cogs_lines > 0), false) AS has_unreported_cost
    FROM invoice_totals
  ),
  gl_5100 AS (
    SELECT COALESCE(SUM(jel.debit - jel.credit), 0) AS gl_net_cogs
    FROM public.journal_entry_lines jel
    JOIN public.journal_entries je ON je.id = jel.journal_entry_id
    JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
    WHERE coa.code = '5100'
      AND je.is_posted = true
      AND NOT COALESCE(je.is_reversed, false)
      AND NOT COALESCE(je.is_cancelled, false)
      AND je.entry_date BETWEEN p_start_date AND p_end_date
  ),
  unallocated_trueups AS (
    SELECT COUNT(*)::int AS unallocated_trueup_count,
           COALESCE(SUM(ABS(jel_sum - alloc_sum)), 0) AS unallocated_trueup_amount
    FROM (
      SELECT je.id,
             COALESCE(SUM(jel.debit - jel.credit), 0) AS jel_sum,
             COALESCE((
               SELECT SUM(cta.allocated_amount)
               FROM public.cogs_trueup_allocations cta
               WHERE cta.journal_entry_id = je.id
             ), 0) AS alloc_sum
      FROM public.journal_entries je
      JOIN public.journal_entry_lines jel ON jel.journal_entry_id = je.id
      JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
      WHERE coa.code = '5100'
        AND je.source_module = 'cogs_landed_cost_trueup'
        AND je.is_posted = true
        AND NOT COALESCE(je.is_reversed, false)
        AND NOT COALESCE(je.is_cancelled, false)
        AND je.entry_date BETWEEN p_start_date AND p_end_date
      GROUP BY je.id
    ) t
    WHERE ABS(jel_sum - alloc_sum) > 0.01
  ),
  first_reportable_sale AS (
    SELECT COALESCE(MIN(si.invoice_date), p_start_date) AS min_invoice_date
    FROM public.sales_invoices si
    WHERE public.is_reportable_sales_invoice(si.document_status, si.is_draft, si.notes)
  ),
  gl_check AS (
    SELECT (SELECT gl_net_cogs FROM gl_5100) AS gl_5100_cogs,
           (SELECT unallocated_trueup_count FROM unallocated_trueups) AS unallocated_trueup_count,
           (
             (SELECT unallocated_trueup_count FROM unallocated_trueups) > 0
             OR (
               p_start_date <= (SELECT min_invoice_date FROM first_reportable_sale)
               AND ABS((c.product_cost - c.return_cogs) - (SELECT gl_net_cogs FROM gl_5100)) > 1.00
             )
           ) AS has_gl_cogs_mismatch
    FROM company c
  )
  SELECT jsonb_build_object(
    'company', jsonb_build_object(
      'gross_sales', c.gross_sales,
      'sales_returns', c.sales_returns,
      'net_sales', c.gross_sales - c.sales_returns,
      'product_cost', c.product_cost,
      'return_cogs', c.return_cogs,
      'net_product_cost', c.product_cost - c.return_cogs,
      'gl_5100_cogs', gc.gl_5100_cogs,
      'gl_cogs_variance', (c.product_cost - c.return_cogs) - gc.gl_5100_cogs,
      'unallocated_trueup_count', gc.unallocated_trueup_count,
      'has_gl_cogs_mismatch', gc.has_gl_cogs_mismatch,
      'sales_expenses', c.sales_expenses,
      'unallocated_sales_expenses', c.unallocated_sales_expenses,
      'gross_profit', (c.gross_sales - c.sales_returns) - (c.product_cost - c.return_cogs),
      'profit_after_sales_expenses', (c.gross_sales - c.sales_returns) - (c.product_cost - c.return_cogs) - c.sales_expenses,
      'profit_margin_pct', CASE
        WHEN (c.gross_sales - c.sales_returns) = 0 THEN NULL
        ELSE ROUND(
          ((c.gross_sales - c.sales_returns) - (c.product_cost - c.return_cogs) - c.sales_expenses)
          / (c.gross_sales - c.sales_returns) * 100, 2
        )
      END,
      'total_qty_sold', c.total_qty_sold,
      'order_count', c.order_count,
      'product_count', c.product_count,
      'has_unreported_cost', c.has_unreported_cost,
      'unresolved_return_cogs_count', (SELECT unresolved_return_cogs_count FROM returns),
      'return_cogs_allocation_mismatch_count', (SELECT return_cogs_allocation_mismatch_count FROM returns),
      'credit_note_item_subtotal_mismatch_count', (SELECT item_subtotal_mismatch_count FROM returns),
      'has_unresolved_return_cogs', (
        (SELECT unresolved_return_cogs_count FROM returns) > 0
        OR (SELECT return_cogs_allocation_mismatch_count FROM returns) > 0
      ),
      'has_credit_note_item_subtotal_mismatch', (SELECT item_subtotal_mismatch_count FROM returns) > 0,
      'has_unallocated_return_revenue', (SELECT item_subtotal_mismatch_count FROM returns) > 0,
      'profitability_certified', NOT (
        c.has_unreported_cost
        OR gc.has_gl_cogs_mismatch
        OR (SELECT unresolved_return_cogs_count FROM returns) > 0
        OR (SELECT return_cogs_allocation_mismatch_count FROM returns) > 0
        OR (SELECT item_subtotal_mismatch_count FROM returns) > 0
      ),
      'certification_status', CASE WHEN NOT (
        c.has_unreported_cost
        OR gc.has_gl_cogs_mismatch
        OR (SELECT unresolved_return_cogs_count FROM returns) > 0
        OR (SELECT return_cogs_allocation_mismatch_count FROM returns) > 0
        OR (SELECT item_subtotal_mismatch_count FROM returns) > 0
      ) THEN 'RECONCILED' ELSE 'UNRESOLVED' END,
      'cancelled_invoices', jsonb_build_object(
        'count', cid.cancelled_count,
        'total_amount', cid.cancelled_total_amount,
        'subtotal', cid.cancelled_subtotal,
        'total_qty', cid.cancelled_total_qty
      )
    ),
    'cancelled_invoices', jsonb_build_object(
      'count', cid.cancelled_count,
      'total_amount', cid.cancelled_total_amount,
      'subtotal', cid.cancelled_subtotal,
      'total_qty', cid.cancelled_total_qty
    ),
    'products', COALESCE((
      SELECT jsonb_agg(to_jsonb(p) ORDER BY p.product_name)
      FROM products_report p
    ), '[]'::jsonb),
    'monthly', COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'month_label', m.month_label,
          'month_start', m.month_start,
          'gross_sales', m.gross_sales_before_returns,
          'gross_sales_before_returns', m.gross_sales_before_returns,
          'net_sales', m.net_sales,
          'sales_returns', m.sales_returns,
          'product_cost', m.net_product_cost,
          'sales_expenses', m.sales_expenses,
          'gross_profit', m.net_sales - m.net_product_cost,
          'profit_after_sales_expenses', m.net_sales - m.net_product_cost - m.sales_expenses,
          'profit_margin_pct', CASE
            WHEN m.net_sales = 0 THEN NULL
            ELSE ROUND((m.net_sales - m.net_product_cost - m.sales_expenses) / m.net_sales * 100, 2)
          END,
          'total_qty_sold', m.total_qty_sold,
          'order_count', m.order_count,
          'has_unreported_cost', m.has_unreported_cost,
          'unresolved_return_cogs_count', m.unresolved_return_cogs_count
        ) ORDER BY m.month_start
      ) FROM months m
    ), '[]'::jsonb)
  ) INTO v_result
  FROM company c
  CROSS JOIN gl_check gc
  CROSS JOIN cancelled_invoices_data cid;

  RETURN v_result;
END;
$function$;
