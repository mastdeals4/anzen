-- Migration: Remove mandatory BCA_SELL from USD PI posting & harden deterministic duty-adjustment reconciliation
-- Forward-safe, idempotent, preserves all historical purchase invoice rates, journals, and EXP/26/221 state.

-- ============================================================================
-- 1. Preserve transaction-date FX metadata on purchase_invoices
-- ============================================================================

ALTER TABLE public.purchase_invoices
  ADD COLUMN IF NOT EXISTS fx_rate_source text,
  ADD COLUMN IF NOT EXISTS fx_rate_date date;

ALTER TABLE public.fx_exchange_rates
  DROP CONSTRAINT IF EXISTS fx_exchange_rates_approval_status_check;

ALTER TABLE public.fx_exchange_rates
  ADD CONSTRAINT fx_exchange_rates_approval_status_check
  CHECK (approval_status = ANY (ARRAY['pending'::text, 'approved'::text, 'confirmed'::text, 'rejected'::text, 'historical_recorded'::text]));

-- ============================================================================
-- 2. Replace post_purchase_invoice_journal(): dynamic transaction-date FX
--    (no mandatory BCA_SELL prerequisite; preserves BCA_SELL for BCA-specific use)
-- ============================================================================

CREATE OR REPLACE FUNCTION public.post_purchase_invoice_journal()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_je_id uuid;
  v_ap uuid;
  v_ppn uuid;
  v_account uuid;
  v_line int := 1;
  v_item record;
  v_currency text := upper(coalesce(NEW.currency, 'IDR'));
  v_rate numeric := CASE WHEN v_currency = 'IDR' THEN 1 ELSE coalesce(NEW.exchange_rate, 0) END;
  v_fx_rec record;
  v_items numeric := 0;
  v_tax numeric := coalesce(NEW.tax_amount, 0);
  v_total numeric := coalesce(NEW.total_amount, 0);
  v_eff_date date := COALESCE(NEW.fx_rate_date, NEW.invoice_date, CURRENT_DATE);
BEGIN
  IF NEW.journal_entry_id IS NOT NULL THEN RETURN NEW; END IF;
  IF NOT (TG_OP = 'INSERT' OR (TG_OP = 'UPDATE' AND OLD.journal_entry_id IS NULL AND NEW.status IN ('unpaid', 'partial', 'paid'))) THEN
    RETURN NEW;
  END IF;

  IF v_currency <> 'IDR' THEN
    -- If an explicit fx_rate_id is selected, validate it is authorized ('approved' or 'confirmed'),
    -- passes maker-checker protection, and is not future-dated relative to invoice_date
    IF NEW.fx_rate_id IS NOT NULL THEN
      SELECT id, rate, effective_date, rate_source, rate_type, approval_status, approved_by, created_by
        INTO v_fx_rec
        FROM public.fx_exchange_rates
       WHERE id = NEW.fx_rate_id
         AND UPPER(from_currency) = v_currency
         AND UPPER(to_currency) = 'IDR'
         AND approval_status IN ('approved', 'confirmed')
         AND rate > 0;

      IF v_fx_rec.id IS NULL THEN
        RAISE EXCEPTION 'Selected fx_rate_id % is missing, unapproved/unconfirmed, or invalid for %/IDR',
          NEW.fx_rate_id, v_currency
          USING ERRCODE = 'P0001';
      END IF;

      IF v_fx_rec.approved_by IS NULL THEN
        RAISE EXCEPTION 'Selected FX rate % lacks authorized approver/confirmer metadata',
          NEW.fx_rate_id
          USING ERRCODE = 'P0001';
      END IF;

      IF v_fx_rec.approval_status = 'approved'
         AND v_fx_rec.created_by IS NOT NULL
         AND v_fx_rec.approved_by = v_fx_rec.created_by THEN
        RAISE EXCEPTION 'Maker-checker violation: approved FX rate % cannot be approved by its creator',
          NEW.fx_rate_id
          USING ERRCODE = 'P0001';
      END IF;

      IF v_fx_rec.effective_date > COALESCE(NEW.invoice_date, CURRENT_DATE) THEN
        RAISE EXCEPTION 'Selected FX rate % is effective on %, which is future-dated relative to invoice date %',
          NEW.fx_rate_id, v_fx_rec.effective_date, COALESCE(NEW.invoice_date, CURRENT_DATE)
          USING ERRCODE = 'P0001';
      END IF;

      IF COALESCE(v_rate, 0) > 0 AND ABS(v_rate - v_fx_rec.rate) > 0.0001 THEN
        RAISE EXCEPTION 'Purchase invoice % exchange rate (%) does not match selected authorized FX rate (%)',
          NEW.invoice_number, v_rate, v_fx_rec.rate
          USING ERRCODE = 'P0001';
      END IF;

      v_rate := v_fx_rec.rate;
      NEW.exchange_rate := v_rate;
      NEW.fx_rate_date := COALESCE(NEW.fx_rate_date, v_fx_rec.effective_date);
      NEW.fx_rate_source := COALESCE(
        NULLIF(btrim(NEW.fx_rate_source), ''),
        COALESCE(v_fx_rec.rate_source, 'FX Registry') || ' (' || COALESCE(v_fx_rec.rate_type, v_fx_rec.approval_status) || ')'
      );
    ELSE
      -- User-confirmed manual / negotiated / non-BCA transaction rate: must be strictly positive.
      -- Never silently replace with a current market rate or require BCA_SELL.
      IF COALESCE(v_rate, 0) <= 0 THEN
        RAISE EXCEPTION 'Purchase invoice % requires a valid positive transaction-date exchange rate for % on %',
          NEW.invoice_number, v_currency, v_eff_date
          USING ERRCODE = 'P0001';
      END IF;

      NEW.exchange_rate := v_rate;
      NEW.fx_rate_date := v_eff_date;
      NEW.fx_rate_source := COALESCE(
        NULLIF(btrim(NEW.fx_rate_source), ''),
        'User-Confirmed Transaction Rate'
      );

      -- Link fx_rate_id only if an exact matching authorized registry entry exists for this date and rate
      SELECT id INTO v_fx_rec
        FROM public.fx_exchange_rates
       WHERE UPPER(from_currency) = v_currency
         AND UPPER(to_currency) = 'IDR'
         AND approval_status IN ('approved', 'confirmed')
         AND approved_by IS NOT NULL
         AND NOT (approval_status = 'approved' AND created_by IS NOT NULL AND approved_by = created_by)
         AND effective_date = v_eff_date
         AND effective_date <= COALESCE(NEW.invoice_date, CURRENT_DATE)
         AND ABS(rate - v_rate) <= 0.0001
       ORDER BY approved_at DESC NULLS LAST, created_at DESC
       LIMIT 1;

      IF v_fx_rec.id IS NOT NULL THEN
        NEW.fx_rate_id := v_fx_rec.id;
      END IF;
    END IF;
  ELSE
    NEW.exchange_rate := 1;
    NEW.fx_rate_date := COALESCE(NEW.fx_rate_date, NEW.invoice_date, CURRENT_DATE);
    NEW.fx_rate_source := COALESCE(NULLIF(btrim(NEW.fx_rate_source), ''), 'Functional Currency (IDR)');
  END IF;

  SELECT id INTO v_ap FROM public.chart_of_accounts WHERE code = '2110' LIMIT 1;
  SELECT id INTO v_ppn FROM public.chart_of_accounts WHERE code = '1150' LIMIT 1;
  IF v_ap IS NULL THEN RETURN NEW; END IF;

  SELECT coalesce(sum(line_total), 0) INTO v_items
    FROM public.purchase_invoice_items
   WHERE purchase_invoice_id = NEW.id;

  IF EXISTS (SELECT 1 FROM public.purchase_invoice_items WHERE purchase_invoice_id = NEW.id)
     AND abs((v_items + v_tax) - v_total) > 0.01 THEN
    RAISE EXCEPTION 'Purchase invoice % totals do not reconcile: item lines + tax (%) != header total (%)',
      NEW.invoice_number, v_items + v_tax, v_total;
  END IF;

  INSERT INTO public.journal_entries (
    entry_number, entry_date, source_module, reference_id, reference_number,
    description, total_debit, total_credit, is_posted, posted_by, created_by,
    transaction_currency, functional_currency, exchange_rate, amounts_are_functional
  ) VALUES (
    'JE-' || to_char(NEW.invoice_date, 'YYMM') || '-' ||
      lpad(((SELECT coalesce(max(cast(substring(entry_number from '(\d+)$') as int)), 0) + 1
             FROM public.journal_entries
            WHERE entry_number LIKE 'JE-' || to_char(NEW.invoice_date, 'YYMM') || '-%'))::text, 4, '0'),
    NEW.invoice_date, 'purchase_invoice', NEW.id, NEW.invoice_number,
    'Purchase Invoice: ' || NEW.invoice_number,
    round(v_total * v_rate, 2), round(v_total * v_rate, 2), true, NEW.created_by, NEW.created_by,
    v_currency, 'IDR', v_rate, true
  ) RETURNING id INTO v_je_id;

  FOR v_item IN
    SELECT * FROM public.purchase_invoice_items WHERE purchase_invoice_id = NEW.id ORDER BY id
  LOOP
    v_account := CASE
      WHEN v_item.item_type = 'inventory' THEN (SELECT id FROM public.chart_of_accounts WHERE code = '1130' LIMIT 1)
      WHEN v_item.item_type = 'fixed_asset' THEN coalesce(v_item.asset_account_id, (SELECT id FROM public.chart_of_accounts WHERE code = '1200' LIMIT 1))
      ELSE coalesce(v_item.expense_account_id, (SELECT id FROM public.chart_of_accounts WHERE code = '5100' LIMIT 1))
    END;
    IF v_account IS NOT NULL THEN
      INSERT INTO public.journal_entry_lines (
        journal_entry_id, line_number, account_id, description, debit, credit,
        supplier_id, batch_id, transaction_currency, transaction_debit, transaction_credit,
        functional_currency, exchange_rate
      ) VALUES (
        v_je_id, v_line, v_account,
        coalesce(left(v_item.description, 100), 'Purchase - ' || NEW.invoice_number),
        round(v_item.line_total * v_rate, 2), 0,
        NEW.supplier_id, v_item.batch_id, v_currency, v_item.line_total, 0,
        'IDR', v_rate
      );
      v_line := v_line + 1;
    END IF;
  END LOOP;

  IF v_tax > 0 AND v_ppn IS NOT NULL THEN
    INSERT INTO public.journal_entry_lines (
      journal_entry_id, line_number, account_id, description, debit, credit,
      supplier_id, transaction_currency, transaction_debit, transaction_credit,
      functional_currency, exchange_rate
    ) VALUES (
      v_je_id, v_line, v_ppn, 'PPN Input - ' || NEW.invoice_number,
      round(v_tax * v_rate, 2), 0,
      NEW.supplier_id, v_currency, v_tax, 0,
      'IDR', v_rate
    );
    v_line := v_line + 1;
  END IF;

  INSERT INTO public.journal_entry_lines (
    journal_entry_id, line_number, account_id, description, debit, credit,
    supplier_id, transaction_currency, transaction_debit, transaction_credit,
    functional_currency, exchange_rate
  ) VALUES (
    v_je_id, v_line, v_ap, 'A/P - ' || NEW.invoice_number,
    0, round(v_total * v_rate, 2),
    NEW.supplier_id, v_currency, 0, v_total,
    'IDR', v_rate
  );

  NEW.journal_entry_id := v_je_id;
  RETURN NEW;
END;
$function$;

-- ============================================================================
-- 3. Deterministic Duty-Adjustment Reconciliation in auto_post_expense_accounting()
--    Handles BM increase > adj, BM increase < adj (residual), BM decrease,
--    multiple active adjustments, and repeated edits without duplicates.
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
  v_ap_account_id uuid;
  v_line_num integer;
  v_net_payment numeric(18,2);
  v_total numeric(18,2);
  v_bank_charges numeric(18,2);
  v_pph_treatment text;
  v_adj_je record;
  v_active_adj_sum numeric(18,2) := 0;
  v_bm_delta numeric(18,2) := 0;
  v_residual numeric(18,2) := 0;
  v_rev_id uuid;
  v_rev_num text;
  v_rev_date date;
  v_rev_period_id uuid;
  v_repl_id uuid;
  v_repl_num text;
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

  IF TG_OP = 'UPDATE' AND OLD.approval_status = 'approved' THEN
    IF ROW(
      OLD.amount, OLD.expense_category, OLD.expense_date, OLD.description,
      OLD.payment_method, OLD.bank_account_id, OLD.pib_bm_amount, OLD.pib_ppn_amount,
      OLD.pib_pph_amount, OLD.ppn_amount, OLD.pph_amount, OLD.pph_code_id,
      COALESCE(OLD.pph_treatment, 'deduct'), OLD.stamp_duty_amount,
      OLD.fixed_asset_account_id, COALESCE(OLD.bank_charges_amount, 0),
      OLD.transaction_currency, OLD.exchange_rate, OLD.supplier_id, OLD.payee_id, OLD.staff_id,
      COALESCE(OLD.bpjs_employee_deduction, 0)
    ) IS NOT DISTINCT FROM ROW(
      NEW.amount, NEW.expense_category, NEW.expense_date, NEW.description,
      NEW.payment_method, NEW.bank_account_id, NEW.pib_bm_amount, NEW.pib_ppn_amount,
      NEW.pib_pph_amount, NEW.ppn_amount, NEW.pph_amount, NEW.pph_code_id,
      COALESCE(NEW.pph_treatment, 'deduct'), NEW.stamp_duty_amount,
      NEW.fixed_asset_account_id, COALESCE(NEW.bank_charges_amount, 0),
      NEW.transaction_currency, NEW.exchange_rate, NEW.supplier_id, NEW.payee_id, NEW.staff_id,
      COALESCE(NEW.bpjs_employee_deduction, 0)
    ) THEN
      RETURN NEW;
    END IF;
  END IF;

  SELECT count(*), (array_agg(id ORDER BY created_at DESC, id DESC))[1]
    INTO v_active_count, v_journal_id
    FROM public.journal_entries
   WHERE source_module IN ('expense', 'expenses')
     AND (reference_id = NEW.id OR reference_number = 'EXP-' || NEW.id::text)
     AND is_posted = true AND NOT COALESCE(is_reversed, false);

  IF v_active_count > 1 THEN
    RAISE EXCEPTION 'Expense % has multiple active journals; edit is blocked', NEW.id;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.approval_status = 'approved' AND v_active_count <> 1 THEN
    RAISE EXCEPTION 'Approved expense % must have exactly one active journal before edit', NEW.id;
  END IF;
  IF v_journal_id IS NOT NULL THEN
    PERFORM 1 FROM public.journal_entries WHERE id = v_journal_id FOR UPDATE;
    DELETE FROM public.journal_entry_lines WHERE journal_entry_id = v_journal_id;
  END IF;

  IF NEW.payment_method = 'cash' THEN
    SELECT id INTO v_payment_account_id FROM public.chart_of_accounts WHERE code = '1101' LIMIT 1;
  ELSIF NEW.payment_method = 'petty_cash' THEN
    SELECT id INTO v_payment_account_id FROM public.chart_of_accounts WHERE code = '1102' LIMIT 1;
  ELSIF NEW.payment_method = 'bank_transfer' THEN
    SELECT id INTO v_payment_account_id FROM public.chart_of_accounts WHERE code = '2110' LIMIT 1;
  ELSIF NEW.payment_method IS NOT NULL AND NEW.bank_account_id IS NOT NULL THEN
    SELECT coa_id INTO v_payment_account_id FROM public.bank_accounts WHERE id = NEW.bank_account_id;
  ELSIF NEW.payment_method IS NULL OR NEW.payment_method = 'outstanding' THEN
    SELECT id INTO v_payment_account_id FROM public.chart_of_accounts WHERE code = '2110' LIMIT 1;
  END IF;
  IF v_payment_account_id IS NULL THEN
    RAISE EXCEPTION 'Cannot post expense %: the selected payment/AP account is not configured', NEW.id;
  END IF;

  IF NEW.expense_category = 'pib_import' THEN
    v_bm_account_id := public.get_expense_account_id('duty_customs');
    v_ppn_account_id := public.get_expense_account_id('ppn_import');
    v_pph_account_id := public.get_expense_account_id('pph_import');
    IF COALESCE(NEW.pib_bm_amount, 0) > 0 AND v_bm_account_id IS NULL THEN RAISE EXCEPTION 'Import Duty account is missing'; END IF;
    IF COALESCE(NEW.pib_ppn_amount, 0) > 0 AND v_ppn_account_id IS NULL THEN RAISE EXCEPTION 'PPN Import account is missing'; END IF;
    IF COALESCE(NEW.pib_pph_amount, 0) > 0 AND v_pph_account_id IS NULL THEN RAISE EXCEPTION 'PPh Import account is missing'; END IF;
    v_total := NEW.amount;
    v_journal_id := public.upsert_expense_journal_header_in_place(
      v_journal_id, NEW.id, NEW.expense_date, COALESCE(NEW.description, 'PIB Import Payment'),
      'pib_import', v_total, NEW.created_by
    );
    v_line_num := 1;
    IF COALESCE(NEW.pib_bm_amount, 0) > 0 THEN
      INSERT INTO public.journal_entry_lines(journal_entry_id, line_number, account_id, debit, credit, description, supplier_id, payee_id)
      VALUES (v_journal_id, v_line_num, v_bm_account_id, NEW.pib_bm_amount, 0, 'PIB - Import Duty (BM) [landed cost]', NULL, NEW.payee_id);
      v_line_num := v_line_num + 1;
    END IF;
    IF COALESCE(NEW.pib_ppn_amount, 0) > 0 THEN
      INSERT INTO public.journal_entry_lines(journal_entry_id, line_number, account_id, debit, credit, description, supplier_id, payee_id)
      VALUES (v_journal_id, v_line_num, v_ppn_account_id, NEW.pib_ppn_amount, 0, 'PIB - PPN Import (Input VAT)', NULL, NEW.payee_id);
      v_line_num := v_line_num + 1;
    END IF;
    IF COALESCE(NEW.pib_pph_amount, 0) > 0 THEN
      INSERT INTO public.journal_entry_lines(journal_entry_id, line_number, account_id, debit, credit, description, supplier_id, payee_id)
      VALUES (v_journal_id, v_line_num, v_pph_account_id, NEW.pib_pph_amount, 0, 'PIB - PPh 22 Dibayar Dimuka', NULL, NEW.payee_id);
      v_line_num := v_line_num + 1;
    END IF;
    INSERT INTO public.journal_entry_lines(journal_entry_id, line_number, account_id, debit, credit, description, supplier_id, payee_id)
    VALUES (v_journal_id, v_line_num, v_payment_account_id, 0, NEW.amount, 'PIB - Payment [' || COALESCE(NEW.description, '') || ']', NULL, NEW.payee_id);

    -- Deterministic reconciliation of all active customs_duty_adjustment journals on BM change
    IF TG_OP = 'UPDATE' AND COALESCE(OLD.pib_bm_amount, 0) IS DISTINCT FROM COALESCE(NEW.pib_bm_amount, 0) THEN
      v_bm_delta := ROUND(COALESCE(NEW.pib_bm_amount, 0) - COALESCE(OLD.pib_bm_amount, 0), 2);
      v_active_adj_sum := 0;

      FOR v_adj_je IN
        SELECT je.*
          FROM public.journal_entries je
         WHERE je.source_module = 'customs_duty_adjustment'
           AND je.reference_id = NEW.id
           AND je.is_posted = true
           AND NOT COALESCE(je.is_reversed, false)
           AND NOT COALESCE(je.is_cancelled, false)
         ORDER BY je.entry_date, je.created_at, je.id
         FOR UPDATE
      LOOP
        v_active_adj_sum := v_active_adj_sum + COALESCE(v_adj_je.total_debit, 0);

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
          'REV-' || COALESCE(v_adj_je.reference_number, v_adj_je.entry_number) || '-' || left(v_adj_je.id::text, 8),
          'Reversal of customs duty adjustment ' || v_adj_je.entry_number || ' upon PIB BM update on ' || COALESCE(NEW.voucher_number, NEW.id::text),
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

      -- If BM increased by LESS than the prior active adjustments, preserve the legitimate residual
      -- with a single documented replacement customs_duty_adjustment journal.
      IF v_active_adj_sum > 0 AND v_bm_delta > 0 THEN
        v_residual := ROUND(v_active_adj_sum - v_bm_delta, 2);
        IF v_residual > 0.01 THEN
          SELECT id INTO v_ap_account_id FROM public.chart_of_accounts WHERE code = '2110' LIMIT 1;
          IF v_ap_account_id IS NOT NULL AND v_bm_account_id IS NOT NULL THEN
            SELECT id, CASE WHEN status = 'open' THEN NEW.expense_date ELSE NULL END
              INTO v_rev_period_id, v_rev_date
              FROM public.accounting_periods
             WHERE NEW.expense_date BETWEEN start_date AND end_date
             ORDER BY start_date DESC LIMIT 1;

            IF v_rev_date IS NULL THEN
              SELECT id, GREATEST(start_date, CURRENT_DATE)
                INTO v_rev_period_id, v_rev_date
                FROM public.accounting_periods
               WHERE status = 'open'
               ORDER BY start_date DESC LIMIT 1;
            END IF;

            v_rev_date := COALESCE(v_rev_date, NEW.expense_date);
            v_repl_num := public.next_journal_entry_number();

            INSERT INTO public.journal_entries (
              entry_number, entry_date, period_id, source_module, reference_id,
              reference_number, description, total_debit, total_credit, is_posted,
              is_reversed, posted_by, posted_at, created_by,
              transaction_currency, functional_currency, exchange_rate, amounts_are_functional
            ) VALUES (
              v_repl_num, v_rev_date, v_rev_period_id,
              'customs_duty_adjustment', NEW.id,
              COALESCE(NEW.voucher_number, NEW.id::text) || '-DUTY-RES-' || to_char(clock_timestamp(), 'YYYYMMDDHH24MISSMS'),
              'Residual customs duty adjustment after partial PIB BM update on ' || COALESCE(NEW.voucher_number, NEW.id::text),
              v_residual, v_residual, true, false,
              COALESCE(auth.uid(), NEW.created_by), now(), COALESCE(auth.uid(), NEW.created_by),
              'IDR', 'IDR', 1, true
            ) RETURNING id INTO v_repl_id;

            INSERT INTO public.journal_entry_lines (
              journal_entry_id, line_number, account_id, description, debit, credit,
              payee_id, transaction_currency, transaction_debit, transaction_credit,
              functional_currency, exchange_rate
            ) VALUES
              (v_repl_id, 1, v_bm_account_id, 'Residual Customs Duty (BM) - ' || COALESCE(NEW.voucher_number, ''), v_residual, 0, NEW.payee_id, 'IDR', v_residual, 0, 'IDR', 1),
              (v_repl_id, 2, v_ap_account_id, 'Residual Customs Duty AP - ' || COALESCE(NEW.voucher_number, ''), 0, v_residual, NEW.payee_id, 'IDR', 0, v_residual, 'IDR', 1);
          END IF;
        END IF;
      END IF;
    END IF;

    RETURN NEW;
  END IF;

  v_expense_account_id := public.get_expense_account_id(NEW.expense_category);
  IF v_expense_account_id IS NULL THEN
    RAISE EXCEPTION 'Cannot post expense %: No COA account configured for category "%"', NEW.id, NEW.expense_category;
  END IF;

  IF NEW.expense_category = 'fixed_asset' AND NEW.fixed_asset_account_id IS NOT NULL THEN
    v_expense_account_id := NEW.fixed_asset_account_id;
  END IF;

  v_pph_account_id := public.get_pph_liability_account_id(NEW.pph_code_id);
  v_ppn_account_id := public.get_ppn_input_account_id();
  v_pph_treatment := COALESCE(NEW.pph_treatment, 'deduct');
  v_bank_charges := COALESCE(NEW.bank_charges_amount, 0);

  IF v_pph_treatment = 'add' THEN
    v_tax_benefit_account_id := public.get_tax_benefit_expense_account_id();
    IF v_tax_benefit_account_id IS NULL THEN
      v_tax_benefit_account_id := v_expense_account_id;
    END IF;
  END IF;

  IF v_pph_treatment = 'add' THEN
    v_net_payment := NEW.amount + COALESCE(NEW.ppn_amount, 0) + COALESCE(NEW.stamp_duty_amount, 0) + v_bank_charges - COALESCE(NEW.bpjs_employee_deduction, 0);
  ELSE
    v_net_payment := NEW.amount + COALESCE(NEW.ppn_amount, 0) - COALESCE(NEW.pph_amount, 0) + COALESCE(NEW.stamp_duty_amount, 0) + v_bank_charges - COALESCE(NEW.bpjs_employee_deduction, 0);
  END IF;

  SELECT name INTO v_category_label FROM public.expense_categories WHERE category_key = NEW.expense_category;
  v_description := COALESCE(NEW.description, v_category_label, 'Expense');
  v_credit_desc := v_description;

  v_total := NEW.amount + COALESCE(NEW.ppn_amount, 0) + COALESCE(NEW.stamp_duty_amount, 0) + v_bank_charges;
  IF v_pph_treatment = 'add' THEN
    v_total := v_total + COALESCE(NEW.pph_amount, 0);
  END IF;

  v_journal_id := public.upsert_expense_journal_header_in_place(
    v_journal_id, NEW.id, NEW.expense_date, v_description,
    NEW.expense_category, v_total, NEW.created_by
  );

  v_line_num := 1;
  INSERT INTO public.journal_entry_lines(journal_entry_id, line_number, account_id, debit, credit, description, supplier_id, payee_id, staff_id)
  VALUES (v_journal_id, v_line_num, v_expense_account_id, NEW.amount, 0, v_description, NEW.supplier_id, NEW.payee_id, NEW.staff_id);

  IF v_pph_treatment = 'add' AND COALESCE(NEW.pph_amount, 0) > 0 THEN
    v_line_num := v_line_num + 1;
    INSERT INTO public.journal_entry_lines(journal_entry_id, line_number, account_id, debit, credit, description, supplier_id, payee_id, staff_id)
    VALUES (v_journal_id, v_line_num, v_tax_benefit_account_id, NEW.pph_amount, 0,
      v_description || ' - Tax Benefit (PPh Paid by Company)', NEW.supplier_id, NEW.payee_id, NEW.staff_id);
  END IF;

  IF COALESCE(NEW.ppn_amount, 0) > 0 THEN
    IF v_ppn_account_id IS NULL THEN RAISE EXCEPTION 'PPN Input account is missing'; END IF;
    v_line_num := v_line_num + 1;
    INSERT INTO public.journal_entry_lines(journal_entry_id, line_number, account_id, debit, credit, description, supplier_id, payee_id, staff_id)
    VALUES (v_journal_id, v_line_num, v_ppn_account_id, NEW.ppn_amount, 0, v_description || ' - PPN Input', NEW.supplier_id, NEW.payee_id, NEW.staff_id);
  END IF;

  IF COALESCE(NEW.stamp_duty_amount, 0) > 0 THEN
    v_stamp_duty_account_id := public.get_expense_account_id('office_supplies');
    IF v_stamp_duty_account_id IS NULL THEN v_stamp_duty_account_id := v_expense_account_id; END IF;
    v_line_num := v_line_num + 1;
    INSERT INTO public.journal_entry_lines(journal_entry_id, line_number, account_id, debit, credit, description, supplier_id, payee_id, staff_id)
    VALUES (v_journal_id, v_line_num, v_stamp_duty_account_id, NEW.stamp_duty_amount, 0, v_description || ' - Bea Meterai', NEW.supplier_id, NEW.payee_id, NEW.staff_id);
  END IF;

  IF v_bank_charges > 0 THEN
    v_bank_charge_acc_id := public.get_expense_account_id('bank_charges');
    IF v_bank_charge_acc_id IS NULL THEN
      SELECT id INTO v_bank_charge_acc_id FROM public.chart_of_accounts WHERE code = '6900' LIMIT 1;
    END IF;
    IF v_bank_charge_acc_id IS NULL THEN v_bank_charge_acc_id := v_expense_account_id; END IF;
    v_line_num := v_line_num + 1;
    INSERT INTO public.journal_entry_lines(journal_entry_id, line_number, account_id, debit, credit, description, supplier_id, payee_id, staff_id)
    VALUES (v_journal_id, v_line_num, v_bank_charge_acc_id, v_bank_charges, 0, v_description || ' - Bank Charges', NEW.supplier_id, NEW.payee_id, NEW.staff_id);
  END IF;

  IF COALESCE(NEW.pph_amount, 0) > 0 THEN
    IF v_pph_account_id IS NULL THEN RAISE EXCEPTION 'PPh Payable account is missing'; END IF;
    v_line_num := v_line_num + 1;
    INSERT INTO public.journal_entry_lines(journal_entry_id, line_number, account_id, debit, credit, description, supplier_id, payee_id, staff_id)
    VALUES (v_journal_id, v_line_num, v_pph_account_id, 0, NEW.pph_amount,
      CASE WHEN v_pph_treatment = 'add' THEN v_description || ' - PPh Payable (Company Covered)'
           ELSE v_description || ' - PPh Withheld' END,
      NEW.supplier_id, NEW.payee_id, NEW.staff_id);
  END IF;

  IF COALESCE(NEW.bpjs_employee_deduction, 0) > 0 THEN
    SELECT id INTO v_bpjs_payable_acc_id FROM public.chart_of_accounts WHERE code = '2134' LIMIT 1;
    IF v_bpjs_payable_acc_id IS NULL THEN
      SELECT id INTO v_bpjs_payable_acc_id FROM public.chart_of_accounts WHERE code = '2135' LIMIT 1;
    END IF;
    IF v_bpjs_payable_acc_id IS NULL THEN
      RAISE EXCEPTION 'BPJS Payable account (2134) is missing';
    END IF;
    v_line_num := v_line_num + 1;
    INSERT INTO public.journal_entry_lines(journal_entry_id, line_number, account_id, debit, credit, description, supplier_id, payee_id, staff_id)
    VALUES (v_journal_id, v_line_num, v_bpjs_payable_acc_id, 0, NEW.bpjs_employee_deduction,
      v_description || ' - BPJS Ketenagakerjaan Withheld', NEW.supplier_id, NEW.payee_id, NEW.staff_id);
  END IF;

  IF v_net_payment > 0 THEN
    v_line_num := v_line_num + 1;
    INSERT INTO public.journal_entry_lines(journal_entry_id, line_number, account_id, debit, credit, description, supplier_id, payee_id, staff_id)
    VALUES (v_journal_id, v_line_num, v_payment_account_id, 0, v_net_payment, v_credit_desc, NEW.supplier_id, NEW.payee_id, NEW.staff_id);
  END IF;

  RETURN NEW;
END;
$function$;
