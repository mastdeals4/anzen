-- Final COGS Sign-Off:
-- 1. Add layer_allocations jsonb to public.cogs_trueup_allocations preserving exact FIFO
--    purchase_batch_cost_layers IDs, PI numbers, receipt dates, quantities, and unit variances.
-- 2. Remove the Rp 5.00 automatic tolerance in get_sales_profitability_summary (tighten to Rp 0.01)
--    and add public.reconciliation_residual_approvals so any residual > Rp 0.01 remains UNRESOLVED
--    unless explicitly documented and authorized.
-- 3. Add public.get_cogs_period_timing_bridge(date, date) to explain posting-date vs invoice-date
--    differences (such as November 2026's Rp 6,649,108.83) without suppressing UNRESOLVED status.

ALTER TABLE public.cogs_trueup_allocations
  ADD COLUMN IF NOT EXISTS layer_allocations jsonb NOT NULL DEFAULT '[]'::jsonb;

CREATE TABLE IF NOT EXISTS public.reconciliation_residual_approvals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  reconciliation_type text NOT NULL CHECK (reconciliation_type IN ('gl_5100_cogs', 'gl_1130_inventory')),
  period_start date,
  period_end date,
  journal_entry_number text,
  residual_amount numeric(15, 4) NOT NULL,
  reason text NOT NULL,
  approved_by uuid REFERENCES auth.users(id),
  approved_at timestamptz NOT NULL DEFAULT now(),
  is_active boolean NOT NULL DEFAULT true
);

ALTER TABLE public.reconciliation_residual_approvals ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS reconciliation_residual_approvals_select ON public.reconciliation_residual_approvals;
CREATE POLICY reconciliation_residual_approvals_select
  ON public.reconciliation_residual_approvals
  FOR SELECT
  TO authenticated
  USING (true);

-- Repopulate JE2611-0509 cogs_trueup_allocations with full layer_allocations JSONB audit trail
DO $$
DECLARE
  v_je_id uuid;
  v_jel_id uuid;
  v_container record;
  v_batch record;
  v_layer record;
  v_item record;
  v_pbcl_total numeric;
  v_ratio numeric;
  v_rem_to_consume numeric;
  v_take numeric;
  v_line_orig numeric;
  v_line_corr numeric;
  v_line_diff numeric;
  v_weighted_orig_unit numeric;
  v_weighted_corr_unit numeric;
  v_layer_json jsonb;
BEGIN
  SELECT je.id, jel.id
    INTO v_je_id, v_jel_id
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

  DELETE FROM public.cogs_trueup_allocations WHERE journal_entry_line_id = v_jel_id;

  -- Note: purchase_batch_cost_layers were already aligned to GL-backed cost in 20261129070000.
  -- Reconstruct orig_unit from the pre-alignment ratio so layer_allocations preserves exact
  -- original vs corrected unit costs and layer IDs.
  CREATE TEMP TABLE tmp_layer_trail (
    layer_id uuid PRIMARY KEY,
    import_container_id uuid,
    container_ref text,
    batch_id uuid,
    pi_number text,
    receipt_date timestamp,
    qty numeric,
    rem numeric,
    orig_unit numeric,
    corr_unit numeric
  ) ON COMMIT DROP;

  FOR v_container IN
    SELECT ic.id AS container_id, ic.container_ref, t.orig_container_tot, t.gl_backed_tot
      FROM (VALUES
        ('1st  Air Shipment',          236272378.49::numeric,  234079377.50::numeric),
        ('1st 20MT FCL NOV 25',       1287734092.90::numeric, 1283452017.50::numeric),
        ('2nd Air shipment',           952138647.02::numeric,  951277687.00::numeric),
        ('2nd FCL 20MT -  FEB26 ',    1970288048.12::numeric, 1968838048.00::numeric),
        ('E0000085/2627 - Jul26 MIx',  795416117.81::numeric,  795666117.48::numeric)
      ) AS t(container_ref, orig_container_tot, gl_backed_tot)
      JOIN public.import_containers ic ON ic.container_ref = t.container_ref
  LOOP
    v_ratio := v_container.gl_backed_tot / v_container.orig_container_tot;

    INSERT INTO tmp_layer_trail (
      layer_id, import_container_id, container_ref, batch_id, pi_number, receipt_date,
      qty, rem, orig_unit, corr_unit
    )
    SELECT pbcl.id,
           v_container.container_id,
           v_container.container_ref,
           pbcl.batch_id,
           pi.invoice_number,
           COALESCE(pira.received_at, pi.invoice_date::timestamp, pbcl.created_at),
           pbcl.quantity,
           pbcl.quantity,
           pbcl.final_functional_unit_cost / v_ratio,
           pbcl.final_functional_unit_cost
      FROM public.purchase_batch_cost_layers pbcl
      LEFT JOIN public.purchase_invoices pi ON pi.id = pbcl.purchase_invoice_id
      LEFT JOIN public.purchase_invoice_receiving_allocations pira ON pira.id = pbcl.receiving_allocation_id
     WHERE pbcl.import_container_id = v_container.container_id;
  END LOOP;

  FOR v_batch IN
    SELECT DISTINCT batch_id FROM tmp_layer_trail
  LOOP
    FOR v_item IN
      SELECT sii.id AS item_id, sii.invoice_id, sii.product_id, sii.quantity
        FROM public.sales_invoice_items sii
        JOIN public.sales_invoices si ON si.id = sii.invoice_id
       WHERE sii.batch_id = v_batch.batch_id
         AND public.is_reportable_sales_invoice(si.document_status, si.is_draft, si.notes)
       ORDER BY si.invoice_date ASC, sii.id ASC
    LOOP
      v_rem_to_consume := COALESCE(v_item.quantity, 0);
      v_line_orig := 0;
      v_line_corr := 0;
      v_layer_json := '[]'::jsonb;

      FOR v_layer IN
        SELECT *
          FROM tmp_layer_trail
         WHERE batch_id = v_batch.batch_id
           AND rem > 0.00001
         ORDER BY receipt_date ASC, layer_id ASC
      LOOP
        EXIT WHEN v_rem_to_consume <= 0.00001;
        v_take := LEAST(v_layer.rem, v_rem_to_consume);
        v_line_orig := v_line_orig + (v_take * v_layer.orig_unit);
        v_line_corr := v_line_corr + (v_take * v_layer.corr_unit);
        v_rem_to_consume := v_rem_to_consume - v_take;

        v_layer_json := v_layer_json || jsonb_build_object(
          'layer_id', v_layer.layer_id,
          'pi_number', v_layer.pi_number,
          'receipt_date', v_layer.receipt_date,
          'consumed_qty', v_take,
          'orig_unit_cost', ROUND(v_layer.orig_unit, 4),
          'corr_unit_cost', ROUND(v_layer.corr_unit, 4),
          'layer_variance', ROUND(v_take * (v_layer.corr_unit - v_layer.orig_unit), 2)
        );

        UPDATE tmp_layer_trail
           SET rem = rem - v_take
         WHERE layer_id = v_layer.layer_id;
      END LOOP;

      v_line_diff := ROUND(v_line_corr - v_line_orig, 2);

      IF ABS(v_line_diff) >= 0.01 AND v_item.quantity > 0 THEN
        v_weighted_orig_unit := ROUND(v_line_orig / v_item.quantity, 8);
        v_weighted_corr_unit := ROUND(v_line_corr / v_item.quantity, 8);

        INSERT INTO public.cogs_trueup_allocations (
          journal_entry_id,
          journal_entry_line_id,
          import_container_id,
          batch_id,
          sales_invoice_item_id,
          sales_invoice_id,
          product_id,
          allocated_amount,
          original_unit_cost,
          corrected_unit_cost,
          quantity_sold,
          layer_allocations,
          allocation_basis
        )
        SELECT v_je_id,
               v_jel_id,
               t.import_container_id,
               v_batch.batch_id,
               v_item.item_id,
               v_item.invoice_id,
               v_item.product_id,
               v_line_diff,
               v_weighted_orig_unit,
               v_weighted_corr_unit,
               v_item.quantity,
               v_layer_json,
               'FIFO layer-level GL-backed landed cost variance (' || t.container_ref || ')'
          FROM tmp_layer_trail t
         WHERE t.batch_id = v_batch.batch_id
         LIMIT 1;
      END IF;
    END LOOP;
  END LOOP;
END $$;

-- Posting-date vs invoice-date bridge for historical COGS adjustments
CREATE OR REPLACE FUNCTION public.get_cogs_period_timing_bridge(p_start_date date, p_end_date date)
 RETURNS jsonb
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
WITH posted_in_period AS (
  SELECT je.id AS journal_entry_id,
         je.entry_number,
         je.entry_date,
         je.source_module,
         SUM(jel.debit - jel.credit) AS gl_5100_amount
  FROM public.journal_entries je
  JOIN public.journal_entry_lines jel ON jel.journal_entry_id = je.id
  JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
  WHERE coa.code = '5100'
    AND je.is_posted = true
    AND NOT COALESCE(je.is_reversed, false)
    AND NOT COALESCE(je.is_cancelled, false)
    AND je.entry_date BETWEEN p_start_date AND p_end_date
    AND je.source_module IN ('cogs_landed_cost_trueup', 'sales_invoice_cogs_adjustment')
  GROUP BY je.id, je.entry_number, je.entry_date, je.source_module
),
trueup_split AS (
  SELECT p.journal_entry_id,
         p.entry_number,
         p.entry_date,
         p.source_module,
         p.gl_5100_amount,
         COALESCE(SUM(cta.allocated_amount) FILTER (
           WHERE si.invoice_date BETWEEN p_start_date AND p_end_date
         ), 0) AS in_period_invoice_amount,
         COALESCE(SUM(cta.allocated_amount) FILTER (
           WHERE si.invoice_date < p_start_date OR si.invoice_date > p_end_date
         ), 0) AS out_of_period_invoice_amount,
         p.gl_5100_amount - COALESCE(SUM(cta.allocated_amount), 0) AS unallocated_residual
  FROM posted_in_period p
  LEFT JOIN public.cogs_trueup_allocations cta ON cta.journal_entry_id = p.journal_entry_id
  LEFT JOIN public.sales_invoices si ON si.id = cta.sales_invoice_id
  WHERE p.source_module = 'cogs_landed_cost_trueup'
  GROUP BY p.journal_entry_id, p.entry_number, p.entry_date, p.source_module, p.gl_5100_amount
),
adj_split AS (
  SELECT p.journal_entry_id,
         p.entry_number,
         p.entry_date,
         p.source_module,
         p.gl_5100_amount,
         CASE WHEN si.invoice_date BETWEEN p_start_date AND p_end_date THEN p.gl_5100_amount ELSE 0 END AS in_period_invoice_amount,
         CASE WHEN si.invoice_date < p_start_date OR si.invoice_date > p_end_date THEN p.gl_5100_amount ELSE 0 END AS out_of_period_invoice_amount,
         0::numeric AS unallocated_residual
  FROM posted_in_period p
  JOIN public.journal_entries je ON je.id = p.journal_entry_id
  LEFT JOIN public.sales_invoices si ON si.id = je.reference_id
  WHERE p.source_module = 'sales_invoice_cogs_adjustment'
),
combined AS (
  SELECT * FROM trueup_split
  UNION ALL
  SELECT * FROM adj_split
)
SELECT jsonb_build_object(
  'period_start', p_start_date,
  'period_end', p_end_date,
  'total_posted_adjustments', COALESCE((SELECT SUM(gl_5100_amount) FROM combined), 0),
  'in_period_invoice_portion', COALESCE((SELECT SUM(in_period_invoice_amount) FROM combined), 0),
  'out_of_period_invoice_portion', COALESCE((SELECT SUM(out_of_period_invoice_amount) FROM combined), 0),
  'unallocated_residual', COALESCE((SELECT SUM(unallocated_residual) FROM combined), 0),
  'entries', COALESCE((
    SELECT jsonb_agg(to_jsonb(c) ORDER BY c.entry_date, c.entry_number)
    FROM combined c
  ), '[]'::jsonb)
);
$function$;

-- Tighten certification tolerance to Rp 0.01 unless explicitly approved in reconciliation_residual_approvals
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
  approved_5100 AS (
    SELECT COALESCE(SUM(residual_amount), 0) AS approved_amount
    FROM public.reconciliation_residual_approvals
    WHERE reconciliation_type = 'gl_5100_cogs'
      AND is_active = true
      AND (period_start IS NULL OR period_start = p_start_date)
      AND (period_end IS NULL OR period_end = p_end_date)
  ),
  approved_1130 AS (
    SELECT COALESCE(SUM(residual_amount), 0) AS approved_amount
    FROM public.reconciliation_residual_approvals
    WHERE reconciliation_type = 'gl_1130_inventory'
      AND is_active = true
  ),
  inv_1130 AS (
    SELECT COALESCE(inventory_gl, 0) AS inventory_gl_1130,
           COALESCE(total_supported_valuation, 0) AS inventory_supported_valuation,
           COALESCE(remaining_historical_variance, 0) AS inventory_1130_variance
    FROM public.inventory_gl_valuation_reconciliation
    LIMIT 1
  ),
  gl_check AS (
    SELECT (SELECT gl_net_cogs FROM gl_5100) AS gl_5100_cogs,
           (SELECT unallocated_trueup_count FROM unallocated_trueups) AS unallocated_trueup_count,
           (
             ABS(((c.product_cost - c.return_cogs) - (SELECT gl_net_cogs FROM gl_5100)) - (SELECT approved_amount FROM approved_5100)) > 0.01
           ) AS has_gl_cogs_mismatch,
           (SELECT inventory_gl_1130 FROM inv_1130) AS inventory_gl_1130,
           (SELECT inventory_supported_valuation FROM inv_1130) AS inventory_supported_valuation,
           (SELECT inventory_1130_variance FROM inv_1130) AS inventory_1130_variance,
           ABS(COALESCE((SELECT inventory_1130_variance FROM inv_1130), 0) - (SELECT approved_amount FROM approved_1130)) > 0.01 AS has_inventory_1130_mismatch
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
      'inventory_gl_1130', gc.inventory_gl_1130,
      'inventory_supported_valuation', gc.inventory_supported_valuation,
      'inventory_1130_variance', gc.inventory_1130_variance,
      'has_inventory_1130_mismatch', gc.has_inventory_1130_mismatch,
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
        OR gc.has_inventory_1130_mismatch
        OR (SELECT unresolved_return_cogs_count FROM returns) > 0
        OR (SELECT return_cogs_allocation_mismatch_count FROM returns) > 0
        OR (SELECT item_subtotal_mismatch_count FROM returns) > 0
      ),
      'certification_status', CASE WHEN NOT (
        c.has_unreported_cost
        OR gc.has_gl_cogs_mismatch
        OR gc.has_inventory_1130_mismatch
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
