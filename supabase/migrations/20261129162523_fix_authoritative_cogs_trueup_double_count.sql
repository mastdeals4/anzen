CREATE OR REPLACE FUNCTION public.get_authoritative_sales_line_cogs(p_start_date date, p_end_date date)
 RETURNS TABLE(line_id uuid, invoice_id uuid, product_id uuid, batch_id uuid, quantity numeric, authoritative_cogs numeric, authoritative_unit_cogs numeric, resolution_tier text, invoice_line_count bigint, invoice_product_count bigint, posted_invoice_cogs numeric, base_line_cost numeric, reconciliation_difference numeric)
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
    AND NOT (
      je.reference_id IS NOT DISTINCT FROM cta.sales_invoice_id
      AND (
        je.source_module IN ('sales_invoice_cogs', 'sales_invoice_cogs_adjustment')
        OR je.source_module IN ('historical_cogs_correction', 'historical_cogs_final_correction')
        OR je.source_module LIKE 'historical_cogs%'
        OR je.source_module LIKE '%cogs%'
      )
    )
  GROUP BY cta.sales_invoice_id
), trueup_item_cogs AS (
  SELECT cta.sales_invoice_item_id AS line_id,
         SUM(cta.allocated_amount) AS trueup_item_amount
  FROM public.cogs_trueup_allocations cta
  JOIN public.journal_entries je ON je.id = cta.journal_entry_id
  WHERE je.is_posted = true
    AND NOT COALESCE(je.is_reversed, false)
    AND NOT COALESCE(je.is_cancelled, false)
    AND NOT (
      je.reference_id IS NOT DISTINCT FROM cta.sales_invoice_id
      AND (
        je.source_module IN ('sales_invoice_cogs', 'sales_invoice_cogs_adjustment')
        OR je.source_module IN ('historical_cogs_correction', 'historical_cogs_final_correction')
        OR je.source_module LIKE 'historical_cogs%'
        OR je.source_module LIKE '%cogs%'
      )
    )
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
         SUM(snapshot_cogs) AS snapshot_invoice_cogs,
         COUNT(*) FILTER (WHERE snapshot_cogs IS NULL) AS snapshot_missing_lines,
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
         ie.snapshot_invoice_cogs,
         ie.snapshot_missing_lines,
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
           WHEN c.snapshot_cogs IS NOT NULL
             AND c.snapshot_missing_lines = 0
             AND c.invoice_posted_cogs IS NOT NULL
             AND ABS(c.snapshot_invoice_cogs - c.invoice_posted_cogs) <= 0.05
             THEN c.snapshot_cogs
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
         WHEN r.snapshot_cogs IS NOT NULL AND r.authoritative_cogs IS NOT NULL
              AND r.authoritative_cogs <> r.snapshot_cogs THEN 'snapshot_with_trueup'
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
$function$
;
