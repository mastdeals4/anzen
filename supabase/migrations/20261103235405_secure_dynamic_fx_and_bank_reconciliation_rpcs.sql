
CREATE OR REPLACE FUNCTION public.auto_reconcile_bank_statement(p_upload_id uuid DEFAULT NULL::uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_line RECORD;
  v_pv RECORD;
  v_rv RECORD;
  v_exp RECORD;
  v_ft RECORD;
  v_tax RECORD;
  v_matched_count INTEGER := 0;
  v_conflict_count INTEGER := 0;
  v_candidate_count INTEGER := 0;
  v_matched_id UUID;
  v_matched_type TEXT;
BEGIN
  PERFORM public._sec_check_finance_role();

  FOR v_line IN
    SELECT bsl.*
    FROM public.bank_statement_lines bsl
    WHERE (p_upload_id IS NULL OR bsl.upload_id = p_upload_id)
      AND bsl.reconciliation_status IN ('unmatched', 'suggested', 'conflict')
      AND NOT COALESCE(bsl.manually_unlinked, false)
    ORDER BY bsl.transaction_date ASC
  LOOP
    v_candidate_count := 0;
    v_matched_id := NULL;
    v_matched_type := NULL;

    IF v_line.debit_amount > 0 THEN
      SELECT pv.id, 'payment_voucher' INTO v_pv
      FROM public.payment_vouchers pv
      WHERE pv.bank_account_id = v_line.bank_account_id
        AND pv.is_posted = true
        AND abs(COALESCE(pv.actual_bank_debit, pv.bank_amount, pv.amount + COALESCE(pv.bank_charge, 0)) - v_line.debit_amount) < 0.01
        AND abs(pv.voucher_date - v_line.transaction_date) <= 5
        AND pv.id NOT IN (
          SELECT matched_payment_id FROM public.bank_statement_lines
          WHERE matched_payment_id IS NOT NULL AND id <> v_line.id
        )
      ORDER BY abs(pv.voucher_date - v_line.transaction_date) ASC
      LIMIT 2;

      IF FOUND THEN
        v_candidate_count := v_candidate_count + 1;
        v_matched_id := v_pv.id;
        v_matched_type := 'payment';
      END IF;

      SELECT fe.id, 'expense' INTO v_exp
      FROM public.finance_expenses fe
      WHERE fe.bank_account_id = v_line.bank_account_id
        AND fe.status = 'approved'
        AND abs(fe.amount - v_line.debit_amount) < 0.01
        AND abs(fe.expense_date - v_line.transaction_date) <= 5
        AND fe.id NOT IN (
          SELECT matched_expense_id FROM public.bank_statement_lines
          WHERE matched_expense_id IS NOT NULL AND id <> v_line.id
        )
      ORDER BY abs(fe.expense_date - v_line.transaction_date) ASC
      LIMIT 2;

      IF FOUND THEN
        v_candidate_count := v_candidate_count + 1;
        IF v_matched_id IS NULL THEN
          v_matched_id := v_exp.id;
          v_matched_type := 'expense';
        END IF;
      END IF;

      SELECT ft.id, 'fund_transfer' INTO v_ft
      FROM public.fund_transfers ft
      WHERE ft.from_bank_account_id = v_line.bank_account_id
        AND ft.status = 'posted'
        AND abs(COALESCE(ft.from_amount, ft.amount) - v_line.debit_amount) < 0.01
        AND abs(ft.transfer_date - v_line.transaction_date) <= 5
        AND ft.id NOT IN (
          SELECT matched_fund_transfer_id FROM public.bank_statement_lines
          WHERE matched_fund_transfer_id IS NOT NULL AND id <> v_line.id
        )
      ORDER BY abs(ft.transfer_date - v_line.transaction_date) ASC
      LIMIT 2;

      IF FOUND THEN
        v_candidate_count := v_candidate_count + 1;
        IF v_matched_id IS NULL THEN
          v_matched_id := v_ft.id;
          v_matched_type := 'fund_transfer';
        END IF;
      END IF;

      SELECT tp.id, 'tax_payment' INTO v_tax
      FROM public.tax_payments tp
      WHERE tp.bank_account_id = v_line.bank_account_id
        AND abs(tp.amount - v_line.debit_amount) < 0.01
        AND abs(tp.payment_date - v_line.transaction_date) <= 5
        AND tp.id NOT IN (
          SELECT matched_tax_payment_id FROM public.bank_statement_lines
          WHERE matched_tax_payment_id IS NOT NULL AND id <> v_line.id
        )
      ORDER BY abs(tp.payment_date - v_line.transaction_date) ASC
      LIMIT 2;

      IF FOUND THEN
        v_candidate_count := v_candidate_count + 1;
        IF v_matched_id IS NULL THEN
          v_matched_id := v_tax.id;
          v_matched_type := 'tax_payment';
        END IF;
      END IF;

    ELSIF v_line.credit_amount > 0 THEN
      SELECT rv.id, 'receipt_voucher' INTO v_rv
      FROM public.receipt_vouchers rv
      WHERE rv.bank_account_id = v_line.bank_account_id
        AND rv.is_posted = true
        AND abs(rv.amount - v_line.credit_amount) < 0.01
        AND abs(rv.receipt_date - v_line.transaction_date) <= 5
        AND rv.id NOT IN (
          SELECT matched_receipt_id FROM public.bank_statement_lines
          WHERE matched_receipt_id IS NOT NULL AND id <> v_line.id
        )
      ORDER BY abs(rv.receipt_date - v_line.transaction_date) ASC
      LIMIT 2;

      IF FOUND THEN
        v_candidate_count := v_candidate_count + 1;
        v_matched_id := v_rv.id;
        v_matched_type := 'receipt';
      END IF;

      SELECT ft.id, 'fund_transfer' INTO v_ft
      FROM public.fund_transfers ft
      WHERE ft.to_bank_account_id = v_line.bank_account_id
        AND ft.status = 'posted'
        AND abs(COALESCE(ft.to_amount, ft.amount) - v_line.credit_amount) < 0.01
        AND abs(ft.transfer_date - v_line.transaction_date) <= 5
        AND ft.id NOT IN (
          SELECT matched_fund_transfer_id FROM public.bank_statement_lines
          WHERE matched_fund_transfer_id IS NOT NULL AND id <> v_line.id
        )
      ORDER BY abs(ft.transfer_date - v_line.transaction_date) ASC
      LIMIT 2;

      IF FOUND THEN
        v_candidate_count := v_candidate_count + 1;
        IF v_matched_id IS NULL THEN
          v_matched_id := v_ft.id;
          v_matched_type := 'fund_transfer';
        END IF;
      END IF;
    END IF;

    IF v_candidate_count = 1 AND v_matched_id IS NOT NULL THEN
      UPDATE public.bank_statement_lines
      SET matching_status = 'confirmed',
          reconciliation_status = 'reconciled',
          matched_payment_id = CASE WHEN v_matched_type = 'payment' THEN v_matched_id ELSE matched_payment_id END,
          matched_receipt_id = CASE WHEN v_matched_type = 'receipt' THEN v_matched_id ELSE matched_receipt_id END,
          matched_expense_id = CASE WHEN v_matched_type = 'expense' THEN v_matched_id ELSE matched_expense_id END,
          matched_fund_transfer_id = CASE WHEN v_matched_type = 'fund_transfer' THEN v_matched_id ELSE matched_fund_transfer_id END,
          matched_tax_payment_id = CASE WHEN v_matched_type = 'tax_payment' THEN v_matched_id ELSE matched_tax_payment_id END,
          matched_at = now(),
          notes = 'Auto-reconciled against posted ' || v_matched_type
      WHERE id = v_line.id;
      v_matched_count := v_matched_count + 1;

    ELSIF v_candidate_count > 1 THEN
      UPDATE public.bank_statement_lines
      SET matching_status = 'suggested',
          reconciliation_status = 'conflict',
          notes = 'Multiple potential accounting documents match this transaction (' || v_candidate_count || ' candidates) - manual review required'
      WHERE id = v_line.id;
      v_conflict_count := v_conflict_count + 1;
    END IF;
  END LOOP;

  RETURN jsonb_build_object(
    'success', true,
    'auto_matched_count', v_matched_count,
    'conflict_review_count', v_conflict_count
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.run_fx_month_end_revaluation(date, numeric, text, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.run_fx_month_end_revaluation(date, numeric, text, uuid) FROM anon;
GRANT EXECUTE ON FUNCTION public.run_fx_month_end_revaluation(date, numeric, text, uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.run_fx_month_end_revaluation(date, numeric, text, uuid) TO service_role;

REVOKE ALL ON FUNCTION public.auto_reconcile_bank_statement(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.auto_reconcile_bank_statement(uuid) FROM anon;
GRANT EXECUTE ON FUNCTION public.auto_reconcile_bank_statement(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.auto_reconcile_bank_statement(uuid) TO service_role;
;
