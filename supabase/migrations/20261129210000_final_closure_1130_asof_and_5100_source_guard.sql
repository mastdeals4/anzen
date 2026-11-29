-- Final Closure: Genuine Historical GL 1130 As-Of Valuation & Strict GL 5100 Source Guard
-- 1. Reconstructs physical stock, post-date cost adjustments, in-transit stock, and pending PIB duty genuinely as of p_as_of_date.
-- 2. Restricts gl_5100_cogs residual approvals to cogs_landed_cost_trueup journals with underlying cogs_trueup_allocations rows.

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
    AND je.source_module IN (
      'purchase_invoice_fx_correction',
      'landed_cost_inventory_reclass',
      'customs_duty_adjustment',
      'cogs_landed_cost_trueup'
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

CREATE OR REPLACE FUNCTION public.get_inventory_1130_as_of_variance(p_as_of_date date)
 RETURNS numeric
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
SELECT as_of_variance
FROM public.get_inventory_valuation_as_of(p_as_of_date);
$function$;

CREATE OR REPLACE FUNCTION public.trg_enforce_residual_approval_security()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_actor_id uuid;
  v_live_summary jsonb;
  v_live_residual numeric;
  v_je_id uuid;
  v_je_source text;
  v_je_5100_net numeric;
  v_je_alloc_count int;
  v_je_alloc_sum numeric;
  v_je_residual numeric;
BEGIN
  IF TG_OP IN ('UPDATE', 'DELETE') THEN
    RAISE EXCEPTION 'Residual approvals are immutable and cannot be modified or deleted'
      USING ERRCODE = '42501';
  END IF;

  IF auth.role() = 'anon' THEN
    RAISE EXCEPTION 'Not authenticated' USING ERRCODE = '42501';
  END IF;

  IF NEW.approved_by IS NULL THEN
    RAISE EXCEPTION 'approved_by cannot be NULL' USING ERRCODE = '23502';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.user_profiles up
     WHERE up.id = NEW.approved_by
       AND up.is_active = true
       AND up.role IN ('admin', 'accounts', 'auditor_ca')
  ) THEN
    RAISE EXCEPTION 'Permission denied: approved_by does not hold an authorized financial approver role'
      USING ERRCODE = '42501';
  END IF;

  IF auth.role() = 'authenticated' THEN
    v_actor_id := auth.uid();
    IF v_actor_id IS NULL OR NEW.approved_by IS DISTINCT FROM v_actor_id THEN
      RAISE EXCEPTION 'approved_by must match the authenticated approver' USING ERRCODE = '42501';
    END IF;
  END IF;

  IF NEW.reconciliation_type = 'gl_5100_cogs' THEN
    IF NEW.period_start IS NULL OR NEW.period_end IS NULL THEN
      RAISE EXCEPTION 'period_start and period_end are required for gl_5100_cogs residual approval (global offsets are forbidden)'
        USING ERRCODE = 'P0001';
    END IF;
    IF NULLIF(TRIM(COALESCE(NEW.journal_entry_number, '')), '') IS NULL THEN
      RAISE EXCEPTION 'journal_entry_number is required for gl_5100_cogs residual approval'
        USING ERRCODE = 'P0001';
    END IF;

    SELECT je.id, je.source_module, COALESCE(SUM(jel.debit - jel.credit), 0)
      INTO v_je_id, v_je_source, v_je_5100_net
      FROM public.journal_entries je
      JOIN public.journal_entry_lines jel ON jel.journal_entry_id = je.id
      JOIN public.chart_of_accounts coa ON coa.id = jel.account_id AND coa.code = '5100'
     WHERE je.entry_number = NEW.journal_entry_number
       AND je.is_posted = true
       AND NOT COALESCE(je.is_reversed, false)
       AND NOT COALESCE(je.is_cancelled, false)
       AND je.entry_date BETWEEN NEW.period_start AND NEW.period_end
     GROUP BY je.id, je.source_module;

    IF v_je_id IS NULL THEN
      RAISE EXCEPTION 'Approval rejected: journal_entry_number % is not a posted 5100 entry within %..%',
        NEW.journal_entry_number, NEW.period_start, NEW.period_end
        USING ERRCODE = 'P0001';
    END IF;

    IF v_je_source IS DISTINCT FROM 'cogs_landed_cost_trueup' THEN
      RAISE EXCEPTION 'Approval rejected: journal % has source_module "%" (only cogs_landed_cost_trueup entries with allocation records may back GL 5100 residual approvals)',
        NEW.journal_entry_number, COALESCE(v_je_source, 'NULL')
        USING ERRCODE = 'P0001';
    END IF;

    SELECT COUNT(*)::int, COALESCE(SUM(cta.allocated_amount), 0)
      INTO v_je_alloc_count, v_je_alloc_sum
      FROM public.cogs_trueup_allocations cta
     WHERE cta.journal_entry_id = v_je_id;

    IF v_je_alloc_count = 0 THEN
      RAISE EXCEPTION 'Approval rejected: journal % has no underlying cogs_trueup_allocations records',
        NEW.journal_entry_number
        USING ERRCODE = 'P0001';
    END IF;

    v_je_residual := v_je_alloc_sum - v_je_5100_net;
    IF ABS(v_je_residual - NEW.residual_amount) > 0.01 THEN
      RAISE EXCEPTION 'Approval rejected: submitted residual (%) does not match journal % specific residual (%)',
        NEW.residual_amount, NEW.journal_entry_number, v_je_residual
        USING ERRCODE = 'P0001';
    END IF;

    SELECT public.get_sales_profitability_summary(NEW.period_start, NEW.period_end) INTO v_live_summary;
    v_live_residual := COALESCE((v_live_summary->'company'->>'gl_cogs_variance')::numeric, 0);
    IF ABS(v_live_residual - NEW.residual_amount) > 0.01 THEN
      RAISE EXCEPTION 'Approval rejected: submitted residual (%) does not match live calculated GL 5100 variance (%)',
        NEW.residual_amount, v_live_residual
        USING ERRCODE = 'P0001';
    END IF;
  ELSIF NEW.reconciliation_type = 'gl_1130_inventory' THEN
    IF NULLIF(TRIM(COALESCE(NEW.reason, '')), '') IS NULL OR NEW.period_end IS NULL THEN
      RAISE EXCEPTION 'period_end (as-of date) and reason are required for gl_1130_inventory residual approval (uncontrolled global offsets forbidden)'
        USING ERRCODE = 'P0001';
    END IF;
    v_live_residual := public.get_inventory_1130_as_of_variance(NEW.period_end);
    IF ABS(COALESCE(v_live_residual, 0) - NEW.residual_amount) > 0.01 THEN
      RAISE EXCEPTION 'Approval rejected: submitted residual (%) does not match as-of % GL 1130 variance (%)',
        NEW.residual_amount, NEW.period_end, v_live_residual
        USING ERRCODE = 'P0001';
    END IF;
  END IF;

  RETURN NEW;
END;
$function$;
