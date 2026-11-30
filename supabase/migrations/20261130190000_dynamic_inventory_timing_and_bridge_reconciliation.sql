-- Migration: Dynamic Inventory GL Reconciliation (Timing & Bridge Attribution)
--
-- Scope:
--   * Reporting function only: public.get_inventory_reconciliation_as_of(date).
--   * Zero changes to journal_entries, batches, sales_invoice_items, or stock.
--   * Dynamically computes delivery-vs-invoice timing cutoffs and neutralized
--     historical bridge entries from actual source dates and journal metadata,
--     with zero hardcoded invoice, journal, container, or batch IDs.

CREATE OR REPLACE FUNCTION public.get_inventory_reconciliation_as_of(p_as_of_date date)
RETURNS TABLE(
  as_of_date date,
  gl_1130_as_of numeric,
  physical_batch_valuation_as_of numeric,
  post_date_cost_adjustments numeric,
  in_transit_valuation_as_of numeric,
  new_arrival_pending_as_of numeric,
  total_supported_valuation_as_of numeric,
  invoices_posted_not_delivered_as_of numeric,
  delivered_not_posted_as_of numeric,
  delivery_invoice_timing_bridge_as_of numeric,
  unneutralized_migration_bridge_as_of numeric,
  invoice_vs_container_cogs_delta_as_of numeric,
  reconciled_gl_benchmark_as_of numeric,
  net_unexplained_variance numeric
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
WITH base_val AS (
  SELECT * FROM public.get_inventory_valuation_as_of(p_as_of_date)
),
si_cogs_je AS (
  -- First COGS posting date and cumulative 1130 COGS credit per sales invoice
  -- (excluding cancelled/reversed journals and cancelled invoices).
  SELECT
    je.reference_id AS sales_invoice_id,
    MIN(je.entry_date) FILTER (WHERE je.source_module = 'sales_invoice_cogs') AS cogs_je_date,
    SUM(CASE WHEN je.entry_date <= p_as_of_date THEN (jel.credit - jel.debit) ELSE 0 END) AS gl_1130_cr_as_of
  FROM public.journal_entries je
  JOIN public.journal_entry_lines jel ON jel.journal_entry_id = je.id
  JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
  WHERE coa.code = '1130'
    AND je.is_posted = true
    AND NOT COALESCE(je.is_reversed, false)
    AND NOT COALESCE(je.is_cancelled, false)
    AND je.reference_id IS NOT NULL
    AND je.source_module IN (
      'sales_invoice_cogs',
      'sales_invoice_cogs_adjustment',
      'sales_invoice_cogs_cancellation',
      'historical_cogs_correction',
      'historical_cogs_duplicate_reversal',
      'historical_cogs_correction_reversal',
      'historical_cogs_final_correction',
      'historical_cogs_final_correction_fix'
    )
  GROUP BY je.reference_id
),
active_si_items AS (
  -- Active (non-cancelled) sales invoice lines with physical delivery date
  -- (approved delivery challan date, falling back to invoice date) and COGS JE date.
  SELECT
    si.id AS sales_invoice_id,
    COALESCE(dc.challan_date, si.invoice_date) AS delivery_date,
    scj.cogs_je_date,
    COALESCE(sii.cogs_total_cost, 0)::numeric AS line_cogs
  FROM public.sales_invoice_items sii
  JOIN public.sales_invoices si ON si.id = sii.invoice_id
  LEFT JOIN public.delivery_challan_items dci ON dci.id = sii.delivery_challan_item_id
  LEFT JOIN public.delivery_challans dc
    ON dc.id = dci.challan_id
   AND dc.approval_status = 'approved'
  LEFT JOIN si_cogs_je scj ON scj.sales_invoice_id = si.id
  WHERE NOT EXISTS (
      SELECT 1
      FROM public.journal_entries je_cancel
      WHERE je_cancel.reference_id = si.id
        AND je_cancel.source_module IN ('sales_invoice_cancellation', 'sales_invoice_cogs_cancellation')
        AND je_cancel.is_posted = true
    )
),
timing_bridge AS (
  SELECT
    ROUND(COALESCE(SUM(line_cogs) FILTER (
      WHERE cogs_je_date IS NOT NULL
        AND cogs_je_date <= p_as_of_date
        AND delivery_date > p_as_of_date
    ), 0), 2) AS inv_posted_not_deliv,
    ROUND(COALESCE(SUM(line_cogs) FILTER (
      WHERE delivery_date <= p_as_of_date
        AND (cogs_je_date IS NULL OR cogs_je_date > p_as_of_date)
    ), 0), 2) AS deliv_not_posted
  FROM active_si_items
),
bridge_modules AS (
  -- Identify temporary historical migration bridge source modules generically:
  -- non-operational valuation/neutralization modules whose lifetime net 1130 impact is 0.
  SELECT 1 AS is_neutralized
  FROM public.journal_entries je
  JOIN public.journal_entry_lines jel ON jel.journal_entry_id = je.id
  JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
  WHERE coa.code = '1130'
    AND je.is_posted = true
    AND NOT COALESCE(je.is_reversed, false)
    AND NOT COALESCE(je.is_cancelled, false)
    AND je.source_module IN ('historical_inventory_valuation', 'historical_inventory_bridge_neutralization')
  HAVING ABS(COALESCE(SUM(jel.debit - jel.credit), 0)) < 0.01
),
migration_bridge AS (
  SELECT
    ROUND(COALESCE(SUM(jel.debit - jel.credit), 0), 2) AS unneutralized_val
  FROM public.journal_entries je
  JOIN public.journal_entry_lines jel ON jel.journal_entry_id = je.id
  JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
  WHERE coa.code = '1130'
    AND je.is_posted = true
    AND NOT COALESCE(je.is_reversed, false)
    AND NOT COALESCE(je.is_cancelled, false)
    AND je.entry_date <= p_as_of_date
    AND je.source_module IN ('historical_inventory_valuation', 'historical_inventory_bridge_neutralization')
    AND EXISTS (SELECT 1 FROM bridge_modules)
),
sii_vs_gl AS (
  SELECT
    ROUND(COALESCE(SUM(si_tot.sii_cogs - scj.gl_1130_cr_as_of), 0), 2) AS delta_val
  FROM si_cogs_je scj
  JOIN (
    SELECT sales_invoice_id, SUM(line_cogs) AS sii_cogs
    FROM active_si_items
    GROUP BY sales_invoice_id
  ) si_tot ON si_tot.sales_invoice_id = scj.sales_invoice_id
  WHERE scj.cogs_je_date IS NOT NULL
    AND scj.cogs_je_date <= p_as_of_date
)
SELECT
  bv.as_of_date,
  bv.gl_1130_as_of,
  bv.physical_batch_valuation_as_of,
  bv.post_date_cost_adjustments,
  bv.in_transit_valuation_as_of,
  bv.new_arrival_pending_as_of,
  bv.total_supported_valuation_as_of,
  tb.inv_posted_not_deliv AS invoices_posted_not_delivered_as_of,
  tb.deliv_not_posted AS delivered_not_posted_as_of,
  ROUND(tb.deliv_not_posted - tb.inv_posted_not_deliv, 2) AS delivery_invoice_timing_bridge_as_of,
  mb.unneutralized_val AS unneutralized_migration_bridge_as_of,
  svg.delta_val AS invoice_vs_container_cogs_delta_as_of,
  ROUND(
    bv.total_supported_valuation_as_of
    + (tb.deliv_not_posted - tb.inv_posted_not_deliv)
    + mb.unneutralized_val,
    2
  ) AS reconciled_gl_benchmark_as_of,
  ROUND(
    bv.gl_1130_as_of
    - (
      bv.total_supported_valuation_as_of
      + (tb.deliv_not_posted - tb.inv_posted_not_deliv)
      + mb.unneutralized_val
    ),
    2
  ) AS net_unexplained_variance
FROM base_val bv
CROSS JOIN timing_bridge tb
CROSS JOIN migration_bridge mb
CROSS JOIN sii_vs_gl svg;
$function$;
