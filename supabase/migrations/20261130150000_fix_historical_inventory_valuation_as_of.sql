-- Migration: Fix historical inventory as-of valuation reconstruction
--
-- Fixes public.get_inventory_valuation_as_of(date) so historical month-end
-- inventory valuations accurately reflect:
-- 1. Batch receipt cutoff (earliest of PIRA received_at, batch created_at, first approved DC).
-- 2. Legacy approved delivery challans without inventory_transactions (55 lines / 35,820 kg)
--    using challan_date without double-deducting batches.current_stock.
-- 3. Multi-tranche receiving allocations (e.g. XMEP250178 E0000311 + E0000333) for
--    batches without purchase inventory_transactions.
-- 4. Exclusion of non-physical historical_stock_repair adjustments from backward-rolling.
-- 5. Container-scoped post-date cost adjustments (including both pib_import and import_broker
--    expenses, and purchase_invoice_fx_correction scoped by invoice/container date).

CREATE OR REPLACE FUNCTION public.get_inventory_valuation_as_of(p_as_of_date date)
 RETURNS TABLE(as_of_date date, gl_1130_as_of numeric, physical_batch_valuation_current_cost numeric, post_date_cost_adjustments numeric, physical_batch_valuation_as_of numeric, in_transit_valuation_as_of numeric, new_arrival_pending_as_of numeric, total_supported_valuation_as_of numeric, as_of_variance numeric)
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
container_min AS (
  SELECT b.import_container_id,
         MIN(LEAST(COALESCE(pira.received_at::date, b.created_at::date), b.created_at::date)) AS min_dt
  FROM public.batches b
  LEFT JOIN public.purchase_invoice_receiving_allocations pira
    ON pira.batch_id = b.id
   AND pira.status = 'received'
  WHERE b.import_container_id IS NOT NULL
    AND COALESCE(b.is_active, true)
  GROUP BY b.import_container_id
),
batch_meta AS (
  SELECT b.id,
         b.current_stock,
         COALESCE(b.landed_cost_per_unit, b.cost_per_unit, b.import_price, 0) AS unit_cost,
         b.created_at::date AS created_dt,
         (
           SELECT MIN(pira.received_at::date)
           FROM public.purchase_invoice_receiving_allocations pira
           WHERE pira.batch_id = b.id
             AND pira.status = 'received'
         ) AS pira_dt,
         (
           SELECT MIN(dc.challan_date)
           FROM public.delivery_challan_items dci
           JOIN public.delivery_challans dc ON dc.id = dci.challan_id
           LEFT JOIN public.dc_batch_allocations dba ON dba.delivery_challan_item_id = dci.id
           WHERE dc.approval_status = 'approved'
             AND (dci.batch_id = b.id OR dba.batch_id = b.id)
         ) AS first_dc_dt,
         EXISTS (
           SELECT 1
           FROM public.inventory_transactions it
           WHERE it.batch_id = b.id
             AND it.transaction_type = 'purchase'
         ) AS has_pur_it
  FROM public.batches b
  WHERE COALESCE(b.is_active, true)
),
missing_dc_tx AS (
  SELECT COALESCE(dba.batch_id, dci.batch_id) AS batch_id,
         dc.challan_date AS tx_date,
         -COALESCE(dba.allocated_quantity, dci.quantity) AS qty
  FROM public.delivery_challans dc
  JOIN public.delivery_challan_items dci ON dci.challan_id = dc.id
  LEFT JOIN public.dc_batch_allocations dba ON dba.delivery_challan_item_id = dci.id
  WHERE dc.approval_status = 'approved'
    AND NOT EXISTS (
      SELECT 1
      FROM public.inventory_transactions it
      WHERE it.reference_type = 'delivery_challan'
        AND it.reference_id = dc.id
        AND it.batch_id = COALESCE(dba.batch_id, dci.batch_id)
    )
),
stock_as_of AS (
  SELECT bm.id,
         CASE
           WHEN LEAST(COALESCE(bm.pira_dt, bm.created_dt), bm.created_dt, COALESCE(bm.first_dc_dt, bm.created_dt)) > p_as_of_date THEN 0
           ELSE GREATEST(
             bm.current_stock
             - COALESCE((
                 SELECT SUM(it.quantity)
                 FROM public.inventory_transactions it
                 WHERE it.batch_id = bm.id
                   AND it.transaction_date > p_as_of_date
                   AND COALESCE(it.reference_type, '') <> 'historical_stock_repair'
               ), 0)
             - COALESCE((
                 SELECT SUM(md.qty)
                 FROM missing_dc_tx md
                 WHERE md.batch_id = bm.id
                   AND md.tx_date > p_as_of_date
               ), 0)
             - CASE
                 WHEN NOT bm.has_pur_it THEN COALESCE((
                   SELECT SUM(pira.received_quantity)
                   FROM public.purchase_invoice_receiving_allocations pira
                   WHERE pira.batch_id = bm.id
                     AND pira.status = 'received'
                     AND pira.received_at::date > p_as_of_date
                 ), 0)
                 ELSE 0
               END,
             0
           )
         END AS qty_as_of,
         bm.unit_cost
  FROM batch_meta bm
),
phys_current_cost AS (
  SELECT ROUND(COALESCE(SUM(ROUND(qty_as_of * unit_cost, 2)), 0), 2) AS val
  FROM stock_as_of
),
post_cost_adj AS (
  SELECT ROUND(
    COALESCE((
      SELECT SUM(jel.debit - jel.credit)
      FROM public.journal_entry_lines jel
      JOIN public.journal_entries je ON je.id = jel.journal_entry_id
      JOIN public.chart_of_accounts coa ON coa.id = jel.account_id AND coa.code = '1130'
      JOIN public.finance_expenses fe ON fe.id = je.reference_id
      JOIN container_min cm ON cm.import_container_id = fe.import_container_id
      WHERE je.source_module IN ('expense', 'expenses')
        AND fe.expense_category IN ('pib_import', 'import_broker')
        AND je.is_posted = true
        AND NOT COALESCE(je.is_reversed, false)
        AND NOT COALESCE(je.is_cancelled, false)
        AND je.entry_date > p_as_of_date
        AND cm.min_dt <= p_as_of_date
    ), 0)
    + COALESCE((
      SELECT SUM(jel.debit - jel.credit)
      FROM public.journal_entry_lines jel
      JOIN public.journal_entries je ON je.id = jel.journal_entry_id
      JOIN public.chart_of_accounts coa ON coa.id = jel.account_id AND coa.code = '1130'
      WHERE je.is_posted = true
        AND NOT COALESCE(je.is_reversed, false)
        AND NOT COALESCE(je.is_cancelled, false)
        AND je.entry_date > p_as_of_date
        AND (
          (
            je.source_module = 'purchase_invoice_fx_correction'
            AND COALESCE((
              SELECT pi.invoice_date
              FROM public.purchase_invoices pi
              WHERE pi.id = je.reference_id
            ), DATE '2026-09-29') <= p_as_of_date
          )
          OR (
            je.source_module IN (
              'landed_cost_inventory_reclass',
              'customs_duty_adjustment',
              'cogs_landed_cost_trueup',
              'legacy_cash_import_reclass',
              'inventory_rounding_adjustment'
            )
            AND CASE
              WHEN jel.description LIKE '%1st 20MT FCL%' THEN DATE '2025-09-26'
              WHEN jel.description LIKE '%EXP/25/292%' OR jel.description LIKE '%1st air%' THEN DATE '2025-11-18'
              WHEN jel.description LIKE '%2nd air%' THEN DATE '2025-12-30'
              WHEN jel.description LIKE '%2nd FCL%' THEN DATE '2026-01-14'
              WHEN jel.description LIKE '%3rd FCL%' THEN DATE '2026-02-23'
              WHEN jel.description LIKE '%Cefixime LCL%' THEN DATE '2026-05-02'
              WHEN jel.description LIKE '%Mixed container%' OR jel.description LIKE '%Diclofenac%' OR jel.description LIKE '%B108/2026%' THEN DATE '2026-06-09'
              WHEN jel.description LIKE '%Everest corn starch%' THEN DATE '2026-07-03'
              WHEN jel.description LIKE '%Pregabalin air%' THEN DATE '2026-08-04'
              WHEN jel.description LIKE '%HM000004/2627%' THEN DATE '2026-10-28'
              ELSE DATE '2025-09-26'
            END <= p_as_of_date
          )
        )
    ), 0),
    2
  ) AS val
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
    LEFT JOIN public.purchase_invoice_receiving_allocations pira
      ON pira.batch_id = b.id
     AND pira.status = 'received'
    WHERE b.import_container_id IS NOT NULL
      AND COALESCE(b.is_active, true)
    GROUP BY b.import_container_id
    HAVING MIN(LEAST(COALESCE(pira.received_at::date, b.created_at::date), b.created_at::date)) <= p_as_of_date
  )
  SELECT ROUND(COALESCE(SUM(GREATEST(pg.gl_duty - COALESCE(cb.batch_duty, 0), 0)), 0), 2) AS val
  FROM pib_gl pg
  LEFT JOIN cb ON cb.import_container_id = pg.import_container_id
)
SELECT p_as_of_date AS as_of_date,
       (SELECT val FROM gl_as_of) AS gl_1130_as_of,
       (SELECT val FROM phys_current_cost) AS physical_batch_valuation_current_cost,
       (SELECT val FROM post_cost_adj) AS post_date_cost_adjustments,
       ROUND((SELECT val FROM phys_current_cost) - (SELECT val FROM post_cost_adj), 2) AS physical_batch_valuation_as_of,
       (SELECT val FROM in_tr_as_of) AS in_transit_valuation_as_of,
       (SELECT val FROM nap_as_of) AS new_arrival_pending_as_of,
       ROUND(
         ((SELECT val FROM phys_current_cost) - (SELECT val FROM post_cost_adj))
         + (SELECT val FROM in_tr_as_of)
         + (SELECT val FROM nap_as_of),
         2
       ) AS total_supported_valuation_as_of,
       ROUND(
         (SELECT val FROM gl_as_of)
         - (
           ((SELECT val FROM phys_current_cost) - (SELECT val FROM post_cost_adj))
           + (SELECT val FROM in_tr_as_of)
           + (SELECT val FROM nap_as_of)
         ),
         2
       ) AS as_of_variance;
$function$;
