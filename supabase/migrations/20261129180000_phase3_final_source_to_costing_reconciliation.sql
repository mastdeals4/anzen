-- Phase 3: Final Source-to-Costing Reconciliation
-- 1. Enforce approved FX rate lookup on new/unposted foreign-currency Purchase Invoices and link fx_rate_id.
-- 2. Add immutable locked_batch_recalculation_audit table and require authenticated accountable actor + reason.
-- 3. Fix multi-layer batch duty allocation in reallocate_container_costs() so batch duty is split across layers, never duplicated.
-- 4. Normalize dry_run_dynamic_costing_reconciliation() to separate shared pool vs direct batch duty.
-- 5. Tighten get_sales_profitability_summary() residual approval filters to exact JE + exact period/as-of scope.

-- ============================================================================
-- 1. Link purchase_invoices.fx_rate_id and enforce approved FX on new postings
-- ============================================================================
ALTER TABLE public.purchase_invoices
  ADD COLUMN IF NOT EXISTS fx_rate_id uuid REFERENCES public.fx_exchange_rates(id);

-- Link existing historical foreign-currency PIs to their historical_recorded FX record (preserving provenance)
UPDATE public.purchase_invoices pi
   SET fx_rate_id = fx.id
  FROM public.fx_exchange_rates fx
 WHERE pi.fx_rate_id IS NULL
   AND UPPER(COALESCE(pi.currency, 'IDR')) <> 'IDR'
   AND UPPER(fx.from_currency) = UPPER(pi.currency)
   AND fx.to_currency = 'IDR'
   AND fx.effective_date = pi.invoice_date
   AND fx.rate_type = 'PI_HISTORICAL'
   AND fx.approval_status = 'historical_recorded';

CREATE OR REPLACE FUNCTION public.post_purchase_invoice_journal()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_je_id uuid; v_ap uuid; v_ppn uuid; v_account uuid; v_line int := 1;
  v_item record; v_currency text := upper(coalesce(NEW.currency,'IDR'));
  v_rate numeric := case when v_currency='IDR' then 1 else coalesce(NEW.exchange_rate,0) end;
  v_fx_rec record;
  v_items numeric := 0; v_tax numeric := coalesce(NEW.tax_amount,0);
  v_total numeric := coalesce(NEW.total_amount,0);
BEGIN
  IF NEW.journal_entry_id IS NOT NULL THEN RETURN NEW; END IF;
  IF NOT (TG_OP='INSERT' OR (TG_OP='UPDATE' AND OLD.journal_entry_id IS NULL AND NEW.status IN ('unpaid','partial','paid'))) THEN RETURN NEW; END IF;

  IF v_currency <> 'IDR' THEN
    SELECT id, rate INTO v_fx_rec
      FROM public.fx_exchange_rates
     WHERE UPPER(from_currency) = v_currency
       AND UPPER(to_currency) = 'IDR'
       AND approval_status = 'approved'
       AND effective_date <= COALESCE(NEW.invoice_date, CURRENT_DATE)
     ORDER BY effective_date DESC, approved_at DESC NULLS LAST
     LIMIT 1;

    IF v_fx_rec.id IS NULL OR COALESCE(v_fx_rec.rate, 0) <= 0 THEN
      RAISE EXCEPTION 'Missing approved FX rate for % on or before % (unapproved manual rates are not permitted)',
        v_currency, COALESCE(NEW.invoice_date, CURRENT_DATE)
        USING ERRCODE = 'P0001';
    END IF;

    IF COALESCE(v_rate, 0) > 0 AND ABS(v_rate - v_fx_rec.rate) > 0.0001 THEN
      RAISE EXCEPTION 'Purchase invoice % exchange rate (%) does not match approved FX rate (%) for % on %',
        NEW.invoice_number, v_rate, v_fx_rec.rate, v_currency, COALESCE(NEW.invoice_date, CURRENT_DATE)
        USING ERRCODE = 'P0001';
    END IF;

    v_rate := v_fx_rec.rate;
    NEW.exchange_rate := v_rate;
    NEW.fx_rate_id := v_fx_rec.id;
  ELSE
    NEW.exchange_rate := 1;
  END IF;

  SELECT id INTO v_ap FROM chart_of_accounts WHERE code='2110' LIMIT 1;
  SELECT id INTO v_ppn FROM chart_of_accounts WHERE code='1150' LIMIT 1;
  IF v_ap IS NULL THEN RETURN NEW; END IF;

  SELECT coalesce(sum(line_total),0) INTO v_items FROM purchase_invoice_items WHERE purchase_invoice_id=NEW.id;
  IF EXISTS (SELECT 1 FROM purchase_invoice_items WHERE purchase_invoice_id=NEW.id)
     AND abs((v_items + v_tax) - v_total) > 0.01 THEN
    RAISE EXCEPTION 'Purchase invoice % totals do not reconcile: item lines + tax (%) != header total (%)', NEW.invoice_number, v_items + v_tax, v_total;
  END IF;

  INSERT INTO journal_entries(entry_number,entry_date,source_module,reference_id,reference_number,description,total_debit,total_credit,is_posted,posted_by,created_by,transaction_currency,functional_currency,exchange_rate,amounts_are_functional)
  VALUES ('JE-'||to_char(NEW.invoice_date,'YYMM')||'-'||lpad(((select coalesce(max(cast(substring(entry_number from '(\d+)$') as int)),0)+1 from journal_entries where entry_number like 'JE-'||to_char(NEW.invoice_date,'YYMM')||'-%'))::text,4,'0'),NEW.invoice_date,'purchase_invoice',NEW.id,NEW.invoice_number,'Purchase Invoice: '||NEW.invoice_number,v_total*v_rate,v_total*v_rate,true,NEW.created_by,NEW.created_by,v_currency,'IDR',v_rate,true) RETURNING id INTO v_je_id;

  FOR v_item IN SELECT * FROM purchase_invoice_items WHERE purchase_invoice_id=NEW.id ORDER BY id LOOP
    v_account := CASE WHEN v_item.item_type='inventory' THEN (select id from chart_of_accounts where code='1130' limit 1)
      WHEN v_item.item_type='fixed_asset' THEN coalesce(v_item.asset_account_id,(select id from chart_of_accounts where code='1200' limit 1))
      ELSE coalesce(v_item.expense_account_id,(select id from chart_of_accounts where code='5100' limit 1)) END;
    IF v_account IS NOT NULL THEN
      INSERT INTO journal_entry_lines(journal_entry_id,line_number,account_id,description,debit,credit,supplier_id,batch_id,transaction_currency,transaction_debit,transaction_credit,functional_currency,exchange_rate)
      VALUES(v_je_id,v_line,v_account,coalesce(left(v_item.description,100),'Purchase - '||NEW.invoice_number),v_item.line_total*v_rate,0,NEW.supplier_id,v_item.batch_id,v_currency,v_item.line_total,0,'IDR',v_rate); v_line:=v_line+1;
    END IF;
  END LOOP;

  IF v_tax > 0 AND v_ppn IS NOT NULL THEN
    INSERT INTO journal_entry_lines(journal_entry_id,line_number,account_id,description,debit,credit,supplier_id,transaction_currency,transaction_debit,transaction_credit,functional_currency,exchange_rate)
    VALUES(v_je_id,v_line,v_ppn,'PPN Input - '||NEW.invoice_number,v_tax*v_rate,0,NEW.supplier_id,v_currency,v_tax,0,'IDR',v_rate); v_line:=v_line+1;
  END IF;

  INSERT INTO journal_entry_lines(journal_entry_id,line_number,account_id,description,debit,credit,supplier_id,transaction_currency,transaction_debit,transaction_credit,functional_currency,exchange_rate)
  VALUES(v_je_id,v_line,v_ap,'A/P - '||NEW.invoice_number,0,v_total*v_rate,NEW.supplier_id,v_currency,0,v_total,'IDR',v_rate);

  NEW.journal_entry_id:=v_je_id; RETURN NEW;
END;
$function$;

-- ============================================================================
-- 2. Immutable Locked-Batch Recalculation Audit & Strict Actor Security
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.locked_batch_recalculation_audit (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  batch_id uuid NOT NULL REFERENCES public.batches(id) ON DELETE RESTRICT,
  import_container_id uuid REFERENCES public.import_containers(id) ON DELETE SET NULL,
  actor_id uuid NOT NULL REFERENCES auth.users(id),
  recalculated_at timestamptz NOT NULL DEFAULT now(),
  reason text NOT NULL,
  old_unit_cost numeric(18, 8) NOT NULL,
  new_unit_cost numeric(18, 8) NOT NULL,
  sold_qty numeric(15, 3) NOT NULL,
  remaining_qty numeric(15, 3) NOT NULL,
  layer_before jsonb NOT NULL DEFAULT '[]'::jsonb,
  layer_after jsonb NOT NULL DEFAULT '[]'::jsonb,
  proposed_journal_impact numeric(15, 2) NOT NULL DEFAULT 0,
  preserved_cost_locked boolean NOT NULL DEFAULT true
);

ALTER TABLE public.locked_batch_recalculation_audit ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS locked_batch_audit_select ON public.locked_batch_recalculation_audit;
CREATE POLICY locked_batch_audit_select ON public.locked_batch_recalculation_audit FOR SELECT TO authenticated USING (true);

CREATE OR REPLACE FUNCTION public.recalculate_locked_batch_with_authorization(
  p_batch_id uuid,
  p_reason text
)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_actor uuid := auth.uid();
  v_batch public.batches%ROWTYPE;
  v_old_unit numeric;
  v_new_unit numeric;
  v_sold_qty numeric := 0;
  v_rem_qty numeric := 0;
  v_layer_before jsonb := '[]'::jsonb;
  v_layer_after jsonb := '[]'::jsonb;
  v_prop jsonb := '{}'::jsonb;
  v_impact numeric := 0;
  v_audit_id uuid;
BEGIN
  IF v_actor IS NULL THEN
    RAISE EXCEPTION 'Authenticated accountable user (auth.uid()) is required to recalculate a cost-locked batch'
      USING ERRCODE = '42501';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.user_profiles up
     WHERE up.id = v_actor
       AND up.is_active = true
       AND up.role IN ('admin', 'accounts', 'auditor_ca')
  ) THEN
    RAISE EXCEPTION 'Permission denied: user is not authorized to recalculate cost-locked batches'
      USING ERRCODE = '42501';
  END IF;

  IF NULLIF(TRIM(COALESCE(p_reason, '')), '') IS NULL THEN
    RAISE EXCEPTION 'Non-empty reason is required to recalculate a cost-locked batch'
      USING ERRCODE = 'P0001';
  END IF;

  SELECT * INTO v_batch FROM public.batches WHERE id = p_batch_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Batch not found');
  END IF;

  v_old_unit := COALESCE(v_batch.landed_cost_per_unit, v_batch.cost_per_unit, 0);
  v_rem_qty := COALESCE(v_batch.current_stock, 0);
  SELECT COALESCE(SUM(sii.quantity), 0) INTO v_sold_qty
    FROM public.sales_invoice_items sii
    JOIN public.sales_invoices si ON si.id = sii.invoice_id
   WHERE sii.batch_id = p_batch_id
     AND public.is_reportable_sales_invoice(si.document_status, si.is_draft, si.notes);

  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'layer_id', id,
    'quantity', quantity,
    'functional_unit_cost', functional_unit_cost,
    'landed_cost_amount', landed_cost_amount,
    'final_functional_unit_cost', final_functional_unit_cost
  ) ORDER BY created_at, id), '[]'::jsonb)
    INTO v_layer_before
    FROM public.purchase_batch_cost_layers
   WHERE batch_id = p_batch_id;

  UPDATE public.batches SET cost_locked = false WHERE id = p_batch_id;
  BEGIN
    IF v_batch.import_container_id IS NOT NULL THEN
      PERFORM public.reallocate_container_costs(v_batch.import_container_id);
    ELSE
      PERFORM public.recalculate_batch_landed_cost(p_batch_id);
    END IF;
    v_prop := public.propagate_batch_cost_change(p_batch_id);
  EXCEPTION WHEN OTHERS THEN
    UPDATE public.batches SET cost_locked = v_batch.cost_locked WHERE id = p_batch_id;
    RAISE;
  END;
  UPDATE public.batches SET cost_locked = v_batch.cost_locked WHERE id = p_batch_id;

  SELECT COALESCE(landed_cost_per_unit, cost_per_unit, 0) INTO v_new_unit
    FROM public.batches WHERE id = p_batch_id;

  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'layer_id', id,
    'quantity', quantity,
    'functional_unit_cost', functional_unit_cost,
    'landed_cost_amount', landed_cost_amount,
    'final_functional_unit_cost', final_functional_unit_cost
  ) ORDER BY created_at, id), '[]'::jsonb)
    INTO v_layer_after
    FROM public.purchase_batch_cost_layers
   WHERE batch_id = p_batch_id;

  v_impact := COALESCE((v_prop->>'total_delta_posted')::numeric, 0);

  INSERT INTO public.locked_batch_recalculation_audit (
    batch_id, import_container_id, actor_id, reason,
    old_unit_cost, new_unit_cost, sold_qty, remaining_qty,
    layer_before, layer_after, proposed_journal_impact, preserved_cost_locked
  )
  VALUES (
    p_batch_id, v_batch.import_container_id, v_actor, TRIM(p_reason),
    v_old_unit, v_new_unit, v_sold_qty, v_rem_qty,
    v_layer_before, v_layer_after, v_impact, v_batch.cost_locked
  )
  RETURNING id INTO v_audit_id;

  UPDATE public.pending_batch_cost_adjustments
     SET status = 'approved',
         reviewed_by = v_actor,
         reviewed_at = now(),
         reason = TRIM(p_reason)
   WHERE batch_id = p_batch_id AND status = 'pending';

  RETURN jsonb_build_object(
    'success', true,
    'audit_id', v_audit_id,
    'batch_id', p_batch_id,
    'batch_number', v_batch.batch_number,
    'actor_id', v_actor,
    'preserved_cost_locked', v_batch.cost_locked,
    'previous_unit_cost', v_old_unit,
    'new_unit_cost', v_new_unit,
    'sold_qty', v_sold_qty,
    'remaining_qty', v_rem_qty,
    'propagation', v_prop
  );
END;
$function$;

-- ============================================================================
-- 3. Allocate Batch Duty Proportionally Across Multi-Layer Batches
-- ============================================================================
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
  v_batch_duty_total numeric;
  v_batch_layer_qty_sum numeric;
  v_batch_duty_alloc_sum numeric := 0;
  v_curr_batch_id uuid := NULL;
  v_last_layer_in_batch uuid;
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

  UPDATE public.purchase_batch_cost_layers cl
     SET import_container_id = p_container_id
   WHERE cl.import_container_id IS NULL
     AND cl.batch_id IN (
       SELECT b.id FROM public.batches b WHERE b.import_container_id = p_container_id
     );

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
             COALESCE(NULLIF(b.actual_duty_charges, 0), COALESCE(b.duty_charges, 0) * COALESCE(b.import_quantity, 0), 0) AS batch_total_duty,
             b.exchange_rate_usd_to_idr AS batch_fx,
             COALESCE(b.cost_locked, false) AS cost_locked
        FROM public.purchase_batch_cost_layers cl
        JOIN public.batches b ON b.id = cl.batch_id
       WHERE cl.import_container_id = p_container_id
       ORDER BY cl.batch_id, cl.created_at, cl.id
       FOR UPDATE OF cl
    LOOP
      IF l.cost_locked THEN
        CONTINUE;
      END IF;

      IF v_curr_batch_id IS DISTINCT FROM l.batch_id THEN
        v_curr_batch_id := l.batch_id;
        v_batch_duty_alloc_sum := 0;
        SELECT COALESCE(SUM(quantity), 0) INTO v_batch_layer_qty_sum
          FROM public.purchase_batch_cost_layers
         WHERE batch_id = l.batch_id AND import_container_id = p_container_id;
        SELECT id INTO v_last_layer_in_batch
          FROM public.purchase_batch_cost_layers
         WHERE batch_id = l.batch_id AND import_container_id = p_container_id
         ORDER BY created_at DESC, id DESC
         LIMIT 1;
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

      -- Allocate batch-level duty across the batch's layers (never copy full batch duty to every layer)
      v_batch_duty_total := COALESCE(l.batch_total_duty, 0);
      IF v_batch_duty_total > 0 AND v_batch_layer_qty_sum > 0 THEN
        IF l.id = v_last_layer_in_batch THEN
          v_layer_duty := ROUND(GREATEST(v_batch_duty_total - v_batch_duty_alloc_sum, 0), 2);
        ELSE
          v_layer_duty := ROUND(v_batch_duty_total * (l.quantity / v_batch_layer_qty_sum), 2);
          v_batch_duty_alloc_sum := v_batch_duty_alloc_sum + v_layer_duty;
        END IF;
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
             import_cost_allocated = ROUND(v_new_alloc - COALESCE(NULLIF(b.actual_duty_charges, 0), COALESCE(b.duty_charges, 0) * COALESCE(b.import_quantity, 0), 0), 2),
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

  -- Branch 2: Containers without layers yet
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

-- ============================================================================
-- 4. Normalized Container Bridge in dry_run_dynamic_costing_reconciliation()
-- ============================================================================
DROP FUNCTION IF EXISTS public.dry_run_dynamic_costing_reconciliation();
CREATE FUNCTION public.dry_run_dynamic_costing_reconciliation()
 RETURNS TABLE(
   container_id uuid,
   container_ref text,
   import_date date,
   pi_functional_purchase_cost numeric,
   other_import_costs numeric,
   unsupported_other_import_costs numeric,
   shared_eligible_pool numeric,
   direct_batch_duty numeric,
   other_batch_charges numeric,
   existing_layer_landed_cost numeric,
   normalized_supported_layer_cost numeric,
   normalized_diff numeric,
   batch_count bigint,
   layer_count bigint
 )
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
           WHEN COALESCE(ic.import_date, ic.created_at::date) < DATE '2026-11-27' THEN COALESCE(ic.other_import_costs, 0)
           ELSE 0::numeric
         END AS legacy_other_in_pool,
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
       cc.legacy_other_in_pool AS unsupported_other_import_costs,
       cc.shared_eligible_pool,
       cc.direct_batch_duty,
       cc.other_batch_charges,
       cc.existing_layer_landed_cost,
       (cc.shared_eligible_pool - cc.legacy_other_in_pool + cc.direct_batch_duty) AS normalized_supported_layer_cost,
       (cc.shared_eligible_pool - cc.legacy_other_in_pool + cc.direct_batch_duty) - cc.existing_layer_landed_cost AS normalized_diff,
       cc.batch_count,
       cc.layer_count
FROM container_calc cc
ORDER BY cc.import_date NULLS LAST, cc.container_ref;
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
