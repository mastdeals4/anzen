-- Fix auto_match_bank_statement_line() so BEFORE INSERT auto-matches remain
-- suggested / needs_review until a valid allocation or posted journal link is confirmed.
-- Preserves bsl_sync_reconciliation_status() validation, function ownership,
-- SECURITY DEFINER, search_path, and execute grants.

CREATE OR REPLACE FUNCTION public.auto_match_bank_statement_line()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_candidates_count INTEGER := 0;
  v_cand_id UUID;
  v_cand_ref TEXT;
BEGIN
  IF NEW.matched_petty_cash_id IS NOT NULL
     OR NEW.matched_expense_id IS NOT NULL
     OR NEW.matched_receipt_id IS NOT NULL
     OR NEW.matched_payment_id IS NOT NULL
     OR NEW.matched_fund_transfer_id IS NOT NULL
     OR NEW.matched_tax_payment_id IS NOT NULL
     OR NEW.matched_entry_id IS NOT NULL
     OR COALESCE(NEW.manually_unlinked, false) THEN
    RETURN NEW;
  END IF;

  NEW.reconciliation_status := COALESCE(NEW.reconciliation_status, 'unmatched');
  NEW.matching_status := COALESCE(NEW.matching_status, 'none');

  IF NEW.debit_amount > 0 THEN
    SELECT count(*), max(pv.id::text)::uuid, max(pv.voucher_number)
    INTO v_candidates_count, v_cand_id, v_cand_ref
    FROM public.payment_vouchers pv
    WHERE pv.bank_account_id = NEW.bank_account_id
      AND pv.is_posted = true
      AND abs(COALESCE(pv.actual_bank_debit, pv.bank_amount, pv.amount + COALESCE(pv.bank_charge, 0)) - NEW.debit_amount) < 0.01
      AND abs(pv.voucher_date - NEW.transaction_date) <= 5
      AND pv.id NOT IN (SELECT matched_payment_id FROM public.bank_statement_lines WHERE matched_payment_id IS NOT NULL);

    IF v_candidates_count = 1 THEN
      NEW.matched_payment_id := v_cand_id;
      NEW.matching_status := 'suggested';
      NEW.reconciliation_status := 'needs_review';
      NEW.notes := 'Auto-matched (needs review) against payment voucher ' || v_cand_ref;
    ELSIF v_candidates_count > 1 THEN
      NEW.matching_status := 'suggested';
      NEW.reconciliation_status := 'conflict';
      NEW.notes := 'Conflict: ' || v_candidates_count || ' candidate payment vouchers match amount';
    END IF;

  ELSIF NEW.credit_amount > 0 THEN
    SELECT count(*), max(rv.id::text)::uuid, max(rv.voucher_number)
    INTO v_candidates_count, v_cand_id, v_cand_ref
    FROM public.receipt_vouchers rv
    WHERE rv.bank_account_id = NEW.bank_account_id
      AND rv.is_posted = true
      AND abs(rv.amount - NEW.credit_amount) < 0.01
      AND abs(rv.voucher_date - NEW.transaction_date) <= 5
      AND rv.id NOT IN (SELECT matched_receipt_id FROM public.bank_statement_lines WHERE matched_receipt_id IS NOT NULL);

    IF v_candidates_count = 1 THEN
      NEW.matched_receipt_id := v_cand_id;
      NEW.matching_status := 'suggested';
      NEW.reconciliation_status := 'needs_review';
      NEW.notes := 'Auto-matched (needs review) against receipt voucher ' || v_cand_ref;
    ELSIF v_candidates_count > 1 THEN
      NEW.matching_status := 'suggested';
      NEW.reconciliation_status := 'conflict';
      NEW.notes := 'Conflict: ' || v_candidates_count || ' candidate receipt vouchers match amount';
    END IF;
  END IF;

  RETURN NEW;
END;
$function$;

ALTER FUNCTION public.auto_match_bank_statement_line() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.auto_match_bank_statement_line() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.auto_match_bank_statement_line() TO postgres, service_role;
