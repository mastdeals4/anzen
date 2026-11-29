-- Migration: Final Production Accounting Closure (Sections 2, 3, 4, 5, 6)
-- Idempotent and forward-safe.
-- Preserves all historical posted journals, cost-locked batches, and cancelled EXP/26/221 records.

-- ============================================================================
-- SECTION 2: Bank Reconciliation Idempotency
-- ============================================================================

CREATE OR REPLACE FUNCTION public.link_bank_statement_line(
  p_bank_line_id uuid,
  p_document_type text,
  p_document_id uuid,
  p_payment_kind text DEFAULT NULL::text,
  p_allocation_amount numeric DEFAULT NULL::numeric
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_line public.bank_statement_lines%rowtype;
  v_expense public.finance_expenses%rowtype;
  v_je uuid;
  v_existing_payment_je uuid;
  v_bank_coa uuid;
  v_bank_currency text;
  v_expense_currency text;
  v_bank_total numeric;
  v_bank_allocated numeric;
  v_bank_remaining numeric;
  v_doc_total numeric;
  v_doc_allocated numeric;
  v_doc_remaining numeric;
  v_allocate numeric;
  v_allocation_id uuid := gen_random_uuid();
  v_settlement_coa uuid;
  v_rate numeric;
  v_functional_amount numeric;
  v_entry text;
  v_period_id uuid;
  v_kind text;
  v_explicit_kind text := NULLIF(btrim(COALESCE(p_payment_kind, '')), '');
BEGIN
  IF auth.role() = 'authenticated' AND auth.uid() IS NOT NULL THEN
    PERFORM public._sec_check_finance_role();
  ELSIF auth.role() = 'anon' THEN
    RAISE EXCEPTION 'Not authenticated' USING ERRCODE = '42501';
  END IF;

  IF p_document_type = 'expense' THEN
    v_kind := CASE
      WHEN v_explicit_kind = 'pph23' THEN 'pph23'
      ELSE 'supplier'
    END;
  ELSIF p_document_type = 'payment' THEN
    v_kind := COALESCE(NULLIF(v_explicit_kind, 'unclassified'), 'supplier');
  ELSIF p_document_type = 'receipt' THEN
    v_kind := CASE
      WHEN v_explicit_kind IS NOT NULL AND v_explicit_kind NOT IN ('supplier', 'unclassified') THEN v_explicit_kind
      ELSE 'customer_receipt'
    END;
  ELSIF p_document_type = 'fund_transfer' THEN
    v_kind := CASE
      WHEN v_explicit_kind IS NOT NULL AND v_explicit_kind NOT IN ('supplier', 'unclassified') THEN v_explicit_kind
      ELSE 'fund_transfer'
    END;
  ELSIF p_document_type = 'tax_payment' THEN
    v_kind := CASE
      WHEN v_explicit_kind IS NOT NULL AND v_explicit_kind NOT IN ('supplier', 'unclassified') THEN v_explicit_kind
      ELSE 'tax'
    END;
  ELSIF p_document_type = 'petty_cash' THEN
    v_kind := CASE
      WHEN v_explicit_kind IS NOT NULL AND v_explicit_kind NOT IN ('supplier', 'unclassified') THEN v_explicit_kind
      ELSE 'petty_cash'
    END;
  ELSIF p_document_type = 'journal' THEN
    v_kind := CASE
      WHEN v_explicit_kind IS NOT NULL AND v_explicit_kind NOT IN ('supplier', 'journal', 'unclassified') THEN v_explicit_kind
      ELSE 'other'
    END;
  ELSE
    RAISE EXCEPTION 'Unsupported reconciliation document type %', p_document_type;
  END IF;

  SELECT * INTO v_line FROM public.bank_statement_lines WHERE id = p_bank_line_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Bank statement line not found'; END IF;

  IF p_document_type = 'expense' THEN
    SELECT * INTO v_expense FROM public.finance_expenses WHERE id = p_document_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'Expense not found'; END IF;
    SELECT (array_agg(id ORDER BY created_at DESC, id DESC))[1] INTO v_je
      FROM public.journal_entries
     WHERE source_module IN ('expense', 'expenses')
       AND (reference_id = p_document_id OR reference_number = 'EXP-' || p_document_id::text)
       AND is_posted = true
       AND NOT COALESCE(is_reversed, false)
       AND NOT COALESCE(is_cancelled, false);
  ELSIF p_document_type = 'receipt' THEN
    SELECT journal_entry_id INTO v_je FROM public.receipt_vouchers WHERE id = p_document_id;
  ELSIF p_document_type = 'payment' THEN
    SELECT journal_entry_id INTO v_je FROM public.payment_vouchers WHERE id = p_document_id;
  ELSIF p_document_type = 'fund_transfer' THEN
    SELECT journal_entry_id INTO v_je FROM public.fund_transfers WHERE id = p_document_id;
  ELSIF p_document_type = 'petty_cash' THEN
    SELECT journal_entry_id INTO v_je FROM public.petty_cash_transactions WHERE id = p_document_id;
  ELSIF p_document_type = 'tax_payment' THEN
    SELECT journal_entry_id INTO v_je FROM public.tax_payments WHERE id = p_document_id;
  ELSIF p_document_type = 'journal' THEN
    SELECT id INTO v_je FROM public.journal_entries
     WHERE id = p_document_id AND is_posted AND NOT COALESCE(is_reversed, false) AND NOT COALESCE(is_cancelled, false);
  END IF;

  IF v_je IS NULL THEN
    RAISE EXCEPTION 'Document must have an active posted journal before reconciliation';
  END IF;

  SELECT coa_id, upper(currency) INTO v_bank_coa, v_bank_currency
    FROM public.bank_accounts WHERE id = v_line.bank_account_id;
  IF v_bank_coa IS NULL THEN
    RAISE EXCEPTION 'Selected bank account has no General Ledger account';
  END IF;

  IF p_document_type <> 'expense' THEN
    SELECT COALESCE(sum(CASE WHEN COALESCE(v_line.credit_amount, 0) > 0 THEN COALESCE(jel.transaction_debit, jel.debit)
                             ELSE COALESCE(jel.transaction_credit, jel.credit) END), 0)
      INTO v_doc_total FROM public.journal_entry_lines jel
     WHERE jel.journal_entry_id = v_je AND jel.account_id = v_bank_coa;
    IF v_doc_total <= 0.01 THEN
      RAISE EXCEPTION 'Document journal does not contain the selected bank account on the matching side';
    END IF;
  END IF;

  v_bank_total := COALESCE(NULLIF(v_line.debit_amount, 0), NULLIF(v_line.credit_amount, 0), 0);
  v_bank_allocated := COALESCE((
    SELECT sum(allocation_amount) FROM public.bank_statement_allocations
     WHERE bank_statement_line_id = p_bank_line_id
  ), 0);
  v_bank_remaining := GREATEST(v_bank_total - v_bank_allocated, 0);

  IF p_document_type = 'expense' THEN
    v_expense_currency := upper(coalesce(NULLIF(v_expense.transaction_currency, ''), NULLIF(v_expense.currency_code, ''), v_bank_currency, 'IDR'));
    IF v_expense_currency <> v_bank_currency THEN
      RAISE EXCEPTION 'Bank account currency (%) does not match expense currency (%)', v_bank_currency, v_expense_currency;
    END IF;
    v_doc_total := CASE WHEN v_kind = 'pph23' THEN COALESCE(v_expense.pph_amount, 0)
                        ELSE round(COALESCE(NULLIF(v_expense.settlement_amount, 0), GREATEST(COALESCE(v_expense.amount, 0) - COALESCE(v_expense.pph_amount, 0), 0), 0), 2) END;
    IF v_kind = 'pph23' THEN
      SELECT id INTO v_settlement_coa FROM public.chart_of_accounts WHERE code = '2131' LIMIT 1;
      IF v_settlement_coa IS NULL THEN RAISE EXCEPTION 'Account 2131 (PPh 23 Payable) not found'; END IF;
    ELSE
      SELECT id INTO v_settlement_coa FROM public.chart_of_accounts WHERE code = '2110' LIMIT 1;
      IF v_settlement_coa IS NULL THEN RAISE EXCEPTION 'Account 2110 (Accounts Payable) not found'; END IF;
    END IF;
  END IF;

  v_doc_allocated := COALESCE((
    SELECT sum(allocation_amount) FROM public.bank_statement_allocations
     WHERE document_type = p_document_type AND document_id = p_document_id
       AND (p_document_type <> 'expense' OR payment_kind = v_kind)
  ), 0);
  v_doc_remaining := GREATEST(v_doc_total - v_doc_allocated, 0);

  -- Idempotent short-circuit if this exact (bank_line, document, kind) allocation already exists
  IF EXISTS (
    SELECT 1 FROM public.bank_statement_allocations a
     WHERE a.bank_statement_line_id = p_bank_line_id
       AND a.document_type = p_document_type
       AND a.document_id = p_document_id
       AND a.payment_kind = v_kind
  ) THEN
    SELECT a.allocation_amount, a.journal_entry_id INTO v_allocate, v_existing_payment_je
      FROM public.bank_statement_allocations a
     WHERE a.bank_statement_line_id = p_bank_line_id
       AND a.document_type = p_document_type
       AND a.document_id = p_document_id
       AND a.payment_kind = v_kind
     LIMIT 1;

    PERFORM public.sync_bank_line_allocation_owner(p_bank_line_id);
    UPDATE public.bank_statement_lines
       SET matched_at = COALESCE(matched_at, now()),
           matched_by = COALESCE(matched_by, auth.uid()),
           manually_unlinked = false
     WHERE id = p_bank_line_id;
    PERFORM public.refresh_bank_statement_allocation_status(p_bank_line_id);
    IF p_document_type = 'expense' THEN PERFORM public.recalculate_expense_payment_state(p_document_id); END IF;
    RETURN jsonb_build_object(
      'allocation_amount', v_allocate,
      'bank_total', v_bank_total,
      'bank_allocated', v_bank_allocated,
      'bank_remaining', v_bank_remaining,
      'document_total', v_doc_total,
      'document_allocated', v_doc_allocated,
      'document_remaining', v_doc_remaining,
      'journal_entry_id', COALESCE(v_existing_payment_je, v_je),
      'payment_kind', v_kind,
      'status', 'already_linked'
    );
  END IF;

  v_allocate := round(COALESCE(NULLIF(p_allocation_amount, 0), LEAST(v_bank_remaining, v_doc_remaining)), 2);
  IF v_allocate <= 0.01 THEN RAISE EXCEPTION 'No remaining amount is available to allocate'; END IF;
  IF v_allocate > v_bank_remaining + 0.01 THEN RAISE EXCEPTION 'Allocation exceeds remaining bank amount'; END IF;
  IF v_allocate > v_doc_remaining + 0.01 THEN RAISE EXCEPTION 'Allocation exceeds document outstanding amount'; END IF;

  IF p_document_type = 'expense' THEN
    -- Idempotency: reuse an existing active, non-reversed, non-cancelled expense_payment journal
    -- for this expense and bank account that is not already bound to another allocation,
    -- rather than creating a duplicate payment journal.
    SELECT je.id INTO v_existing_payment_je
      FROM public.journal_entries je
     WHERE je.source_module = 'expense_payment'
       AND je.reference_id = p_document_id
       AND je.is_posted = true
       AND NOT COALESCE(je.is_reversed, false)
       AND NOT COALESCE(je.is_cancelled, false)
       AND NOT EXISTS (
         SELECT 1 FROM public.bank_statement_allocations bsa
          WHERE bsa.journal_entry_id = je.id
       )
       AND EXISTS (
         SELECT 1 FROM public.journal_entry_lines jel
          WHERE jel.journal_entry_id = je.id
            AND jel.account_id = v_bank_coa
            AND ABS(COALESCE(NULLIF(jel.transaction_credit, 0), jel.credit, 0) - v_allocate) <= 0.01
       )
       AND EXISTS (
         SELECT 1 FROM public.journal_entry_lines jel
          WHERE jel.journal_entry_id = je.id
            AND jel.account_id = v_settlement_coa
            AND ABS(COALESCE(NULLIF(jel.transaction_debit, 0), jel.debit, 0) - v_allocate) <= 0.01
       )
     ORDER BY
       (je.id = v_line.matched_entry_id) DESC NULLS LAST,
       (je.description ILIKE '%' || COALESCE(NULLIF(btrim(v_line.reference), ''), v_line.id::text) || '%') DESC,
       (je.entry_date = v_line.transaction_date) DESC,
       je.created_at DESC
     LIMIT 1;

    IF v_existing_payment_je IS NOT NULL THEN
      v_je := v_existing_payment_je;
    ELSE
      v_rate := COALESCE(NULLIF(v_expense.exchange_rate, 0), 1);
      v_functional_amount := round(v_allocate * v_rate, 2);
      SELECT id INTO v_period_id FROM public.accounting_periods
       WHERE v_line.transaction_date BETWEEN start_date AND end_date
       ORDER BY start_date DESC LIMIT 1;
      v_entry := public.next_journal_entry_number();
      INSERT INTO public.journal_entries (
        entry_number, entry_date, period_id, source_module, reference_id,
        reference_number, description, total_debit, total_credit, is_posted,
        is_reversed, posted_by, posted_at, created_by, transaction_currency,
        functional_currency, exchange_rate, amounts_are_functional
      ) VALUES (
        v_entry, v_line.transaction_date, v_period_id, 'expense_payment', p_document_id,
        'EXP-PAY-' || p_bank_line_id::text || '-' || p_document_id::text || '-' || v_kind,
        'Bank reconciliation payment for ' || COALESCE(v_expense.voucher_number, 'expense') || ' (Statement ' || COALESCE(v_line.reference, v_line.id::text) || ')',
        v_functional_amount, v_functional_amount, true, false, auth.uid(), now(), auth.uid(),
        v_expense_currency, 'IDR', v_rate, true
      ) RETURNING id INTO v_je;

      INSERT INTO public.journal_entry_lines (
        journal_entry_id, line_number, account_id, description, debit, credit,
        transaction_currency, transaction_debit, transaction_credit, functional_currency,
        exchange_rate, supplier_id
      ) VALUES
        (v_je, 1, v_settlement_coa, 'Expense settlement - ' || COALESCE(v_expense.voucher_number, ''), v_functional_amount, 0,
         v_expense_currency, v_allocate, 0, 'IDR', v_rate, v_expense.supplier_id),
        (v_je, 2, v_bank_coa, 'Bank payment - ' || COALESCE(v_expense.voucher_number, ''), 0, v_functional_amount,
         v_bank_currency, 0, v_allocate, 'IDR', v_rate, v_expense.supplier_id);
    END IF;
  END IF;

  INSERT INTO public.bank_statement_allocations(
    id, bank_statement_line_id, document_type, document_id, journal_entry_id,
    allocation_amount, payment_kind, created_by
  ) VALUES (
    v_allocation_id, p_bank_line_id, p_document_type, p_document_id, v_je,
    v_allocate, v_kind, auth.uid()
  );

  PERFORM public.sync_bank_line_allocation_owner(p_bank_line_id);
  UPDATE public.bank_statement_lines
     SET matched_at = now(),
         matched_by = auth.uid(),
         manually_unlinked = false
   WHERE id = p_bank_line_id;

  PERFORM public.refresh_bank_statement_allocation_status(p_bank_line_id);
  IF p_document_type = 'expense' THEN PERFORM public.recalculate_expense_payment_state(p_document_id); END IF;

  RETURN jsonb_build_object(
    'allocation_amount', v_allocate,
    'bank_total', v_bank_total,
    'bank_allocated', v_bank_allocated + v_allocate,
    'bank_remaining', v_bank_remaining - v_allocate,
    'document_total', v_doc_total,
    'document_allocated', v_doc_allocated + v_allocate,
    'document_remaining', v_doc_remaining - v_allocate,
    'journal_entry_id', v_je,
    'payment_kind', v_kind,
    'reused_existing_journal', (v_existing_payment_je IS NOT NULL)
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.unmatch_bank_statement_allocation(p_allocation_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_a public.bank_statement_allocations%rowtype;
  v_payment_je public.journal_entries%rowtype;
  v_reversal_id uuid;
  v_reversal_number text;
  v_period_status text;
BEGIN
  PERFORM public._sec_check_finance_role();

  SELECT *
    INTO v_a
    FROM public.bank_statement_allocations
   WHERE id = p_allocation_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Bank allocation not found';
  END IF;

  -- Reverse any active expense_payment journal uniquely tied to this allocation
  -- (whether EXP-PAY-<id> or a legacy/reused expense_payment journal),
  -- provided no other allocation still references it.
  SELECT *
    INTO v_payment_je
    FROM public.journal_entries je
   WHERE je.id = v_a.journal_entry_id
     AND je.source_module = 'expense_payment'
     AND je.is_posted = true
     AND NOT COALESCE(je.is_reversed, false)
     AND NOT COALESCE(je.is_cancelled, false)
     AND NOT EXISTS (
       SELECT 1 FROM public.bank_statement_allocations other
        WHERE other.journal_entry_id = je.id
          AND other.id <> p_allocation_id
     )
   FOR UPDATE;

  IF FOUND THEN
    SELECT status
      INTO v_period_status
      FROM public.accounting_periods
     WHERE start_date <= v_payment_je.entry_date
       AND end_date >= v_payment_je.entry_date
     ORDER BY start_date DESC
     LIMIT 1;

    IF v_period_status IS NOT NULL AND v_period_status <> 'open' THEN
      RAISE EXCEPTION 'Cannot unlink expense payment in a closed accounting period';
    END IF;

    v_reversal_number := public.next_journal_entry_number();

    INSERT INTO public.journal_entries (
      entry_number, entry_date, period_id, source_module, reference_id,
      reference_number, description, total_debit, total_credit, is_posted,
      is_reversed, posted_by, posted_at, created_by,
      transaction_currency, functional_currency, exchange_rate, amounts_are_functional
    )
    VALUES (
      v_reversal_number, v_payment_je.entry_date, v_payment_je.period_id,
      'expense_payment_reversal', v_a.document_id,
      'REV-EXP-PAY-' || p_allocation_id::text,
      'Reversal of ' || v_payment_je.entry_number,
      v_payment_je.total_credit, v_payment_je.total_debit, true, true,
      auth.uid(), now(), auth.uid(),
      v_payment_je.transaction_currency, v_payment_je.functional_currency,
      v_payment_je.exchange_rate, v_payment_je.amounts_are_functional
    )
    RETURNING id INTO v_reversal_id;

    INSERT INTO public.journal_entry_lines (
      journal_entry_id, line_number, account_id, description, debit, credit,
      tax_code_id, customer_id, supplier_id, batch_id,
      transaction_currency, transaction_debit, transaction_credit,
      functional_currency, exchange_rate
    )
    SELECT
      v_reversal_id, line_number, account_id, 'REVERSAL: ' || COALESCE(description, ''),
      credit, debit, tax_code_id, customer_id, supplier_id, batch_id,
      transaction_currency, transaction_credit, transaction_debit,
      functional_currency, exchange_rate
    FROM public.journal_entry_lines
    WHERE journal_entry_id = v_payment_je.id
    ORDER BY line_number;

    UPDATE public.journal_entries
       SET is_reversed = true,
           reversed_by_id = v_reversal_id
     WHERE id = v_payment_je.id;
  END IF;

  UPDATE public.bank_statement_lines
     SET manually_unlinked = true
   WHERE id = v_a.bank_statement_line_id
     AND manually_unlinked IS DISTINCT FROM true;

  DELETE FROM public.bank_statement_allocations
   WHERE id = p_allocation_id;

  IF EXISTS (
    SELECT 1
      FROM public.bank_statement_allocations
     WHERE bank_statement_line_id = v_a.bank_statement_line_id
  ) THEN
    PERFORM public.sync_bank_line_allocation_owner(v_a.bank_statement_line_id);
    PERFORM public.refresh_bank_statement_allocation_status(v_a.bank_statement_line_id);
  ELSE
    UPDATE public.bank_statement_lines
       SET matched_expense_id = NULL,
           matched_receipt_id = NULL,
           matched_payment_id = NULL,
           matched_fund_transfer_id = NULL,
           matched_petty_cash_id = NULL,
           matched_tax_payment_id = NULL,
           matched_entry_id = NULL,
           matching_status = 'none',
           reconciliation_status = 'unmatched',
           manually_unlinked = TRUE,
           matched_at = NULL,
           matched_by = NULL
     WHERE id = v_a.bank_statement_line_id;
  END IF;

  IF v_a.document_type = 'expense' THEN
    PERFORM public.recalculate_expense_payment_state(v_a.document_id);
  END IF;

  RETURN jsonb_build_object(
    'success', true,
    'bank_line_id', v_a.bank_statement_line_id,
    'allocation_id', p_allocation_id,
    'reversal_journal_id', v_reversal_id
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.confirm_bank_match(p_bank_line_id uuid, p_user_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_line RECORD;
  v_bank_acct RECORD;
  v_alloc RECORD;
  v_total_alloc numeric := 0;
  v_line_amount numeric := 0;
  v_journal RECORD;
  v_role text;
  v_alloc_count integer := 0;
BEGIN
  SELECT role INTO v_role FROM public.user_profiles WHERE id = auth.uid();
  IF v_role IS NOT NULL AND v_role NOT IN ('admin', 'accounts') THEN
    RAISE EXCEPTION 'Permission denied: role % cannot confirm bank matches', v_role;
  END IF;

  SELECT * INTO v_line
    FROM public.bank_statement_lines
   WHERE id = p_bank_line_id
     FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Bank statement line not found');
  END IF;

  SELECT * INTO v_bank_acct
    FROM public.bank_accounts
   WHERE id = v_line.bank_account_id;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Bank account not found');
  END IF;

  v_line_amount := COALESCE(NULLIF(v_line.debit_amount, 0), v_line.credit_amount, 0);

  SELECT count(*), COALESCE(sum(allocation_amount), 0)
    INTO v_alloc_count, v_total_alloc
    FROM public.bank_statement_allocations
   WHERE bank_statement_line_id = p_bank_line_id;

  IF v_alloc_count > 0 THEN
    IF v_total_alloc > v_line_amount + 0.01 THEN
      RETURN jsonb_build_object('success', false, 'error', 'Total allocations (' || v_total_alloc || ') exceed bank line amount (' || v_line_amount || ')');
    END IF;

    FOR v_alloc IN
      SELECT bsa.*, je.is_posted, je.is_reversed, je.is_cancelled, je.transaction_currency
        FROM public.bank_statement_allocations bsa
        LEFT JOIN public.journal_entries je ON je.id = bsa.journal_entry_id
       WHERE bsa.bank_statement_line_id = p_bank_line_id
    LOOP
      IF v_alloc.journal_entry_id IS NULL THEN
        RETURN jsonb_build_object('success', false, 'error', 'Allocation has no journal entry attached');
      END IF;

      IF COALESCE(v_alloc.is_posted, false) = false
         OR COALESCE(v_alloc.is_reversed, false) = true
         OR COALESCE(v_alloc.is_cancelled, false) = true THEN
        RETURN jsonb_build_object('success', false, 'error', 'Journal entry ' || v_alloc.journal_entry_id || ' is not active/posted');
      END IF;

      IF NOT EXISTS (
        SELECT 1 FROM public.journal_entry_lines
         WHERE journal_entry_id = v_alloc.journal_entry_id
           AND account_id = v_bank_acct.coa_id
      ) THEN
        RETURN jsonb_build_object('success', false, 'error', 'Journal entry does not contain bank account COA');
      END IF;

      IF v_line.debit_amount > 0 THEN
        IF NOT EXISTS (
          SELECT 1 FROM public.journal_entry_lines
           WHERE journal_entry_id = v_alloc.journal_entry_id
             AND account_id = v_bank_acct.coa_id
             AND credit > 0
        ) THEN
          RETURN jsonb_build_object('success', false, 'error', 'Journal direction mismatch: statement debit requires GL bank credit');
        END IF;
      ELSIF v_line.credit_amount > 0 THEN
        IF NOT EXISTS (
          SELECT 1 FROM public.journal_entry_lines
           WHERE journal_entry_id = v_alloc.journal_entry_id
             AND account_id = v_bank_acct.coa_id
             AND debit > 0
        ) THEN
          RETURN jsonb_build_object('success', false, 'error', 'Journal direction mismatch: statement credit requires GL bank debit');
        END IF;
      END IF;

      IF v_bank_acct.currency = 'USD' AND v_alloc.transaction_currency IS NOT NULL AND v_alloc.transaction_currency <> 'USD' THEN
        RETURN jsonb_build_object('success', false, 'error', 'Currency mismatch between journal and bank account');
      END IF;

      IF v_alloc.document_type = 'expense' THEN
        IF NOT EXISTS (
          SELECT 1 FROM public.finance_expenses WHERE id = v_alloc.document_id
        ) THEN
          RETURN jsonb_build_object('success', false, 'error', 'Referenced finance expense does not exist');
        END IF;
      END IF;
    END LOOP;

  ELSIF v_line.matched_entry_id IS NOT NULL THEN
    SELECT * INTO v_journal
      FROM public.journal_entries
     WHERE id = v_line.matched_entry_id;

    IF NOT FOUND
       OR COALESCE(v_journal.is_posted, false) = false
       OR COALESCE(v_journal.is_reversed, false) = true
       OR COALESCE(v_journal.is_cancelled, false) = true THEN
      RETURN jsonb_build_object('success', false, 'error', 'Direct matched journal is missing, unposted, reversed, or cancelled');
    END IF;

    IF NOT EXISTS (
      SELECT 1 FROM public.journal_entry_lines
       WHERE journal_entry_id = v_journal.id
         AND account_id = v_bank_acct.coa_id
    ) THEN
      RETURN jsonb_build_object('success', false, 'error', 'Journal does not contain bank account COA');
    END IF;

    IF v_line.debit_amount > 0 THEN
      IF NOT EXISTS (
        SELECT 1 FROM public.journal_entry_lines
         WHERE journal_entry_id = v_journal.id AND account_id = v_bank_acct.coa_id AND credit > 0
      ) THEN
        RETURN jsonb_build_object('success', false, 'error', 'Journal direction mismatch: statement debit requires GL credit');
      END IF;
    ELSIF v_line.credit_amount > 0 THEN
      IF NOT EXISTS (
        SELECT 1 FROM public.journal_entry_lines
         WHERE journal_entry_id = v_journal.id AND account_id = v_bank_acct.coa_id AND debit > 0
      ) THEN
        RETURN jsonb_build_object('success', false, 'error', 'Journal direction mismatch: statement credit requires GL debit');
      END IF;
    END IF;
  ELSE
    RETURN jsonb_build_object('success', false, 'error', 'Cannot confirm match: line has no valid allocation or posted journal entry');
  END IF;

  UPDATE public.bank_statement_lines
     SET matching_status = 'confirmed',
         reconciliation_status = CASE
           WHEN v_alloc_count > 0 AND v_total_alloc < v_line_amount - 0.01 THEN 'partially_reconciled'
           ELSE 'matched'
         END,
         matched_at = now(),
         matched_by = COALESCE(p_user_id, auth.uid()),
         notes = COALESCE(notes, 'User confirmed match')
   WHERE id = p_bank_line_id;

  RETURN jsonb_build_object('success', true, 'message', 'Match confirmed successfully');
END;
$function$;

-- ============================================================================
-- SECTION 3: PIB Expense Edits Reconcile Superseded Customs-Duty Adjustments
-- ============================================================================

CREATE OR REPLACE FUNCTION public.auto_post_expense_accounting()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_expense_account_id uuid;
  v_tax_benefit_account_id uuid;
  v_payment_account_id uuid;
  v_bpjs_payable_acc_id uuid;
  v_journal_id uuid;
  v_active_count integer;
  v_description text;
  v_credit_desc text;
  v_category_label text;
  v_bm_account_id uuid;
  v_ppn_account_id uuid;
  v_pph_account_id uuid;
  v_stamp_duty_account_id uuid;
  v_bank_charge_acc_id uuid;
  v_line_num integer;
  v_net_payment numeric(18,2);
  v_total numeric(18,2);
  v_bank_charges numeric(18,2);
  v_pph_treatment text;
  v_adj_je record;
  v_rev_id uuid;
  v_rev_num text;
  v_rev_date date;
  v_rev_period_id uuid;
BEGIN
  IF current_setting('app.finance_metadata_repair', true) = 'on' THEN
    RETURN NEW;
  END IF;

  IF NEW.approval_status <> 'approved' THEN RETURN NEW; END IF;

  IF (COALESCE(NEW.ppn_amount, 0) > 0 OR COALESCE(NEW.pph_amount, 0) > 0)
     AND COALESCE(NEW.expense_category, '') <> 'pib_import' THEN
    IF NEW.supplier_id IS NULL AND NEW.payee_id IS NULL AND NEW.staff_id IS NULL THEN
      RAISE EXCEPTION 'Cannot post tax expense % without selecting a valid Supplier, Payee, or Staff member.',
        COALESCE(NEW.voucher_number, NEW.id::text)
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  IF TG_OP='UPDATE' AND OLD.approval_status='approved' THEN
    IF ROW(
      OLD.amount,OLD.expense_category,OLD.expense_date,OLD.description,
      OLD.payment_method,OLD.bank_account_id,OLD.pib_bm_amount,OLD.pib_ppn_amount,
      OLD.pib_pph_amount,OLD.ppn_amount,OLD.pph_amount,OLD.pph_code_id,
      COALESCE(OLD.pph_treatment,'deduct'),OLD.stamp_duty_amount,
      OLD.fixed_asset_account_id,COALESCE(OLD.bank_charges_amount,0),
      OLD.transaction_currency,OLD.exchange_rate,OLD.supplier_id,OLD.payee_id,OLD.staff_id,
      COALESCE(OLD.bpjs_employee_deduction, 0)
    ) IS NOT DISTINCT FROM ROW(
      NEW.amount,NEW.expense_category,NEW.expense_date,NEW.description,
      NEW.payment_method,NEW.bank_account_id,NEW.pib_bm_amount,NEW.pib_ppn_amount,
      NEW.pib_pph_amount,NEW.ppn_amount,NEW.pph_amount,NEW.pph_code_id,
      COALESCE(NEW.pph_treatment,'deduct'),NEW.stamp_duty_amount,
      NEW.fixed_asset_account_id,COALESCE(NEW.bank_charges_amount,0),
      NEW.transaction_currency,NEW.exchange_rate,NEW.supplier_id,NEW.payee_id,NEW.staff_id,
      COALESCE(NEW.bpjs_employee_deduction, 0)
    ) THEN
      RETURN NEW;
    END IF;
  END IF;

  SELECT count(*), (array_agg(id ORDER BY created_at DESC,id DESC))[1]
    INTO v_active_count,v_journal_id
    FROM public.journal_entries
   WHERE source_module IN('expense','expenses')
     AND (reference_id=NEW.id OR reference_number='EXP-'||NEW.id::text)
     AND is_posted=true AND NOT COALESCE(is_reversed,false);

  IF v_active_count>1 THEN
    RAISE EXCEPTION 'Expense % has multiple active journals; edit is blocked',NEW.id;
  END IF;
  IF TG_OP='UPDATE' AND OLD.approval_status='approved' AND v_active_count<>1 THEN
    RAISE EXCEPTION 'Approved expense % must have exactly one active journal before edit',NEW.id;
  END IF;
  IF v_journal_id IS NOT NULL THEN
    PERFORM 1 FROM public.journal_entries WHERE id=v_journal_id FOR UPDATE;
    DELETE FROM public.journal_entry_lines WHERE journal_entry_id=v_journal_id;
  END IF;

  IF NEW.payment_method='cash' THEN
    SELECT id INTO v_payment_account_id FROM public.chart_of_accounts WHERE code='1101' LIMIT 1;
  ELSIF NEW.payment_method='petty_cash' THEN
    SELECT id INTO v_payment_account_id FROM public.chart_of_accounts WHERE code='1102' LIMIT 1;
  ELSIF NEW.payment_method = 'bank_transfer' THEN
    SELECT id INTO v_payment_account_id FROM public.chart_of_accounts WHERE code='2110' LIMIT 1;
  ELSIF NEW.payment_method IS NOT NULL AND NEW.bank_account_id IS NOT NULL THEN
    SELECT coa_id INTO v_payment_account_id FROM public.bank_accounts WHERE id=NEW.bank_account_id;
  ELSIF NEW.payment_method IS NULL OR NEW.payment_method = 'outstanding' THEN
    SELECT id INTO v_payment_account_id FROM public.chart_of_accounts WHERE code='2110' LIMIT 1;
  END IF;
  IF v_payment_account_id IS NULL THEN
    RAISE EXCEPTION 'Cannot post expense %: the selected payment/AP account is not configured',NEW.id;
  END IF;

  IF NEW.expense_category='pib_import' THEN
    v_bm_account_id:=public.get_expense_account_id('duty_customs');
    v_ppn_account_id:=public.get_expense_account_id('ppn_import');
    v_pph_account_id:=public.get_expense_account_id('pph_import');
    IF COALESCE(NEW.pib_bm_amount,0)>0 AND v_bm_account_id IS NULL THEN RAISE EXCEPTION 'Import Duty account is missing'; END IF;
    IF COALESCE(NEW.pib_ppn_amount,0)>0 AND v_ppn_account_id IS NULL THEN RAISE EXCEPTION 'PPN Import account is missing'; END IF;
    IF COALESCE(NEW.pib_pph_amount,0)>0 AND v_pph_account_id IS NULL THEN RAISE EXCEPTION 'PPh Import account is missing'; END IF;
    v_total:=NEW.amount;
    v_journal_id:=public.upsert_expense_journal_header_in_place(
      v_journal_id,NEW.id,NEW.expense_date,COALESCE(NEW.description,'PIB Import Payment'),
      'pib_import',v_total,NEW.created_by);
    v_line_num:=1;
    IF COALESCE(NEW.pib_bm_amount,0)>0 THEN
      INSERT INTO public.journal_entry_lines(journal_entry_id,line_number,account_id,debit,credit,description,supplier_id,payee_id)
      VALUES(v_journal_id,v_line_num,v_bm_account_id,NEW.pib_bm_amount,0,'PIB - Import Duty (BM) [landed cost]',NULL,NEW.payee_id);
      v_line_num:=v_line_num+1;
    END IF;
    IF COALESCE(NEW.pib_ppn_amount,0)>0 THEN
      INSERT INTO public.journal_entry_lines(journal_entry_id,line_number,account_id,debit,credit,description,supplier_id,payee_id)
      VALUES(v_journal_id,v_line_num,v_ppn_account_id,NEW.pib_ppn_amount,0,'PIB - PPN Import (Input VAT)',NULL,NEW.payee_id);
      v_line_num:=v_line_num+1;
    END IF;
    IF COALESCE(NEW.pib_pph_amount,0)>0 THEN
      INSERT INTO public.journal_entry_lines(journal_entry_id,line_number,account_id,debit,credit,description,supplier_id,payee_id)
      VALUES(v_journal_id,v_line_num,v_pph_account_id,NEW.pib_pph_amount,0,'PIB - PPh 22 Dibayar Dimuka',NULL,NEW.payee_id);
      v_line_num:=v_line_num+1;
    END IF;
    INSERT INTO public.journal_entry_lines(journal_entry_id,line_number,account_id,debit,credit,description,supplier_id,payee_id)
    VALUES(v_journal_id,v_line_num,v_payment_account_id,0,NEW.amount,'PIB - Payment ['||COALESCE(NEW.description,'')||']',NULL,NEW.payee_id);

    -- Reconcile any active superseded customs_duty_adjustment journal linked to this PIB expense
    IF TG_OP = 'UPDATE' AND COALESCE(NEW.pib_bm_amount, 0) > COALESCE(OLD.pib_bm_amount, 0) THEN
      FOR v_adj_je IN
        SELECT je.*
          FROM public.journal_entries je
         WHERE je.source_module = 'customs_duty_adjustment'
           AND je.reference_id = NEW.id
           AND je.is_posted = true
           AND NOT COALESCE(je.is_reversed, false)
           AND NOT COALESCE(je.is_cancelled, false)
           AND COALESCE(NEW.pib_bm_amount, 0) - COALESCE(OLD.pib_bm_amount, 0) >= COALESCE(je.total_debit, 0) - 0.05
         FOR UPDATE
      LOOP
        SELECT id, CASE WHEN status = 'open' THEN v_adj_je.entry_date ELSE NULL END
          INTO v_rev_period_id, v_rev_date
          FROM public.accounting_periods
         WHERE v_adj_je.entry_date BETWEEN start_date AND end_date
         ORDER BY start_date DESC LIMIT 1;

        IF v_rev_date IS NULL THEN
          SELECT id, GREATEST(start_date, CURRENT_DATE)
            INTO v_rev_period_id, v_rev_date
            FROM public.accounting_periods
           WHERE status = 'open'
           ORDER BY start_date DESC LIMIT 1;
        END IF;

        v_rev_date := COALESCE(v_rev_date, v_adj_je.entry_date);
        v_rev_num := public.next_journal_entry_number();

        INSERT INTO public.journal_entries (
          entry_number, entry_date, period_id, source_module, reference_id,
          reference_number, description, total_debit, total_credit, is_posted,
          is_reversed, posted_by, posted_at, created_by,
          transaction_currency, functional_currency, exchange_rate, amounts_are_functional
        ) VALUES (
          v_rev_num, v_rev_date, v_rev_period_id,
          'customs_duty_adjustment_reversal', NEW.id,
          'REV-' || COALESCE(v_adj_je.reference_number, v_adj_je.entry_number),
          'Auto-reversal of superseded customs duty adjustment ' || v_adj_je.entry_number || ' upon PIB BM update on ' || COALESCE(NEW.voucher_number, NEW.id::text),
          v_adj_je.total_credit, v_adj_je.total_debit, true, true,
          COALESCE(auth.uid(), v_adj_je.posted_by), now(), COALESCE(auth.uid(), v_adj_je.created_by),
          v_adj_je.transaction_currency, v_adj_je.functional_currency,
          v_adj_je.exchange_rate, v_adj_je.amounts_are_functional
        ) RETURNING id INTO v_rev_id;

        INSERT INTO public.journal_entry_lines (
          journal_entry_id, line_number, account_id, description, debit, credit,
          tax_code_id, customer_id, supplier_id, payee_id, batch_id,
          transaction_currency, transaction_debit, transaction_credit,
          functional_currency, exchange_rate
        )
        SELECT
          v_rev_id, line_number, account_id, 'REVERSAL: ' || COALESCE(description, ''),
          credit, debit, tax_code_id, customer_id, supplier_id, payee_id, batch_id,
          transaction_currency, transaction_credit, transaction_debit,
          functional_currency, exchange_rate
        FROM public.journal_entry_lines
        WHERE journal_entry_id = v_adj_je.id
        ORDER BY line_number;

        UPDATE public.journal_entries
           SET is_reversed = true,
               reversed_by_id = v_rev_id
         WHERE id = v_adj_je.id;
      END LOOP;
    END IF;

    RETURN NEW;
  END IF;

  v_expense_account_id:=public.get_expense_account_id(NEW.expense_category);
  IF v_expense_account_id IS NULL THEN
    RAISE EXCEPTION 'Cannot post expense %: No COA account configured for category "%"',NEW.id,NEW.expense_category;
  END IF;

  IF NEW.expense_category='fixed_asset' AND NEW.fixed_asset_account_id IS NOT NULL THEN
    v_expense_account_id:=NEW.fixed_asset_account_id;
  END IF;

  v_pph_account_id:=public.get_pph_liability_account_id(NEW.pph_code_id);
  v_ppn_account_id:=public.get_ppn_input_account_id();
  v_pph_treatment:=COALESCE(NEW.pph_treatment,'deduct');
  v_bank_charges:=COALESCE(NEW.bank_charges_amount,0);

  IF v_pph_treatment='add' THEN
    v_tax_benefit_account_id:=public.get_tax_benefit_expense_account_id();
    IF v_tax_benefit_account_id IS NULL THEN
      v_tax_benefit_account_id:=v_expense_account_id;
    END IF;
  END IF;

  IF v_pph_treatment='add' THEN
    v_net_payment := NEW.amount + COALESCE(NEW.ppn_amount,0) + COALESCE(NEW.stamp_duty_amount,0) + v_bank_charges - COALESCE(NEW.bpjs_employee_deduction, 0);
  ELSE
    v_net_payment := NEW.amount + COALESCE(NEW.ppn_amount,0) - COALESCE(NEW.pph_amount,0) + COALESCE(NEW.stamp_duty_amount,0) + v_bank_charges - COALESCE(NEW.bpjs_employee_deduction, 0);
  END IF;

  SELECT name INTO v_category_label FROM public.expense_categories WHERE category_key=NEW.expense_category;
  v_description:=COALESCE(NEW.description,v_category_label,'Expense');
  v_credit_desc:=v_description;

  v_total:=NEW.amount+COALESCE(NEW.ppn_amount,0)+COALESCE(NEW.stamp_duty_amount,0)+v_bank_charges;
  IF v_pph_treatment='add' THEN
    v_total:=v_total+COALESCE(NEW.pph_amount,0);
  END IF;

  v_journal_id:=public.upsert_expense_journal_header_in_place(
    v_journal_id,NEW.id,NEW.expense_date,v_description,
    NEW.expense_category,v_total,NEW.created_by);

  v_line_num:=1;
  INSERT INTO public.journal_entry_lines(journal_entry_id,line_number,account_id,debit,credit,description,supplier_id,payee_id,staff_id)
  VALUES(v_journal_id,v_line_num,v_expense_account_id,NEW.amount,0,v_description,NEW.supplier_id,NEW.payee_id,NEW.staff_id);

  IF v_pph_treatment='add' AND COALESCE(NEW.pph_amount,0)>0 THEN
    v_line_num:=v_line_num+1;
    INSERT INTO public.journal_entry_lines(journal_entry_id,line_number,account_id,debit,credit,description,supplier_id,payee_id,staff_id)
    VALUES(v_journal_id,v_line_num,v_tax_benefit_account_id,NEW.pph_amount,0,
      v_description||' - Tax Benefit (PPh Paid by Company)',NEW.supplier_id,NEW.payee_id,NEW.staff_id);
  END IF;

  IF COALESCE(NEW.ppn_amount,0)>0 THEN
    IF v_ppn_account_id IS NULL THEN RAISE EXCEPTION 'PPN Input account is missing'; END IF;
    v_line_num:=v_line_num+1;
    INSERT INTO public.journal_entry_lines(journal_entry_id,line_number,account_id,debit,credit,description,supplier_id,payee_id,staff_id)
    VALUES(v_journal_id,v_line_num,v_ppn_account_id,NEW.ppn_amount,0,v_description||' - PPN Input',NEW.supplier_id,NEW.payee_id,NEW.staff_id);
  END IF;

  IF COALESCE(NEW.stamp_duty_amount,0)>0 THEN
    v_stamp_duty_account_id:=public.get_expense_account_id('office_supplies');
    IF v_stamp_duty_account_id IS NULL THEN v_stamp_duty_account_id:=v_expense_account_id; END IF;
    v_line_num:=v_line_num+1;
    INSERT INTO public.journal_entry_lines(journal_entry_id,line_number,account_id,debit,credit,description,supplier_id,payee_id,staff_id)
    VALUES(v_journal_id,v_line_num,v_stamp_duty_account_id,NEW.stamp_duty_amount,0,v_description||' - Bea Meterai',NEW.supplier_id,NEW.payee_id,NEW.staff_id);
  END IF;

  IF v_bank_charges>0 THEN
    v_bank_charge_acc_id:=public.get_expense_account_id('bank_charges');
    IF v_bank_charge_acc_id IS NULL THEN
      SELECT id INTO v_bank_charge_acc_id FROM public.chart_of_accounts WHERE code='6900' LIMIT 1;
    END IF;
    IF v_bank_charge_acc_id IS NULL THEN v_bank_charge_acc_id:=v_expense_account_id; END IF;
    v_line_num:=v_line_num+1;
    INSERT INTO public.journal_entry_lines(journal_entry_id,line_number,account_id,debit,credit,description,supplier_id,payee_id,staff_id)
    VALUES(v_journal_id,v_line_num,v_bank_charge_acc_id,v_bank_charges,0,v_description||' - Bank Charges',NEW.supplier_id,NEW.payee_id,NEW.staff_id);
  END IF;

  IF COALESCE(NEW.pph_amount,0)>0 THEN
    IF v_pph_account_id IS NULL THEN RAISE EXCEPTION 'PPh Payable account is missing'; END IF;
    v_line_num:=v_line_num+1;
    INSERT INTO public.journal_entry_lines(journal_entry_id,line_number,account_id,debit,credit,description,supplier_id,payee_id,staff_id)
    VALUES(v_journal_id,v_line_num,v_pph_account_id,0,NEW.pph_amount,
      CASE WHEN v_pph_treatment='add' THEN v_description||' - PPh Payable (Company Covered)'
           ELSE v_description||' - PPh Withheld' END,
      NEW.supplier_id,NEW.payee_id,NEW.staff_id);
  END IF;

  IF COALESCE(NEW.bpjs_employee_deduction, 0) > 0 THEN
    SELECT id INTO v_bpjs_payable_acc_id FROM public.chart_of_accounts WHERE code = '2134' LIMIT 1;
    IF v_bpjs_payable_acc_id IS NULL THEN
      SELECT id INTO v_bpjs_payable_acc_id FROM public.chart_of_accounts WHERE code = '2135' LIMIT 1;
    END IF;
    IF v_bpjs_payable_acc_id IS NULL THEN
      RAISE EXCEPTION 'BPJS Payable account (2134) is missing';
    END IF;
    v_line_num:=v_line_num+1;
    INSERT INTO public.journal_entry_lines(journal_entry_id,line_number,account_id,debit,credit,description,supplier_id,payee_id,staff_id)
    VALUES(v_journal_id,v_line_num,v_bpjs_payable_acc_id,0,NEW.bpjs_employee_deduction,
      v_description||' - BPJS Ketenagakerjaan Withheld',NEW.supplier_id,NEW.payee_id,NEW.staff_id);
  END IF;

  IF v_net_payment>0 THEN
    v_line_num:=v_line_num+1;
    INSERT INTO public.journal_entry_lines(journal_entry_id,line_number,account_id,debit,credit,description,supplier_id,payee_id,staff_id)
    VALUES(v_journal_id,v_line_num,v_payment_account_id,0,v_net_payment,v_credit_desc,NEW.supplier_id,NEW.payee_id,NEW.staff_id);
  END IF;

  RETURN NEW;
END;
$function$;

-- ============================================================================
-- SECTION 4: Allow Supplier/Payee Metadata Edits on Historical Paid Expenses
-- ============================================================================

CREATE OR REPLACE FUNCTION public.validate_tax_expense_linkage()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_enforce_payment boolean := true;
BEGIN
  IF current_setting('app.finance_metadata_repair', true) = 'on'
     OR current_setting('request.jwt.claim.role', true) = 'service_role' THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    v_enforce_payment := (
      OLD.payment_method IS DISTINCT FROM NEW.payment_method
      OR OLD.bank_account_id IS DISTINCT FROM NEW.bank_account_id
      OR OLD.originating_bank_statement_line_id IS DISTINCT FROM NEW.originating_bank_statement_line_id
      OR OLD.paid_amount IS DISTINCT FROM NEW.paid_amount
      OR OLD.amount IS DISTINCT FROM NEW.amount
      OR OLD.ppn_amount IS DISTINCT FROM NEW.ppn_amount
      OR OLD.pph_amount IS DISTINCT FROM NEW.pph_amount
      OR OLD.expense_category IS DISTINCT FROM NEW.expense_category
    );
  END IF;

  IF (COALESCE(NEW.ppn_amount, 0) > 0 OR COALESCE(NEW.pph_amount, 0) > 0)
     AND COALESCE(NEW.expense_category, '') <> 'pib_import' THEN
    IF NEW.supplier_id IS NULL AND NEW.payee_id IS NULL AND NEW.staff_id IS NULL THEN
      RAISE EXCEPTION 'Please select a Supplier/Payee and complete the required payment details before saving this tax expense.'
        USING ERRCODE = 'check_violation';
    END IF;

    IF v_enforce_payment THEN
      IF (NEW.payment_method IS NOT NULL AND NEW.payment_method <> 'outstanding')
         OR COALESCE(NEW.paid_amount, 0) > 0.01 THEN
        IF NEW.payment_method IS NULL OR NEW.payment_method = 'outstanding' THEN
          RAISE EXCEPTION 'Please select a valid payment method for this paid expense.'
            USING ERRCODE = 'check_violation';
        END IF;

        IF NEW.payment_method = 'bank_transfer'
           AND NEW.bank_account_id IS NULL
           AND NEW.originating_bank_statement_line_id IS NULL
           AND NOT EXISTS (SELECT 1 FROM public.bank_statement_allocations bsa WHERE bsa.document_id = NEW.id) THEN
          RAISE EXCEPTION 'Please select a valid payment account for this paid expense.'
            USING ERRCODE = 'check_violation';
        END IF;
      END IF;
    END IF;
  END IF;

  RETURN NEW;
END;
$function$;

-- ============================================================================
-- SECTION 5: Eliminate PostgREST Timeout on vw_tax_period_status & vw_outstanding_tax
-- ============================================================================

CREATE OR REPLACE FUNCTION public.fn_pph_authoritative_source_total(p_period_id uuid)
RETURNS numeric
LANGUAGE sql
STABLE
SET search_path TO 'public'
AS $function$
  WITH period AS (
    SELECT id, fiscal_year, period_month, tax_type
      FROM public.tax_periods
     WHERE id = p_period_id AND tax_type <> 'PPN'
  ),
  pph_expenses AS (
    SELECT fe.id, fe.pph_amount, fe.pph_code_id, fe.pph_tax_period_id, fe.paid_amount
      FROM public.finance_expenses fe
     WHERE fe.approval_status = 'approved'
       AND fe.pph_amount > 0
       AND COALESCE(fe.expense_category, '') NOT IN ('pib_import', 'pph_import')
       AND (
         EXISTS (
           SELECT 1 FROM public.journal_entries je
            WHERE je.is_posted = true
              AND NOT COALESCE(je.is_reversed, false)
              AND (
                (je.source_module IN ('expense', 'expenses')
                 AND (je.reference_id = fe.id OR (je.reference_id IS NULL AND je.reference_number = 'EXP-' || fe.id::text)))
                OR (je.reference_id = fe.id AND (je.source_module = 'historical_salary_advance_repair' OR (je.source_module = 'historical_repair' AND je.reference_number LIKE 'HR-AP-%')))
                OR je.id IN (SELECT erj.journal_id FROM public.expense_explicit_replacement_journals() erj WHERE erj.expense_id = fe.id)
              )
         )
       )
  )
  SELECT COALESCE((
    SELECT SUM(fepa.recognized_pph_amount)
      FROM period p
      JOIN public.finance_expense_pph_allocations fepa ON fepa.tax_period_id = p.id
      JOIN pph_expenses fe ON fe.id = fepa.expense_id
      LEFT JOIN public.tax_codes tc ON tc.id = fe.pph_code_id
     WHERE NOT fepa.is_reversed
       AND (p.tax_type = 'PPh_Unifikasi' OR tc.tax_type = p.tax_type)
  ), 0)
  + COALESCE((
    SELECT SUM(fe.pph_amount)
      FROM period p
      JOIN pph_expenses fe
        ON (
          fe.pph_tax_period_id = p.id
          OR (
            p.tax_type = 'PPh_Unifikasi' AND EXISTS (
              SELECT 1 FROM public.tax_periods p_sub
               WHERE p_sub.id = fe.pph_tax_period_id
                 AND p_sub.fiscal_year = p.fiscal_year
                 AND p_sub.period_month = p.period_month
            )
          )
        )
      LEFT JOIN public.tax_codes tc ON tc.id = fe.pph_code_id
     WHERE (p.tax_type = 'PPh_Unifikasi' OR tc.tax_type = p.tax_type)
       AND NOT EXISTS (
         SELECT 1 FROM public.finance_expense_pph_allocations fepa
          WHERE fepa.expense_id = fe.id
       )
       AND COALESCE(fe.paid_amount, 0) > 0.01
  ), 0)
  + COALESCE((
    SELECT SUM(pv.pph_amount)
      FROM period p
      JOIN public.payment_vouchers pv ON (
        pv.tax_period_id = p.id
        OR (p.tax_type = 'PPh_Unifikasi' AND EXISTS (
          SELECT 1 FROM public.tax_periods p_sub
           WHERE p_sub.id = pv.tax_period_id
             AND p_sub.fiscal_year = p.fiscal_year
             AND p_sub.period_month = p.period_month
        ))
      )
      LEFT JOIN public.tax_codes tc ON tc.id = pv.pph_code_id
     WHERE COALESCE(pv.is_posted, false) AND pv.pph_amount > 0
       AND (p.tax_type = 'PPh_Unifikasi' OR tc.tax_type = p.tax_type)
  ), 0)
  + COALESCE((
    SELECT SUM(tp.amount)
      FROM period p
      JOIN public.tax_payments tp ON tp.tax_period_id = p.id
     WHERE (p.tax_type = 'PPh_Unifikasi' OR tp.tax_type = p.tax_type)
       AND tp.historical_source_status = 'missing_source_verified'
  ), 0);
$function$;

CREATE OR REPLACE VIEW public.vw_canonical_tax_period_amounts
WITH (security_invoker = true) AS
WITH active_pph_expenses AS (
  SELECT fe.id,
         fe.pph_amount,
         fe.pph_code_id,
         fe.pph_tax_period_id,
         fe.paid_amount,
         tc.tax_type AS code_tax_type
    FROM public.finance_expenses fe
    LEFT JOIN public.tax_codes tc ON tc.id = fe.pph_code_id
   WHERE fe.approval_status = 'approved'
     AND fe.pph_amount > 0
     AND COALESCE(fe.expense_category, '') NOT IN ('pib_import', 'pph_import')
     AND EXISTS (
       SELECT 1 FROM public.effective_expense_posting_state eps
        WHERE eps.expense_id = fe.id
          AND eps.effective_posting_state IN ('ACTIVE', 'REPLACED')
     )
),
alloc_pph AS (
  SELECT tp.id AS tax_period_id,
         SUM(fepa.recognized_pph_amount) AS total
    FROM public.tax_periods tp
    JOIN public.finance_expense_pph_allocations fepa ON fepa.tax_period_id = tp.id
    JOIN active_pph_expenses fe ON fe.id = fepa.expense_id
   WHERE tp.tax_type <> 'PPN'
     AND NOT fepa.is_reversed
     AND (tp.tax_type = 'PPh_Unifikasi' OR fe.code_tax_type = tp.tax_type)
   GROUP BY tp.id
),
unalloc_pph AS (
  SELECT tp.id AS tax_period_id,
         SUM(fe.pph_amount) AS total
    FROM public.tax_periods tp
    JOIN public.tax_periods p_sub
      ON (p_sub.id = tp.id OR (tp.tax_type = 'PPh_Unifikasi' AND p_sub.fiscal_year = tp.fiscal_year AND p_sub.period_month = tp.period_month))
    JOIN active_pph_expenses fe ON fe.pph_tax_period_id = p_sub.id
   WHERE tp.tax_type <> 'PPN'
     AND COALESCE(fe.paid_amount, 0) > 0.01
     AND (tp.tax_type = 'PPh_Unifikasi' OR fe.code_tax_type = tp.tax_type)
     AND NOT EXISTS (
       SELECT 1 FROM public.finance_expense_pph_allocations fepa
        WHERE fepa.expense_id = fe.id
     )
   GROUP BY tp.id
),
pv_pph AS (
  SELECT tp.id AS tax_period_id,
         SUM(pv.pph_amount) AS total
    FROM public.tax_periods tp
    JOIN public.tax_periods p_sub
      ON (p_sub.id = tp.id OR (tp.tax_type = 'PPh_Unifikasi' AND p_sub.fiscal_year = tp.fiscal_year AND p_sub.period_month = tp.period_month))
    JOIN public.payment_vouchers pv ON pv.tax_period_id = p_sub.id
    LEFT JOIN public.tax_codes tc ON tc.id = pv.pph_code_id
   WHERE tp.tax_type <> 'PPN'
     AND COALESCE(pv.is_posted, false)
     AND pv.pph_amount > 0
     AND (tp.tax_type = 'PPh_Unifikasi' OR tc.tax_type = tp.tax_type)
   GROUP BY tp.id
),
tp_missing_pph AS (
  SELECT tp.id AS tax_period_id,
         SUM(tpay.amount) AS total
    FROM public.tax_periods tp
    JOIN public.tax_payments tpay ON tpay.tax_period_id = tp.id
   WHERE tp.tax_type <> 'PPN'
     AND tpay.historical_source_status = 'missing_source_verified'
     AND (tp.tax_type = 'PPh_Unifikasi' OR tpay.tax_type = tp.tax_type)
   GROUP BY tp.id
),
pay_agg AS (
  SELECT tax_period_id,
         COALESCE(SUM(amount) FILTER (WHERE status IN ('posted', 'reconciled')), 0) AS actual_paid,
         COUNT(*) FILTER (WHERE status = 'reconciled') AS reconciled_payments_count,
         COUNT(*) FILTER (WHERE status IN ('draft', 'posted')) AS unreconciled_payments_count
    FROM public.tax_payments
   GROUP BY tax_period_id
),
faktur_agg AS (
  SELECT tax_period_id,
         COUNT(*) AS missing_faktur_count
    FROM public.sales_invoices
   WHERE COALESCE(faktur_pajak_number, ''::character varying)::text = ''::text
     AND tax_amount > 0::numeric
   GROUP BY tax_period_id
),
amounts AS (
  SELECT tp.id,
         tp.fiscal_year,
         tp.period_month,
         tp.tax_type,
         tp.period_start,
         tp.period_end,
         tp.filing_due_date,
         tp.payment_due_date,
         tp.status,
         tp.filing_status,
         tp.filed_at,
         tp.filed_by,
         tp.closed_at,
         tp.closed_by,
         tp.reopen_reason,
         tp.reopened_at,
         tp.reopened_by,
         tp.input_ppn_total,
         tp.output_ppn_total,
         tp.net_ppn,
         tp.carry_forward_in,
         tp.carry_forward_out,
         tp.pph_total,
         tp.notes,
         tp.created_by,
         tp.created_at,
         tp.updated_at,
         COALESCE(pa.actual_paid, 0::numeric) AS actual_paid,
         CASE
           WHEN (tp.status = ANY (ARRAY['filed'::text, 'closed'::text])) OR tp.filing_status = 'filed'::text THEN tp.pph_total
           WHEN tp.tax_type = 'PPN' THEN 0::numeric(18,2)
           ELSE (COALESCE(ap.total, 0) + COALESCE(up.total, 0) + COALESCE(pvp.total, 0) + COALESCE(tmp.total, 0))::numeric(18,2)
         END AS resolved_pph_total,
         COALESCE(pa.reconciled_payments_count, 0) AS reconciled_payments_count,
         COALESCE(pa.unreconciled_payments_count, 0) AS unreconciled_payments_count,
         COALESCE(fa.missing_faktur_count, 0) AS missing_faktur_count
    FROM public.tax_periods tp
    LEFT JOIN alloc_pph ap ON ap.tax_period_id = tp.id
    LEFT JOIN unalloc_pph up ON up.tax_period_id = tp.id
    LEFT JOIN pv_pph pvp ON pvp.tax_period_id = tp.id
    LEFT JOIN tp_missing_pph tmp ON tmp.tax_period_id = tp.id
    LEFT JOIN pay_agg pa ON pa.tax_period_id = tp.id
    LEFT JOIN faktur_agg fa ON fa.tax_period_id = tp.id
)
SELECT id AS tax_period_id,
       fiscal_year,
       period_month,
       tax_type,
       status,
       filing_status,
       payment_due_date,
       filing_due_date,
       input_ppn_total,
       output_ppn_total,
       net_ppn,
       CASE WHEN tax_type = 'PPN'::text THEN 0::numeric(18,2) ELSE resolved_pph_total END AS pph_total,
       CASE WHEN tax_type = 'PPN'::text THEN net_ppn ELSE resolved_pph_total END AS total_tax,
       actual_paid AS paid_amount,
       GREATEST(CASE WHEN tax_type = 'PPN'::text THEN net_ppn ELSE resolved_pph_total END - actual_paid, 0::numeric) AS outstanding_amount,
       GREATEST(actual_paid - CASE WHEN tax_type = 'PPN'::text THEN net_ppn ELSE resolved_pph_total END, 0::numeric) AS overpaid_amount,
       CASE WHEN tax_type = 'PPN'::text THEN net_ppn ELSE resolved_pph_total END - actual_paid AS net_position,
       public.fn_tax_period_payment_status(status, CASE WHEN tax_type = 'PPN'::text THEN net_ppn ELSE resolved_pph_total END, actual_paid, payment_due_date) AS payment_status,
       public.fn_period_payment_source(CASE WHEN tax_type = 'PPN'::text THEN net_ppn ELSE resolved_pph_total END, actual_paid, 0::numeric) AS payment_source,
       reconciled_payments_count,
       unreconciled_payments_count,
       missing_faktur_count
  FROM amounts;

-- ============================================================================
-- SECTION 6: Sync Live Production COGS & Profitability Functions
-- ============================================================================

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
$function$;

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
           SUM(line_gross_sales) AS gross_sales,
           SUM(authoritative_cogs) AS item_cogs_sum,
           COUNT(*) FILTER (WHERE authoritative_cogs IS NULL) AS unresolved_cogs_lines,
           SUM(line_sales_expense) AS sales_expenses,
           SUM(quantity) AS total_qty_sold
    FROM lines
    GROUP BY invoice_id
  ),
  invoice_totals AS (
    SELECT invoice_id,
           invoice_date,
           gross_sales,
           CASE WHEN unresolved_cogs_lines > 0 THEN 0::numeric
                ELSE COALESCE(item_cogs_sum, posted_invoice_cogs, 0::numeric) END AS report_product_cost,
           sales_expenses,
           total_qty_sold,
           unresolved_cogs_lines
    FROM inv
  ),
  unallocated_rows AS (
    SELECT DATE_TRUNC('month', fe.expense_date)::date AS month_start,
           COALESCE(fe.amount, 0) AS amount,
           'finance_expense'::text AS source_type,
           COALESCE(fe.voucher_number, fe.id::text) AS reference_number,
           fe.expense_date::text AS expense_date,
           fe.expense_category AS expense_category,
           COALESCE(fe.description, '') AS description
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
           GREATEST(COALESCE(pct.amount, 0) - COALESCE(alloc.allocated_amount, 0), 0)::numeric AS amount,
           'petty_cash'::text AS source_type,
           COALESCE(pct.transaction_number, pct.id::text) AS reference_number,
           pct.transaction_date::text AS expense_date,
           pct.expense_category AS expense_category,
           COALESCE(pct.description, '') AS description
    FROM public.petty_cash_transactions pct
    CROSS JOIN LATERAL (
      SELECT COALESCE(SUM(COALESCE((a.elem->>'allocated_amount')::numeric, 0)), 0) AS allocated_amount
      FROM jsonb_array_elements(
        CASE
          WHEN pct.sales_order_allocations IS NOT NULL AND jsonb_typeof(pct.sales_order_allocations) = 'array'
            THEN pct.sales_order_allocations
          ELSE '[]'::jsonb
        END
      ) AS a(elem)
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
      AND (
        (
          pct.sales_order_allocations IS NOT NULL
          AND jsonb_typeof(pct.sales_order_allocations) = 'array'
          AND jsonb_array_length(pct.sales_order_allocations) > 0
        )
        OR (
          pct.delivery_challan_id IS NULL
          AND (
            pct.sales_order_allocations IS NULL
            OR jsonb_typeof(pct.sales_order_allocations) != 'array'
            OR jsonb_array_length(pct.sales_order_allocations) = 0
          )
        )
      )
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
  landed_cost_reclass_5100 AS (
    SELECT COALESCE(SUM(jel.debit - jel.credit), 0) AS reclass_amount
    FROM public.journal_entry_lines jel
    JOIN public.journal_entries je ON je.id = jel.journal_entry_id
    JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
    WHERE coa.code = '5100'
      AND je.source_module = 'landed_cost_inventory_reclass'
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
    WHERE ABS(jel_sum - alloc_sum) > 5.00
  ),
  post_cutoff_trueup_alloc AS (
    SELECT COALESCE(SUM(cta.allocated_amount), 0) AS post_cutoff_amount
    FROM public.cogs_trueup_allocations cta
    JOIN public.journal_entries je ON je.id = cta.journal_entry_id
    JOIN public.sales_invoices si ON si.id = cta.sales_invoice_id
    WHERE si.invoice_date BETWEEN p_start_date AND p_end_date
      AND je.is_posted = true
      AND NOT COALESCE(je.is_reversed, false)
      AND NOT COALESCE(je.is_cancelled, false)
      AND je.entry_date > p_end_date
  ),
  prior_period_trueup_in_gl AS (
    SELECT COALESCE(SUM(cta.allocated_amount), 0) AS prior_period_amount
    FROM public.cogs_trueup_allocations cta
    JOIN public.journal_entries je ON je.id = cta.journal_entry_id
    JOIN public.sales_invoices si ON si.id = cta.sales_invoice_id
    WHERE si.invoice_date < p_start_date
      AND je.is_posted = true
      AND NOT COALESCE(je.is_reversed, false)
      AND NOT COALESCE(je.is_cancelled, false)
      AND je.entry_date BETWEEN p_start_date AND p_end_date
  ),
  approved_5100 AS (
    SELECT COALESCE(SUM(rra.residual_amount), 0) AS approved_amount
    FROM public.reconciliation_residual_approvals rra
    WHERE rra.reconciliation_type = 'gl_5100_cogs'
      AND rra.is_active = true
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
    SELECT COALESCE((
      SELECT rra.residual_amount
      FROM public.reconciliation_residual_approvals rra
      WHERE rra.reconciliation_type = 'gl_1130_inventory'
        AND rra.is_active = true
        AND (rra.period_end IS NULL OR rra.period_end::date <= p_end_date)
        AND NULLIF(TRIM(COALESCE(rra.reason, '')), '') IS NOT NULL
      ORDER BY (rra.period_end = p_end_date) DESC, rra.approved_at DESC
      LIMIT 1
    ), 0) AS approved_amount
  ),
  inv_1130 AS (
    SELECT COALESCE(gl_1130_as_of, 0) AS inventory_gl_1130,
           COALESCE(total_supported_valuation_as_of, 0) AS inventory_supported_valuation,
           COALESCE(as_of_variance, 0) AS inventory_1130_variance
    FROM public.get_inventory_valuation_as_of(p_end_date)
    LIMIT 1
  ),
  gl_check AS (
    SELECT (SELECT gl_net_cogs FROM gl_5100) AS gl_5100_cogs,
           (SELECT post_cutoff_amount FROM post_cutoff_trueup_alloc) AS post_cutoff_trueup_cogs,
           (SELECT prior_period_amount FROM prior_period_trueup_in_gl) AS prior_period_trueup_in_gl,
           ((SELECT gl_net_cogs FROM gl_5100) + (SELECT post_cutoff_amount FROM post_cutoff_trueup_alloc) - (SELECT prior_period_amount FROM prior_period_trueup_in_gl)) AS comparable_gl_5100_cogs,
           (SELECT reclass_amount FROM landed_cost_reclass_5100) AS current_period_landed_cost_reclass,
           (SELECT unallocated_trueup_count FROM unallocated_trueups) AS unallocated_trueup_count,
           (
             ABS((((c.product_cost - c.return_cogs) + (SELECT reclass_amount FROM landed_cost_reclass_5100)) - ((SELECT gl_net_cogs FROM gl_5100) + (SELECT post_cutoff_amount FROM post_cutoff_trueup_alloc) - (SELECT prior_period_amount FROM prior_period_trueup_in_gl))) - (SELECT approved_amount FROM approved_5100)) > 5.00
           ) AS has_gl_cogs_mismatch,
           (SELECT inventory_gl_1130 FROM inv_1130) AS inventory_gl_1130,
           (SELECT inventory_supported_valuation FROM inv_1130) AS inventory_supported_valuation,
           (SELECT inventory_1130_variance FROM inv_1130) AS inventory_1130_variance,
           ABS(COALESCE((SELECT inventory_1130_variance FROM inv_1130), 0) - (SELECT approved_amount FROM approved_1130)) > 5.00 AS has_inventory_1130_mismatch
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
      'current_period_landed_cost_reclass', gc.current_period_landed_cost_reclass,
      'reconciled_product_cogs', (c.product_cost - c.return_cogs) + gc.current_period_landed_cost_reclass,
      'gl_5100_cogs', gc.gl_5100_cogs,
      'post_cutoff_trueup_cogs', gc.post_cutoff_trueup_cogs,
      'prior_period_trueup_in_gl', gc.prior_period_trueup_in_gl,
      'comparable_gl_5100_cogs', gc.comparable_gl_5100_cogs,
      'gl_cogs_variance', ((c.product_cost - c.return_cogs) + gc.current_period_landed_cost_reclass) - gc.gl_5100_cogs,
      'unallocated_trueup_count', gc.unallocated_trueup_count,
      'has_gl_cogs_mismatch', gc.has_gl_cogs_mismatch,
      'inventory_gl_1130', gc.inventory_gl_1130,
      'inventory_supported_valuation', gc.inventory_supported_valuation,
      'inventory_1130_variance', gc.inventory_1130_variance,
      'has_inventory_1130_mismatch', gc.has_inventory_1130_mismatch,
      'sales_expenses', c.sales_expenses,
      'unallocated_sales_expenses', c.unallocated_sales_expenses,
      'unallocated_sales_expense_items', COALESCE((
        SELECT jsonb_agg(
          jsonb_build_object(
            'source_type', ur.source_type,
            'reference_number', ur.reference_number,
            'expense_date', ur.expense_date,
            'expense_category', ur.expense_category,
            'description', ur.description,
            'amount', ur.amount
          )
          ORDER BY ur.expense_date, ur.reference_number
        )
        FROM unallocated_rows ur
      ), '[]'::jsonb),
      'gross_profit', (c.gross_sales - c.sales_returns) - ((c.product_cost - c.return_cogs) + gc.current_period_landed_cost_reclass),
      'profit_after_sales_expenses', (c.gross_sales - c.sales_returns) - ((c.product_cost - c.return_cogs) + gc.current_period_landed_cost_reclass) - c.sales_expenses,
      'profit_margin_pct', CASE
        WHEN (c.gross_sales - c.sales_returns) = 0 THEN NULL
        ELSE ROUND(
          ((c.gross_sales - c.sales_returns) - ((c.product_cost - c.return_cogs) + gc.current_period_landed_cost_reclass) - c.sales_expenses)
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

-- ============================================================================
-- SECTION 4B / 6B: Expense Lifecycle Orchestration & Cost-Lock Protection
-- ============================================================================

DROP TRIGGER IF EXISTS trigger_recalc_batches_on_expense ON public.finance_expenses;
CREATE TRIGGER trigger_recalc_batches_on_expense
  AFTER INSERT OR UPDATE OF
    import_container_id, batch_id, include_in_landed_cost,
    amount, ppn_amount, stamp_duty_amount, broker_items,
    pib_bm_amount, expense_date, expense_category, approval_status
  ON public.finance_expenses
  FOR EACH ROW
  EXECUTE FUNCTION public.trigger_recalc_batches_on_expense_change();

CREATE OR REPLACE FUNCTION public.sync_expense_journal_currency_and_state()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_je uuid;
  v_currency text := upper(COALESCE(NEW.transaction_currency, NEW.currency_code, 'IDR'));
  v_rate numeric := CASE WHEN upper(COALESCE(NEW.transaction_currency, NEW.currency_code, 'IDR')) = 'IDR'
    THEN 1 ELSE NEW.exchange_rate END;
BEGIN
  IF NEW.approval_status IS DISTINCT FROM 'approved' THEN
    IF OLD.approval_status = 'approved' AND EXISTS(
      SELECT 1 FROM public.journal_entries WHERE source_module IN ('expense', 'expenses')
        AND (reference_id = NEW.id OR reference_number = 'EXP-' || NEW.id::text)
        AND COALESCE(is_reversed, false) = false
    ) THEN
      RAISE EXCEPTION 'Use Cancel Posting so the journal removal is period-checked and audited';
    END IF;
    RETURN NEW;
  END IF;
  IF COALESCE(current_setting('app.finance_historical_repair', true), 'off') = 'on' THEN RETURN NEW; END IF;

  SELECT id INTO v_je
    FROM public.journal_entries
   WHERE source_module IN ('expense', 'expenses')
     AND (reference_id = NEW.id OR reference_number = 'EXP-' || NEW.id::text)
     AND is_posted = true AND COALESCE(is_reversed, false) = false
   ORDER BY created_at DESC LIMIT 1;
  IF v_je IS NULL THEN
    RAISE EXCEPTION 'Approved expense % has no active journal entry', NEW.id;
  END IF;
  IF v_currency NOT IN ('IDR', 'USD') OR v_rate IS NULL OR v_rate <= 0 THEN
    RAISE EXCEPTION 'Approved expense % has invalid currency metadata', NEW.id;
  END IF;

  IF COALESCE(current_setting('app.finance_historical_repair', true), 'off') <> 'on' THEN
    UPDATE public.journal_entry_lines
       SET transaction_currency = v_currency,
           transaction_debit = COALESCE(transaction_debit, debit),
           transaction_credit = COALESCE(transaction_credit, credit),
           functional_currency = 'IDR',
           exchange_rate = v_rate,
           debit = round(COALESCE(transaction_debit, debit) * v_rate, 2),
           credit = round(COALESCE(transaction_credit, credit) * v_rate, 2)
     WHERE journal_entry_id = v_je;
    UPDATE public.journal_entries je
       SET transaction_currency = v_currency,
           functional_currency = 'IDR',
           exchange_rate = v_rate,
           amounts_are_functional = true,
           total_debit = (SELECT COALESCE(sum(debit), 0) FROM public.journal_entry_lines WHERE journal_entry_id = v_je),
           total_credit = (SELECT COALESCE(sum(credit), 0) FROM public.journal_entry_lines WHERE journal_entry_id = v_je)
     WHERE je.id = v_je;
  END IF;
  RETURN NEW;
END;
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
  v_batch_duty_total numeric;
  v_batch_layer_qty_sum numeric;
  v_batch_duty_alloc_sum numeric := 0;
  v_curr_batch_id uuid := NULL;
  v_last_layer_in_batch uuid;
  v_layer_duty numeric;
  v_layer_shared numeric;
  v_total_landed numeric;
  v_affected_batches uuid[] := ARRAY[]::uuid[];
  v_pre_unit_costs jsonb := '{}'::jsonb;
  total_val numeric;
  batch_cost numeric;
  v_new_unit_cost numeric;
  v_new_landed_unit_cost numeric;
  v_new_alloc numeric;
  v_old_unit_cost numeric;
  v_locked_new_landed numeric;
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
    SELECT COALESCE(jsonb_object_agg(b.id::text, ROUND(COALESCE(b.cost_per_unit, b.landed_cost_per_unit, 0), 8)), '{}'::jsonb)
      INTO v_pre_unit_costs
      FROM public.batches b
     WHERE b.id IN (
       SELECT DISTINCT cl.batch_id FROM public.purchase_batch_cost_layers cl WHERE cl.import_container_id = p_container_id
     );

    PERFORM set_config('app.defer_cogs_propagation', 'on', true);
    BEGIN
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
        SELECT cl.id, cl.batch_id, cl.quantity, cl.landed_cost_amount AS existing_landed_cost_amount,
               COALESCE(NULLIF(cl.functional_unit_cost, 0), b.import_price, 0) AS functional_unit_cost,
               COALESCE(NULLIF(b.actual_duty_charges, 0), COALESCE(b.duty_charges, 0) * COALESCE(b.import_quantity, 0), 0) AS batch_total_duty,
               b.exchange_rate_usd_to_idr AS batch_fx,
               COALESCE(b.cost_locked, false) AS cost_locked,
               b.batch_number
          FROM public.purchase_batch_cost_layers cl
          JOIN public.batches b ON b.id = cl.batch_id
         WHERE cl.import_container_id = p_container_id
         ORDER BY cl.batch_id, cl.created_at, cl.id
         FOR UPDATE OF cl
      LOOP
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

        IF l.cost_locked THEN
          IF COALESCE(current_setting('app.allow_locked_cost_skip', true), 'off') <> 'on'
             AND ABS(COALESCE(l.existing_landed_cost_amount, 0) - v_total_landed) > 0.01 THEN
            RAISE EXCEPTION 'Batch % is cost-locked (locked landed cost % vs recalculated %); unlock or use a controlled cost-adjustment workflow before changing linked landed-cost expenses.',
              COALESCE(l.batch_number, l.batch_id::text),
              COALESCE(l.existing_landed_cost_amount, 0),
              v_total_landed
              USING ERRCODE = 'check_violation';
          END IF;
          CONTINUE;
        END IF;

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
        v_old_unit_cost := COALESCE((v_pre_unit_costs ->> v_batch_id::text)::numeric, 0);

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
    EXCEPTION WHEN OTHERS THEN
      PERFORM set_config('app.defer_cogs_propagation', 'off', true);
      RAISE;
    END;
    PERFORM set_config('app.defer_cogs_propagation', 'off', true);

    FOREACH v_batch_id IN ARRAY v_affected_batches LOOP
      PERFORM public.propagate_batch_cost_change(v_batch_id);
    END LOOP;

    RETURN;
  END IF;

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
    SELECT id, batch_number, import_price, import_quantity, duty_charges, actual_duty_charges,
           freight_charges, other_charges, landed_cost_per_unit, cost_per_unit,
           import_cost_allocated, COALESCE(cost_locked, false) AS cost_locked
      FROM public.batches
     WHERE import_container_id = p_container_id
     FOR UPDATE
  LOOP
    IF v_method = 'quantity' THEN
      batch_cost := v_shared_pool * COALESCE(l.import_quantity, 0) / total_val;
    ELSE
      batch_cost := v_shared_pool * (COALESCE(l.import_price, 0) * COALESCE(l.import_quantity, 0)) / total_val;
    END IF;

    v_new_alloc := ROUND(batch_cost, 2);

    IF l.cost_locked THEN
      IF COALESCE(current_setting('app.allow_locked_cost_skip', true), 'off') <> 'on'
         AND ABS(COALESCE(l.import_cost_allocated, 0) - v_new_alloc) > 0.01 THEN
        RAISE EXCEPTION 'Batch % is cost-locked (locked allocated cost % vs recalculated %); unlock or use a controlled cost-adjustment workflow before changing linked landed-cost expenses.',
          COALESCE(l.batch_number, l.id::text),
          COALESCE(l.import_cost_allocated, 0),
          v_new_alloc
          USING ERRCODE = 'check_violation';
      END IF;
      CONTINUE;
    END IF;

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
           landed_cost_per_unit = v_new_unit_cost,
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

  v_direct_cost := ROUND(public.calculate_batch_direct_landed_cost(p_batch_id), 2);

  IF COALESCE(v_b.cost_locked, false) THEN
    IF COALESCE(current_setting('app.allow_locked_cost_skip', true), 'off') <> 'on'
       AND ABS(COALESCE(v_b.import_cost_allocated, 0) - v_direct_cost) > 0.01 THEN
      RAISE EXCEPTION 'Batch % is cost-locked (locked allocated cost % vs recalculated %); unlock or use a controlled cost-adjustment workflow before changing linked landed-cost expenses.',
        COALESCE(v_b.batch_number, v_b.id::text),
        COALESCE(v_b.import_cost_allocated, 0),
        v_direct_cost
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN;
  END IF;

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
