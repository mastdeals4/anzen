-- Fix month-end FX revaluation source balances.
--
-- Changes:
--   1) Reconstruct foreign-currency bank quantity from opening_balance plus
--      posted native-currency GL movements after opening_balance_date.
--   2) Require a completed bank statement ending on the revaluation date and
--      require its closing balance to match the posted ledger quantity.
--   3) Exclude reversed/cancelled journal entries and remove the stale
--      current_balance fallback for historical revaluations.
--   4) Carry invoice-specific AP FX correction journals posted after the prior
--      revaluation into the invoice carrying amount before calculating FX.
--
-- This migration changes function logic only. It does not create a month-end
-- revaluation row, post a journal entry, or modify accounting balances.

BEGIN;

CREATE OR REPLACE FUNCTION public.run_fx_month_end_revaluation(
  p_period_date date,
  p_closing_rate numeric,
  p_rate_source text DEFAULT 'Bank Indonesia JISDOR'::text,
  p_created_by uuid DEFAULT NULL::uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_period_name TEXT;
  v_period_id UUID;
  v_existing_reval RECORD;
  v_reval_id UUID;
  v_reval_num TEXT;
  v_je_id UUID;
  v_je_entry_num TEXT;
  v_actor UUID;
  v_fx_gain_coa UUID;
  v_fx_loss_coa UUID;
  v_ap_coa UUID;
  v_total_unrealized_gain NUMERIC := 0;
  v_total_unrealized_loss NUMERIC := 0;
  v_total_je_debit NUMERIC := 0;
  v_total_je_credit NUMERIC := 0;
  v_line_no INTEGER := 1;
  v_ba RECORD;
  v_pi RECORD;
  v_bank_qty_usd NUMERIC;
  v_bank_carrying_idr NUMERIC;
  v_bank_revalued_idr NUMERIC;
  v_bank_diff NUMERIC;
  v_bank_statement_qty NUMERIC;
  v_pi_carrying_rate NUMERIC;
  v_pi_carrying_idr NUMERIC;
  v_pi_revalued_idr NUMERIC;
  v_pi_diff NUMERIC;
  v_pi_last_reval_date DATE;
  v_pi_post_reval_adjustment NUMERIC := 0;
  v_inserted_lines INTEGER := 0;
BEGIN
  IF auth.role() = 'authenticated' AND auth.uid() IS NOT NULL THEN
    PERFORM public._sec_check_finance_role();
  END IF;

  v_actor := COALESCE(auth.uid(), p_created_by);
  v_period_name := to_char(p_period_date, 'YYYY-MM');

  IF p_closing_rate IS NULL OR p_closing_rate <= 0 THEN
    RAISE EXCEPTION 'A positive closing exchange rate is required for FX revaluation';
  END IF;

  -- October 2026 is authoritative and must not be regenerated.
  IF v_period_name = '2026-10' OR p_period_date <= '2026-10-31' THEN
    SELECT * INTO v_existing_reval
    FROM public.fx_revaluations
    WHERE period_name = '2026-10'
    LIMIT 1;

    IF v_existing_reval.id IS NOT NULL THEN
      RETURN jsonb_build_object(
        'success', true,
        'message', 'October 2026 revaluation is authoritative and preserved (JE2611-0314). No duplicates created.',
        'revaluation_id', v_existing_reval.id,
        'revaluation_number', v_existing_reval.revaluation_number,
        'journal_entry_id', v_existing_reval.journal_entry_id,
        'closing_rate', v_existing_reval.closing_rate,
        'is_existing', true
      );
    END IF;
  END IF;

  -- General period idempotency guard.
  SELECT * INTO v_existing_reval
  FROM public.fx_revaluations
  WHERE period_name = v_period_name
    AND status = 'posted'
  LIMIT 1;

  IF v_existing_reval.id IS NOT NULL THEN
    RETURN jsonb_build_object(
      'success', true,
      'message', 'Revaluation for period ' || v_period_name || ' already exists (' || v_existing_reval.revaluation_number || ').',
      'revaluation_id', v_existing_reval.id,
      'revaluation_number', v_existing_reval.revaluation_number,
      'journal_entry_id', v_existing_reval.journal_entry_id,
      'closing_rate', v_existing_reval.closing_rate,
      'is_existing', true
    );
  END IF;

  -- Resolve accounting period and control accounts.
  SELECT id INTO v_period_id
  FROM public.accounting_periods
  WHERE p_period_date BETWEEN start_date::date AND end_date::date
  LIMIT 1;

  SELECT id INTO v_fx_gain_coa
  FROM public.chart_of_accounts
  WHERE code = '4930' AND is_active = true
  LIMIT 1;

  SELECT id INTO v_fx_loss_coa
  FROM public.chart_of_accounts
  WHERE code = '7300' AND is_active = true
  LIMIT 1;

  SELECT id INTO v_ap_coa
  FROM public.chart_of_accounts
  WHERE code = '2110' AND is_active = true
  LIMIT 1;

  IF v_fx_gain_coa IS NULL OR v_fx_loss_coa IS NULL OR v_ap_coa IS NULL THEN
    RAISE EXCEPTION 'Required GL accounts (4930 FX Gain, 7300 FX Loss, 2110 AP) could not be resolved';
  END IF;

  v_reval_num := 'REV-' || to_char(p_period_date, 'YYMM') || '-0001';

  INSERT INTO public.fx_revaluations (
    revaluation_number,
    revaluation_date,
    period_name,
    currency,
    closing_rate,
    rate_source,
    status,
    created_by
  ) VALUES (
    v_reval_num,
    p_period_date,
    v_period_name,
    'USD',
    p_closing_rate,
    p_rate_source,
    'draft',
    v_actor
  ) RETURNING id INTO v_reval_id;

  -- Reconstruct each active USD bank balance at the period end.
  FOR v_ba IN (
    SELECT
      ba.id,
      ba.account_name,
      ba.currency,
      ba.opening_balance,
      ba.opening_balance_date,
      ba.coa_id
    FROM public.bank_accounts ba
    WHERE upper(ba.currency) = 'USD'
      AND ba.is_active = true
  ) LOOP
    IF v_ba.coa_id IS NOT NULL THEN
      -- A bank FX close must use a completed statement for the exact closing date.
      SELECT bsu.closing_balance
      INTO v_bank_statement_qty
      FROM public.bank_statement_uploads bsu
      WHERE bsu.bank_account_id = v_ba.id
        AND upper(bsu.currency) = upper(v_ba.currency)
        AND bsu.status = 'completed'
        AND bsu.statement_end_date = p_period_date
      ORDER BY bsu.upload_date DESC
      LIMIT 1;

      IF NOT FOUND OR v_bank_statement_qty IS NULL THEN
        RAISE EXCEPTION
          'FX revaluation blocked for bank account %: upload a completed % statement ending % first',
          v_ba.account_name,
          v_ba.currency,
          p_period_date;
      END IF;

      -- Foreign-currency quantity = opening balance + native-currency movements
      -- after the opening date. IDR revaluation lines never change USD quantity.
      SELECT
        COALESCE(v_ba.opening_balance, 0)
        + COALESCE(
            SUM(COALESCE(jel.transaction_debit, 0) - COALESCE(jel.transaction_credit, 0)),
            0
          )
      INTO v_bank_qty_usd
      FROM public.journal_entry_lines jel
      JOIN public.journal_entries je ON je.id = jel.journal_entry_id
      WHERE jel.account_id = v_ba.coa_id
        AND je.is_posted = true
        AND NOT COALESCE(je.is_reversed, false)
        AND NOT COALESCE(je.is_cancelled, false)
        AND je.entry_date > v_ba.opening_balance_date
        AND je.entry_date <= p_period_date
        AND upper(
          COALESCE(
            NULLIF(jel.transaction_currency, ''),
            NULLIF(je.transaction_currency, ''),
            ''
          )
        ) = upper(v_ba.currency);

      -- Do not post FX on an unreconciled bank balance.
      IF abs(COALESCE(v_bank_qty_usd, 0) - v_bank_statement_qty) > 0.01 THEN
        RAISE EXCEPTION
          'FX revaluation blocked for bank account %: statement closing balance % % does not match posted ledger quantity % % as of %',
          v_ba.account_name,
          v_bank_statement_qty,
          v_ba.currency,
          v_bank_qty_usd,
          v_ba.currency,
          p_period_date;
      END IF;

      -- Functional-currency carrying balance from the posted GL as of period end.
      SELECT COALESCE(SUM(jel.debit - jel.credit), 0)
      INTO v_bank_carrying_idr
      FROM public.journal_entry_lines jel
      JOIN public.journal_entries je ON je.id = jel.journal_entry_id
      WHERE jel.account_id = v_ba.coa_id
        AND je.is_posted = true
        AND NOT COALESCE(je.is_reversed, false)
        AND NOT COALESCE(je.is_cancelled, false)
        AND je.entry_date <= p_period_date;

      IF v_bank_qty_usd > 0 THEN
        v_bank_revalued_idr := round(v_bank_qty_usd * p_closing_rate, 2);
        v_bank_diff := v_bank_revalued_idr - v_bank_carrying_idr;

        IF abs(v_bank_diff) >= 0.01 THEN
          INSERT INTO public.fx_revaluation_lines (
            revaluation_id,
            line_type,
            bank_account_id,
            foreign_amount,
            carrying_rate,
            carrying_amount_idr,
            revalued_rate,
            revalued_amount_idr,
            fx_difference,
            gain_loss_type
          ) VALUES (
            v_reval_id,
            'bank_asset',
            v_ba.id,
            v_bank_qty_usd,
            round(v_bank_carrying_idr / v_bank_qty_usd, 4),
            v_bank_carrying_idr,
            p_closing_rate,
            v_bank_revalued_idr,
            abs(v_bank_diff),
            CASE WHEN v_bank_diff > 0 THEN 'unrealized_gain' ELSE 'unrealized_loss' END
          );
          v_inserted_lines := v_inserted_lines + 1;

          IF v_bank_diff > 0 THEN
            v_total_unrealized_gain := v_total_unrealized_gain + v_bank_diff;
          ELSE
            v_total_unrealized_loss := v_total_unrealized_loss + abs(v_bank_diff);
          END IF;
        END IF;
      END IF;
    END IF;
  END LOOP;

  -- Reconstruct open USD payables as of period end.
  FOR v_pi IN (
    SELECT
      pi.id,
      pi.invoice_number,
      pi.supplier_id,
      pi.exchange_rate,
      pi.invoice_date,
      (pi.total_amount - COALESCE((
        SELECT SUM(va.allocated_amount)
        FROM public.voucher_allocations va
        JOIN public.payment_vouchers pv ON pv.id = va.payment_voucher_id
        WHERE va.purchase_invoice_id = pi.id
          AND pv.is_posted = true
          AND pv.voucher_date <= p_period_date
      ), 0)) AS remaining_usd
    FROM public.purchase_invoices pi
    WHERE upper(pi.currency) = 'USD'
      AND pi.status != 'paid'
      AND pi.invoice_date <= p_period_date
    ORDER BY pi.invoice_date
  ) LOOP
    IF v_pi.remaining_usd > 0 THEN
      -- Latest posted revaluation establishes the carrying rate baseline.
      SELECT frl.revalued_rate, fr.revaluation_date
      INTO v_pi_carrying_rate, v_pi_last_reval_date
      FROM public.fx_revaluation_lines frl
      JOIN public.fx_revaluations fr ON fr.id = frl.revaluation_id
      WHERE frl.purchase_invoice_id = v_pi.id
        AND fr.status = 'posted'
        AND fr.revaluation_date < p_period_date
      ORDER BY fr.revaluation_date DESC, fr.created_at DESC
      LIMIT 1;

      IF NOT FOUND THEN
        v_pi_carrying_rate := COALESCE(v_pi.exchange_rate, p_closing_rate);
        v_pi_last_reval_date := v_pi.invoice_date - 1;
      END IF;

      -- Invoice-linked AP FX corrections change the IDR carrying amount but do
      -- not change the USD balance. Add those posted corrections after the
      -- prior revaluation baseline (e.g. HM000004's 17,950 -> 18,100 true-up).
      SELECT COALESCE(SUM(COALESCE(jel.credit, 0) - COALESCE(jel.debit, 0)), 0)
      INTO v_pi_post_reval_adjustment
      FROM public.journal_entry_lines jel
      JOIN public.journal_entries je ON je.id = jel.journal_entry_id
      WHERE jel.account_id = v_ap_coa
        AND jel.supplier_id = v_pi.supplier_id
        AND je.reference_id = v_pi.id
        AND je.source_module = 'purchase_invoice_fx_correction'
        AND je.is_posted = true
        AND NOT COALESCE(je.is_reversed, false)
        AND NOT COALESCE(je.is_cancelled, false)
        AND je.entry_date > v_pi_last_reval_date
        AND je.entry_date <= p_period_date;

      v_pi_carrying_idr := round(v_pi.remaining_usd * v_pi_carrying_rate, 2)
                            + COALESCE(v_pi_post_reval_adjustment, 0);
      v_pi_revalued_idr := round(v_pi.remaining_usd * p_closing_rate, 2);
      v_pi_diff := v_pi_revalued_idr - v_pi_carrying_idr;

      IF abs(v_pi_diff) >= 0.01 THEN
        INSERT INTO public.fx_revaluation_lines (
          revaluation_id,
          line_type,
          purchase_invoice_id,
          supplier_id,
          foreign_amount,
          carrying_rate,
          carrying_amount_idr,
          revalued_rate,
          revalued_amount_idr,
          fx_difference,
          gain_loss_type
        ) VALUES (
          v_reval_id,
          'ap_payable',
          v_pi.id,
          v_pi.supplier_id,
          v_pi.remaining_usd,
          v_pi_carrying_idr / v_pi.remaining_usd,
          v_pi_carrying_idr,
          p_closing_rate,
          v_pi_revalued_idr,
          abs(v_pi_diff),
          CASE WHEN v_pi_diff > 0 THEN 'unrealized_loss' ELSE 'unrealized_gain' END
        );
        v_inserted_lines := v_inserted_lines + 1;

        IF v_pi_diff > 0 THEN
          v_total_unrealized_loss := v_total_unrealized_loss + v_pi_diff;
        ELSE
          v_total_unrealized_gain := v_total_unrealized_gain + abs(v_pi_diff);
        END IF;
      END IF;
    END IF;
  END LOOP;

  -- Create the accounting journal if adjustments exist.
  IF v_total_unrealized_gain > 0 OR v_total_unrealized_loss > 0 THEN
    v_je_entry_num := public.next_journal_entry_number();
    v_total_je_debit := v_total_unrealized_loss + v_total_unrealized_gain;
    v_total_je_credit := v_total_je_debit;

    INSERT INTO public.journal_entries (
      entry_number,
      entry_date,
      source_module,
      reference_id,
      reference_number,
      description,
      total_debit,
      total_credit,
      is_posted,
      posted_by,
      created_by,
      transaction_currency,
      functional_currency,
      exchange_rate,
      period_id
    ) VALUES (
      v_je_entry_num,
      p_period_date,
      'fx_revaluation',
      v_reval_id,
      v_reval_num,
      'Month-End Foreign Currency Revaluation for ' || v_period_name || ' at ' || p_rate_source || ' Rp' || round(p_closing_rate, 0)::text || '/USD',
      v_total_je_debit,
      v_total_je_credit,
      true,
      v_actor,
      v_actor,
      'USD',
      'IDR',
      p_closing_rate,
      v_period_id
    ) RETURNING id INTO v_je_id;

    -- Loss portion: Dr FX Loss.
    IF v_total_unrealized_loss > 0 THEN
      INSERT INTO public.journal_entry_lines (
        journal_entry_id,
        line_number,
        account_id,
        description,
        debit,
        credit,
        transaction_currency,
        transaction_debit,
        transaction_credit,
        exchange_rate
      ) VALUES (
        v_je_id,
        v_line_no,
        v_fx_loss_coa,
        'Unrealized FX Loss (' || v_period_name || ' Revaluation at Rp' || round(p_closing_rate, 0)::text || '/USD)',
        v_total_unrealized_loss,
        0,
        'IDR',
        v_total_unrealized_loss,
        0,
        1
      );
      v_line_no := v_line_no + 1;
    END IF;

    -- Gain portion: Cr FX Gain.
    IF v_total_unrealized_gain > 0 THEN
      INSERT INTO public.journal_entry_lines (
        journal_entry_id,
        line_number,
        account_id,
        description,
        debit,
        credit,
        transaction_currency,
        transaction_debit,
        transaction_credit,
        exchange_rate
      ) VALUES (
        v_je_id,
        v_line_no,
        v_fx_gain_coa,
        'Unrealized FX Gain (' || v_period_name || ' Revaluation at Rp' || round(p_closing_rate, 0)::text || '/USD)',
        0,
        v_total_unrealized_gain,
        'IDR',
        0,
        v_total_unrealized_gain,
        1
      );
      v_line_no := v_line_no + 1;
    END IF;

    -- Balance against USD bank assets.
    FOR v_ba IN (
      SELECT frl.line_type, frl.fx_difference, frl.gain_loss_type, ba.coa_id
      FROM public.fx_revaluation_lines frl
      JOIN public.bank_accounts ba ON ba.id = frl.bank_account_id
      WHERE frl.revaluation_id = v_reval_id
        AND frl.line_type = 'bank_asset'
    ) LOOP
      INSERT INTO public.journal_entry_lines (
        journal_entry_id,
        line_number,
        account_id,
        description,
        debit,
        credit,
        transaction_currency,
        transaction_debit,
        transaction_credit,
        exchange_rate
      ) VALUES (
        v_je_id,
        v_line_no,
        v_ba.coa_id,
        'USD Bank Asset Revaluation - ' || v_period_name,
        CASE WHEN v_ba.gain_loss_type = 'unrealized_gain' THEN v_ba.fx_difference ELSE 0 END,
        CASE WHEN v_ba.gain_loss_type = 'unrealized_loss' THEN v_ba.fx_difference ELSE 0 END,
        'IDR',
        CASE WHEN v_ba.gain_loss_type = 'unrealized_gain' THEN v_ba.fx_difference ELSE 0 END,
        CASE WHEN v_ba.gain_loss_type = 'unrealized_loss' THEN v_ba.fx_difference ELSE 0 END,
        1
      );
      v_line_no := v_line_no + 1;
    END LOOP;

    -- Balance against AP by supplier, preserving the supplier subledger.
    FOR v_pi IN (
      SELECT
        frl.supplier_id,
        SUM(
          CASE
            WHEN frl.gain_loss_type = 'unrealized_loss' THEN frl.fx_difference
            ELSE -frl.fx_difference
          END
        ) AS net_ap_diff
      FROM public.fx_revaluation_lines frl
      WHERE frl.revaluation_id = v_reval_id
        AND frl.line_type = 'ap_payable'
      GROUP BY frl.supplier_id
    ) LOOP
      IF v_pi.net_ap_diff <> 0 THEN
        INSERT INTO public.journal_entry_lines (
          journal_entry_id,
          line_number,
          account_id,
          description,
          debit,
          credit,
          supplier_id,
          transaction_currency,
          transaction_debit,
          transaction_credit,
          exchange_rate
        ) VALUES (
          v_je_id,
          v_line_no,
          v_ap_coa,
          'Accounts Payable USD Revaluation - ' || v_period_name,
          CASE WHEN v_pi.net_ap_diff < 0 THEN abs(v_pi.net_ap_diff) ELSE 0 END,
          CASE WHEN v_pi.net_ap_diff > 0 THEN v_pi.net_ap_diff ELSE 0 END,
          v_pi.supplier_id,
          'IDR',
          CASE WHEN v_pi.net_ap_diff < 0 THEN abs(v_pi.net_ap_diff) ELSE 0 END,
          CASE WHEN v_pi.net_ap_diff > 0 THEN v_pi.net_ap_diff ELSE 0 END,
          1
        );
        v_line_no := v_line_no + 1;
      END IF;
    END LOOP;

    UPDATE public.fx_revaluations
    SET journal_entry_id = v_je_id,
        status = 'posted',
        total_gain_loss = (v_total_unrealized_gain - v_total_unrealized_loss),
        updated_at = now()
    WHERE id = v_reval_id;
  ELSE
    UPDATE public.fx_revaluations
    SET status = 'posted',
        total_gain_loss = 0,
        updated_at = now()
    WHERE id = v_reval_id;
  END IF;

  RETURN jsonb_build_object(
    'success', true,
    'revaluation_id', v_reval_id,
    'revaluation_number', v_reval_num,
    'journal_entry_id', v_je_id,
    'period_name', v_period_name,
    'closing_rate', p_closing_rate,
    'unrealized_gain', v_total_unrealized_gain,
    'unrealized_loss', v_total_unrealized_loss,
    'net_gain_loss', (v_total_unrealized_gain - v_total_unrealized_loss),
    'lines_count', v_inserted_lines
  );
END;
$function$;

COMMENT ON FUNCTION public.run_fx_month_end_revaluation(date,numeric,text,uuid) IS
  'Month-end USD FX revaluation with opening-balance-aware native-currency bank exposure, statement-to-ledger validation, and invoice-linked post-revaluation AP FX true-up carry-forward.';

INSERT INTO supabase_migrations.schema_migrations (version, name)
VALUES ('20261201160000', 'fix_fx_month_end_revaluation_opening_balances')
ON CONFLICT (version) DO NOTHING;

COMMIT;
