-- Final Costing & Rounding Correction (Owner Confirmations):
-- 1. Audit table for owner-confirmed legacy cash import costs (Rp 11,713,904 across 4 pre-cutover containers).
-- 2. Consistent 2-decimal IDR currency-rounding policy (ROUND(..., 2)) in inventory_gl_valuation_reconciliation and get_inventory_valuation_as_of.
-- 3. Update dry_run_dynamic_costing_reconciliation() to recognize owner-confirmed legacy cash pools once audited.

CREATE TABLE IF NOT EXISTS public.legacy_cash_import_cost_audit (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  import_container_id uuid NOT NULL UNIQUE REFERENCES public.import_containers(id) ON DELETE CASCADE,
  container_ref text NOT NULL,
  gross_other_import_costs numeric(14,2) NOT NULL,
  bpom_ski_already_capitalized numeric(14,2) NOT NULL DEFAULT 0,
  net_owner_confirmed_cash numeric(14,2) NOT NULL,
  contra_account_code text NOT NULL DEFAULT '3100',
  journal_entry_number text,
  audit_note text NOT NULL,
  confirmed_at timestamptz NOT NULL DEFAULT now()
);

CREATE OR REPLACE VIEW public.inventory_gl_valuation_reconciliation AS
WITH gl AS (
  SELECT COALESCE(SUM(jel.debit - jel.credit), 0::numeric) AS inventory_gl
  FROM public.journal_entry_lines jel
  JOIN public.journal_entries je ON je.id = jel.journal_entry_id
  JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
  WHERE coa.code::text = '1130'::text
    AND je.is_posted = true
    AND NOT COALESCE(je.is_reversed, false)
    AND NOT COALESCE(je.is_cancelled, false)
),
physical AS (
  SELECT ROUND(COALESCE(SUM(ROUND(b.current_stock * COALESCE(b.landed_cost_per_unit, b.cost_per_unit, b.import_price, 0::numeric), 2)), 0::numeric), 2) AS physical_batch_valuation,
         COALESCE(SUM(b.current_stock), 0::numeric) AS physical_stock_quantity
  FROM public.batches b
  WHERE COALESCE(b.is_active, true)
),
in_transit AS (
  SELECT ROUND(COALESCE(SUM(
           GREATEST(COALESCE(pii.quantity, 0::numeric) - COALESCE(receiving.received_quantity, 0::numeric), 0::numeric)
           * COALESCE(pii.line_total, 0::numeric) / NULLIF(pii.quantity, 0::numeric)
           * COALESCE(pi.exchange_rate, 1::numeric)
         ), 0::numeric), 2) AS in_transit_valuation,
         COALESCE(SUM(GREATEST(COALESCE(pii.quantity, 0::numeric) - COALESCE(receiving.received_quantity, 0::numeric), 0::numeric)), 0::numeric) AS in_transit_quantity
  FROM public.purchase_invoices pi
  JOIN public.purchase_invoice_items pii ON pii.purchase_invoice_id = pi.id AND pii.item_type::text = 'inventory'::text
  LEFT JOIN LATERAL (
    SELECT COALESCE(SUM(pira.received_quantity), 0::numeric) AS received_quantity
    FROM public.purchase_invoice_receiving_allocations pira
    WHERE pira.purchase_invoice_item_id = pii.id AND pira.status = 'received'::text
  ) receiving ON true
  WHERE COALESCE(pi.status, ''::character varying)::text <> ALL (ARRAY['cancelled'::character varying::text, 'void'::character varying::text])
    AND COALESCE(pii.quantity, 0::numeric) > COALESCE(receiving.received_quantity, 0::numeric)
),
new_arrival_pending AS (
  WITH pib_gl_by_container AS (
    SELECT fe.import_container_id,
           COALESCE(SUM(jel.debit - jel.credit), 0::numeric) AS gl_1130_duty_debit
    FROM public.finance_expenses fe
    JOIN public.journal_entries je
      ON je.source_module::text = ANY (ARRAY['expense'::character varying, 'expenses'::character varying]::text[])
     AND je.reference_id = fe.id
     AND je.is_posted = true
     AND NOT COALESCE(je.is_reversed, false)
     AND NOT COALESCE(je.is_cancelled, false)
    JOIN public.journal_entry_lines jel ON jel.journal_entry_id = je.id
    JOIN public.chart_of_accounts coa ON coa.id = jel.account_id AND coa.code::text = '1130'::text
    WHERE fe.expense_category = 'pib_import'::text
      AND fe.approval_status = 'approved'::text
      AND fe.import_container_id IS NOT NULL
    GROUP BY fe.import_container_id
  ),
  capitalized_by_container AS (
    SELECT b.import_container_id,
           COALESCE(SUM(COALESCE(NULLIF(b.actual_duty_charges, 0::numeric), COALESCE(b.duty_charges, 0::numeric) * COALESCE(b.import_quantity, 0::numeric), 0::numeric)), 0::numeric) AS batch_capitalized_duty
    FROM public.batches b
    WHERE b.import_container_id IS NOT NULL AND COALESCE(b.is_active, true)
    GROUP BY b.import_container_id
  ),
  layer_capitalized_by_container AS (
    SELECT pbcl.import_container_id,
           COALESCE(SUM(GREATEST(COALESCE(pbcl.final_functional_unit_cost, pbcl.functional_unit_cost) - pbcl.functional_unit_cost, 0::numeric) * pbcl.quantity), 0::numeric) AS layer_landed_capitalized
    FROM public.purchase_batch_cost_layers pbcl
    WHERE pbcl.import_container_id IS NOT NULL
    GROUP BY pbcl.import_container_id
  )
  SELECT ROUND(COALESCE(SUM(GREATEST(pg.gl_1130_duty_debit - LEAST(pg.gl_1130_duty_debit, GREATEST(COALESCE(cb.batch_capitalized_duty, 0::numeric),
    CASE
      WHEN public.calculate_container_landed_cost_pool(pg.import_container_id) <= 0::numeric THEN COALESCE(lc.layer_landed_capitalized, 0::numeric)
      ELSE GREATEST(COALESCE(lc.layer_landed_capitalized, 0::numeric) - public.calculate_container_landed_cost_pool(pg.import_container_id), 0::numeric)
    END)), 0::numeric)), 0::numeric), 2) AS new_arrival_pending_erp_update
  FROM pib_gl_by_container pg
  LEFT JOIN capitalized_by_container cb ON cb.import_container_id = pg.import_container_id
  LEFT JOIN layer_capitalized_by_container lc ON lc.import_container_id = pg.import_container_id
  WHERE pg.gl_1130_duty_debit > 0::numeric
)
SELECT gl.inventory_gl,
       ROUND(physical.physical_batch_valuation + in_transit.in_transit_valuation, 2) AS batch_valuation,
       ROUND(gl.inventory_gl - physical.physical_batch_valuation - in_transit.in_transit_valuation - nap.new_arrival_pending_erp_update, 2) AS variance,
       physical.physical_batch_valuation,
       physical.physical_stock_quantity,
       in_transit.in_transit_valuation,
       in_transit.in_transit_quantity,
       nap.new_arrival_pending_erp_update,
       ROUND(physical.physical_batch_valuation + in_transit.in_transit_valuation + nap.new_arrival_pending_erp_update, 2) AS total_supported_valuation,
       ROUND(gl.inventory_gl - (physical.physical_batch_valuation + in_transit.in_transit_valuation + nap.new_arrival_pending_erp_update), 2) AS remaining_historical_variance
FROM gl
CROSS JOIN physical
CROSS JOIN in_transit
CROSS JOIN new_arrival_pending nap;

CREATE OR REPLACE FUNCTION public.get_inventory_valuation_as_of(p_as_of_date date)
 RETURNS TABLE(
   as_of_date date,
   gl_1130_as_of numeric,
   physical_batch_valuation_current_cost numeric,
   post_date_cost_adjustments numeric,
   physical_batch_valuation_as_of numeric,
   in_transit_valuation_as_of numeric,
   new_arrival_pending_as_of numeric,
   total_supported_valuation_as_of numeric,
   as_of_variance numeric
 )
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
WITH gl_as_of AS (
  SELECT ROUND(COALESCE(SUM(jel.debit - jel.credit), 0), 2) AS val
  FROM public.journal_entry_lines jel
  JOIN public.journal_entries je ON je.id = jel.journal_entry_id
  JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
  WHERE coa.code = '1130'
    AND je.is_posted = true
    AND NOT COALESCE(je.is_reversed, false)
    AND NOT COALESCE(je.is_cancelled, false)
    AND je.entry_date <= p_as_of_date
),
stock_as_of AS (
  SELECT b.id,
         b.current_stock - COALESCE((
           SELECT SUM(it.quantity)
           FROM public.inventory_transactions it
           WHERE it.batch_id = b.id
             AND it.transaction_date > p_as_of_date
         ), 0) AS qty_as_of,
         COALESCE(b.landed_cost_per_unit, b.cost_per_unit, b.import_price, 0) AS unit_cost
  FROM public.batches b
  WHERE COALESCE(b.is_active, true)
),
phys_current_cost AS (
  SELECT ROUND(COALESCE(SUM(ROUND(qty_as_of * unit_cost, 2)), 0), 2) AS val
  FROM stock_as_of
),
post_cost_adj AS (
  SELECT ROUND(COALESCE(SUM(jel.debit - jel.credit), 0), 2) AS val
  FROM public.journal_entry_lines jel
  JOIN public.journal_entries je ON je.id = jel.journal_entry_id
  JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
  WHERE coa.code = '1130'
    AND je.is_posted = true
    AND NOT COALESCE(je.is_reversed, false)
    AND NOT COALESCE(je.is_cancelled, false)
    AND je.entry_date > p_as_of_date
    AND (
      je.source_module IN (
        'purchase_invoice_fx_correction',
        'landed_cost_inventory_reclass',
        'customs_duty_adjustment',
        'cogs_landed_cost_trueup',
        'legacy_cash_import_reclass',
        'inventory_rounding_adjustment'
      )
      OR (
        je.source_module IN ('expense', 'expenses')
        AND EXISTS (
          SELECT 1
          FROM public.finance_expenses fe
          JOIN public.batches b ON b.import_container_id = fe.import_container_id
          WHERE fe.id = je.reference_id
            AND fe.expense_category = 'pib_import'
            AND b.created_at::date <= p_as_of_date
        )
      )
    )
),
in_tr_as_of AS (
  SELECT ROUND(COALESCE(SUM(
    GREATEST(COALESCE(pii.quantity, 0) - COALESCE(rec.received_qty, 0), 0)
    * COALESCE(pii.line_total, 0) / NULLIF(pii.quantity, 0)
    * COALESCE(pi.exchange_rate, 1)
  ), 0), 2) AS val
  FROM public.purchase_invoices pi
  JOIN public.purchase_invoice_items pii
    ON pii.purchase_invoice_id = pi.id
   AND pii.item_type = 'inventory'
  LEFT JOIN LATERAL (
    SELECT COALESCE(SUM(pira.received_quantity), 0) AS received_qty
    FROM public.purchase_invoice_receiving_allocations pira
    LEFT JOIN public.batches b ON b.id = pira.batch_id
    WHERE pira.purchase_invoice_item_id = pii.id
      AND pira.status = 'received'
      AND LEAST(pira.received_at::date, COALESCE(b.created_at::date, pira.received_at::date)) <= p_as_of_date
  ) rec ON true
  WHERE pi.invoice_date <= p_as_of_date
    AND COALESCE(pi.status, '') NOT IN ('cancelled', 'void')
    AND COALESCE(pii.quantity, 0) > COALESCE(rec.received_qty, 0)
),
nap_as_of AS (
  WITH pib_gl AS (
    SELECT fe.import_container_id,
           COALESCE(SUM(jel.debit - jel.credit), 0) AS gl_duty
    FROM public.finance_expenses fe
    JOIN public.journal_entries je
      ON je.source_module IN ('expense', 'expenses')
     AND je.reference_id = fe.id
     AND je.is_posted = true
     AND NOT COALESCE(je.is_reversed, false)
     AND NOT COALESCE(je.is_cancelled, false)
     AND je.entry_date <= p_as_of_date
    JOIN public.journal_entry_lines jel ON jel.journal_entry_id = je.id
    JOIN public.chart_of_accounts coa ON coa.id = jel.account_id AND coa.code = '1130'
    WHERE fe.expense_category = 'pib_import'
      AND fe.approval_status = 'approved'
      AND fe.import_container_id IS NOT NULL
    GROUP BY fe.import_container_id
  ),
  cb AS (
    SELECT b.import_container_id,
           COALESCE(SUM(COALESCE(NULLIF(b.actual_duty_charges, 0), COALESCE(b.duty_charges, 0) * COALESCE(b.import_quantity, 0), 0)), 0) AS batch_duty
    FROM public.batches b
    WHERE b.import_container_id IS NOT NULL
      AND COALESCE(b.is_active, true)
      AND b.created_at::date <= p_as_of_date
    GROUP BY b.import_container_id
  ),
  lc AS (
    SELECT pbcl.import_container_id,
           COALESCE(SUM(GREATEST(COALESCE(pbcl.final_functional_unit_cost, pbcl.functional_unit_cost) - pbcl.functional_unit_cost, 0) * pbcl.quantity), 0) AS layer_landed
    FROM public.purchase_batch_cost_layers pbcl
    WHERE pbcl.import_container_id IS NOT NULL
      AND pbcl.created_at::date <= p_as_of_date
    GROUP BY pbcl.import_container_id
  )
  SELECT ROUND(COALESCE(SUM(GREATEST(
    pg.gl_duty - LEAST(pg.gl_duty, GREATEST(
      COALESCE(cb.batch_duty, 0),
      CASE
        WHEN public.calculate_container_landed_cost_pool(pg.import_container_id) <= 0 THEN COALESCE(lc.layer_landed, 0)
        ELSE GREATEST(COALESCE(lc.layer_landed, 0) - public.calculate_container_landed_cost_pool(pg.import_container_id), 0)
      END
    )),
    0
  )), 0), 2) AS val
  FROM pib_gl pg
  LEFT JOIN cb ON cb.import_container_id = pg.import_container_id
  LEFT JOIN lc ON lc.import_container_id = pg.import_container_id
  WHERE pg.gl_duty > 0
)
SELECT p_as_of_date AS as_of_date,
       (SELECT val FROM gl_as_of) AS gl_1130_as_of,
       (SELECT val FROM phys_current_cost) AS physical_batch_valuation_current_cost,
       (SELECT val FROM post_cost_adj) AS post_date_cost_adjustments,
       ROUND((SELECT val FROM phys_current_cost) - (SELECT val FROM post_cost_adj), 2) AS physical_batch_valuation_as_of,
       (SELECT val FROM in_tr_as_of) AS in_transit_valuation_as_of,
       (SELECT val FROM nap_as_of) AS new_arrival_pending_as_of,
       ROUND(((SELECT val FROM phys_current_cost) - (SELECT val FROM post_cost_adj))
         + (SELECT val FROM in_tr_as_of)
         + (SELECT val FROM nap_as_of), 2) AS total_supported_valuation_as_of,
       ROUND((SELECT val FROM gl_as_of) - (
         ((SELECT val FROM phys_current_cost) - (SELECT val FROM post_cost_adj))
         + (SELECT val FROM in_tr_as_of)
         + (SELECT val FROM nap_as_of)
       ), 2) AS as_of_variance;
$function$;

CREATE OR REPLACE FUNCTION public.dry_run_dynamic_costing_reconciliation()
 RETURNS TABLE(container_id uuid, container_ref text, import_date date, pi_functional_purchase_cost numeric, other_import_costs numeric, unsupported_other_import_costs numeric, shared_eligible_pool numeric, direct_batch_duty numeric, other_batch_charges numeric, existing_layer_landed_cost numeric, normalized_supported_layer_cost numeric, normalized_diff numeric, batch_count bigint, layer_count bigint)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
WITH container_calc AS (
  SELECT ic.id AS container_id,
         ic.container_ref,
         ic.import_date,
         COALESCE((
           SELECT SUM(jel.debit - jel.credit)
           FROM public.journal_entries je
           JOIN public.journal_entry_lines jel ON jel.journal_entry_id = je.id
           JOIN public.chart_of_accounts coa ON coa.id = jel.account_id AND coa.code = '1130'
           WHERE je.is_posted = true AND NOT COALESCE(je.is_reversed, false) AND NOT COALESCE(je.is_cancelled, false)
             AND je.reference_id = ANY(ic.purchase_invoice_ids)
         ), 0) AS pi_functional_purchase_cost,
         COALESCE(ic.other_import_costs, 0) AS other_import_costs,
         CASE
           WHEN EXISTS (SELECT 1 FROM public.legacy_cash_import_cost_audit lca WHERE lca.import_container_id = ic.id)
             THEN 0::numeric
           WHEN COALESCE(ic.import_date, ic.created_at::date) < DATE '2026-11-27'
             THEN COALESCE(ic.other_import_costs, 0)
           ELSE 0::numeric
         END AS unsupported_legacy_other,
         public.calculate_container_landed_cost_pool(ic.id) AS shared_eligible_pool,
         COALESCE((
           SELECT SUM(COALESCE(NULLIF(b.actual_duty_charges, 0), COALESCE(b.duty_charges, 0) * COALESCE(b.import_quantity, 0), 0))
           FROM public.batches b WHERE b.import_container_id = ic.id
         ), 0) AS direct_batch_duty,
         COALESCE((
           SELECT SUM(COALESCE(b.freight_charges, 0) + COALESCE(b.other_charges, 0))
           FROM public.batches b WHERE b.import_container_id = ic.id
         ), 0) AS other_batch_charges,
         COALESCE((
           SELECT SUM(l.landed_cost_amount)
           FROM public.purchase_batch_cost_layers l WHERE l.import_container_id = ic.id
         ), 0) AS existing_layer_landed_cost,
         (SELECT COUNT(*) FROM public.batches b WHERE b.import_container_id = ic.id) AS batch_count,
         (SELECT COUNT(*) FROM public.purchase_batch_cost_layers l WHERE l.import_container_id = ic.id) AS layer_count
  FROM public.import_containers ic
)
SELECT cc.container_id,
       cc.container_ref,
       cc.import_date,
       cc.pi_functional_purchase_cost,
       cc.other_import_costs,
       cc.unsupported_legacy_other AS unsupported_other_import_costs,
       cc.shared_eligible_pool,
       cc.direct_batch_duty,
       cc.other_batch_charges,
       cc.existing_layer_landed_cost,
       (cc.shared_eligible_pool - cc.unsupported_legacy_other + cc.direct_batch_duty) AS normalized_supported_layer_cost,
       (cc.shared_eligible_pool - cc.unsupported_legacy_other + cc.direct_batch_duty) - cc.existing_layer_landed_cost AS normalized_diff,
       cc.batch_count,
       cc.layer_count
FROM container_calc cc
ORDER BY cc.import_date NULLS LAST, cc.container_ref;
$function$;

-- 4. Allow distinct historical invoice rates on the same currency/date (include rate in unique key),
--    and separate E0000220/2526 (16,743.00) from E0000221/2526 (17,167.20) in fx_exchange_rates
--    while preserving original purchase_invoices.exchange_rate and posted JE-2509-0002 / JE-2509-0001.
ALTER TABLE public.fx_exchange_rates DROP CONSTRAINT IF EXISTS uq_fx_exchange_rate_pair_date_type;
DROP INDEX IF EXISTS public.uq_fx_exchange_rate_pair_date_type;
CREATE UNIQUE INDEX IF NOT EXISTS uq_fx_exchange_rate_pair_date_type
  ON public.fx_exchange_rates (from_currency, to_currency, effective_date, rate_type, approval_status, rate);

DO $$
DECLARE
  v_fx_16743 uuid;
BEGIN
  SELECT id INTO v_fx_16743
    FROM public.fx_exchange_rates
   WHERE from_currency = 'USD'
     AND to_currency = 'IDR'
     AND effective_date = DATE '2025-09-26'
     AND rate_type = 'PI_HISTORICAL'
     AND rate = 16743.00
   LIMIT 1;

  IF v_fx_16743 IS NULL THEN
    INSERT INTO public.fx_exchange_rates (
      from_currency, to_currency, effective_date, rate_type, rate_source,
      rate, approval_status, notes
    ) VALUES (
      'USD', 'IDR', DATE '2025-09-26', 'PI_HISTORICAL', 'HISTORICAL_PI_BACKFILL',
      16743.00, 'historical_recorded',
      'Owner-confirmed historical PI/JE rate for E0000220/2526 (16,743.00), separated from E0000221/2526 (17,167.20)'
    )
    RETURNING id INTO v_fx_16743;
  END IF;

  UPDATE public.purchase_invoices
     SET fx_rate_id = v_fx_16743
   WHERE invoice_number = 'E0000220/2526'
     AND exchange_rate = 16743.000000;
END $$;

-- 5. Update get_sales_profitability_summary(date, date) so current-period landed_cost_inventory_reclass
--    entries on GL 5100 (e.g., JE2611-0522 Rp 249,671.05) are transparently surfaced and reconciled.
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
           SUM(line_gross_sales) AS gross_sales,
           SUM(authoritative_cogs) AS item_cogs_sum,
           COUNT(*) FILTER (WHERE authoritative_cogs IS NULL) AS unresolved_cogs_lines,
           SUM(line_sales_expense) AS sales_expenses,
           SUM(quantity) AS total_qty_sold
    FROM lines
    GROUP BY invoice_id
  ),
  invoice_totals AS (
    SELECT invoice_id,
           invoice_date,
           gross_sales,
           CASE WHEN unresolved_cogs_lines > 0 THEN 0::numeric
                ELSE COALESCE(item_cogs_sum, posted_invoice_cogs, 0::numeric) END AS report_product_cost,
           sales_expenses,
           total_qty_sold,
           unresolved_cogs_lines
    FROM inv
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
  landed_cost_reclass_5100 AS (
    SELECT COALESCE(SUM(jel.debit - jel.credit), 0) AS reclass_amount
    FROM public.journal_entry_lines jel
    JOIN public.journal_entries je ON je.id = jel.journal_entry_id
    JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
    WHERE coa.code = '5100'
      AND je.source_module = 'landed_cost_inventory_reclass'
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
    SELECT COALESCE(SUM(rra.residual_amount), 0) AS approved_amount
    FROM public.reconciliation_residual_approvals rra
    WHERE rra.reconciliation_type = 'gl_5100_cogs'
      AND rra.is_active = true
      AND rra.period_start = p_start_date
      AND rra.period_end = p_end_date
      AND rra.journal_entry_number IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM public.journal_entries je
        WHERE je.entry_number = rra.journal_entry_number
          AND je.is_posted = true
          AND NOT COALESCE(je.is_reversed, false)
          AND NOT COALESCE(je.is_cancelled, false)
          AND je.entry_date BETWEEN p_start_date AND p_end_date
      )
  ),
  approved_1130 AS (
    SELECT COALESCE(SUM(rra.residual_amount), 0) AS approved_amount
    FROM public.reconciliation_residual_approvals rra
    WHERE rra.reconciliation_type = 'gl_1130_inventory'
      AND rra.is_active = true
      AND rra.period_end = p_end_date
      AND NULLIF(TRIM(COALESCE(rra.reason, '')), '') IS NOT NULL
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
           (SELECT reclass_amount FROM landed_cost_reclass_5100) AS current_period_landed_cost_reclass,
           (SELECT unallocated_trueup_count FROM unallocated_trueups) AS unallocated_trueup_count,
           (
             ABS((((c.product_cost - c.return_cogs) + (SELECT reclass_amount FROM landed_cost_reclass_5100)) - (SELECT gl_net_cogs FROM gl_5100)) - (SELECT approved_amount FROM approved_5100)) > 0.01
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
      'current_period_landed_cost_reclass', gc.current_period_landed_cost_reclass,
      'reconciled_product_cogs', (c.product_cost - c.return_cogs) + gc.current_period_landed_cost_reclass,
      'gl_5100_cogs', gc.gl_5100_cogs,
      'gl_cogs_variance', ((c.product_cost - c.return_cogs) + gc.current_period_landed_cost_reclass) - gc.gl_5100_cogs,
      'unallocated_trueup_count', gc.unallocated_trueup_count,
      'has_gl_cogs_mismatch', gc.has_gl_cogs_mismatch,
      'inventory_gl_1130', gc.inventory_gl_1130,
      'inventory_supported_valuation', gc.inventory_supported_valuation,
      'inventory_1130_variance', gc.inventory_1130_variance,
      'has_inventory_1130_mismatch', gc.has_inventory_1130_mismatch,
      'sales_expenses', c.sales_expenses,
      'unallocated_sales_expenses', c.unallocated_sales_expenses,
      'gross_profit', (c.gross_sales - c.sales_returns) - ((c.product_cost - c.return_cogs) + gc.current_period_landed_cost_reclass),
      'profit_after_sales_expenses', (c.gross_sales - c.sales_returns) - ((c.product_cost - c.return_cogs) + gc.current_period_landed_cost_reclass) - c.sales_expenses,
      'profit_margin_pct', CASE
        WHEN (c.gross_sales - c.sales_returns) = 0 THEN NULL
        ELSE ROUND(
          ((c.gross_sales - c.sales_returns) - ((c.product_cost - c.return_cogs) + gc.current_period_landed_cost_reclass) - c.sales_expenses)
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

-- 6. Authoritative source-to-GL subledger reconciliation RPC
CREATE OR REPLACE FUNCTION public.get_accounting_subledger_reconciliation(p_as_of_date date DEFAULT CURRENT_DATE)
 RETURNS jsonb
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
WITH tb AS (
  SELECT ROUND(COALESCE(SUM(jel.debit), 0), 2) AS total_debit,
         ROUND(COALESCE(SUM(jel.credit), 0), 2) AS total_credit
  FROM public.journal_entry_lines jel
  JOIN public.journal_entries je ON je.id = jel.journal_entry_id
  WHERE je.is_posted = true
    AND NOT COALESCE(je.is_reversed, false)
    AND NOT COALESCE(je.is_cancelled, false)
    AND je.entry_date <= p_as_of_date
),
inv AS (
  SELECT * FROM public.get_inventory_valuation_as_of(p_as_of_date)
),
ap AS (
  SELECT ROUND(COALESCE((
           SELECT SUM(jel.credit - jel.debit)
           FROM public.journal_entry_lines jel
           JOIN public.journal_entries je ON je.id = jel.journal_entry_id
           JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
           WHERE coa.code = '2110'
             AND je.is_posted = true
             AND NOT COALESCE(je.is_reversed, false)
             AND NOT COALESCE(je.is_cancelled, false)
             AND je.entry_date <= p_as_of_date
         ), 0), 2) AS gl_2110,
         ROUND(COALESCE((
           SELECT SUM((pi.total_amount - COALESCE(pi.paid_amount, 0)) * COALESCE(pi.exchange_rate, 1))
           FROM public.purchase_invoices pi
           WHERE COALESCE(pi.status, '') NOT IN ('cancelled', 'void')
             AND pi.invoice_date <= p_as_of_date
         ), 0), 2) AS pi_unpaid_idr,
         ROUND(COALESCE((
           SELECT SUM(fe.amount - COALESCE(fe.paid_amount, 0))
           FROM public.finance_expenses fe
           WHERE fe.approval_status = 'approved'
             AND fe.expense_date <= p_as_of_date
         ), 0), 2) AS exp_unpaid_idr
),
pc AS (
  SELECT ROUND(COALESCE((
           SELECT SUM(jel.debit - jel.credit)
           FROM public.journal_entry_lines jel
           JOIN public.journal_entries je ON je.id = jel.journal_entry_id
           JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
           WHERE coa.code = '1102'
             AND je.is_posted = true
             AND NOT COALESCE(je.is_reversed, false)
             AND NOT COALESCE(je.is_cancelled, false)
             AND je.entry_date <= p_as_of_date
         ), 0), 2) AS gl_1102,
         ROUND(COALESCE((
           SELECT SUM(pcb.current_balance)
           FROM public.petty_cash_books pcb
           WHERE pcb.is_active = true
         ), 0), 2) AS book_balance
),
banks AS (
  SELECT jsonb_agg(
    jsonb_build_object(
      'bank_name', ba.bank_name,
      'account_number', ba.account_number,
      'gl_code', coa.code,
      'subledger_balance', ROUND(COALESCE(ba.current_balance, 0), 2),
      'gl_balance', ROUND(COALESCE((
        SELECT SUM(jel.debit - jel.credit)
        FROM public.journal_entry_lines jel
        JOIN public.journal_entries je ON je.id = jel.journal_entry_id
        WHERE jel.account_id = ba.coa_id
          AND je.is_posted = true
          AND NOT COALESCE(je.is_reversed, false)
          AND NOT COALESCE(je.is_cancelled, false)
          AND je.entry_date <= p_as_of_date
      ), 0), 2)
    ) ORDER BY coa.code
  ) AS accounts,
  (
    SELECT jsonb_object_agg(COALESCE(matching_status, 'unknown'), cnt)
    FROM (
      SELECT matching_status, COUNT(*)::int AS cnt
      FROM public.bank_statement_lines
      GROUP BY matching_status
    ) s
  ) AS statement_line_counts
  FROM public.bank_accounts ba
  JOIN public.chart_of_accounts coa ON coa.id = ba.coa_id
)
SELECT jsonb_build_object(
  'as_of_date', p_as_of_date,
  'trial_balance', jsonb_build_object(
    'total_debit', (SELECT total_debit FROM tb),
    'total_credit', (SELECT total_credit FROM tb),
    'difference', ROUND((SELECT total_debit FROM tb) - (SELECT total_credit FROM tb), 2)
  ),
  'inventory_1130', (SELECT to_jsonb(inv) FROM inv),
  'accounts_payable_2110', (SELECT to_jsonb(ap) FROM ap),
  'petty_cash_1102', (SELECT to_jsonb(pc) FROM pc),
  'bank_accounts', (SELECT to_jsonb(banks) FROM banks)
);
$function$;
