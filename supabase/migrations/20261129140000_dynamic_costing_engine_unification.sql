-- Complete Dynamic Costing, FX, Profitability & Approval Security Unification (Phases 1-14)
-- Non-destructive: updates engine functions, adds FX registry, P&L/FX reconciliation RPC,
-- approval security enforcement, and read-only dry-run audit RPC without mutating posted journals.

-- ============================================================================
-- PHASE 2: Authoritative Effective-Dated FX Rate Registry
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.fx_exchange_rates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  from_currency text NOT NULL,
  to_currency text NOT NULL DEFAULT 'IDR',
  effective_date date NOT NULL,
  rate_type text NOT NULL DEFAULT 'BCA_SELL',
  rate_source text NOT NULL DEFAULT 'BCA USD SELL',
  rate numeric(18, 6) NOT NULL CHECK (rate > 0),
  approval_status text NOT NULL DEFAULT 'pending' CHECK (approval_status IN ('pending', 'approved', 'rejected')),
  approved_by uuid REFERENCES auth.users(id),
  approved_at timestamptz,
  notes text,
  created_by uuid REFERENCES auth.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_fx_exchange_rate_pair_date_type UNIQUE (from_currency, to_currency, effective_date, rate_type)
);

ALTER TABLE public.fx_exchange_rates ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS fx_exchange_rates_select ON public.fx_exchange_rates;
CREATE POLICY fx_exchange_rates_select
  ON public.fx_exchange_rates FOR SELECT TO authenticated USING (true);

CREATE OR REPLACE FUNCTION public.get_approved_fx_rate(
  p_currency text,
  p_effective_date date,
  p_rate_type text DEFAULT 'BCA_SELL'
)
 RETURNS numeric
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_curr text := UPPER(TRIM(COALESCE(p_currency, '')));
  v_rate numeric;
BEGIN
  IF v_curr = '' THEN
    RAISE EXCEPTION 'Currency is required for FX rate lookup';
  END IF;
  IF v_curr = 'IDR' THEN
    RETURN 1::numeric;
  END IF;

  SELECT r.rate INTO v_rate
    FROM public.fx_exchange_rates r
   WHERE UPPER(r.from_currency) = v_curr
     AND UPPER(r.to_currency) = 'IDR'
     AND r.rate_type = COALESCE(NULLIF(TRIM(p_rate_type), ''), 'BCA_SELL')
     AND r.approval_status = 'approved'
     AND r.effective_date <= COALESCE(p_effective_date, CURRENT_DATE)
   ORDER BY r.effective_date DESC, r.approved_at DESC NULLS LAST
   LIMIT 1;

  IF v_rate IS NULL OR v_rate <= 0 THEN
    RAISE EXCEPTION 'Missing approved % FX rate for % on or before %',
      COALESCE(p_rate_type, 'BCA_SELL'), v_curr, COALESCE(p_effective_date, CURRENT_DATE)
      USING ERRCODE = 'P0001';
  END IF;

  RETURN v_rate;
END;
$function$;

-- ============================================================================
-- PHASE 4, 5 & 6: Remove Hard-Coded Batch Numbers, 2026-11-27 Gates & PIB NULL Auto-Inclusion
-- ============================================================================
CREATE OR REPLACE FUNCTION public.calculate_batch_direct_landed_cost(p_batch_id uuid)
 RETURNS numeric
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
  SELECT COALESCE(SUM(
    public.calculate_expense_landed_cost_amount(
      fe.expense_category,
      fe.amount,
      fe.ppn_amount,
      fe.stamp_duty_amount,
      fe.broker_items,
      fe.pib_bm_amount,
      fe.include_in_landed_cost,
      fe.approval_status,
      COALESCE(fe.expense_date, fe.created_at::date, CURRENT_DATE)
    )
  ), 0)
  FROM public.finance_expenses fe
  WHERE fe.batch_id = p_batch_id
    AND fe.approval_status = 'approved'
    AND fe.include_in_landed_cost = true
    AND fe.expense_category <> 'pib_import';
$function$;

CREATE OR REPLACE FUNCTION public.reallocate_container_costs(p_container_id uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_container record;
  v_shared_pool numeric;
  v_total_alloc_basis numeric := 0;
  v_method text;
  l record;
  v_batch_id uuid;
  v_batch_rec record;
  v_batch_cost numeric;
  v_layer_duty numeric;
  v_layer_shared numeric;
  v_total_landed numeric;
  v_affected_batches uuid[] := ARRAY[]::uuid[];
  total_val numeric;
  batch_cost numeric;
  v_new_unit_cost numeric;
  v_new_landed_unit_cost numeric;
  v_new_alloc numeric;
  v_old_unit_cost numeric;
BEGIN
  IF auth.role() = 'anon' THEN
    RAISE EXCEPTION 'Not authenticated' USING ERRCODE = '42501';
  ELSIF auth.role() = 'authenticated'
    AND NOT public.inventory_v1_actor_allowed(ARRAY['admin', 'accounts', 'warehouse']::text[]) THEN
    RAISE EXCEPTION 'Permission denied: role cannot reallocate container costs' USING ERRCODE = '42501';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('reallocate_container:' || p_container_id::text));

  SELECT id, allocation_method, import_date, created_at INTO v_container
    FROM public.import_containers
   WHERE id = p_container_id;

  IF NOT FOUND THEN RETURN; END IF;

  v_shared_pool := public.calculate_container_landed_cost_pool(p_container_id);
  v_method := COALESCE(v_container.allocation_method, 'invoice_value');

  -- Backfill import_container_id uniformly on all linked batches' layers
  UPDATE public.purchase_batch_cost_layers cl
     SET import_container_id = p_container_id
   WHERE cl.import_container_id IS NULL
     AND cl.batch_id IN (
       SELECT b.id FROM public.batches b WHERE b.import_container_id = p_container_id
     );

  -- Branch 1: Purchase cost layers exist for this container (authoritative FIFO layer basis)
  IF EXISTS (SELECT 1 FROM public.purchase_batch_cost_layers WHERE import_container_id = p_container_id) THEN
    IF v_method = 'quantity' THEN
      SELECT COALESCE(SUM(quantity), 0) INTO v_total_alloc_basis
        FROM public.purchase_batch_cost_layers
       WHERE import_container_id = p_container_id;
    ELSE
      SELECT COALESCE(SUM(
        COALESCE(NULLIF(cl.functional_unit_cost, 0), b.import_price, 0) * cl.quantity
      ), 0) INTO v_total_alloc_basis
        FROM public.purchase_batch_cost_layers cl
        JOIN public.batches b ON b.id = cl.batch_id
       WHERE cl.import_container_id = p_container_id;
    END IF;

    FOR l IN
      SELECT cl.id, cl.batch_id, cl.quantity,
             COALESCE(NULLIF(cl.functional_unit_cost, 0), b.import_price, 0) AS functional_unit_cost,
             b.duty_charges AS batch_duty,
             b.actual_duty_charges AS batch_actual_duty,
             b.exchange_rate_usd_to_idr AS batch_fx,
             COALESCE(b.cost_locked, false) AS cost_locked
        FROM public.purchase_batch_cost_layers cl
        JOIN public.batches b ON b.id = cl.batch_id
       WHERE cl.import_container_id = p_container_id
       ORDER BY cl.created_at, cl.id
       FOR UPDATE OF cl
    LOOP
      IF l.cost_locked THEN
        CONTINUE;
      END IF;

      IF v_total_alloc_basis > 0 THEN
        IF v_method = 'quantity' THEN
          v_layer_shared := ROUND(v_shared_pool * (l.quantity / v_total_alloc_basis), 2);
        ELSE
          v_layer_shared := ROUND(v_shared_pool * ((l.functional_unit_cost * l.quantity) / v_total_alloc_basis), 2);
        END IF;
      ELSE
        v_layer_shared := 0;
      END IF;

      -- Explicit source-backed batch duty only (never hard-coded batch numbers, never pib_import NULL fallback)
      IF COALESCE(l.batch_actual_duty, 0) > 0 THEN
        v_layer_duty := l.batch_actual_duty;
      ELSIF COALESCE(l.batch_duty, 0) > 0 THEN
        v_layer_duty := ROUND(l.batch_duty * l.quantity, 2);
      ELSE
        v_layer_duty := 0;
      END IF;

      v_total_landed := v_layer_duty + v_layer_shared;

      UPDATE public.purchase_batch_cost_layers
         SET functional_unit_cost = l.functional_unit_cost,
             functional_total_cost = ROUND(l.functional_unit_cost * l.quantity, 2),
             exchange_rate = COALESCE(NULLIF(l.batch_fx, 0), exchange_rate),
             landed_cost_amount = v_total_landed,
             final_functional_unit_cost = ROUND(l.functional_unit_cost + (v_total_landed / NULLIF(l.quantity, 0)), 8)
       WHERE id = l.id;
    END LOOP;

    FOR v_batch_id IN
      SELECT DISTINCT cl.batch_id
        FROM public.purchase_batch_cost_layers cl
       WHERE cl.import_container_id = p_container_id
    LOOP
      SELECT * INTO v_batch_rec FROM public.batches WHERE id = v_batch_id FOR UPDATE;
      IF NOT FOUND OR COALESCE(v_batch_rec.cost_locked, false) THEN CONTINUE; END IF;

      SELECT COALESCE(SUM(quantity * final_functional_unit_cost) / NULLIF(SUM(quantity), 0), 0)
        INTO v_batch_cost
        FROM public.purchase_batch_cost_layers
       WHERE batch_id = v_batch_id;

      v_new_unit_cost := ROUND(v_batch_cost, 8);
      v_new_landed_unit_cost := ROUND(v_batch_cost, 8);
      v_old_unit_cost := ROUND(COALESCE(v_batch_rec.cost_per_unit, v_batch_rec.landed_cost_per_unit, 0), 8);

      SELECT COALESCE(SUM(landed_cost_amount), 0) INTO v_new_alloc
        FROM public.purchase_batch_cost_layers
       WHERE batch_id = v_batch_id;

      UPDATE public.batches b
         SET cost_per_unit = v_new_unit_cost,
             landed_cost_per_unit = v_new_landed_unit_cost,
             final_landed_cost = ROUND(v_batch_cost * COALESCE(import_quantity, 1), 2),
             import_cost_allocated = ROUND(v_new_alloc - COALESCE(b.actual_duty_charges, b.duty_charges * b.import_quantity, 0), 2),
             updated_at = now()
       WHERE id = v_batch_id;

      IF v_new_unit_cost IS DISTINCT FROM v_old_unit_cost THEN
        v_affected_batches := array_append(v_affected_batches, v_batch_id);
      END IF;
    END LOOP;

    FOREACH v_batch_id IN ARRAY v_affected_batches LOOP
      PERFORM public.propagate_batch_cost_change(v_batch_id);
    END LOOP;

    RETURN;
  END IF;

  -- Branch 2: Value/quantity-weighted allocation for containers without layers yet
  IF v_method = 'quantity' THEN
    SELECT COALESCE(SUM(COALESCE(import_quantity, 0)), 0)
      INTO total_val
      FROM public.batches
     WHERE import_container_id = p_container_id;
  ELSE
    SELECT COALESCE(SUM(COALESCE(import_price, 0) * COALESCE(import_quantity, 0)), 0)
      INTO total_val
      FROM public.batches
     WHERE import_container_id = p_container_id;
  END IF;

  IF total_val <= 0 THEN RETURN; END IF;

  FOR l IN
    SELECT id, import_price, import_quantity, duty_charges, actual_duty_charges,
           freight_charges, other_charges, landed_cost_per_unit, cost_per_unit,
           import_cost_allocated, COALESCE(cost_locked, false) AS cost_locked
      FROM public.batches
     WHERE import_container_id = p_container_id
     FOR UPDATE
  LOOP
    IF l.cost_locked THEN CONTINUE; END IF;

    IF v_method = 'quantity' THEN
      batch_cost := v_shared_pool * COALESCE(l.import_quantity, 0) / total_val;
    ELSE
      batch_cost := v_shared_pool * (COALESCE(l.import_price, 0) * COALESCE(l.import_quantity, 0)) / total_val;
    END IF;

    v_new_alloc := ROUND(batch_cost, 2);
    v_new_unit_cost := ROUND(
      COALESCE(l.import_price, 0)
      + COALESCE(l.duty_charges, 0)
      + COALESCE(l.freight_charges, 0) / NULLIF(l.import_quantity, 0)
      + COALESCE(l.other_charges, 0) / NULLIF(l.import_quantity, 0)
      + batch_cost / NULLIF(l.import_quantity, 0),
      8
    );
    v_new_landed_unit_cost := v_new_unit_cost;
    v_old_unit_cost := ROUND(COALESCE(l.cost_per_unit, l.landed_cost_per_unit, 0), 8);

    UPDATE public.batches
       SET import_cost_allocated = v_new_alloc,
           final_landed_cost = ROUND((COALESCE(l.import_price, 0) + COALESCE(l.duty_charges, 0)) * COALESCE(l.import_quantity, 0) + COALESCE(l.freight_charges, 0) + COALESCE(l.other_charges, 0) + batch_cost, 2),
           landed_cost_per_unit = v_new_landed_unit_cost,
           cost_per_unit = v_new_unit_cost,
           updated_at = now()
     WHERE id = l.id;

    IF v_new_unit_cost IS DISTINCT FROM v_old_unit_cost THEN
      v_affected_batches := array_append(v_affected_batches, l.id);
    END IF;
  END LOOP;

  FOREACH v_batch_id IN ARRAY v_affected_batches LOOP
    PERFORM public.propagate_batch_cost_change(v_batch_id);
  END LOOP;
END;
$function$;

CREATE OR REPLACE FUNCTION public.recalculate_batch_landed_cost(p_batch_id uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_direct_cost numeric;
  v_b record;
  v_new_unit_cost numeric;
  v_old_unit_cost numeric;
BEGIN
  SELECT * INTO v_b FROM public.batches WHERE id = p_batch_id FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;

  IF v_b.import_container_id IS NOT NULL THEN
    PERFORM public.reallocate_container_costs(v_b.import_container_id);
    RETURN;
  END IF;

  IF COALESCE(v_b.cost_locked, false) THEN
    RETURN;
  END IF;

  v_direct_cost := ROUND(public.calculate_batch_direct_landed_cost(p_batch_id), 2);
  v_new_unit_cost := ROUND(
    COALESCE(v_b.import_price, 0)
    + COALESCE(v_b.duty_charges, 0)
    + COALESCE(v_b.freight_charges, 0) / NULLIF(v_b.import_quantity, 0)
    + COALESCE(v_b.other_charges, 0) / NULLIF(v_b.import_quantity, 0)
    + v_direct_cost / NULLIF(v_b.import_quantity, 0),
    8
  );
  v_old_unit_cost := ROUND(COALESCE(v_b.landed_cost_per_unit, v_b.cost_per_unit, 0), 8);

  UPDATE public.batches
     SET import_cost_allocated = v_direct_cost,
         final_landed_cost = ROUND((COALESCE(v_b.import_price, 0) + COALESCE(v_b.duty_charges, 0)) * COALESCE(v_b.import_quantity, 0) + COALESCE(v_b.freight_charges, 0) + COALESCE(v_b.other_charges, 0) + v_direct_cost, 2),
         landed_cost_per_unit = v_new_unit_cost,
         cost_per_unit = v_new_unit_cost,
         updated_at = now()
   WHERE id = p_batch_id;

  IF v_new_unit_cost IS DISTINCT FROM v_old_unit_cost THEN
    PERFORM public.propagate_batch_cost_change(p_batch_id);
  END IF;
END;
$function$;

-- ============================================================================
-- PHASE 11 & 12: Full Financial P&L and FX (4930 / 7300) Reconciliation RPC
-- ============================================================================
CREATE OR REPLACE FUNCTION public.get_financial_pnl_and_fx_reconciliation(p_start_date date, p_end_date date)
 RETURNS jsonb
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
WITH gl_lines AS (
  SELECT coa.code,
         coa.name,
         LEFT(coa.code, 1) AS acct_class,
         SUM(jel.debit) AS debit,
         SUM(jel.credit) AS credit,
         SUM(jel.credit - jel.debit) AS net_cr_minus_dr
  FROM public.journal_entry_lines jel
  JOIN public.journal_entries je ON je.id = jel.journal_entry_id
  JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
  WHERE je.is_posted = true
    AND NOT COALESCE(je.is_reversed, false)
    AND NOT COALESCE(je.is_cancelled, false)
    AND je.entry_date BETWEEN p_start_date AND p_end_date
    AND LEFT(coa.code, 1) IN ('4', '5', '6', '7')
  GROUP BY coa.code, coa.name, LEFT(coa.code, 1)
),
fx_revals AS (
  SELECT COALESCE(SUM(total_gain_loss), 0) AS posted_revaluation_net
  FROM public.fx_revaluations
  WHERE status = 'posted'
    AND revaluation_date BETWEEN p_start_date AND p_end_date
)
SELECT jsonb_build_object(
  'period_start', p_start_date,
  'period_end', p_end_date,
  'sales_revenue_gl', COALESCE((SELECT SUM(net_cr_minus_dr) FROM gl_lines WHERE acct_class = '4' AND code <> '4930'), 0),
  'cogs_5100_gl', COALESCE((SELECT SUM(-net_cr_minus_dr) FROM gl_lines WHERE code = '5100'), 0),
  'other_cost_of_sales_5xxx_gl', COALESCE((SELECT SUM(-net_cr_minus_dr) FROM gl_lines WHERE acct_class = '5' AND code <> '5100'), 0),
  'operating_expenses_6xxx_gl', COALESCE((SELECT SUM(-net_cr_minus_dr) FROM gl_lines WHERE acct_class = '6'), 0),
  'fx_gain_4930_gl', COALESCE((SELECT SUM(net_cr_minus_dr) FROM gl_lines WHERE code = '4930'), 0),
  'fx_loss_7300_gl', COALESCE((SELECT SUM(-net_cr_minus_dr) FROM gl_lines WHERE code = '7300'), 0),
  'net_fx_gl', COALESCE((SELECT SUM(net_cr_minus_dr) FROM gl_lines WHERE code IN ('4930', '7300')), 0),
  'other_expenses_7xxx_gl', COALESCE((SELECT SUM(-net_cr_minus_dr) FROM gl_lines WHERE acct_class = '7' AND code <> '7300'), 0),
  'gl_net_income', COALESCE((SELECT SUM(net_cr_minus_dr) FROM gl_lines), 0),
  'posted_fx_revaluations_total', (SELECT posted_revaluation_net FROM fx_revals)
);
$function$;

-- ============================================================================
-- PHASE 13: Harden Residual Approval Security
-- ============================================================================
ALTER TABLE public.reconciliation_residual_approvals
  ALTER COLUMN approved_by SET NOT NULL;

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
BEGIN
  IF TG_OP IN ('UPDATE', 'DELETE') THEN
    RAISE EXCEPTION 'Residual approvals are immutable and cannot be modified or deleted'
      USING ERRCODE = '42501';
  END IF;

  IF auth.role() = 'anon' THEN
    RAISE EXCEPTION 'Not authenticated' USING ERRCODE = '42501';
  END IF;

  IF auth.role() = 'authenticated' THEN
    v_actor_id := auth.uid();
    IF v_actor_id IS NULL THEN
      RAISE EXCEPTION 'Authenticated user ID required for residual approval' USING ERRCODE = '42501';
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM public.user_profiles up
       WHERE up.id = v_actor_id
         AND up.is_active = true
         AND up.role IN ('admin', 'accounts', 'auditor_ca')
    ) THEN
      RAISE EXCEPTION 'Permission denied: user role is not authorized to approve reconciliation residuals'
        USING ERRCODE = '42501';
    END IF;
    IF NEW.approved_by IS DISTINCT FROM v_actor_id THEN
      RAISE EXCEPTION 'approved_by must match the authenticated approver' USING ERRCODE = '42501';
    END IF;
  END IF;

  IF NEW.approved_by IS NULL THEN
    RAISE EXCEPTION 'approved_by cannot be NULL' USING ERRCODE = '23502';
  END IF;

  IF NEW.reconciliation_type = 'gl_5100_cogs' THEN
    IF NEW.period_start IS NULL OR NEW.period_end IS NULL THEN
      RAISE EXCEPTION 'period_start and period_end are required for gl_5100_cogs residual approval (global offsets are forbidden)'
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
    SELECT COALESCE(remaining_historical_variance, 0) INTO v_live_residual
      FROM public.inventory_gl_valuation_reconciliation
     LIMIT 1;
    IF ABS(COALESCE(v_live_residual, 0) - NEW.residual_amount) > 0.01 THEN
      RAISE EXCEPTION 'Approval rejected: submitted residual (%) does not match live calculated GL 1130 variance (%)',
        NEW.residual_amount, v_live_residual
        USING ERRCODE = 'P0001';
    END IF;
  END IF;

  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS trg_enforce_residual_approval_security ON public.reconciliation_residual_approvals;
CREATE TRIGGER trg_enforce_residual_approval_security
  BEFORE INSERT OR UPDATE OR DELETE
  ON public.reconciliation_residual_approvals
  FOR EACH ROW
  EXECUTE FUNCTION public.trg_enforce_residual_approval_security();

DROP POLICY IF EXISTS reconciliation_residual_approvals_insert ON public.reconciliation_residual_approvals;
CREATE POLICY reconciliation_residual_approvals_insert
  ON public.reconciliation_residual_approvals
  FOR INSERT
  TO authenticated
  WITH CHECK (
    approved_by = auth.uid()
    AND EXISTS (
      SELECT 1 FROM public.user_profiles up
       WHERE up.id = auth.uid()
         AND up.is_active = true
         AND up.role IN ('admin', 'accounts', 'auditor_ca')
    )
  );

-- ============================================================================
-- PHASE 14: Read-Only Dry-Run Audit Across All Containers
-- ============================================================================
CREATE OR REPLACE FUNCTION public.dry_run_dynamic_costing_reconciliation()
 RETURNS TABLE(
   container_id uuid,
   container_ref text,
   import_date date,
   other_import_costs numeric,
   supported_pool numeric,
   current_layer_landed_sum numeric,
   pool_vs_layer_diff numeric,
   batch_count bigint,
   layer_count bigint,
   unsupported_other_import_costs numeric
 )
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
SELECT ic.id AS container_id,
       ic.container_ref,
       ic.import_date,
       COALESCE(ic.other_import_costs, 0) AS other_import_costs,
       public.calculate_container_landed_cost_pool(ic.id) AS supported_pool,
       COALESCE((SELECT SUM(l.landed_cost_amount) FROM public.purchase_batch_cost_layers l WHERE l.import_container_id = ic.id), 0) AS current_layer_landed_sum,
       public.calculate_container_landed_cost_pool(ic.id)
         - COALESCE((SELECT SUM(l.landed_cost_amount) FROM public.purchase_batch_cost_layers l WHERE l.import_container_id = ic.id), 0) AS pool_vs_layer_diff,
       (SELECT COUNT(*) FROM public.batches b WHERE b.import_container_id = ic.id) AS batch_count,
       (SELECT COUNT(*) FROM public.purchase_batch_cost_layers l WHERE l.import_container_id = ic.id) AS layer_count,
       CASE
         WHEN COALESCE(ic.import_date, ic.created_at::date) < DATE '2026-11-27' THEN COALESCE(ic.other_import_costs, 0)
         ELSE 0::numeric
       END AS unsupported_other_import_costs
FROM public.import_containers ic
ORDER BY ic.import_date NULLS LAST, ic.container_ref;
$function$;
