-- =============================================================================
-- Migration: 20261201092701_restore_pib_customs_payment_null_supplier_tags
-- Purpose:
--   Restore the statutory/customs AP supplier attribution intended by
--   20261103000000_pib_subledger_reclassification_and_customs_payment_clearing.
--
-- Evidence:
--   That migration creates both customs-payment AP debit lines with
--   supplier_id = NULL. In the live database, both lines were later tagged to
--   Anzen Exports even though they clear PIB/statutory customs liabilities.
--   The original PIB migration explicitly separates these from trade supplier
--   AP and reclassifies the historical customs payable into the NULL-supplier
--   statutory/clearing subledger.
--
-- Scope:
--   Metadata-only repair of exactly two existing AP 2110 lines. No amount,
--   account, journal date, bank line, source expense, invoice, tax period, or
--   posted accounting value is modified. No new journal is created.
--
-- Safety:
--   - Exact journal, reference ID, account, description and amount guards.
--   - Idempotent: already-NULL rows are accepted; unexpected supplier IDs fail.
--   - Requires both journals to remain posted, active and unreversed.
--   - Asserts GL 2110, BCA IDR GL 111101 and trial balance amounts are unchanged.
--   - Forces deferred posted-journal balance constraints before completion.
-- =============================================================================

DO $$
DECLARE
  v_anzen_id CONSTANT uuid := '8df2e209-0dc3-4ce4-8359-e619dace1d5f'::uuid;
  v_jul_expense_id CONSTANT uuid := 'c0682356-2f3c-478b-be86-0c07e07c9c5b'::uuid;
  v_pregabalin_expense_id CONSTANT uuid := 'ad2b26be-4252-4eab-b151-bbada6e9403d'::uuid;
  v_ap_account_id uuid;
  v_jul_journal_id uuid;
  v_pregabalin_journal_id uuid;
  v_jul_line_count integer;
  v_pregabalin_line_count integer;
  v_updated integer := 0;
  v_rows integer := 0;
  v_gl2110_before numeric(20,2);
  v_gl2110_after numeric(20,2);
  v_gl111101_before numeric(20,2);
  v_gl111101_after numeric(20,2);
  v_tb_debit_before numeric(20,2);
  v_tb_credit_before numeric(20,2);
  v_tb_debit_after numeric(20,2);
  v_tb_credit_after numeric(20,2);
BEGIN
  SELECT id INTO v_ap_account_id
  FROM public.chart_of_accounts
  WHERE code = '2110'
  LIMIT 1;

  IF v_ap_account_id IS NULL THEN
    RAISE EXCEPTION 'Cannot restore PIB customs tags: AP control account 2110 is missing';
  END IF;

  SELECT id INTO v_jul_journal_id
  FROM public.journal_entries
  WHERE entry_number = 'JE2611-PAY-JUL26-DUTY'
    AND reference_id = v_jul_expense_id
    AND is_posted = true
    AND COALESCE(is_reversed, false) = false
    AND COALESCE(is_cancelled, false) = false;

  SELECT id INTO v_pregabalin_journal_id
  FROM public.journal_entries
  WHERE entry_number = 'JE2611-PAY-PREGABALIN-DUTY'
    AND reference_id = v_pregabalin_expense_id
    AND is_posted = true
    AND COALESCE(is_reversed, false) = false
    AND COALESCE(is_cancelled, false) = false;

  IF v_jul_journal_id IS NULL OR v_pregabalin_journal_id IS NULL THEN
    RAISE EXCEPTION 'Expected posted active PIB customs payment journals were not found; no repair applied';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.finance_expenses
    WHERE id = v_jul_expense_id
      AND expense_category = 'pib_import'
      AND amount = 142196038.00
      AND supplier_id IS NULL
  ) OR NOT EXISTS (
    SELECT 1 FROM public.finance_expenses
    WHERE id = v_pregabalin_expense_id
      AND expense_category = 'pib_import'
      AND amount = 13930405.00
      AND supplier_id = v_anzen_id
  ) THEN
    RAISE EXCEPTION 'PIB source expense records no longer match expected references; no repair applied';
  END IF;

  SELECT count(*) INTO v_jul_line_count
  FROM public.journal_entry_lines
  WHERE journal_entry_id = v_jul_journal_id
    AND account_id = v_ap_account_id
    AND description = 'Settlement of Jul26 Mix customs liability (Billing code 640260805810981)'
    AND debit = 142196037.98
    AND credit = 0
    AND (supplier_id IS NULL OR supplier_id = v_anzen_id);

  SELECT count(*) INTO v_pregabalin_line_count
  FROM public.journal_entry_lines
  WHERE journal_entry_id = v_pregabalin_journal_id
    AND account_id = v_ap_account_id
    AND description = 'Settlement of Pregabalin customs liability (Billing code 640260805760329)'
    AND debit = 13930405.00
    AND credit = 0
    AND (supplier_id IS NULL OR supplier_id = v_anzen_id);

  IF v_jul_line_count <> 1 OR v_pregabalin_line_count <> 1 THEN
    RAISE EXCEPTION
      'Expected exactly one matching customs AP line in each journal (Jul26 %, Pregabalin %); no repair applied',
      v_jul_line_count, v_pregabalin_line_count;
  END IF;

  SELECT COALESCE(sum(l.debit - l.credit), 0)
  INTO v_gl111101_before
  FROM public.journal_entry_lines l
  JOIN public.journal_entries j ON j.id = l.journal_entry_id
  JOIN public.chart_of_accounts a ON a.id = l.account_id
  WHERE a.code = '111101'
    AND j.is_posted = true
    AND COALESCE(j.is_reversed, false) = false
    AND COALESCE(j.is_cancelled, false) = false;

  SELECT COALESCE(sum(l.credit - l.debit), 0)
  INTO v_gl2110_before
  FROM public.journal_entry_lines l
  JOIN public.journal_entries j ON j.id = l.journal_entry_id
  WHERE l.account_id = v_ap_account_id
    AND j.is_posted = true
    AND COALESCE(j.is_reversed, false) = false
    AND COALESCE(j.is_cancelled, false) = false;

  SELECT COALESCE(sum(l.debit), 0), COALESCE(sum(l.credit), 0)
  INTO v_tb_debit_before, v_tb_credit_before
  FROM public.journal_entry_lines l
  JOIN public.journal_entries j ON j.id = l.journal_entry_id
  WHERE j.is_posted = true
    AND COALESCE(j.is_reversed, false) = false
    AND COALESCE(j.is_cancelled, false) = false;

  -- The source migration specifies NULL supplier attribution for both lines.
  UPDATE public.journal_entry_lines
  SET supplier_id = NULL
  WHERE journal_entry_id = v_jul_journal_id
    AND account_id = v_ap_account_id
    AND description = 'Settlement of Jul26 Mix customs liability (Billing code 640260805810981)'
    AND debit = 142196037.98
    AND credit = 0
    AND supplier_id = v_anzen_id;

  GET DIAGNOSTICS v_updated = ROW_COUNT;

  UPDATE public.journal_entry_lines
  SET supplier_id = NULL
  WHERE journal_entry_id = v_pregabalin_journal_id
    AND account_id = v_ap_account_id
    AND description = 'Settlement of Pregabalin customs liability (Billing code 640260805760329)'
    AND debit = 13930405.00
    AND credit = 0
    AND supplier_id = v_anzen_id;

  GET DIAGNOSTICS v_rows = ROW_COUNT;
  v_updated := v_updated + v_rows;

  SET CONSTRAINTS ALL IMMEDIATE;

  IF EXISTS (
    SELECT 1
    FROM public.journal_entry_lines
    WHERE (journal_entry_id = v_jul_journal_id
           AND account_id = v_ap_account_id
           AND description = 'Settlement of Jul26 Mix customs liability (Billing code 640260805810981)'
           AND debit = 142196037.98 AND credit = 0
           AND supplier_id IS NOT NULL)
       OR (journal_entry_id = v_pregabalin_journal_id
           AND account_id = v_ap_account_id
           AND description = 'Settlement of Pregabalin customs liability (Billing code 640260805760329)'
           AND debit = 13930405.00 AND credit = 0
           AND supplier_id IS NOT NULL)
  ) THEN
    RAISE EXCEPTION 'PIB customs AP supplier attribution repair did not complete';
  END IF;

  SELECT COALESCE(sum(l.credit - l.debit), 0)
  INTO v_gl2110_after
  FROM public.journal_entry_lines l
  JOIN public.journal_entries j ON j.id = l.journal_entry_id
  WHERE l.account_id = v_ap_account_id
    AND j.is_posted = true
    AND COALESCE(j.is_reversed, false) = false
    AND COALESCE(j.is_cancelled, false) = false;

  SELECT COALESCE(sum(l.debit - l.credit), 0)
  INTO v_gl111101_after
  FROM public.journal_entry_lines l
  JOIN public.journal_entries j ON j.id = l.journal_entry_id
  JOIN public.chart_of_accounts a ON a.id = l.account_id
  WHERE a.code = '111101'
    AND j.is_posted = true
    AND COALESCE(j.is_reversed, false) = false
    AND COALESCE(j.is_cancelled, false) = false;

  SELECT COALESCE(sum(l.debit), 0), COALESCE(sum(l.credit), 0)
  INTO v_tb_debit_after, v_tb_credit_after
  FROM public.journal_entry_lines l
  JOIN public.journal_entries j ON j.id = l.journal_entry_id
  WHERE j.is_posted = true
    AND COALESCE(j.is_reversed, false) = false
    AND COALESCE(j.is_cancelled, false) = false;

  IF abs(v_gl2110_after - v_gl2110_before) > 0.01
     OR abs(v_gl111101_after - v_gl111101_before) > 0.01
     OR abs(v_tb_debit_after - v_tb_debit_before) > 0.01
     OR abs(v_tb_credit_after - v_tb_credit_before) > 0.01 THEN
    RAISE EXCEPTION
      'Metadata-only PIB repair unexpectedly changed accounting values: AP %, bank %, TB debit %, TB credit %',
      v_gl2110_after - v_gl2110_before,
      v_gl111101_after - v_gl111101_before,
      v_tb_debit_after - v_tb_debit_before,
      v_tb_credit_after - v_tb_credit_before;
  END IF;

  RAISE NOTICE
    'PIB customs AP attribution restored. Rows changed: %. GL 2110, BCA IDR and trial-balance totals unchanged.',
    v_updated;
END;
$$;
