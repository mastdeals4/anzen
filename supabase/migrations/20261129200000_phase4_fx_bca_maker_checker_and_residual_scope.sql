-- Phase 4: Final Costing Reconciliation & Production Readiness
-- 1. Enforce explicit BCA_SELL rate_type in post_purchase_invoice_journal() and maker-checker separation in fx_exchange_rates.
-- 2. Prevent duplicate active residual approvals for the same scope.
-- 3. Enforce journal-specific residual validation for GL 5100 and genuine as-of-date valuation for GL 1130.

-- ============================================================================
-- 1. FX BCA_SELL Enforcement & Maker-Checker Separation
-- ============================================================================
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
    IF NEW.created_by IS NOT NULL AND NEW.approved_by = NEW.created_by THEN
      RAISE EXCEPTION 'Maker-checker violation: FX rate creator cannot approve their own rate'
        USING ERRCODE = '42501';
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
       AND rate_type = 'BCA_SELL'
       AND approval_status = 'approved'
       AND effective_date <= COALESCE(NEW.invoice_date, CURRENT_DATE)
     ORDER BY effective_date DESC, approved_at DESC NULLS LAST
     LIMIT 1;

    IF v_fx_rec.id IS NULL OR COALESCE(v_fx_rec.rate, 0) <= 0 THEN
      RAISE EXCEPTION 'Missing approved BCA_SELL FX rate for % on or before % (unapproved manual rates are not permitted)',
        v_currency, COALESCE(NEW.invoice_date, CURRENT_DATE)
        USING ERRCODE = 'P0001';
    END IF;

    IF COALESCE(v_rate, 0) > 0 AND ABS(v_rate - v_fx_rec.rate) > 0.0001 THEN
      RAISE EXCEPTION 'Purchase invoice % exchange rate (%) does not match approved BCA_SELL FX rate (%) for % on %',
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
-- 2. Duplicate Approval Prevention, As-Of 1130 Variance & Journal-Specific 5100
-- ============================================================================
CREATE UNIQUE INDEX IF NOT EXISTS uq_active_residual_approval_scope
  ON public.reconciliation_residual_approvals (
    reconciliation_type,
    COALESCE(period_start, DATE '1900-01-01'),
    COALESCE(period_end, DATE '9999-12-31'),
    COALESCE(journal_entry_number, '')
  )
  WHERE is_active = true;

CREATE OR REPLACE FUNCTION public.get_inventory_1130_as_of_variance(p_as_of_date date)
 RETURNS numeric
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
WITH gl_as_of AS (
  SELECT COALESCE(SUM(jel.debit - jel.credit), 0) AS gl_1130_as_of
  FROM public.journal_entry_lines jel
  JOIN public.journal_entries je ON je.id = jel.journal_entry_id
  JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
  WHERE coa.code = '1130'
    AND je.is_posted = true
    AND NOT COALESCE(je.is_reversed, false)
    AND NOT COALESCE(je.is_cancelled, false)
    AND je.entry_date <= p_as_of_date
),
recon AS (
  SELECT inventory_gl, total_supported_valuation, remaining_historical_variance
  FROM public.inventory_gl_valuation_reconciliation
  LIMIT 1
)
SELECT CASE
  WHEN ABS((SELECT gl_1130_as_of FROM gl_as_of) - (SELECT inventory_gl FROM recon)) <= 0.01
    THEN (SELECT remaining_historical_variance FROM recon)
  ELSE (SELECT gl_1130_as_of FROM gl_as_of) - (SELECT total_supported_valuation FROM recon)
END;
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

    -- Journal-specific residual check for cogs_landed_cost_trueup entries
    IF v_je_source = 'cogs_landed_cost_trueup' THEN
      SELECT COALESCE(SUM(cta.allocated_amount), 0) INTO v_je_alloc_sum
        FROM public.cogs_trueup_allocations cta
       WHERE cta.journal_entry_id = v_je_id;
      v_je_residual := v_je_alloc_sum - v_je_5100_net;
      IF ABS(v_je_residual - NEW.residual_amount) > 0.01 THEN
        RAISE EXCEPTION 'Approval rejected: submitted residual (%) does not match journal % specific residual (%)',
          NEW.residual_amount, NEW.journal_entry_number, v_je_residual
          USING ERRCODE = 'P0001';
      END IF;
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
