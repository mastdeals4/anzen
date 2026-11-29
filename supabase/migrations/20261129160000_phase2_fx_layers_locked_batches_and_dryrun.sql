-- Phase 2: Complete FX Approval Integration, Locked-Batch Controlled Recalculation,
-- Residual Approval Scope Hardening, and Full End-to-End Dry-Run Report.
-- Non-destructive: preserves all posted journals, historical PIs, and batch cost_locked flags.

-- ============================================================================
-- 1. FX Approval Integration & Historical PI Provenance Backfill
-- ============================================================================
ALTER TABLE public.fx_exchange_rates
  DROP CONSTRAINT IF EXISTS fx_exchange_rates_approval_status_check;

ALTER TABLE public.fx_exchange_rates
  ADD CONSTRAINT fx_exchange_rates_approval_status_check
  CHECK (approval_status IN ('pending', 'approved', 'rejected', 'historical_recorded'));

ALTER TABLE public.fx_exchange_rates
  DROP CONSTRAINT IF EXISTS uq_fx_exchange_rate_pair_date_type;

ALTER TABLE public.fx_exchange_rates
  ADD CONSTRAINT uq_fx_exchange_rate_pair_date_type
  UNIQUE (from_currency, to_currency, effective_date, rate_type, approval_status);

CREATE TABLE IF NOT EXISTS public.fx_exchange_rate_audit_log (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  fx_rate_id uuid NOT NULL REFERENCES public.fx_exchange_rates(id) ON DELETE CASCADE,
  action text NOT NULL,
  old_status text,
  new_status text,
  old_rate numeric(18, 6),
  new_rate numeric(18, 6),
  actor_id uuid REFERENCES auth.users(id),
  notes text,
  created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.fx_exchange_rate_audit_log ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS fx_rate_audit_select ON public.fx_exchange_rate_audit_log;
CREATE POLICY fx_rate_audit_select ON public.fx_exchange_rate_audit_log FOR SELECT TO authenticated USING (true);

CREATE OR REPLACE FUNCTION public.trg_fx_exchange_rates_security_and_audit()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_actor uuid := auth.uid();
BEGIN
  IF auth.role() = 'anon' THEN
    RAISE EXCEPTION 'Not authenticated' USING ERRCODE = '42501';
  END IF;

  IF NEW.approval_status = 'approved' THEN
    IF NEW.approved_by IS NULL OR NEW.approved_at IS NULL THEN
      RAISE EXCEPTION 'Approved FX rate requires approved_by and approved_at' USING ERRCODE = '23502';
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
    IF auth.role() = 'authenticated' AND NEW.approved_by IS DISTINCT FROM v_actor THEN
      RAISE EXCEPTION 'approved_by must match the authenticated user' USING ERRCODE = '42501';
    END IF;
  END IF;

  IF TG_OP = 'INSERT' THEN
    INSERT INTO public.fx_exchange_rate_audit_log (fx_rate_id, action, new_status, new_rate, actor_id, notes)
    VALUES (NEW.id, 'INSERT', NEW.approval_status, NEW.rate, COALESCE(v_actor, NEW.created_by, NEW.approved_by), NEW.notes);
  ELSIF TG_OP = 'UPDATE' THEN
    NEW.updated_at := now();
    INSERT INTO public.fx_exchange_rate_audit_log (fx_rate_id, action, old_status, new_status, old_rate, new_rate, actor_id, notes)
    VALUES (NEW.id, 'UPDATE', OLD.approval_status, NEW.approval_status, OLD.rate, NEW.rate, COALESCE(v_actor, NEW.approved_by), NEW.notes);
  END IF;

  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS trg_fx_exchange_rates_security_and_audit ON public.fx_exchange_rates;
CREATE TRIGGER trg_fx_exchange_rates_security_and_audit
  AFTER INSERT OR UPDATE
  ON public.fx_exchange_rates
  FOR EACH ROW
  EXECUTE FUNCTION public.trg_fx_exchange_rates_security_and_audit();

DROP POLICY IF EXISTS fx_exchange_rates_insert ON public.fx_exchange_rates;
CREATE POLICY fx_exchange_rates_insert
  ON public.fx_exchange_rates FOR INSERT TO authenticated
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
       WHERE up.id = auth.uid() AND up.is_active = true AND up.role IN ('admin', 'accounts', 'auditor_ca')
    )
  );

DROP POLICY IF EXISTS fx_exchange_rates_update ON public.fx_exchange_rates;
CREATE POLICY fx_exchange_rates_update
  ON public.fx_exchange_rates FOR UPDATE TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
       WHERE up.id = auth.uid() AND up.is_active = true AND up.role IN ('admin', 'accounts', 'auditor_ca')
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
       WHERE up.id = auth.uid() AND up.is_active = true AND up.role IN ('admin', 'accounts', 'auditor_ca')
    )
  );

-- Backfill existing historical non-IDR Purchase Invoice rates with explicit 'historical_recorded' provenance
INSERT INTO public.fx_exchange_rates (
  from_currency, to_currency, effective_date, rate_type, rate_source, rate,
  approval_status, notes, created_by
)
SELECT DISTINCT ON (UPPER(pi.currency), pi.invoice_date)
       UPPER(pi.currency),
       'IDR',
       pi.invoice_date,
       'PI_HISTORICAL',
       'Historical Purchase Invoice (' || pi.invoice_number || ')',
       pi.exchange_rate,
       'historical_recorded',
       'Backfilled from historical purchase_invoices.exchange_rate; not independently approved',
       pi.created_by
  FROM public.purchase_invoices pi
 WHERE UPPER(COALESCE(pi.currency, 'IDR')) <> 'IDR'
   AND COALESCE(pi.exchange_rate, 0) > 0
 ORDER BY UPPER(pi.currency), pi.invoice_date, pi.created_at ASC
ON CONFLICT (from_currency, to_currency, effective_date, rate_type, approval_status) DO NOTHING;

-- Wire approved FX rate lookup into post_purchase_invoice_journal() for new/unposted non-IDR PIs
CREATE OR REPLACE FUNCTION public.post_purchase_invoice_journal()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_je_id uuid; v_ap uuid; v_ppn uuid; v_account uuid; v_line int := 1;
  v_item record; v_currency text := upper(coalesce(NEW.currency,'IDR'));
  v_rate numeric := case when v_currency='IDR' then 1 else coalesce(NEW.exchange_rate,0) end;
  v_items numeric := 0; v_tax numeric := coalesce(NEW.tax_amount,0);
  v_total numeric := coalesce(NEW.total_amount,0);
BEGIN
  IF NEW.journal_entry_id IS NOT NULL THEN RETURN NEW; END IF;
  IF NOT (TG_OP='INSERT' OR (TG_OP='UPDATE' AND OLD.journal_entry_id IS NULL AND NEW.status IN ('unpaid','partial','paid'))) THEN RETURN NEW; END IF;

  IF v_currency <> 'IDR' THEN
    IF COALESCE(v_rate, 0) <= 0 THEN
      v_rate := public.get_approved_fx_rate(v_currency, NEW.invoice_date, 'BCA_SELL');
      NEW.exchange_rate := v_rate;
    ELSIF v_rate <= 1 THEN
      RAISE EXCEPTION 'Purchase invoice % requires a valid exchange rate (> 1 for %)', NEW.invoice_number, v_currency;
    END IF;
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

CREATE OR REPLACE FUNCTION public.preview_fx_rate_correction_impact(
  p_currency text,
  p_effective_date date,
  p_new_rate numeric
)
 RETURNS jsonb
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
WITH affected_pis AS (
  SELECT pi.id, pi.invoice_number, pi.invoice_date, pi.currency,
         pi.exchange_rate AS old_rate,
         p_new_rate AS new_rate,
         pi.subtotal,
         ROUND(pi.subtotal * (p_new_rate - COALESCE(pi.exchange_rate, 0)), 2) AS idr_impact
  FROM public.purchase_invoices pi
  WHERE UPPER(pi.currency) = UPPER(p_currency)
    AND pi.invoice_date = p_effective_date
    AND COALESCE(pi.status, '') NOT IN ('cancelled', 'void')
),
affected_layers AS (
  SELECT pbcl.id AS layer_id, pbcl.batch_id, b.batch_number, pbcl.quantity,
         b.current_stock,
         (pbcl.quantity - b.current_stock) AS sold_qty,
         pbcl.transaction_unit_cost,
         ap.old_rate,
         ap.new_rate,
         ROUND(pbcl.quantity * pbcl.transaction_unit_cost * (ap.new_rate - ap.old_rate), 2) AS total_layer_impact,
         ROUND(b.current_stock * pbcl.transaction_unit_cost * (ap.new_rate - ap.old_rate), 2) AS remaining_stock_impact,
         ROUND((pbcl.quantity - b.current_stock) * pbcl.transaction_unit_cost * (ap.new_rate - ap.old_rate), 2) AS sold_cogs_impact
  FROM public.purchase_batch_cost_layers pbcl
  JOIN affected_pis ap ON ap.id = pbcl.purchase_invoice_id
  JOIN public.batches b ON b.id = pbcl.batch_id
)
SELECT jsonb_build_object(
  'currency', UPPER(p_currency),
  'effective_date', p_effective_date,
  'new_rate', p_new_rate,
  'affected_pi_count', (SELECT COUNT(*) FROM affected_pis),
  'affected_layer_count', (SELECT COUNT(*) FROM affected_layers),
  'total_idr_impact', COALESCE((SELECT SUM(idr_impact) FROM affected_pis), 0),
  'remaining_stock_impact', COALESCE((SELECT SUM(remaining_stock_impact) FROM affected_layers), 0),
  'sold_cogs_impact', COALESCE((SELECT SUM(sold_cogs_impact) FROM affected_layers), 0),
  'pis', COALESCE((SELECT jsonb_agg(to_jsonb(ap)) FROM affected_pis ap), '[]'::jsonb),
  'layers', COALESCE((SELECT jsonb_agg(to_jsonb(al)) FROM affected_layers al), '[]'::jsonb)
);
$function$;

-- ============================================================================
-- 3. Controlled Authorized Recalculation for Cost-Locked Batches
-- ============================================================================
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
  v_prop jsonb;
BEGIN
  IF auth.role() = 'anon' THEN
    RAISE EXCEPTION 'Not authenticated' USING ERRCODE = '42501';
  ELSIF auth.role() = 'authenticated' THEN
    IF NOT EXISTS (
      SELECT 1 FROM public.user_profiles up
       WHERE up.id = v_actor AND up.is_active = true AND up.role IN ('admin', 'accounts', 'auditor_ca')
    ) THEN
      RAISE EXCEPTION 'Permission denied: unauthorized to recalculate cost-locked batch' USING ERRCODE = '42501';
    END IF;
  END IF;

  SELECT * INTO v_batch FROM public.batches WHERE id = p_batch_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Batch not found');
  END IF;

  v_old_unit := COALESCE(v_batch.landed_cost_per_unit, v_batch.cost_per_unit, 0);

  -- Temporarily bypass cost_locked inside this single authorized transaction, preserving cost_locked=true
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

  UPDATE public.pending_batch_cost_adjustments
     SET status = 'approved',
         reviewed_by = COALESCE(v_actor, reviewed_by),
         reviewed_at = now(),
         reason = COALESCE(NULLIF(TRIM(p_reason), ''), reason)
   WHERE batch_id = p_batch_id AND status = 'pending';

  RETURN jsonb_build_object(
    'success', true,
    'batch_id', p_batch_id,
    'batch_number', v_batch.batch_number,
    'preserved_cost_locked', v_batch.cost_locked,
    'previous_unit_cost', v_old_unit,
    'new_unit_cost', v_new_unit,
    'propagation', v_prop
  );
END;
$function$;

-- ============================================================================
-- 6. Tighten Residual Approval Scope (JE + Period + Role + No Global 1130)
-- ============================================================================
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
    IF NOT EXISTS (
      SELECT 1 FROM public.journal_entries je
       WHERE je.entry_number = NEW.journal_entry_number
         AND je.is_posted = true
         AND NOT COALESCE(je.is_reversed, false)
         AND NOT COALESCE(je.is_cancelled, false)
         AND je.entry_date BETWEEN NEW.period_start AND NEW.period_end
    ) THEN
      RAISE EXCEPTION 'Approval rejected: journal_entry_number % is not a posted entry within %..%',
        NEW.journal_entry_number, NEW.period_start, NEW.period_end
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

-- ============================================================================
-- 7. Full End-to-End Dry-Run Report RPC
-- ============================================================================
CREATE OR REPLACE FUNCTION public.get_full_costing_dry_run_report()
 RETURNS jsonb
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
WITH missing_layers AS (
  SELECT b.id AS batch_id,
         b.batch_number,
         p.product_name,
         pi.invoice_number,
         pi.currency,
         pi.exchange_rate,
         b.import_quantity,
         b.current_stock,
         b.cost_per_unit,
         COALESCE((
           SELECT SUM(pira.received_quantity)
           FROM public.purchase_invoice_receiving_allocations pira
           JOIN public.purchase_invoice_items pii ON pii.id = pira.purchase_invoice_item_id
           WHERE pii.purchase_invoice_id = b.purchase_invoice_id
             AND pii.product_id = b.product_id
         ), 0) AS received_qty,
         CASE
           WHEN COALESCE((
             SELECT SUM(pira.received_quantity)
             FROM public.purchase_invoice_receiving_allocations pira
             JOIN public.purchase_invoice_items pii ON pii.id = pira.purchase_invoice_item_id
             WHERE pii.purchase_invoice_id = b.purchase_invoice_id
               AND pii.product_id = b.product_id
           ), 0) = 0 AND b.current_stock = 0
           THEN 'Pending receiving allocation (in-transit; zero received qty)'
           ELSE 'Missing purchase layer despite receiving evidence'
         END AS status_reason
  FROM public.batches b
  JOIN public.products p ON p.id = b.product_id
  LEFT JOIN public.purchase_invoices pi ON pi.id = b.purchase_invoice_id
  WHERE COALESCE(b.is_active, true)
    AND NOT EXISTS (SELECT 1 FROM public.purchase_batch_cost_layers l WHERE l.batch_id = b.id)
),
locked_summary AS (
  SELECT COUNT(*)::int AS total_locked,
         COUNT(*) FILTER (WHERE current_stock > 0)::int AS locked_with_stock_count,
         COALESCE(SUM(current_stock), 0) AS locked_stock_kg
  FROM public.batches
  WHERE cost_locked = true
),
sales_tiers AS (
  SELECT resolution_tier, COUNT(*)::int AS line_count, SUM(authoritative_cogs) AS cogs_sum
  FROM public.get_authoritative_sales_line_cogs('2025-01-01', '2026-12-31')
  GROUP BY resolution_tier
)
SELECT jsonb_build_object(
  'containers', COALESCE((SELECT jsonb_agg(to_jsonb(d)) FROM public.dry_run_dynamic_costing_reconciliation() d), '[]'::jsonb),
  'purchase_invoices_total', (SELECT COUNT(*)::int FROM public.purchase_invoices),
  'fx_rates_count', (SELECT COUNT(*)::int FROM public.fx_exchange_rates),
  'fx_rates_historical_recorded', (SELECT COUNT(*)::int FROM public.fx_exchange_rates WHERE approval_status = 'historical_recorded'),
  'fx_rates_approved', (SELECT COUNT(*)::int FROM public.fx_exchange_rates WHERE approval_status = 'approved'),
  'batches_total', (SELECT COUNT(*)::int FROM public.batches WHERE COALESCE(is_active, true)),
  'batches_with_layers', (SELECT COUNT(DISTINCT batch_id)::int FROM public.purchase_batch_cost_layers),
  'missing_cost_layers_count', (SELECT COUNT(*)::int FROM missing_layers),
  'missing_cost_layers', COALESCE((SELECT jsonb_agg(to_jsonb(ml) ORDER BY ml.invoice_number, ml.batch_number) FROM missing_layers ml), '[]'::jsonb),
  'locked_batches', (SELECT to_jsonb(ls) FROM locked_summary ls),
  'sales_line_tiers', COALESCE((SELECT jsonb_agg(to_jsonb(st)) FROM sales_tiers st), '[]'::jsonb),
  'gl_1130', (SELECT to_jsonb(r) FROM public.inventory_gl_valuation_reconciliation r LIMIT 1),
  'pnl_and_fx', public.get_financial_pnl_and_fx_reconciliation('2025-01-01', '2026-11-30')
);
$function$;
