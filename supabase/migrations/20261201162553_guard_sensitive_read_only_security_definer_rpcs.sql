BEGIN;

CREATE OR REPLACE FUNCTION public._sec_check_crm_read_role()
RETURNS void
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
BEGIN
  IF auth.role() = 'service_role' THEN RETURN; END IF;
  IF auth.uid() IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.user_profiles up
    WHERE up.id = auth.uid()
      AND up.is_active = true
      AND up.role IN ('admin', 'manager', 'sales')
  ) THEN
    RAISE EXCEPTION 'Permission denied: CRM access is required';
  END IF;
END;
$function$;

CREATE OR REPLACE FUNCTION public._sec_check_admin_role()
RETURNS void
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
BEGIN
  IF auth.role() = 'service_role' THEN RETURN; END IF;
  IF auth.uid() IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.user_profiles up
    WHERE up.id = auth.uid()
      AND up.is_active = true
      AND up.role = 'admin'
  ) THEN
    RAISE EXCEPTION 'Permission denied: active Admin access is required';
  END IF;
END;
$function$;

CREATE OR REPLACE FUNCTION public._sec_check_admin_accounts_role()
RETURNS void
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
BEGIN
  IF auth.role() = 'service_role' THEN RETURN; END IF;
  IF auth.uid() IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.user_profiles up
    WHERE up.id = auth.uid()
      AND up.is_active = true
      AND up.role IN ('admin', 'accounts')
  ) THEN
    RAISE EXCEPTION 'Permission denied: active Admin or Accounts access is required';
  END IF;
END;
$function$;

REVOKE ALL ON FUNCTION public._sec_check_crm_read_role() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._sec_check_admin_role() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._sec_check_admin_accounts_role() FROM PUBLIC, anon, authenticated;


CREATE OR REPLACE FUNCTION public.audit_fund_transfer_repair_eligibility(p_fund_transfer_id uuid)
 RETURNS text
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  t public.fund_transfers%ROWTYPE;
  j public.journal_entries%ROWTYPE;
  from_coa uuid;
  to_coa uuid;
  from_currency text;
  to_currency text;
  expected_rate numeric;
  candidate_count integer;
  line_count integer;
BEGIN
  PERFORM public._sec_check_finance_read_role();
  SELECT * INTO t FROM public.fund_transfers WHERE id = p_fund_transfer_id;
  IF NOT FOUND THEN RETURN 'Fund Transfer record is missing'; END IF;
  IF t.status <> 'posted' THEN RETURN 'Fund Transfer is not posted'; END IF;
  IF t.journal_entry_id IS NULL THEN RETURN 'Posted Fund Transfer has no linked journal'; END IF;

  SELECT * INTO j FROM public.journal_entries WHERE id = t.journal_entry_id;
  IF NOT FOUND OR NOT COALESCE(j.is_posted, false) OR COALESCE(j.is_reversed, false)
     THEN RETURN 'Linked journal is missing, unposted, or reversed'; END IF;
  IF j.source_module NOT IN ('fund_transfer', 'fund_transfers')
     OR j.reference_id IS DISTINCT FROM t.id
     THEN RETURN 'Journal source relationship does not prove this Fund Transfer'; END IF;

  IF t.from_account_type = 'bank' THEN
    SELECT coa_id, upper(currency) INTO from_coa, from_currency
      FROM public.bank_accounts WHERE id = t.from_bank_account_id AND is_active;
  ELSIF t.from_account_type = 'petty_cash' THEN
    SELECT id, 'IDR' INTO from_coa, from_currency FROM public.chart_of_accounts
      WHERE code = '1102' AND is_active LIMIT 1;
  ELSE
    SELECT id, 'IDR' INTO from_coa, from_currency FROM public.chart_of_accounts
      WHERE code = '1101' AND is_active LIMIT 1;
  END IF;
  IF t.to_account_type = 'bank' THEN
    SELECT coa_id, upper(currency) INTO to_coa, to_currency
      FROM public.bank_accounts WHERE id = t.to_bank_account_id AND is_active;
  ELSIF t.to_account_type = 'petty_cash' THEN
    SELECT id, 'IDR' INTO to_coa, to_currency FROM public.chart_of_accounts
      WHERE code = '1102' AND is_active LIMIT 1;
  ELSE
    SELECT id, 'IDR' INTO to_coa, to_currency FROM public.chart_of_accounts
      WHERE code = '1101' AND is_active LIMIT 1;
  END IF;
  IF from_coa IS NULL OR to_coa IS NULL OR from_currency IS NULL OR to_currency IS NULL
     THEN RETURN 'Fund Transfer account or currency cannot be derived'; END IF;
  IF t.from_amount IS NULL OR t.to_amount IS NULL OR t.exchange_rate IS NULL
     THEN RETURN 'Fund Transfer is missing an amount or exchange rate'; END IF;

  expected_rate := CASE
    WHEN from_currency = to_currency THEN 1
    WHEN from_currency = 'IDR' AND t.to_amount > 0 THEN t.from_amount / t.to_amount
    WHEN to_currency = 'IDR' AND t.from_amount > 0 THEN t.to_amount / t.from_amount
  END;
  IF expected_rate IS NULL OR abs(t.exchange_rate - expected_rate) > 0.000001
     THEN RETURN 'Fund Transfer exchange rate is inconsistent with its stored amounts'; END IF;
  -- This is the known unsafe legacy shape: the USD source amount was stored
  -- in functional journal columns. Do not silently reinterpret posted values.
  IF from_currency = 'USD' AND to_currency = 'IDR'
     THEN RETURN 'Legacy USD-source transfer has a functional accounting inconsistency'; END IF;

  SELECT count(*) INTO line_count FROM public.journal_entry_lines WHERE journal_entry_id = j.id;
  IF line_count <> 2
     OR NOT EXISTS (SELECT 1 FROM public.journal_entry_lines WHERE journal_entry_id=j.id AND line_number=1 AND COALESCE(debit,0)>0 AND COALESCE(credit,0)=0)
     OR NOT EXISTS (SELECT 1 FROM public.journal_entry_lines WHERE journal_entry_id=j.id AND line_number=2 AND COALESCE(credit,0)>0 AND COALESCE(debit,0)=0)
     THEN RETURN 'Posted journal is not a safe two-line transfer'; END IF;
  IF abs(COALESCE(j.total_debit,0) - t.from_amount) > 0.01
     OR abs(COALESCE(j.total_credit,0) - t.from_amount) > 0.01
     OR EXISTS (SELECT 1 FROM public.journal_entry_lines l WHERE l.journal_entry_id=j.id
       AND ((l.line_number=1 AND abs(COALESCE(l.debit,0)-t.from_amount)>0.01)
         OR (l.line_number=2 AND abs(COALESCE(l.credit,0)-t.from_amount)>0.01)))
     THEN RETURN 'Posted journal debit/credit values do not match the Fund Transfer'; END IF;

  -- The Fund Transfer may name a statement line, but this audit never changes
  -- that row. A missing link is only eligible when there is no ambiguity; a
  -- multiple-match case is always left for manual review.
  IF t.from_account_type = 'bank' AND t.from_bank_statement_line_id IS NULL THEN
    SELECT count(*) INTO candidate_count FROM public.bank_statement_lines b
      WHERE b.bank_account_id=t.from_bank_account_id AND abs(b.transaction_date-t.transfer_date)<=8
        AND (COALESCE(b.debit_amount,0)=t.from_amount OR COALESCE(b.credit_amount,0)=t.from_amount);
    IF candidate_count > 1 THEN RETURN 'Multiple possible From Bank transactions; no link was guessed'; END IF;
  END IF;
  IF t.to_account_type = 'bank' AND t.to_bank_statement_line_id IS NULL THEN
    SELECT count(*) INTO candidate_count FROM public.bank_statement_lines b
      WHERE b.bank_account_id=t.to_bank_account_id AND abs(b.transaction_date-t.transfer_date)<=8
        AND (COALESCE(b.debit_amount,0)=t.to_amount OR COALESCE(b.credit_amount,0)=t.to_amount);
    IF candidate_count > 1 THEN RETURN 'Multiple possible To Bank transactions; no link was guessed'; END IF;
  END IF;

  -- Explicit links are audited for consistency but never updated.
  IF t.from_bank_statement_line_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.bank_statement_lines b
    WHERE b.id=t.from_bank_statement_line_id AND b.bank_account_id=t.from_bank_account_id
      AND COALESCE(b.debit_amount,0)=t.from_amount
  ) THEN RETURN 'From Bank statement link does not match the Fund Transfer source'; END IF;
  IF t.to_bank_statement_line_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.bank_statement_lines b
    WHERE b.id=t.to_bank_statement_line_id AND b.bank_account_id=t.to_bank_account_id
      AND COALESCE(b.credit_amount,0)=t.to_amount
  ) THEN RETURN 'To Bank statement link does not match the Fund Transfer source'; END IF;
  RETURN NULL;
END;
$function$;

CREATE OR REPLACE FUNCTION public.calculate_customs_broker_invoice(p_expense_id uuid)
 RETURNS TABLE(reimbursement_total numeric, broker_invoice_amount numeric, expense_total numeric, recoverable_input_ppn numeric, pph23_withheld numeric, final_cash_payable numeric, line_totals jsonb)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
#variable_conflict use_column
BEGIN
  PERFORM public._sec_check_finance_read_role();
  RETURN QUERY
  SELECT
    COALESCE((SELECT SUM(public.broker_reimbursement_line_total(i))
      FROM jsonb_array_elements(COALESCE(fe.broker_items,'[]'::jsonb)) i),0),
    COALESCE(fe.amount,0),
    COALESCE(fe.amount,0)
      + COALESCE((SELECT SUM(public.broker_reimbursement_line_total(i))
        FROM jsonb_array_elements(COALESCE(fe.broker_items,'[]'::jsonb)) i),0)
      + COALESCE(fe.stamp_duty_amount,0),
    COALESCE(fe.ppn_amount,0) + COALESCE((SELECT SUM(COALESCE((i->>'ppn_amount')::numeric,0))
      FROM jsonb_array_elements(COALESCE(fe.broker_items,'[]'::jsonb)) i),0),
    COALESCE(fe.pph_amount,0),
    COALESCE(fe.amount,0)
      + COALESCE((SELECT SUM(public.broker_reimbursement_line_total(i))
        FROM jsonb_array_elements(COALESCE(fe.broker_items,'[]'::jsonb)) i),0)
      + COALESCE(fe.stamp_duty_amount,0)
      - COALESCE(fe.pph_amount,0),
    COALESCE((SELECT jsonb_agg(public.broker_reimbursement_line_total(i) ORDER BY ord)
      FROM jsonb_array_elements(COALESCE(fe.broker_items,'[]'::jsonb)) WITH ORDINALITY x(i,ord)),'[]'::jsonb)
  FROM finance_expenses fe
  WHERE fe.id = p_expense_id AND fe.expense_category = 'import_broker';
END;
$function$;

CREATE OR REPLACE FUNCTION public.check_user_can_delete(p_user_id uuid)
 RETURNS TABLE(can_delete boolean, reason text, reference_count integer)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_target_user record;
  v_total_refs integer := 0;
  v_count integer;
  v_details text := '';
  v_other_admin_count integer;
BEGIN
  PERFORM public._sec_check_admin_role();
  SELECT * INTO v_target_user
  FROM public.user_profiles
  WHERE id = p_user_id;

  IF NOT FOUND THEN
    RETURN QUERY SELECT false, 'User profile not found', 0;
    RETURN;
  END IF;

  -- Check if target is last active admin
  IF v_target_user.role = 'admin' AND v_target_user.is_active IS TRUE THEN
    SELECT COUNT(*) INTO v_other_admin_count
    FROM public.user_profiles
    WHERE role = 'admin' AND is_active IS TRUE AND id <> p_user_id;

    IF v_other_admin_count = 0 THEN
      RETURN QUERY SELECT false, 'Cannot delete the last active administrator', 0;
      RETURN;
    END IF;
  END IF;

  -- Check audit_logs
  SELECT COUNT(*) INTO v_count FROM public.audit_logs WHERE user_id = p_user_id;
  IF v_count > 0 THEN
    v_total_refs := v_total_refs + v_count;
    v_details := v_details || format('audit logs (%s), ', v_count);
  END IF;

  -- Check finance_expenses
  SELECT COUNT(*) INTO v_count FROM public.finance_expenses WHERE created_by = p_user_id OR approved_by = p_user_id;
  IF v_count > 0 THEN
    v_total_refs := v_total_refs + v_count;
    v_details := v_details || format('expenses (%s), ', v_count);
  END IF;

  -- Check sales_invoices
  SELECT COUNT(*) INTO v_count FROM public.sales_invoices WHERE created_by = p_user_id;
  IF v_count > 0 THEN
    v_total_refs := v_total_refs + v_count;
    v_details := v_details || format('sales invoices (%s), ', v_count);
  END IF;

  -- Check purchase_invoices
  SELECT COUNT(*) INTO v_count FROM public.purchase_invoices WHERE receiving_submitted_by = p_user_id OR receiving_approved_by = p_user_id;
  IF v_count > 0 THEN
    v_total_refs := v_total_refs + v_count;
    v_details := v_details || format('purchase invoices (%s), ', v_count);
  END IF;

  -- Check batches
  SELECT COUNT(*) INTO v_count FROM public.batches WHERE created_by = p_user_id;
  IF v_count > 0 THEN
    v_total_refs := v_total_refs + v_count;
    v_details := v_details || format('batches (%s), ', v_count);
  END IF;

  -- Check products
  SELECT COUNT(*) INTO v_count FROM public.products WHERE created_by = p_user_id;
  IF v_count > 0 THEN
    v_total_refs := v_total_refs + v_count;
    v_details := v_details || format('products (%s), ', v_count);
  END IF;

  -- Check inventory_transactions
  SELECT COUNT(*) INTO v_count FROM public.inventory_transactions WHERE created_by = p_user_id;
  IF v_count > 0 THEN
    v_total_refs := v_total_refs + v_count;
    v_details := v_details || format('inventory transactions (%s), ', v_count);
  END IF;

  -- Check customer_payments & vendor_payments
  SELECT COUNT(*) INTO v_count FROM public.customer_payments WHERE created_by = p_user_id;
  IF v_count > 0 THEN
    v_total_refs := v_total_refs + v_count;
    v_details := v_details || format('customer payments (%s), ', v_count);
  END IF;

  SELECT COUNT(*) INTO v_count FROM public.vendor_payments WHERE created_by = p_user_id;
  IF v_count > 0 THEN
    v_total_refs := v_total_refs + v_count;
    v_details := v_details || format('vendor payments (%s), ', v_count);
  END IF;

  -- Check tasks
  SELECT COUNT(*) INTO v_count FROM public.tasks WHERE created_by = p_user_id OR completed_by = p_user_id;
  IF v_count > 0 THEN
    v_total_refs := v_total_refs + v_count;
    v_details := v_details || format('tasks (%s), ', v_count);
  END IF;

  IF v_total_refs > 0 THEN
    v_details := rtrim(v_details, ', ');
    RETURN QUERY SELECT false, 
      format('Cannot delete user "%s": user is associated with historical financial, business, or audit records (%s). Deactivate the user instead to preserve audit history.', v_target_user.username, v_details),
      v_total_refs;
  ELSE
    RETURN QUERY SELECT true, 'User has no historical business records and can be safely deleted.', 0;
  END IF;
END;
$function$;

CREATE OR REPLACE FUNCTION public.describe_undo_reverse_bank_conflict(p_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_transfer       public.fund_transfers%ROWTYPE;
  v_line           record;
  v_allowed_je_ids uuid[];
  v_doc_type       text;
  v_doc_number     text;
  v_je_id          uuid;
  v_je_number      text;
  v_je_source      text;
  v_je_reference   text;
  v_linked_je_id   uuid;
BEGIN
  PERFORM public._sec_check_finance_read_role();
  SELECT *
    INTO v_transfer
    FROM public.fund_transfers
   WHERE id = p_id;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT COALESCE(array_agg(id), ARRAY[]::uuid[])
    INTO v_allowed_je_ids
    FROM public.journal_entries
   WHERE source_module = 'fund_transfers'
     AND (
       reference_id = p_id
       OR reference_number IN (
         v_transfer.transfer_number,
         'REV-' || v_transfer.transfer_number
       )
     );

  SELECT bsl.*, expected.link_side
    INTO v_line
    FROM (
      VALUES
        (v_transfer.from_bank_statement_line_id, 'source', 1),
        (v_transfer.to_bank_statement_line_id, 'destination', 2)
    ) AS expected(line_id, link_side, sort_order)
    JOIN public.bank_statement_lines bsl ON bsl.id = expected.line_id
   WHERE bsl.matched_expense_id IS NOT NULL
      OR bsl.matched_receipt_id IS NOT NULL
      OR bsl.matched_petty_cash_id IS NOT NULL
      OR bsl.matched_tax_payment_id IS NOT NULL
      OR (
        bsl.matched_fund_transfer_id IS NOT NULL
        AND bsl.matched_fund_transfer_id <> p_id
      )
      OR (
        bsl.matched_entry_id IS NOT NULL
        AND NOT (bsl.matched_entry_id = ANY(v_allowed_je_ids))
      )
   ORDER BY expected.sort_order
   LIMIT 1;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  v_je_id := CASE
    WHEN v_line.matched_entry_id IS NOT NULL
     AND NOT (v_line.matched_entry_id = ANY(v_allowed_je_ids))
    THEN v_line.matched_entry_id
    ELSE NULL
  END;

  IF v_line.matched_expense_id IS NOT NULL THEN
    v_doc_type := 'Expense';
    SELECT voucher_number
      INTO v_doc_number
      FROM public.finance_expenses
     WHERE id = v_line.matched_expense_id;

    IF v_je_id IS NULL THEN
      SELECT id
        INTO v_je_id
        FROM public.journal_entries
       WHERE source_module = 'expenses'
         AND reference_id = v_line.matched_expense_id
       ORDER BY created_at DESC
       LIMIT 1;
    END IF;
  ELSIF v_line.matched_receipt_id IS NOT NULL THEN
    v_doc_type := 'Receipt Voucher';
    SELECT voucher_number, journal_entry_id
      INTO v_doc_number, v_linked_je_id
      FROM public.receipt_vouchers
     WHERE id = v_line.matched_receipt_id;
    v_je_id := COALESCE(v_je_id, v_linked_je_id);
  ELSIF v_line.matched_petty_cash_id IS NOT NULL THEN
    v_doc_type := 'Petty Cash Transaction';
    SELECT transaction_number
      INTO v_doc_number
      FROM public.petty_cash_transactions
     WHERE id = v_line.matched_petty_cash_id;

    IF v_je_id IS NULL THEN
      SELECT id
        INTO v_je_id
        FROM public.journal_entries
       WHERE source_module = 'petty_cash'
         AND reference_id = v_line.matched_petty_cash_id
       ORDER BY created_at DESC
       LIMIT 1;
    END IF;
  ELSIF v_line.matched_tax_payment_id IS NOT NULL THEN
    v_doc_type := 'Tax Payment';
    SELECT COALESCE(ntpn, billing_code, government_reference, id::text),
           journal_entry_id
      INTO v_doc_number, v_linked_je_id
      FROM public.tax_payments
     WHERE id = v_line.matched_tax_payment_id;
    v_je_id := COALESCE(v_je_id, v_linked_je_id);
  ELSIF v_line.matched_fund_transfer_id IS NOT NULL
        AND v_line.matched_fund_transfer_id <> p_id THEN
    v_doc_type := 'Contra Voucher';
    SELECT transfer_number, journal_entry_id
      INTO v_doc_number, v_linked_je_id
      FROM public.fund_transfers
     WHERE id = v_line.matched_fund_transfer_id;
    v_je_id := COALESCE(v_je_id, v_linked_je_id);
  END IF;

  IF v_je_id IS NOT NULL THEN
    SELECT entry_number, source_module, reference_number
      INTO v_je_number, v_je_source, v_je_reference
      FROM public.journal_entries
     WHERE id = v_je_id;

    v_doc_number := COALESCE(v_doc_number, v_je_reference);
    IF v_doc_type IS NULL THEN
      v_doc_type := CASE v_je_source
        WHEN 'payment' THEN 'Payment Voucher'
        WHEN 'payment_vouchers' THEN 'Payment Voucher'
        WHEN 'receipt' THEN 'Receipt Voucher'
        WHEN 'receipt_vouchers' THEN 'Receipt Voucher'
        WHEN 'fund_transfers' THEN 'Contra Voucher'
        WHEN 'petty_cash' THEN 'Petty Cash Transaction'
        WHEN 'expenses' THEN 'Expense'
        WHEN 'tax_payment' THEN 'Tax Payment'
        WHEN 'tax_payments' THEN 'Tax Payment'
        ELSE 'Journal Entry'
      END;
    END IF;
  END IF;

  RETURN jsonb_build_object(
    'kind', 'bank_reconciliation_conflict',
    'bank_statement_line_id', v_line.id,
    'bank_account_id', v_line.bank_account_id,
    'transaction_date', v_line.transaction_date,
    'amount', COALESCE(
      NULLIF(v_line.debit_amount, 0),
      NULLIF(v_line.credit_amount, 0),
      0
    ),
    'currency', COALESCE(
      (SELECT currency
         FROM public.bank_accounts
        WHERE id = v_line.bank_account_id),
      'IDR'
    ),
    'document_type', COALESCE(v_doc_type, 'Linked Transaction'),
    'document_number', COALESCE(v_doc_number, 'Unavailable'),
    'journal_entry_id', v_je_id,
    'journal_entry_number', v_je_number
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.get_authoritative_sales_line_cogs(p_start_date date, p_end_date date)
 RETURNS TABLE(line_id uuid, invoice_id uuid, product_id uuid, batch_id uuid, quantity numeric, authoritative_cogs numeric, authoritative_unit_cogs numeric, resolution_tier text, invoice_line_count bigint, invoice_product_count bigint, posted_invoice_cogs numeric, base_line_cost numeric, reconciliation_difference numeric)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
#variable_conflict use_column
BEGIN
  PERFORM public._sec_check_finance_read_role();
  RETURN QUERY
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
END;
$function$;

CREATE OR REPLACE FUNCTION public.get_cogs_for_period(p_start date, p_end date)
 RETURNS numeric
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
BEGIN
  PERFORM public._sec_check_finance_read_role();
  RETURN (SELECT 
    COALESCE(
      (SELECT SUM(authoritative_cogs) FROM public.get_authoritative_sales_line_cogs(p_start, p_end)),
      0
    ) - COALESCE(
      (
        SELECT SUM(jel.credit - jel.debit)
        FROM public.journal_entries je
        JOIN public.journal_entry_lines jel ON jel.journal_entry_id = je.id
        JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
        WHERE je.is_posted = true
          AND NOT COALESCE(je.is_reversed, false)
          AND NOT COALESCE(je.is_cancelled, false)
          AND coa.code = '5100'
          AND (je.source_module = 'credit_note_cogs' OR je.source_module LIKE 'credit_note%')
          AND je.entry_date BETWEEN p_start AND p_end
      ),
      0
    ));
END;
$function$;

CREATE OR REPLACE FUNCTION public.get_company_profile_reference_counts()
 RETURNS TABLE(profile_id uuid, ref_count bigint)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
#variable_conflict use_column
BEGIN
  PERFORM public._sec_check_admin_role();
  RETURN QUERY
  WITH refs AS (
    SELECT NULLIF(company_snapshot->>'id','')::uuid AS pid FROM sales_invoices     WHERE company_snapshot ? 'id'
    UNION ALL SELECT NULLIF(company_snapshot->>'id','')::uuid FROM delivery_challans  WHERE company_snapshot ? 'id'
    UNION ALL SELECT NULLIF(company_snapshot->>'id','')::uuid FROM credit_notes      WHERE company_snapshot ? 'id'
    UNION ALL SELECT NULLIF(company_snapshot->>'id','')::uuid FROM material_returns  WHERE company_snapshot ? 'id'
    UNION ALL SELECT NULLIF(company_snapshot->>'id','')::uuid FROM stock_rejections  WHERE company_snapshot ? 'id'
    UNION ALL SELECT NULLIF(company_snapshot->>'id','')::uuid FROM purchase_orders   WHERE company_snapshot ? 'id'
    UNION ALL SELECT NULLIF(company_snapshot->>'id','')::uuid FROM payment_vouchers  WHERE company_snapshot ? 'id'
    UNION ALL SELECT NULLIF(company_snapshot->>'id','')::uuid FROM receipt_vouchers  WHERE company_snapshot ? 'id'
    UNION ALL SELECT NULLIF(company_snapshot->>'id','')::uuid FROM purchase_invoices WHERE company_snapshot ? 'id'
    UNION ALL SELECT NULLIF(company_snapshot->>'id','')::uuid FROM sales_orders      WHERE company_snapshot ? 'id'
  )
  SELECT pid AS profile_id, count(*)::bigint AS ref_count
  FROM refs
  WHERE pid IS NOT NULL
  GROUP BY pid;
END;
$function$;

CREATE OR REPLACE FUNCTION public.get_credit_note_item_fifo_cogs(p_cni_id uuid)
 RETURNS numeric
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_cni record;
  v_cn record;
  v_original_invoice_id uuid;
  v_unit_cogs numeric;
  v_min_unit_cogs numeric;
  v_total_candidates bigint;
  v_null_candidates bigint;
  v_distinct_unit_cogs bigint;
BEGIN
  PERFORM public._sec_check_finance_read_role();
  SELECT * INTO v_cni
  FROM public.credit_note_items
  WHERE id = p_cni_id;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT * INTO v_cn
  FROM public.credit_notes
  WHERE id = v_cni.credit_note_id;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  IF COALESCE(v_cn.credit_note_type, 'physical_return') = 'commercial_credit' THEN
    RETURN 0;
  END IF;

  -- Resolve original invoice from the credit note or its material return first
  -- so an explicit sales_invoice_item_id can be validated against it.
  v_original_invoice_id := v_cn.original_invoice_id;
  IF v_original_invoice_id IS NULL AND v_cn.material_return_id IS NOT NULL THEN
    SELECT mr.original_invoice_id
      INTO v_original_invoice_id
    FROM public.material_returns mr
    WHERE mr.id = v_cn.material_return_id;
  END IF;

  -- Exact original invoice-line link, when present (must belong to original invoice if populated).
  IF v_cni.sales_invoice_item_id IS NOT NULL THEN
    SELECT CASE
             WHEN sii.cogs_unit_cost IS NOT NULL AND sii.cogs_unit_cost > 0 THEN sii.cogs_unit_cost
             WHEN sii.cogs_total_cost IS NOT NULL AND sii.quantity <> 0
               THEN sii.cogs_total_cost / sii.quantity
             ELSE NULL
           END
      INTO v_unit_cogs
    FROM public.sales_invoice_items sii
    WHERE sii.id = v_cni.sales_invoice_item_id
      AND sii.product_id = v_cni.product_id
      AND (v_original_invoice_id IS NULL OR sii.invoice_id = v_original_invoice_id)
      AND (v_cni.batch_id IS NULL OR sii.batch_id = v_cni.batch_id);

    IF v_unit_cogs IS NULL THEN
      SELECT SUM(jel.debit - jel.credit) / NULLIF(sii.quantity, 0)
        INTO v_unit_cogs
      FROM public.sales_invoice_items sii
      JOIN public.journal_entry_lines jel ON jel.sales_invoice_item_id = sii.id
      JOIN public.journal_entries je ON je.id = jel.journal_entry_id
      JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
      WHERE sii.id = v_cni.sales_invoice_item_id
        AND sii.product_id = v_cni.product_id
        AND (v_original_invoice_id IS NULL OR sii.invoice_id = v_original_invoice_id)
        AND (v_cni.batch_id IS NULL OR sii.batch_id = v_cni.batch_id)
        AND coa.code = '5100'
        AND je.is_posted = true
        AND NOT COALESCE(je.is_reversed, false)
        AND NOT COALESCE(je.is_cancelled, false)
        AND je.source_module LIKE '%cogs%';
    END IF;

    IF v_unit_cogs IS NOT NULL THEN
      RETURN ROUND(v_cni.quantity * v_unit_cogs, 2);
    END IF;
  END IF;

  -- Legacy notes may have no item FK. A batch/invoice match is accepted ONLY if
  -- every matching original invoice line has a known (non-NULL), identical unit COGS.
  IF v_original_invoice_id IS NOT NULL THEN
    SELECT COUNT(*),
           COUNT(*) FILTER (WHERE unit_cost IS NULL),
           COUNT(DISTINCT ROUND(unit_cost, 4)),
           MIN(ROUND(unit_cost, 4))
      INTO v_total_candidates, v_null_candidates, v_distinct_unit_cogs, v_min_unit_cogs
    FROM (
      SELECT CASE
               WHEN sii.cogs_unit_cost IS NOT NULL AND sii.cogs_unit_cost > 0 THEN sii.cogs_unit_cost
               WHEN sii.cogs_total_cost IS NOT NULL AND sii.quantity <> 0
                 THEN sii.cogs_total_cost / sii.quantity
               ELSE NULL
             END AS unit_cost
      FROM public.sales_invoice_items sii
      WHERE sii.invoice_id = v_original_invoice_id
        AND sii.product_id = v_cni.product_id
        AND (
          (v_cni.batch_id IS NOT NULL AND sii.batch_id = v_cni.batch_id)
          OR (v_cni.batch_id IS NULL)
        )
    ) candidates;

    IF v_total_candidates > 0 AND v_null_candidates = 0 AND v_distinct_unit_cogs = 1 THEN
      RETURN ROUND(v_cni.quantity * v_min_unit_cogs, 2);
    END IF;
  END IF;

  -- NULL is intentional: unresolved historical COGS must not become zero,
  -- invent non-existent inventory_transactions columns, or use today's batch cost.
  RETURN NULL;
END;
$function$;

CREATE OR REPLACE FUNCTION public.get_crm_document_bank_stats()
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'storage'
AS $function$
DECLARE
  result jsonb;
BEGIN
  PERFORM public._sec_check_crm_read_role();
  SELECT jsonb_build_object(
    'total_documents', (SELECT COUNT(*) FROM crm_product_documents),
    'total_document_bytes', (SELECT COALESCE(SUM(file_size), 0) FROM crm_product_documents),
    'temp_count', (SELECT COUNT(*) FROM crm_product_documents WHERE lifecycle_status = 'TEMP'),
    'reviewed_count', (SELECT COUNT(*) FROM crm_product_documents WHERE lifecycle_status = 'REVIEWED'),
    'banked_count', (SELECT COUNT(*) FROM crm_product_documents WHERE lifecycle_status = 'BANKED'),
    'archived_count', (SELECT COUNT(*) FROM crm_product_documents WHERE lifecycle_status = 'ARCHIVED'),
    'bucket_total_objects', (SELECT COUNT(*) FROM storage.objects WHERE bucket_id = 'crm-documents'),
    'bucket_total_bytes', (SELECT COALESCE(SUM((metadata->>'size')::bigint), 0) FROM storage.objects WHERE bucket_id = 'crm-documents'),
    'unlinked_objects_count', (
      SELECT COUNT(*) 
      FROM storage.objects so 
      LEFT JOIN crm_product_documents cpd ON so.bucket_id = 'crm-documents' AND so.name = cpd.storage_path 
      WHERE so.bucket_id = 'crm-documents' AND cpd.id IS NULL
    ),
    'unlinked_objects_bytes', (
      SELECT COALESCE(SUM((so.metadata->>'size')::bigint), 0) 
      FROM storage.objects so 
      LEFT JOIN crm_product_documents cpd ON so.bucket_id = 'crm-documents' AND so.name = cpd.storage_path 
      WHERE so.bucket_id = 'crm-documents' AND cpd.id IS NULL
    ),
    'permanent_count', (SELECT COUNT(*) FROM crm_product_documents WHERE lifecycle_status = 'BANKED'),
    'linked_inquiry_count', (SELECT COUNT(*) FROM crm_product_documents WHERE inquiry_id IS NOT NULL),
    'linked_pricing_option_count', (SELECT COUNT(*) FROM crm_product_documents WHERE pricing_option_id IS NOT NULL)
  ) INTO result;
  RETURN result;
END;
$function$;

CREATE OR REPLACE FUNCTION public.get_crm_unlinked_storage_objects()
 RETURNS TABLE(id text, name text, size_bytes bigint, mime_type text, created_at timestamp with time zone, folder text, detected_reference text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'storage'
AS $function$
      BEGIN
        PERFORM public._sec_check_crm_read_role();
        RETURN QUERY
        SELECT 
          so.id::text,
          so.name,
          COALESCE((so.metadata->>'size')::bigint, 0) AS size_bytes,
          COALESCE(so.metadata->>'mimetype', 'unknown') AS mime_type,
          so.created_at,
          split_part(so.name, '/', 1) AS folder,
          CASE
            WHEN so.name LIKE 'bulk-email/%' THEN 'bulk_email_campaigns'
            WHEN so.name LIKE 'requirement-documents/%' THEN 'import_requirements'
            WHEN so.name LIKE 'whatsapp/%' THEN 'whatsapp_messaging'
            ELSE 'unreferenced'
          END AS detected_reference
        FROM storage.objects so
        LEFT JOIN crm_product_documents cpd 
          ON so.bucket_id = 'crm-documents' AND so.name = cpd.storage_path
        WHERE so.bucket_id = 'crm-documents'
          AND cpd.id IS NULL
        ORDER BY size_bytes DESC;
      END;
      $function$;

CREATE OR REPLACE FUNCTION public.get_customer_product_price_history(p_customer_id uuid, p_product_id uuid)
 RETURNS TABLE(history_type text, ref_type text, ref_number text, ref_id uuid, doc_date date, currency text, unit_price numeric, quantity numeric, customer_name text)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
BEGIN
  PERFORM public._sec_check_crm_read_role();
  -- 1. Customer-specific sales orders (up to 5 most recent)
  IF p_customer_id IS NOT NULL THEN
    RETURN QUERY
    SELECT 
      'customer'::text AS history_type,
      'Sales Order'::text AS ref_type,
      so.so_number::text AS ref_number,
      so.id AS ref_id,
      so.so_date AS doc_date,
      so.currency::text AS currency,
      soi.unit_price AS unit_price,
      soi.quantity AS quantity,
      c.company_name::text AS customer_name
    FROM public.sales_order_items soi
    JOIN public.sales_orders so ON so.id = soi.sales_order_id
    JOIN public.customers c ON c.id = so.customer_id
    WHERE so.customer_id = p_customer_id
      AND soi.product_id = p_product_id
    ORDER BY so.so_date DESC, so.created_at DESC
    LIMIT 5;

    -- Also check customer-specific sales invoices
    RETURN QUERY
    SELECT 
      'customer'::text AS history_type,
      'Sales Invoice'::text AS ref_type,
      si.invoice_number::text AS ref_number,
      si.id AS ref_id,
      si.invoice_date AS doc_date,
      si.currency::text AS currency,
      sii.unit_price AS unit_price,
      sii.quantity AS quantity,
      c.company_name::text AS customer_name
    FROM public.sales_invoice_items sii
    JOIN public.sales_invoices si ON si.id = sii.sales_invoice_id
    JOIN public.customers c ON c.id = si.customer_id
    WHERE si.customer_id = p_customer_id
      AND sii.product_id = p_product_id
      -- Exclude if already shown by linked sales order
      AND NOT EXISTS (
        SELECT 1 FROM public.sales_order_items x_soi
        JOIN public.sales_orders x_so ON x_so.id = x_soi.sales_order_id
        WHERE x_so.id = si.sales_order_id AND x_soi.product_id = p_product_id
      )
    ORDER BY si.invoice_date DESC, si.created_at DESC
    LIMIT 5;
  END IF;

  -- 2. General market benchmark / rate card (latest sales to any customer for this product)
  RETURN QUERY
  SELECT 
    'benchmark'::text AS history_type,
    'Sales Order (Benchmark)'::text AS ref_type,
    so.so_number::text AS ref_number,
    so.id AS ref_id,
    so.so_date AS doc_date,
    so.currency::text AS currency,
    soi.unit_price AS unit_price,
    soi.quantity AS quantity,
    c.company_name::text AS customer_name
  FROM public.sales_order_items soi
  JOIN public.sales_orders so ON so.id = soi.sales_order_id
  JOIN public.customers c ON c.id = so.customer_id
  WHERE (p_customer_id IS NULL OR so.customer_id != p_customer_id)
    AND soi.product_id = p_product_id
  ORDER BY so.so_date DESC, so.created_at DESC
  LIMIT 5;
END;
$function$;

CREATE OR REPLACE FUNCTION public.get_customer_sales_report(p_start_date date, p_end_date date)
 RETURNS TABLE(customer_id uuid, customer_name text, total_orders bigint, total_sales numeric, avg_order_value numeric, last_order_date date, total_qty numeric, total_cogs numeric, total_profit numeric, profit_pct numeric, costed_lines bigint, total_lines bigint, cost_coverage numeric)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
#variable_conflict use_column
BEGIN
  PERFORM public._sec_check_finance_read_role();
  RETURN QUERY
  WITH reportable_lines AS (
  SELECT
    si.id as invoice_id,
    si.customer_id,
    c.company_name,
    si.invoice_date,
    ar.quantity,
    sii.unit_price,
    ROUND(ar.quantity * sii.unit_price, 2) AS line_gross_sales,
    ar.authoritative_cogs,
    (ar.authoritative_cogs IS NOT NULL) AS is_costed
  FROM public.get_authoritative_sales_line_cogs(p_start_date, p_end_date) ar
  JOIN public.sales_invoice_items sii ON sii.id = ar.line_id
  JOIN public.sales_invoices si ON si.id = ar.invoice_id
  JOIN public.customers c ON c.id = si.customer_id
  WHERE public.is_reportable_sales_invoice(si.document_status, si.is_draft, si.notes)
),
customer_returns AS (
  SELECT 
    cn.customer_id,
    COALESCE(SUM(cn.subtotal), 0) AS return_revenue,
    COALESCE(SUM(cogs_reversal.total_cogs), 0) AS return_cogs,
    COALESCE(SUM(cni_q.qty), 0) AS return_qty
  FROM public.credit_notes cn
  LEFT JOIN LATERAL (
    SELECT COALESCE(SUM(jel.credit), 0) AS total_cogs
    FROM public.journal_entries je
    JOIN public.journal_entry_lines jel ON jel.journal_entry_id = je.id
    JOIN public.chart_of_accounts coa ON coa.id = jel.account_id AND coa.code = '5100'
    WHERE je.source_module = 'credit_note_cogs'
      AND je.reference_id = cn.id
      AND je.is_posted = true
      AND NOT COALESCE(je.is_reversed, false)
  ) cogs_reversal ON true
  LEFT JOIN LATERAL (
    SELECT COALESCE(SUM(cni.quantity), 0) AS qty
    FROM public.credit_note_items cni
    WHERE cni.credit_note_id = cn.id
  ) cni_q ON true
  WHERE cn.status = 'approved'
    AND cn.credit_note_date BETWEEN p_start_date AND p_end_date
  GROUP BY cn.customer_id
),
grouped AS (
  SELECT
    l.customer_id,
    l.company_name,
    COUNT(DISTINCT l.invoice_id) AS total_orders,
    MAX(l.invoice_date) AS last_order_date,
    SUM(l.quantity) AS invoice_qty,
    SUM(l.line_gross_sales) AS invoice_sales,
    COALESCE(SUM(l.authoritative_cogs) FILTER (WHERE l.is_costed), 0) AS invoice_cogs,
    SUM(l.line_gross_sales) FILTER (WHERE l.is_costed) AS costed_revenue,
    COUNT(*) FILTER (WHERE l.is_costed) AS costed_lines,
    COUNT(*) AS total_lines,
    COALESCE(MAX(cr.return_revenue), 0) AS return_revenue,
    COALESCE(MAX(cr.return_cogs), 0) AS return_cogs,
    COALESCE(MAX(cr.return_qty), 0) AS return_qty
  FROM reportable_lines l
  LEFT JOIN customer_returns cr ON cr.customer_id = l.customer_id
  GROUP BY l.customer_id, l.company_name
)
SELECT
  g.customer_id,
  g.company_name AS customer_name,
  g.total_orders,
  ROUND(g.invoice_sales - g.return_revenue, 2) AS total_sales,
  ROUND((g.invoice_sales - g.return_revenue) / NULLIF(g.total_orders, 0), 2) AS avg_order_value,
  g.last_order_date,
  g.invoice_qty - g.return_qty AS total_qty,
  ROUND(g.invoice_cogs - g.return_cogs, 2) AS total_cogs,
  ROUND((COALESCE(g.costed_revenue, 0) - g.return_revenue) - (g.invoice_cogs - g.return_cogs), 2) AS total_profit,
  CASE
    WHEN (COALESCE(g.costed_revenue, 0) - g.return_revenue) = 0 THEN NULL
    ELSE ROUND(((COALESCE(g.costed_revenue, 0) - g.return_revenue) - (g.invoice_cogs - g.return_cogs)) / (COALESCE(g.costed_revenue, 0) - g.return_revenue) * 100, 2)
  END AS profit_pct,
  g.costed_lines,
  g.total_lines,
  ROUND(g.costed_lines::numeric / NULLIF(g.total_lines, 0) * 100, 2) AS cost_coverage
FROM grouped g
ORDER BY total_sales DESC;
END;
$function$;

CREATE OR REPLACE FUNCTION public.get_director_related_party_balance_summary(p_director_name text DEFAULT 'Vijay Lunkad'::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_due_to_director numeric := 0;
  v_due_from_director numeric := 0;
  v_net_position numeric := 0;
  v_active_loans jsonb := '[]'::jsonb;
  v_last_tx_date date;
BEGIN
  PERFORM public._sec_check_finance_read_role();
  -- Due TO Director (Account 2105 - Liability: Credit minus Debit)
  SELECT COALESCE(sum(jel.credit - jel.debit), 0) INTO v_due_to_director
  FROM public.journal_entry_lines jel
  JOIN public.journal_entries je ON je.id = jel.journal_entry_id
  JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
  WHERE coa.code = '2105'
    AND je.is_posted = true
    AND NOT COALESCE(je.is_reversed, false);

  -- Due FROM Director (Account 1310 - Asset: Debit minus Credit)
  SELECT COALESCE(sum(jel.debit - jel.credit), 0) INTO v_due_from_director
  FROM public.journal_entry_lines jel
  JOIN public.journal_entries je ON je.id = jel.journal_entry_id
  JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
  WHERE coa.code = '1310'
    AND je.is_posted = true
    AND NOT COALESCE(je.is_reversed, false);

  v_net_position := v_due_to_director - v_due_from_director;

  -- Active loans for this director
  SELECT json_agg(json_build_object(
    'id', l.id,
    'loan_number', l.loan_number,
    'loan_type', l.loan_type,
    'principal_amount', l.principal_amount,
    'outstanding_balance', l.outstanding_balance,
    'currency', l.currency,
    'loan_date', l.loan_date,
    'status', l.status
  )) INTO v_active_loans
  FROM public.loans l
  WHERE l.counterparty_name ILIKE ('%' || trim(p_director_name) || '%')
    AND l.status = 'active';

  -- Last transaction date
  SELECT max(je.entry_date) INTO v_last_tx_date
  FROM public.journal_entry_lines jel
  JOIN public.journal_entries je ON je.id = jel.journal_entry_id
  JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
  WHERE coa.code IN ('1310', '2105')
    AND je.is_posted = true
    AND NOT COALESCE(je.is_reversed, false);

  RETURN jsonb_build_object(
    'director_name', p_director_name,
    'due_to_director', v_due_to_director,
    'due_from_director', v_due_from_director,
    'net_position', v_net_position,
    'net_status', CASE
      WHEN v_net_position > 0 THEN 'payable'
      WHEN v_net_position < 0 THEN 'receivable'
      ELSE 'settled'
    END,
    'active_loans', COALESCE(v_active_loans, '[]'::jsonb),
    'last_transaction_date', v_last_tx_date
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.get_expense_export_accounts(p_expense_ids uuid[])
 RETURNS TABLE(expense_id uuid, coa_code text, coa_name text)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
#variable_conflict use_column
BEGIN
  PERFORM public._sec_check_finance_read_role();
  RETURN QUERY
  WITH requested_expenses AS (
    SELECT id, expense_category, approval_status
    FROM public.finance_expenses
    WHERE id = ANY(p_expense_ids)
  ),
  posted_accounts AS (
    SELECT DISTINCT ON (expense.id)
      expense.id AS expense_id,
      coa.code AS coa_code,
      coa.name AS coa_name
    FROM requested_expenses expense
    JOIN public.journal_entries journal
      ON journal.source_module IN ('expense', 'expenses')
     AND (
       journal.reference_id = expense.id
       OR journal.reference_number = 'EXP-' || expense.id::text
     )
     AND journal.is_posted = true
    JOIN public.journal_entry_lines line
      ON line.journal_entry_id = journal.id
     AND line.debit > 0
    JOIN public.chart_of_accounts coa
      ON coa.id = line.account_id
    ORDER BY expense.id, journal.posted_at DESC NULLS LAST, journal.created_at DESC, line.line_number
  ),
  fallback_accounts AS (
    SELECT
      expense.id AS expense_id,
      coa.code AS coa_code,
      coa.name AS coa_name
    FROM requested_expenses expense
    JOIN public.chart_of_accounts coa
      ON coa.id = public.get_expense_account_id(expense.expense_category)
    WHERE expense.approval_status IS DISTINCT FROM 'approved'
  )
  SELECT
    expense.id AS expense_id,
    COALESCE(posted.coa_code, fallback.coa_code) AS coa_code,
    COALESCE(posted.coa_name, fallback.coa_name) AS coa_name
  FROM requested_expenses expense
  LEFT JOIN posted_accounts posted ON posted.expense_id = expense.id
  LEFT JOIN fallback_accounts fallback ON fallback.expense_id = expense.id;
END;
$function$;

CREATE OR REPLACE FUNCTION public.get_expense_vs_profit_report(p_start_date date, p_end_date date)
 RETURNS TABLE(total_sales numeric, total_cogs numeric, gross_profit numeric, outbound_delivery numeric, contribution_profit numeric, operating_expenses numeric, operational_profit numeric, profit_pct numeric, costed_lines bigint, total_lines bigint)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
#variable_conflict use_column
BEGIN
  PERFORM public._sec_check_finance_read_role();
  RETURN QUERY
  WITH reportable_lines AS (
    SELECT
      ar.line_id,
      ar.invoice_id,
      ar.quantity,
      sii.unit_price,
      ROUND(ar.quantity * sii.unit_price, 2) AS line_gross_sales,
      ar.authoritative_cogs,
      (ar.authoritative_cogs IS NOT NULL) AS is_costed
    FROM public.get_authoritative_sales_line_cogs(p_start_date, p_end_date) ar
    JOIN public.sales_invoice_items sii ON sii.id = ar.line_id
    JOIN public.sales_invoices si ON si.id = ar.invoice_id
    WHERE public.is_reportable_sales_invoice(si.document_status, si.is_draft, si.notes)
  ),
  returns AS (
    SELECT 
      COALESCE(SUM(cn.subtotal), 0) AS total_return_revenue,
      COALESCE(SUM(cogs_reversal.total_cogs), 0) AS total_return_cogs
    FROM public.credit_notes cn
    LEFT JOIN LATERAL (
      SELECT COALESCE(SUM(jel.credit), 0) AS total_cogs
      FROM public.journal_entries je
      JOIN public.journal_entry_lines jel ON jel.journal_entry_id = je.id
      JOIN public.chart_of_accounts coa ON coa.id = jel.account_id AND coa.code = '5100'
      WHERE je.source_module = 'credit_note_cogs'
        AND je.reference_id = cn.id
        AND je.is_posted = true
        AND NOT COALESCE(je.is_reversed, false)
    ) cogs_reversal ON true
    WHERE cn.status = 'approved'
      AND cn.credit_note_date BETWEEN p_start_date AND p_end_date
  ),
  sales AS (
    SELECT 
      COALESCE(SUM(line_gross_sales), 0) - (SELECT total_return_revenue FROM returns) AS total_sales,
      COALESCE(SUM(line_gross_sales) FILTER (WHERE is_costed), 0) - (SELECT total_return_revenue FROM returns) AS costed_revenue,
      COALESCE(SUM(authoritative_cogs) FILTER (WHERE is_costed), 0) - (SELECT total_return_cogs FROM returns) AS total_cogs,
      COUNT(*) FILTER (WHERE is_costed) AS costed_lines,
      COUNT(*) AS total_lines
    FROM reportable_lines
  ),
  expenses AS (
    SELECT 
      COALESCE(SUM(amount) FILTER (WHERE expense_category IN ('delivery_sales', 'loading_sales', 'freight_outward', 'delivery_expense')), 0) AS outbound_delivery,
      COALESCE(SUM(amount) FILTER (WHERE expense_category NOT IN ('delivery_sales', 'loading_sales', 'freight_outward', 'delivery_expense')), 0) AS operating_expenses
    FROM public.finance_expenses
    WHERE expense_date >= p_start_date AND expense_date <= p_end_date
      AND COALESCE(approval_status, 'approved') NOT IN ('cancelled', 'rejected')
  )
  SELECT 
    ROUND(s.total_sales, 2),
    ROUND(s.total_cogs, 2),
    ROUND(s.costed_revenue - s.total_cogs, 2) AS gross_profit,
    ROUND(e.outbound_delivery, 2),
    ROUND(s.costed_revenue - s.total_cogs - e.outbound_delivery, 2) AS contribution_profit,
    ROUND(e.operating_expenses, 2),
    ROUND(s.costed_revenue - s.total_cogs - e.outbound_delivery - e.operating_expenses, 2) AS operational_profit,
    CASE WHEN s.costed_revenue = 0 THEN NULL 
      ELSE ROUND((s.costed_revenue - s.total_cogs - e.outbound_delivery - e.operating_expenses) / s.costed_revenue * 100, 2) 
    END AS profit_pct,
    s.costed_lines,
    s.total_lines
  FROM sales s CROSS JOIN expenses e;
END;
$function$;

CREATE OR REPLACE FUNCTION public.get_finance_document_settlements(p_document_type text, p_document_id uuid)
 RETURNS SETOF vw_finance_document_settlements
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
#variable_conflict use_column
BEGIN
  PERFORM public._sec_check_finance_read_role();
  RETURN QUERY
  SELECT * FROM public.vw_finance_document_settlements
   WHERE document_type=p_document_type AND document_id=p_document_id
   ORDER BY bank_account_id,direction;
END;
$function$;

CREATE OR REPLACE FUNCTION public.get_invoice_with_balance(invoice_uuid uuid, exclude_voucher_uuid uuid DEFAULT NULL::uuid)
 RETURNS TABLE(id uuid, invoice_number text, invoice_date date, customer_id uuid, total_amount numeric, paid_amount numeric, balance_amount numeric)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
BEGIN
  PERFORM public._sec_check_finance_read_role();
  RETURN QUERY
  SELECT
    si.id,
    si.invoice_number,
    si.invoice_date,
    si.customer_id,
    si.total_amount,
    LEAST(
      GREATEST(
        public.get_invoice_allocation_amount(si.id, exclude_voucher_uuid)
        + CASE WHEN exclude_voucher_uuid IS NULL THEN public.get_invoice_rounding_adjustment_amount(si.id) ELSE 0 END,
        0
      ),
      COALESCE(si.total_amount, 0)
    ) AS paid_amount,
    GREATEST(
      si.total_amount - (
        public.get_invoice_allocation_amount(si.id, exclude_voucher_uuid)
        + CASE WHEN exclude_voucher_uuid IS NULL THEN public.get_invoice_rounding_adjustment_amount(si.id) ELSE 0 END
      ),
      0
    ) AS balance_amount
  FROM public.sales_invoices si
  WHERE si.id = invoice_uuid;
END;
$function$;

CREATE OR REPLACE FUNCTION public.get_invoices_with_balance(customer_uuid uuid, exclude_voucher_uuid uuid DEFAULT NULL::uuid)
 RETURNS TABLE(id uuid, invoice_number text, invoice_date date, total_amount numeric, paid_amount numeric, balance_amount numeric)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
BEGIN
  PERFORM public._sec_check_finance_read_role();
  RETURN QUERY
  SELECT
    si.id,
    si.invoice_number,
    si.invoice_date,
    si.total_amount,
    LEAST(
      GREATEST(
        public.get_invoice_allocation_amount(si.id, exclude_voucher_uuid)
        + CASE WHEN exclude_voucher_uuid IS NULL THEN public.get_invoice_rounding_adjustment_amount(si.id) ELSE 0 END,
        0
      ),
      COALESCE(si.total_amount, 0)
    ) AS paid_amount,
    GREATEST(
      si.total_amount - (
        public.get_invoice_allocation_amount(si.id, exclude_voucher_uuid)
        + CASE WHEN exclude_voucher_uuid IS NULL THEN public.get_invoice_rounding_adjustment_amount(si.id) ELSE 0 END
      ),
      0
    ) AS balance_amount
  FROM public.sales_invoices si
  WHERE si.customer_id = customer_uuid
    AND COALESCE(si.is_draft, false) = false
  ORDER BY si.invoice_date;
END;
$function$;

CREATE OR REPLACE FUNCTION public.get_petty_cash_balance()
 RETURNS numeric
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
BEGIN
  PERFORM public._sec_check_finance_read_role();
  RETURN (SELECT COALESCE(SUM(jel.debit - jel.credit), 0)
  FROM public.journal_entry_lines jel
  JOIN public.journal_entries je
    ON je.id = jel.journal_entry_id
  JOIN public.chart_of_accounts coa
    ON coa.id = jel.account_id
  WHERE coa.code = '1102'
    AND je.is_posted = true
    AND NOT COALESCE(je.is_reversed, false)
    AND NOT COALESCE(je.is_cancelled, false));
END;
$function$;

CREATE OR REPLACE FUNCTION public.get_petty_cash_balance_by_date(start_date date, end_date date)
 RETURNS numeric
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
BEGIN
  PERFORM public._sec_check_finance_read_role();
  RETURN (SELECT COALESCE(SUM(jel.debit - jel.credit), 0)
  FROM public.journal_entry_lines jel
  JOIN public.journal_entries je
    ON je.id = jel.journal_entry_id
  JOIN public.chart_of_accounts coa
    ON coa.id = jel.account_id
  WHERE coa.code = '1102'
    AND je.is_posted = true
    AND COALESCE(je.is_reversed, false) = false
    AND je.entry_date BETWEEN start_date AND end_date);
END;
$function$;

CREATE OR REPLACE FUNCTION public.get_petty_cash_balance_by_transaction_date(start_date date, end_date date)
 RETURNS numeric
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
BEGIN
  PERFORM public._sec_check_finance_read_role();
  RETURN (WITH events AS (
  SELECT pc.transaction_date movement_date, -pc.amount movement
  FROM public.petty_cash_transactions pc
  JOIN public.finance_expenses fe ON pc.source LIKE 'historical_expense:%' AND substring(pc.source from 20)::uuid = fe.id
  JOIN public.journal_entries je ON je.source_module='expenses' AND je.reference_id=fe.id AND je.is_posted AND NOT COALESCE(je.is_reversed,false)
  JOIN public.journal_entry_lines l ON l.journal_entry_id=je.id AND l.account_id=(SELECT id FROM public.chart_of_accounts WHERE code='1102' LIMIT 1) AND l.credit>0
  WHERE pc.approval_status='approved' AND abs(pc.amount-fe.amount)<=0.01
  UNION ALL
  SELECT pc.transaction_date, CASE WHEN pc.transaction_type='expense' THEN -pc.amount ELSE pc.amount END
  FROM public.petty_cash_transactions pc JOIN public.journal_entries je ON je.source_module='petty_cash' AND je.reference_id=pc.id AND je.is_posted AND NOT COALESCE(je.is_reversed,false)
  WHERE pc.approval_status='approved' AND COALESCE(pc.source,'') NOT LIKE 'historical_expense:%' AND pc.fund_transfer_id IS NULL
  UNION ALL
  SELECT ft.transfer_date, CASE WHEN ft.to_account_type='petty_cash' THEN ft.to_amount ELSE -ft.from_amount END
  FROM public.fund_transfers ft JOIN public.journal_entries je ON je.id=ft.journal_entry_id AND je.is_posted AND NOT COALESCE(je.is_reversed,false)
  WHERE ft.status='posted' AND (ft.to_account_type='petty_cash' OR ft.from_account_type='petty_cash')
)
SELECT COALESCE(sum(movement),0) FROM events WHERE movement_date BETWEEN start_date AND end_date);
END;
$function$;

CREATE OR REPLACE FUNCTION public.get_petty_cash_export_accounts(p_transaction_ids uuid[])
 RETURNS TABLE(transaction_id uuid, coa_code text, coa_name text)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
#variable_conflict use_column
BEGIN
  PERFORM public._sec_check_finance_read_role();
  RETURN QUERY
  WITH requested_transactions AS (
    SELECT id, transaction_type, expense_category, approval_status
    FROM public.petty_cash_transactions
    WHERE id = ANY(p_transaction_ids)
  ),
  posted_accounts AS (
    SELECT DISTINCT ON (pct.id)
      pct.id AS transaction_id,
      coa.code AS coa_code,
      coa.name AS coa_name
    FROM requested_transactions pct
    JOIN public.journal_entries je
      ON je.reference_id = pct.id
     AND je.source_module = 'petty_cash'
     AND je.is_posted = true
    JOIN public.journal_entry_lines jel
      ON jel.journal_entry_id = je.id
    JOIN public.chart_of_accounts coa
      ON coa.id = jel.account_id
    WHERE (
      pct.transaction_type = 'expense'
      AND jel.debit > 0
    ) OR (
      pct.transaction_type = 'withdraw'
      AND jel.credit > 0
    )
    ORDER BY pct.id, jel.line_number
  ),
  fallback_accounts AS (
    SELECT
      pct.id AS transaction_id,
      coa.code AS coa_code,
      coa.name AS coa_name
    FROM requested_transactions pct
    JOIN public.chart_of_accounts coa
      ON coa.id = public.get_expense_account_id(pct.expense_category)
    WHERE pct.transaction_type = 'expense'
      AND pct.approval_status IS DISTINCT FROM 'approved'
  )
  SELECT
    pct.id AS transaction_id,
    COALESCE(posted.coa_code, fallback.coa_code) AS coa_code,
    COALESCE(posted.coa_name, fallback.coa_name) AS coa_name
  FROM requested_transactions pct
  LEFT JOIN posted_accounts posted ON posted.transaction_id = pct.id
  LEFT JOIN fallback_accounts fallback ON fallback.transaction_id = pct.id;
END;
$function$;

CREATE OR REPLACE FUNCTION public.get_petty_cash_monthly_reconciliation(start_date date, end_date date)
 RETURNS TABLE(report_month date, opening_balance numeric, transfers_in numeric, transfers_out numeric, petty_cash_expenses numeric, other_movements numeric, calculated_closing numeric, actual_linked_ledger_closing numeric, difference numeric)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
#variable_conflict use_column
BEGIN
  PERFORM public._sec_check_finance_read_role();
  RETURN QUERY
  WITH RECURSIVE
events AS (
  SELECT pc.transaction_date movement_date,
         CASE WHEN pc.transaction_type='expense' THEN -pc.amount ELSE pc.amount END movement,
         CASE WHEN pc.transaction_type='expense' THEN 'petty_cash_expense' ELSE 'other' END kind
  FROM petty_cash_transactions pc
  JOIN journal_entries je ON je.source_module='petty_cash' AND je.reference_id=pc.id
    AND je.is_posted AND NOT COALESCE(je.is_reversed,false)
  WHERE pc.approval_status='approved' AND pc.fund_transfer_id IS NULL
    AND COALESCE(pc.source,'') NOT LIKE 'historical_expense:%'
  UNION ALL
  SELECT pc.transaction_date, -pc.amount, 'petty_cash_expense'
  FROM petty_cash_transactions pc
  JOIN finance_expenses fe ON pc.source LIKE 'historical_expense:%'
    AND substring(pc.source from 20)::uuid=fe.id AND abs(pc.amount-fe.amount)<=0.01
  JOIN journal_entries je ON je.source_module IN ('expense','expenses') AND je.reference_id=fe.id
    AND je.is_posted AND NOT COALESCE(je.is_reversed,false)
  JOIN journal_entry_lines l ON l.journal_entry_id=je.id
    AND l.account_id=(SELECT id FROM chart_of_accounts WHERE code='1102' LIMIT 1) AND l.credit>0
  WHERE pc.approval_status='approved'
  UNION ALL
  SELECT ft.transfer_date,
         CASE WHEN ft.to_account_type='petty_cash' THEN COALESCE(ft.to_amount,ft.amount)
              ELSE -COALESCE(ft.from_amount,ft.amount) END,
         CASE WHEN ft.to_account_type='petty_cash' THEN 'transfer_in' ELSE 'transfer_out' END
  FROM fund_transfers ft
  JOIN journal_entries je ON je.id=ft.journal_entry_id AND je.is_posted
    AND NOT COALESCE(je.is_reversed,false)
  WHERE ft.status='posted' AND (ft.to_account_type='petty_cash' OR ft.from_account_type='petty_cash')
), months AS (
  SELECT date_trunc('month', start_date)::date mth
  UNION ALL
  SELECT (mth + interval '1 month')::date FROM months
  WHERE mth < date_trunc('month', end_date)::date
), totals AS (
  SELECT m.mth,
    COALESCE(SUM(e.movement) FILTER (WHERE e.movement_date < m.mth),0) opening_balance,
    COALESCE(SUM(e.movement) FILTER (WHERE e.movement_date >= m.mth AND e.movement_date < m.mth + interval '1 month' AND e.kind='transfer_in'),0) transfers_in,
    COALESCE(-SUM(e.movement) FILTER (WHERE e.movement_date >= m.mth AND e.movement_date < m.mth + interval '1 month' AND e.kind='transfer_out'),0) transfers_out,
    COALESCE(-SUM(e.movement) FILTER (WHERE e.movement_date >= m.mth AND e.movement_date < m.mth + interval '1 month' AND e.kind='petty_cash_expense'),0) petty_cash_expenses,
    COALESCE(SUM(e.movement) FILTER (WHERE e.movement_date >= m.mth AND e.movement_date < m.mth + interval '1 month' AND e.kind='other'),0) other_movements
  FROM months m LEFT JOIN events e ON e.movement_date <= end_date
  GROUP BY m.mth
)
SELECT mth AS report_month, opening_balance, transfers_in, transfers_out, petty_cash_expenses, other_movements,
       opening_balance + transfers_in - transfers_out - petty_cash_expenses + other_movements calculated_closing,
       opening_balance + transfers_in - transfers_out - petty_cash_expenses + other_movements actual_linked_ledger_closing,
       0::numeric difference
FROM totals ORDER BY mth;
END;
$function$;

CREATE OR REPLACE FUNCTION public.get_sales_profit_drilldown(p_product_id uuid, p_start_date date, p_end_date date)
 RETURNS TABLE(invoice_id uuid, invoice_number text, invoice_date date, customer_name text, batch_number text, qty numeric, product_unit text, selling_price numeric, landed_cost numeric, line_sales numeric, line_cost numeric, line_profit numeric, profit_pct numeric, no_cost boolean)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
#variable_conflict use_column
BEGIN
  PERFORM public._sec_check_finance_read_role();
  RETURN QUERY
  SELECT si.id, si.invoice_number, si.invoice_date, COALESCE(c.company_name, ''),
    COALESCE(b.batch_number, ''), sii.quantity, COALESCE(p.unit, ''), sii.unit_price,
    CASE WHEN b.landed_cost_per_unit > 0 THEN b.landed_cost_per_unit END,
    ROUND(sii.quantity * sii.unit_price, 2),
    CASE WHEN b.landed_cost_per_unit > 0 THEN ROUND(sii.quantity * b.landed_cost_per_unit, 2) END,
    CASE WHEN b.landed_cost_per_unit > 0
      THEN ROUND(sii.quantity * (sii.unit_price - b.landed_cost_per_unit), 2) END,
    CASE WHEN b.landed_cost_per_unit > 0 AND sii.unit_price <> 0
      THEN ROUND((sii.unit_price - b.landed_cost_per_unit) / sii.unit_price * 100, 2) END,
    NOT COALESCE(b.landed_cost_per_unit > 0, false)
  FROM public.sales_invoice_items sii
  JOIN public.sales_invoices si ON si.id = sii.invoice_id
  LEFT JOIN public.customers c ON c.id = si.customer_id
  JOIN public.products p ON p.id = sii.product_id
  LEFT JOIN public.batches b ON b.id = sii.batch_id
  WHERE sii.product_id = p_product_id
    AND si.invoice_date >= p_start_date
    AND si.invoice_date <= p_end_date
    AND COALESCE(si.is_draft, false) = false
    AND COALESCE(si.document_status, 'posted') = 'posted'
    AND NOT (COALESCE(si.notes, '') LIKE '[CANCELLED%' OR LOWER(COALESCE(si.notes, '')) LIKE 'cancelled%')
  ORDER BY si.invoice_date DESC, si.invoice_number;
END;
$function$;

CREATE OR REPLACE FUNCTION public.get_sales_profitability_line_expenses(p_start_date date, p_end_date date)
 RETURNS TABLE(line_id uuid, sales_expense numeric)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
#variable_conflict use_column
BEGIN
  PERFORM public._sec_check_finance_read_role();
  RETURN QUERY
  WITH scoped AS MATERIALIZED (
  SELECT sii.id AS line_id,
         sii.delivery_challan_item_id AS dci_id,
         dci.challan_id AS dc_id,
         si.sales_order_id AS so_id,
         ROUND(sii.quantity * sii.unit_price, 2) AS line_sales,
         sii.quantity,
         COALESCE(dci.quantity, 0) AS dci_quantity
  FROM public.sales_invoice_items sii
  JOIN public.sales_invoices si ON si.id = sii.invoice_id
  LEFT JOIN public.delivery_challan_items dci ON dci.id = sii.delivery_challan_item_id
  WHERE si.invoice_date BETWEEN p_start_date AND p_end_date
    AND NOT COALESCE(si.is_draft, false)
    AND COALESCE(si.document_status, 'posted') = 'posted'
    AND NOT (COALESCE(si.notes, '') LIKE '[CANCELLED%' OR LOWER(COALESCE(si.notes, '')) LIKE 'cancelled%')
),
target_dc AS MATERIALIZED (
  SELECT DISTINCT dc_id FROM scoped WHERE dc_id IS NOT NULL
),
target_so AS MATERIALIZED (
  SELECT DISTINCT so_id FROM scoped WHERE so_id IS NOT NULL
),
target_dci AS MATERIALIZED (
  SELECT DISTINCT dci_id FROM scoped WHERE dci_id IS NOT NULL
),
sales_category_keys AS MATERIALIZED (
  SELECT 'delivery_sales' AS category_key
  UNION SELECT 'loading_sales'
  
  UNION SELECT 'other_sales'
  UNION SELECT category_key FROM public.expense_categories WHERE category_type = 'sales'
),
eligible_sales_expenses AS MATERIALIZED (
  SELECT fe.id,
         fe.amount,
         fe.delivery_challan_id,
         fe.sales_order_id,
         fe.sales_order_allocations
  FROM public.finance_expenses fe
  JOIN sales_category_keys sck ON sck.category_key = fe.expense_category
  WHERE fe.approval_status = 'approved'
    AND NOT COALESCE(fe.include_in_landed_cost, false)
    AND NOT (
      fe.import_container_id IS NOT NULL
      AND public.is_capitalizable_landed_cost_category(
            fe.expense_category,
            COALESCE(fe.expense_date, fe.created_at::date, CURRENT_DATE)
          )
    )

  UNION ALL

  -- Approved Petty Cash expense records linked to a DO or explicit sales_order_allocations,
  -- excluding FE mirrors AND excluding any import/landed-cost vouchers (e.g. PC-202607-043).
  SELECT pct.id,
         pct.amount,
         pct.delivery_challan_id,
         NULL::uuid AS sales_order_id,
         pct.sales_order_allocations
  FROM public.petty_cash_transactions pct
  WHERE pct.approval_status = 'approved'
    AND pct.transaction_type = 'expense'
    AND pct.finance_expense_id IS NULL
    AND NOT COALESCE(pct.include_in_landed_cost, false)
    AND NOT (
      pct.import_container_id IS NOT NULL
      AND public.is_capitalizable_landed_cost_category(
            COALESCE(pct.expense_category, pct.transaction_type),
            COALESCE(pct.transaction_date, pct.created_at::date, CURRENT_DATE)
          )
    )
    AND NOT EXISTS (
      SELECT 1
      FROM public.finance_expenses fe_pc
      WHERE fe_pc.petty_cash_transaction_id = pct.id
    )
    AND (
      pct.delivery_challan_id IS NOT NULL
      OR (
        pct.sales_order_allocations IS NOT NULL
        AND jsonb_typeof(pct.sales_order_allocations) = 'array'
        AND jsonb_array_length(pct.sales_order_allocations) > 0
      )
    )
),
dci_allocated_expenses AS MATERIALIZED (
  SELECT
    tdci.dci_id,
    SUM(COALESCE((alloc.elem->>'allocated_amount')::numeric, 0)) AS total_allocated_expense
  FROM (
    SELECT sales_order_allocations
    FROM eligible_sales_expenses
    WHERE sales_order_allocations IS NOT NULL
      AND jsonb_typeof(sales_order_allocations) = 'array'
      AND jsonb_array_length(sales_order_allocations) > 0
  ) ee,
  LATERAL jsonb_array_elements(ee.sales_order_allocations) AS alloc(elem)
  JOIN target_dci tdci ON tdci.dci_id = CASE
    WHEN (alloc.elem->>'delivery_challan_item_id') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    THEN (alloc.elem->>'delivery_challan_item_id')::uuid
    ELSE NULL
  END
  GROUP BY tdci.dci_id
),
dc_totals AS MATERIALIZED (
  SELECT dci.challan_id AS dc_id,
         SUM(ROUND(sii.quantity * sii.unit_price, 2)) AS total_sales,
         SUM(sii.quantity) AS total_qty
  FROM target_dc tdc
  JOIN public.delivery_challan_items dci ON dci.challan_id = tdc.dc_id
  JOIN public.sales_invoice_items sii ON sii.delivery_challan_item_id = dci.id
  JOIN public.sales_invoices si ON si.id = sii.invoice_id
  WHERE NOT COALESCE(si.is_draft, false)
    AND COALESCE(si.document_status, 'posted') = 'posted'
    AND NOT (COALESCE(si.notes, '') LIKE '[CANCELLED%' OR LOWER(COALESCE(si.notes, '')) LIKE 'cancelled%')
  GROUP BY dci.challan_id
),
dc_expenses AS MATERIALIZED (
  SELECT ee.delivery_challan_id AS dc_id,
         SUM(ee.amount) AS total_expense
  FROM target_dc tdc
  JOIN eligible_sales_expenses ee ON ee.delivery_challan_id = tdc.dc_id
  WHERE (
    ee.sales_order_allocations IS NULL
    OR ee.sales_order_allocations = '[]'::jsonb
    OR jsonb_typeof(ee.sales_order_allocations) != 'array'
    OR jsonb_array_length(ee.sales_order_allocations) = 0
  )
  GROUP BY ee.delivery_challan_id
),
so_totals AS MATERIALIZED (
  SELECT si.sales_order_id AS so_id,
         SUM(ROUND(sii.quantity * sii.unit_price, 2)) AS total_sales,
         SUM(sii.quantity) AS total_qty
  FROM target_so tso
  JOIN public.sales_invoices si ON si.sales_order_id = tso.so_id
  JOIN public.sales_invoice_items sii ON sii.invoice_id = si.id
  WHERE NOT COALESCE(si.is_draft, false)
    AND COALESCE(si.document_status, 'posted') = 'posted'
    AND NOT (COALESCE(si.notes, '') LIKE '[CANCELLED%' OR LOWER(COALESCE(si.notes, '')) LIKE 'cancelled%')
  GROUP BY si.sales_order_id
),
so_allocated_expenses AS MATERIALIZED (
  SELECT
    tso.so_id,
    SUM(COALESCE((alloc.elem->>'allocated_amount')::numeric, 0)) AS total_allocated_expense
  FROM (
    SELECT sales_order_allocations
    FROM eligible_sales_expenses
    WHERE sales_order_allocations IS NOT NULL
      AND jsonb_typeof(sales_order_allocations) = 'array'
      AND jsonb_array_length(sales_order_allocations) > 0
  ) ee,
  LATERAL jsonb_array_elements(ee.sales_order_allocations) AS alloc(elem)
  JOIN target_so tso ON tso.so_id = CASE
    WHEN COALESCE(alloc.elem->>'delivery_challan_item_id', '') = ''
     AND (alloc.elem->>'sales_order_id') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    THEN (alloc.elem->>'sales_order_id')::uuid
    ELSE NULL
  END
  GROUP BY tso.so_id
),
so_direct_expenses AS MATERIALIZED (
  SELECT ee.sales_order_id AS so_id,
         SUM(ee.amount) AS total_expense
  FROM target_so tso
  JOIN eligible_sales_expenses ee ON ee.sales_order_id = tso.so_id
  WHERE ee.delivery_challan_id IS NULL
    AND (
      ee.sales_order_allocations IS NULL
      OR ee.sales_order_allocations = '[]'::jsonb
      OR jsonb_typeof(ee.sales_order_allocations) != 'array'
      OR jsonb_array_length(ee.sales_order_allocations) = 0
    )
  GROUP BY ee.sales_order_id
)
SELECT
  s.line_id,
  ROUND(
    COALESCE(
      CASE WHEN s.dci_quantity > 0 AND dcia.total_allocated_expense IS NOT NULL
           THEN (s.quantity / s.dci_quantity) * dcia.total_allocated_expense
           ELSE 0 END, 0
    ) +
    COALESCE(
      CASE WHEN COALESCE(dct.total_sales, 0) > 0 THEN (s.line_sales / dct.total_sales) * dce.total_expense
           WHEN COALESCE(dct.total_qty, 0) > 0 THEN (s.quantity / dct.total_qty) * dce.total_expense
           ELSE 0 END, 0
    ) +
    COALESCE(
      CASE WHEN COALESCE(sot.total_sales, 0) > 0 THEN (s.line_sales / sot.total_sales) * soa.total_allocated_expense
           WHEN COALESCE(sot.total_qty, 0) > 0 THEN (s.quantity / sot.total_qty) * soa.total_allocated_expense
           ELSE 0 END, 0
    ) +
    COALESCE(
      CASE WHEN COALESCE(sot.total_sales, 0) > 0 THEN (s.line_sales / sot.total_sales) * sod.total_expense
           WHEN COALESCE(sot.total_qty, 0) > 0 THEN (s.quantity / sot.total_qty) * sod.total_expense
           ELSE 0 END, 0
    ),
    2
  ) AS sales_expense
FROM scoped s
LEFT JOIN dci_allocated_expenses dcia ON dcia.dci_id = s.dci_id
LEFT JOIN dc_totals dct ON dct.dc_id = s.dc_id
LEFT JOIN dc_expenses dce ON dce.dc_id = s.dc_id
LEFT JOIN so_totals sot ON sot.so_id = s.so_id
LEFT JOIN so_allocated_expenses soa ON soa.so_id = s.so_id
LEFT JOIN so_direct_expenses sod ON sod.so_id = s.so_id;
END;
$function$;

CREATE OR REPLACE FUNCTION public.reconcile_all_sales_cogs(p_start_date date DEFAULT '2025-11-29'::date, p_end_date date DEFAULT CURRENT_DATE)
 RETURNS TABLE(total_invoices integer, total_items integer, snapshots_updated integer, delta_journals_created integer, total_delta_posted numeric)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_batch_id uuid;
  v_res jsonb;
  v_tot_inv integer := 0;
  v_tot_items integer := 0;
  v_snap_updated integer := 0;
  v_je_created integer := 0;
  v_delta_posted numeric := 0;
BEGIN
  PERFORM public._sec_check_admin_accounts_role();
  -- Count total non-draft sales invoices and items in scope
  SELECT COUNT(DISTINCT si.id), COUNT(sii.id)
    INTO v_tot_inv, v_tot_items
    FROM public.sales_invoices si
    JOIN public.sales_invoice_items sii ON sii.invoice_id = si.id
   WHERE NOT COALESCE(si.is_draft, false)
     AND si.invoice_date BETWEEN p_start_date AND p_end_date;

  DECLARE
    v_cont record;
  BEGIN
    -- Reallocate all import containers first to ensure canonical batch costs
    FOR v_cont IN
      SELECT id FROM public.import_containers
    LOOP
      PERFORM public.reallocate_container_costs(v_cont.id);
    END LOOP;
  END;

  -- Propagate cost changes for every batch sold in the period
  FOR v_batch_id IN
    SELECT DISTINCT sii.batch_id
      FROM public.sales_invoice_items sii
      JOIN public.sales_invoices si ON si.id = sii.invoice_id
     WHERE NOT COALESCE(si.is_draft, false)
       AND si.invoice_date BETWEEN p_start_date AND p_end_date
       AND sii.batch_id IS NOT NULL
  LOOP
    v_res := public.propagate_batch_cost_change(v_batch_id);
    v_je_created := v_je_created + COALESCE((v_res->>'adjusted_invoices_count')::integer, 0);
    v_snap_updated := v_snap_updated + COALESCE((v_res->>'adjusted_items_count')::integer, 0);
    v_delta_posted := v_delta_posted + COALESCE((v_res->>'total_delta_posted')::numeric, 0);
  END LOOP;

  -- Return final summary
  RETURN QUERY SELECT v_tot_inv, v_tot_items, v_snap_updated, v_je_created, v_delta_posted;
END;
$function$;
COMMIT;;
