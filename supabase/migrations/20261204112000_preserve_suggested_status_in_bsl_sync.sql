-- Preserve 'suggested' / 'needs_review' (or 'conflict') in bsl_sync_reconciliation_status()
-- when a candidate document link exists without an allocation or posted journal yet.
-- Continues to strictly block 'confirmed' without an allocation or posted journal.

CREATE OR REPLACE FUNCTION public.bsl_sync_reconciliation_status()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_bank_coa_id uuid;
  v_total numeric := 0;
  v_allocated_valid numeric := 0;
  v_alloc_count integer := 0;
BEGIN
  SELECT coa_id INTO v_bank_coa_id
    FROM public.bank_accounts
   WHERE id = NEW.bank_account_id;

  v_total := COALESCE(NULLIF(NEW.debit_amount, 0), NEW.credit_amount, 0);

  SELECT count(*),
         COALESCE(SUM(
           CASE
             WHEN je.id IS NOT NULL
              AND je.is_posted = true
              AND NOT COALESCE(je.is_reversed, false)
              AND EXISTS (
                SELECT 1 FROM public.journal_entry_lines jel
                 WHERE jel.journal_entry_id = je.id
                   AND jel.account_id = v_bank_coa_id
                   AND (
                     (COALESCE(NEW.debit_amount, 0) > 0 AND COALESCE(jel.credit, 0) > 0)
                     OR
                     (COALESCE(NEW.credit_amount, 0) > 0 AND COALESCE(jel.debit, 0) > 0)
                   )
              )
             THEN bsa.allocation_amount
             ELSE 0
           END
         ), 0)
    INTO v_alloc_count, v_allocated_valid
    FROM public.bank_statement_allocations bsa
    LEFT JOIN public.journal_entries je ON je.id = bsa.journal_entry_id
   WHERE bsa.bank_statement_line_id = NEW.id;

  -- 1. If line has no allocations and no valid matched journal entry:
  IF v_alloc_count = 0 AND NEW.matched_entry_id IS NULL THEN
    IF NEW.matching_status = 'confirmed' AND (TG_OP = 'INSERT' OR OLD.matching_status IS DISTINCT FROM 'confirmed') THEN
      RAISE EXCEPTION 'Bank statement line % cannot be marked confirmed without an allocation or posted journal', NEW.id;
    END IF;

    IF NEW.matching_status = 'suggested' AND (
      NEW.matched_payment_id IS NOT NULL
      OR NEW.matched_receipt_id IS NOT NULL
      OR NEW.matched_expense_id IS NOT NULL
      OR NEW.matched_petty_cash_id IS NOT NULL
      OR NEW.matched_fund_transfer_id IS NOT NULL
      OR NEW.matched_tax_payment_id IS NOT NULL
    ) THEN
      NEW.matching_status := 'suggested';
      NEW.reconciliation_status := CASE
        WHEN NEW.reconciliation_status = 'conflict' THEN 'conflict'
        ELSE 'needs_review'
      END;
      NEW.matched_at := NULL;
      NEW.matched_by := NULL;
    ELSE
      NEW.reconciliation_status := 'unmatched';
      NEW.matching_status := 'none';
      NEW.matched_at := NULL;
      NEW.matched_by := NULL;
    END IF;

  -- 2. Line has allocations: derive status from verified valid allocation amounts
  ELSIF v_alloc_count > 0 THEN
    IF v_allocated_valid <= 0.01 THEN
      NEW.reconciliation_status := 'unmatched';
      IF NEW.matching_status = 'confirmed' THEN
        NEW.matching_status := 'none';
      END IF;
    ELSIF v_allocated_valid < v_total - 0.01 THEN
      NEW.reconciliation_status := 'partially_reconciled';
    ELSE
      NEW.reconciliation_status := 'matched';
    END IF;

  -- 3. Line has direct matched_entry_id without allocations
  ELSIF NEW.matched_entry_id IS NOT NULL THEN
    IF EXISTS (
      SELECT 1 FROM public.journal_entries je
      JOIN public.journal_entry_lines jel ON jel.journal_entry_id = je.id
      WHERE je.id = NEW.matched_entry_id
        AND je.is_posted = true
        AND NOT COALESCE(je.is_reversed, false)
        AND jel.account_id = v_bank_coa_id
        AND (
          (COALESCE(NEW.debit_amount, 0) > 0 AND COALESCE(jel.credit, 0) > 0)
          OR
          (COALESCE(NEW.credit_amount, 0) > 0 AND COALESCE(jel.debit, 0) > 0)
        )
    ) THEN
      NEW.reconciliation_status := 'matched';
    ELSE
      NEW.reconciliation_status := 'unmatched';
      NEW.matching_status := 'none';
    END IF;
  END IF;

  RETURN NEW;
END;
$function$;

ALTER FUNCTION public.bsl_sync_reconciliation_status() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.bsl_sync_reconciliation_status() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.bsl_sync_reconciliation_status() TO postgres, service_role;
