-- Include post-date pib_import duty journals (e.g. JE2611-0516 for HM000004/2627) in post_date_cost_adjustments
-- when the container's batches were already created on or before p_as_of_date.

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
  SELECT COALESCE(SUM(jel.debit - jel.credit), 0) AS val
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
  SELECT COALESCE(SUM(qty_as_of * unit_cost), 0) AS val
  FROM stock_as_of
),
post_cost_adj AS (
  SELECT COALESCE(SUM(jel.debit - jel.credit), 0) AS val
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
        'cogs_landed_cost_trueup'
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
  SELECT COALESCE(SUM(
    GREATEST(COALESCE(pii.quantity, 0) - COALESCE(rec.received_qty, 0), 0)
    * COALESCE(pii.line_total, 0) / NULLIF(pii.quantity, 0)
    * COALESCE(pi.exchange_rate, 1)
  ), 0) AS val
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
  SELECT COALESCE(SUM(GREATEST(
    pg.gl_duty - LEAST(pg.gl_duty, GREATEST(
      COALESCE(cb.batch_duty, 0),
      CASE
        WHEN public.calculate_container_landed_cost_pool(pg.import_container_id) <= 0 THEN COALESCE(lc.layer_landed, 0)
        ELSE GREATEST(COALESCE(lc.layer_landed, 0) - public.calculate_container_landed_cost_pool(pg.import_container_id), 0)
      END
    )),
    0
  )), 0) AS val
  FROM pib_gl pg
  LEFT JOIN cb ON cb.import_container_id = pg.import_container_id
  LEFT JOIN lc ON lc.import_container_id = pg.import_container_id
  WHERE pg.gl_duty > 0
)
SELECT p_as_of_date AS as_of_date,
       (SELECT val FROM gl_as_of) AS gl_1130_as_of,
       (SELECT val FROM phys_current_cost) AS physical_batch_valuation_current_cost,
       (SELECT val FROM post_cost_adj) AS post_date_cost_adjustments,
       (SELECT val FROM phys_current_cost) - (SELECT val FROM post_cost_adj) AS physical_batch_valuation_as_of,
       (SELECT val FROM in_tr_as_of) AS in_transit_valuation_as_of,
       (SELECT val FROM nap_as_of) AS new_arrival_pending_as_of,
       ((SELECT val FROM phys_current_cost) - (SELECT val FROM post_cost_adj))
         + (SELECT val FROM in_tr_as_of)
         + (SELECT val FROM nap_as_of) AS total_supported_valuation_as_of,
       (SELECT val FROM gl_as_of) - (
         ((SELECT val FROM phys_current_cost) - (SELECT val FROM post_cost_adj))
         + (SELECT val FROM in_tr_as_of)
         + (SELECT val FROM nap_as_of)
       ) AS as_of_variance;
$function$;
