CREATE OR REPLACE FUNCTION public.apply_payment_allocation_rounding_adjustment(p_invoice_id uuid, p_payment_voucher_id uuid DEFAULT NULL::uuid, p_adjustment_type text DEFAULT 'rounding'::text, p_reason text DEFAULT 'invoice_rounding_tolerance'::text, p_amount numeric DEFAULT NULL::numeric)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_invoice record;
  v_allocated numeric(18,2);
  v_residual numeric(18,2);
  v_tolerance numeric(18,2);
  v_existing record;
  v_entry_id uuid;
  v_entry_number text;
  v_ap_account_id uuid;
  v_adjustment_account_id uuid;
  v_user_id uuid;
  v_target_pv_id uuid;
  v_has_posted_allocations boolean := false;
  v_adj_amount numeric(18,2);
  v_adj_type text;
  v_adj_reason text;
  v_adjustment_date date;
BEGIN
  SELECT *
  INTO v_invoice
  FROM public.purchase_invoices
  WHERE id = p_invoice_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN;
  END IF;

  -- Verify tolerance from settings
  SELECT COALESCE(rounding_tolerance_amount, 100)
  INTO v_tolerance
  FROM public.app_settings
  LIMIT 1;
  v_tolerance := COALESCE(v_tolerance, 100);

  -- Fetch existing adjustment for this purchase invoice
  SELECT *
  INTO v_existing
  FROM public.invoice_rounding_adjustments
  WHERE purchase_invoice_id = p_invoice_id
  LIMIT 1;

  -- Only POSTED payment voucher allocations count
  SELECT COALESCE(SUM(va.allocated_amount), 0)
  INTO v_allocated
  FROM public.voucher_allocations va
  JOIN public.payment_vouchers pv ON pv.id = va.payment_voucher_id
  WHERE va.purchase_invoice_id = p_invoice_id
    AND va.voucher_type = 'payment'
    AND pv.is_posted = true;

  SELECT EXISTS (
    SELECT 1
    FROM public.voucher_allocations va
    JOIN public.payment_vouchers pv ON pv.id = va.payment_voucher_id
    WHERE va.purchase_invoice_id = p_invoice_id
      AND va.voucher_type = 'payment'
      AND pv.is_posted = true
  ) INTO v_has_posted_allocations;

  -- Target PV selection
  IF p_payment_voucher_id IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.payment_vouchers WHERE id = p_payment_voucher_id AND is_posted = true
  ) THEN
    v_target_pv_id := p_payment_voucher_id;
  ELSIF v_has_posted_allocations THEN
    SELECT pv.id INTO v_target_pv_id
    FROM public.voucher_allocations va
    JOIN public.payment_vouchers pv ON pv.id = va.payment_voucher_id
    WHERE va.purchase_invoice_id = p_invoice_id
      AND va.voucher_type = 'payment'
      AND pv.is_posted = true
    ORDER BY pv.created_at DESC
    LIMIT 1;
  ELSE
    v_target_pv_id := NULL;
  END IF;

  -- Settlement adjustments belong to the payment voucher date, not the original invoice date.
  SELECT pv.voucher_date INTO v_adjustment_date
  FROM public.payment_vouchers pv
  WHERE pv.id = v_target_pv_id;
  v_adjustment_date := COALESCE(v_adjustment_date, CURRENT_DATE);

  v_residual := ROUND(COALESCE(v_invoice.total_amount, 0) - COALESCE(v_allocated, 0), 2);

  -- Determine adjustment amount and type
  IF p_amount IS NOT NULL AND p_amount <> 0 THEN
    v_adj_amount := ROUND(p_amount, 2);
    v_adj_type := COALESCE(p_adjustment_type, 'rounding');
    v_adj_reason := COALESCE(NULLIF(p_reason, ''), 'settlement_adjustment');
  ELSE
    IF ABS(v_residual) > 0 AND ABS(v_residual) <= v_tolerance THEN
      v_adj_amount := v_residual;
      v_adj_type := COALESCE(p_adjustment_type, 'rounding');
      v_adj_reason := COALESCE(NULLIF(p_reason, ''), 'invoice_rounding_tolerance');
    ELSE
      v_adj_amount := 0;
      v_adj_type := 'rounding';
      v_adj_reason := 'none';
    END IF;
  END IF;

  -- Tolerance validation for rounding
  IF v_adj_type = 'rounding' AND ABS(v_adj_amount) > v_tolerance THEN
    RAISE EXCEPTION 'Rounding adjustment % exceeds configured tolerance %', v_adj_amount, v_tolerance;
  END IF;

  -- Reason validation for discount or write-off
  IF v_adj_type IN ('discount', 'write_off') AND (v_adj_reason IS NULL OR TRIM(v_adj_reason) = '' OR v_adj_reason = 'invoice_rounding_tolerance') THEN
    RAISE EXCEPTION 'A valid reason is required for discount or write-off settlement adjustments';
  END IF;

  -- Settle with posted payment activity
  IF ABS(v_adj_amount) > 0 AND v_has_posted_allocations THEN
    -- If already correctly adjusted with identical amount and type, just ensure state sync and return
    IF v_existing.id IS NOT NULL
       AND v_existing.adjustment_amount = v_adj_amount
       AND v_existing.adjustment_type = v_adj_type THEN
      PERFORM public.recalculate_purchase_invoice_payment_state(p_invoice_id);
      RETURN;
    END IF;

    -- Clean up previous adjustment journal and record before replacing
    IF v_existing.journal_entry_id IS NOT NULL THEN
      DELETE FROM public.journal_entry_lines WHERE journal_entry_id = v_existing.journal_entry_id;
      DELETE FROM public.journal_entries WHERE id = v_existing.journal_entry_id;
    END IF;
    IF v_existing.id IS NOT NULL THEN
      DELETE FROM public.invoice_rounding_adjustments WHERE id = v_existing.id;
    END IF;

    -- AP Account 2110
    SELECT id INTO v_ap_account_id
    FROM public.chart_of_accounts
    WHERE code = '2110'
    LIMIT 1;

    -- Adjustment account selection
    IF v_adj_type = 'rounding' THEN
      IF v_adj_amount > 0 THEN
        SELECT COALESCE(
          (SELECT rounding_gain_account_id FROM public.app_settings LIMIT 1),
          (SELECT id FROM public.chart_of_accounts WHERE code = '4900' LIMIT 1)
        ) INTO v_adjustment_account_id;
      ELSE
        SELECT COALESCE(
          (SELECT rounding_writeoff_account_id FROM public.app_settings LIMIT 1),
          (SELECT id FROM public.chart_of_accounts WHERE code = '6900' LIMIT 1)
        ) INTO v_adjustment_account_id;
      END IF;
    ELSIF v_adj_type IN ('discount', 'write_off') THEN
      IF v_adj_amount > 0 THEN
        -- Supplier discount reduces AP, credited to Other Income / Purchase Discount (4900 / 4910)
        SELECT COALESCE(
          (SELECT id FROM public.chart_of_accounts WHERE code = '4900' LIMIT 1),
          (SELECT id FROM public.chart_of_accounts WHERE code = '4910' LIMIT 1)
        ) INTO v_adjustment_account_id;
      ELSE
        SELECT id INTO v_adjustment_account_id
        FROM public.chart_of_accounts
        WHERE code = '6900'
        LIMIT 1;
      END IF;
    END IF;

    IF v_ap_account_id IS NULL OR v_adjustment_account_id IS NULL THEN
      RAISE EXCEPTION 'Missing COA setup for purchase invoice settlement adjustment';
    END IF;

    v_user_id := COALESCE(auth.uid(), v_invoice.created_by);
    v_entry_number := public.next_journal_entry_number();

    INSERT INTO public.journal_entries (
      entry_number, entry_date, source_module, reference_id, reference_number,
      description, total_debit, total_credit, is_posted, posted_by, created_by
    ) VALUES (
      v_entry_number,
      COALESCE(v_adjustment_date, CURRENT_DATE),
      'purchase_invoice_rounding',
      v_invoice.id,
      v_invoice.invoice_number,
      'Payment settlement ' || v_adj_type || ' adjustment: ' || v_invoice.invoice_number,
      ABS(v_adj_amount),
      ABS(v_adj_amount),
      true,
      v_user_id,
      v_user_id
    )
    RETURNING id INTO v_entry_id;

    IF v_adj_amount > 0 THEN
      -- Debit AP (clearing payable), Credit Rounding Gain / Purchase Discount (4900)
      INSERT INTO public.journal_entry_lines (journal_entry_id, line_number, account_id, description, debit, credit, supplier_id)
      VALUES
        (v_entry_id, 1, v_ap_account_id, 'A/P settlement clearance - ' || v_invoice.invoice_number, ABS(v_adj_amount), 0, v_invoice.supplier_id),
        (v_entry_id, 2, v_adjustment_account_id, INITCAP(v_adj_type) || ' - ' || v_invoice.invoice_number, 0, ABS(v_adj_amount), v_invoice.supplier_id);
    ELSE
      -- Debit Expense / Write-off (6900), Credit AP
      INSERT INTO public.journal_entry_lines (journal_entry_id, line_number, account_id, description, debit, credit, supplier_id)
      VALUES
        (v_entry_id, 1, v_adjustment_account_id, INITCAP(v_adj_type) || ' - ' || v_invoice.invoice_number, ABS(v_adj_amount), 0, v_invoice.supplier_id),
        (v_entry_id, 2, v_ap_account_id, 'A/P settlement clearance - ' || v_invoice.invoice_number, 0, ABS(v_adj_amount), v_invoice.supplier_id);
    END IF;

    INSERT INTO public.invoice_rounding_adjustments (
      payment_voucher_id, purchase_invoice_id, adjustment_amount, adjustment_type, reason, journal_entry_id, created_by
    ) VALUES (
      v_target_pv_id, p_invoice_id, v_adj_amount, v_adj_type, v_adj_reason, v_entry_id, v_user_id
    );
  ELSE
    -- Residual is zero or exceeds tolerance or unposted: clear existing
    IF v_existing.journal_entry_id IS NOT NULL THEN
      DELETE FROM public.journal_entry_lines WHERE journal_entry_id = v_existing.journal_entry_id;
      DELETE FROM public.journal_entries WHERE id = v_existing.journal_entry_id;
    END IF;
    IF v_existing.id IS NOT NULL THEN
      DELETE FROM public.invoice_rounding_adjustments WHERE id = v_existing.id;
    END IF;
  END IF;

  PERFORM public.recalculate_purchase_invoice_payment_state(p_invoice_id);
END;
$function$;

DO $$
DECLARE
  v_old_date date;
  v_new_date date;
  v_entry_number text;
BEGIN
  SELECT je.entry_date, pv.voucher_date, je.entry_number
    INTO v_old_date, v_new_date, v_entry_number
  FROM public.journal_entries je
  JOIN public.invoice_rounding_adjustments ira ON ira.journal_entry_id = je.id
  JOIN public.payment_vouchers pv ON pv.id = ira.payment_voucher_id
  WHERE je.id = '3a957746-d25c-4236-aa07-211aaf27517e'
    AND je.reference_id = 'e053da05-cbbe-419c-ab10-7e0d96c46ddd'
    AND je.source_module = 'purchase_invoice_rounding'
    AND je.is_posted = TRUE;

  IF v_entry_number IS NOT NULL AND v_old_date IS DISTINCT FROM v_new_date THEN
    UPDATE public.journal_entries
    SET entry_date = v_new_date
    WHERE id = '3a957746-d25c-4236-aa07-211aaf27517e';

    INSERT INTO public.audit_logs
      (user_id, table_name, action_type, record_id, old_values, new_values, changed_fields)
    VALUES
      ('1075a773-bb55-4296-bc71-af2eab9a0780', 'journal_entries', 'update',
       '3a957746-d25c-4236-aa07-211aaf27517e',
       jsonb_build_object('entry_number', v_entry_number, 'entry_date', v_old_date),
       jsonb_build_object('entry_number', v_entry_number, 'entry_date', v_new_date),
       ARRAY['entry_date']);
  END IF;
END $$;;
