
REVOKE ALL PRIVILEGES ON TABLE public.gmail_connections, public.app_settings FROM anon;

DO $security_hardening$
DECLARE
  item record;
  v_oid oid;
  v_src text;
  v_new_src text;
  v_def text;
  v_guard text;
  v_pos integer;
BEGIN
  FOR item IN
    SELECT * FROM (VALUES
      ('public.apply_payment_allocation_rounding_adjustment(uuid,uuid,text,text,numeric)', 'PERFORM public._sec_check_finance_role();'),
      ('public.apply_receipt_allocation_rounding_adjustment(uuid,uuid,text,text,numeric)', 'PERFORM public._sec_check_finance_role();'),
      ('public.apply_so_allocation_rounding_adjustment(uuid,uuid,text,text,numeric)', 'PERFORM public._sec_check_finance_role();'),
      ('public.cancel_petty_cash_posting(uuid,uuid,text)', 'PERFORM public._sec_check_finance_role();'),
      ('public.close_tax_period(uuid)', 'PERFORM public._sec_check_admin_accounts_role();'),
      ('public.reassign_tax_document_period(text,uuid,uuid)', 'PERFORM public._sec_check_admin_accounts_role();'),
      ('public.record_tax_payment(uuid,text,date,numeric,uuid,text,text,text,text)', 'PERFORM public._sec_check_finance_role();'),
      ('public.record_tax_payment(uuid,text,date,numeric,uuid,text,text,text,text,text)', 'PERFORM public._sec_check_finance_role();'),
      ('public.delete_payment_voucher_with_allocations(uuid)', 'PERFORM public._sec_check_finance_role();'),
      ('public.delete_purchase_invoice(uuid)', 'PERFORM public._sec_check_admin_accounts_role();'),
      ('public.delete_tax_payment(uuid)', 'PERFORM public._sec_check_finance_role();'),
      ('public.mark_tax_payment_reconciled(uuid)', 'PERFORM public._sec_check_finance_role();'),
      ('public.reverse_fund_transfer(uuid)', 'PERFORM public._sec_check_finance_role();'),
      ('public.save_finance_expense(uuid,jsonb)', 'PERFORM public._sec_check_finance_role();'),
      ('public.repair_historical_usd_idr_transfer_fx(date)', 'PERFORM public._sec_check_finance_role();'),
      ('public.execute_historical_expense_cash_restatement(text,text,uuid,uuid,numeric,jsonb,text,text)', 'PERFORM public._sec_check_finance_role();'),
      ('public.save_purchase_invoice(uuid,jsonb,jsonb)', 'IF NOT public.inventory_v1_actor_allowed(ARRAY[''admin'',''accounts'',''warehouse'']::text[]) THEN RAISE EXCEPTION ''Permission denied for purchase invoice save'' USING ERRCODE = ''42501''; END IF;'),
      ('public.assign_faktur_pajak_number(uuid)', 'IF NOT public.inventory_v1_actor_allowed(ARRAY[''admin'',''accounts'',''sales'']::text[]) THEN RAISE EXCEPTION ''Permission denied for Faktur Pajak generation'' USING ERRCODE = ''42501''; END IF;'),
      ('public.upsert_tax_period(integer,integer,text)', 'IF NOT public.inventory_v1_actor_allowed(ARRAY[''admin'',''accounts'',''warehouse'',''sales'']::text[]) THEN RAISE EXCEPTION ''Permission denied for tax-period maintenance'' USING ERRCODE = ''42501''; END IF;'),
      ('public.consume_so_product_reservation_v2(uuid,uuid,uuid)', 'IF NOT public.inventory_v1_actor_allowed(ARRAY[''admin'',''accounts'',''warehouse'']::text[]) THEN RAISE EXCEPTION ''Permission denied for SO reservation consumption'' USING ERRCODE = ''42501''; END IF;'),
      ('public.reconcile_so_product_reservation_v2(uuid,text)', 'IF NOT public.inventory_v1_actor_allowed(ARRAY[''admin'',''accounts'',''warehouse'']::text[]) THEN RAISE EXCEPTION ''Permission denied for SO reservation reconciliation'' USING ERRCODE = ''42501''; END IF;'),
      ('public.fn_recompute_so_status(uuid)', 'IF NOT public.inventory_v1_actor_allowed(ARRAY[''admin'',''accounts'',''warehouse'']::text[]) THEN RAISE EXCEPTION ''Permission denied for Sales Order status recomputation'' USING ERRCODE = ''42501''; END IF;'),
      ('public.recalculate_expense_payment_state(uuid)', 'PERFORM public._sec_check_finance_role();'),
      ('public.refresh_bank_statement_allocation_status(uuid)', 'PERFORM public._sec_check_finance_role();'),
      ('public.refresh_bulk_email_campaign_counts(uuid)', 'IF NOT public.inventory_v1_actor_allowed(ARRAY[''admin'',''manager'',''sales'']::text[]) THEN RAISE EXCEPTION ''Permission denied for campaign count refresh'' USING ERRCODE = ''42501''; END IF;'),
      ('public.refresh_whatsapp_campaign_counts(uuid)', 'IF NOT public.inventory_v1_actor_allowed(ARRAY[''admin'',''manager'',''sales'']::text[]) THEN RAISE EXCEPTION ''Permission denied for campaign count refresh'' USING ERRCODE = ''42501''; END IF;')
    ) AS entries(signature, guard)
  LOOP
    v_oid := to_regprocedure(item.signature);
    IF v_oid IS NULL THEN
      RAISE EXCEPTION 'Expected security RPC was not found: %', item.signature;
    END IF;

    SELECT p.prosrc INTO v_src FROM pg_proc p WHERE p.oid = v_oid;
    v_guard := item.guard;

    IF position(v_guard in v_src) > 0 THEN
      CONTINUE;
    END IF;

    -- The first BEGIN token in these vetted PL/pgSQL bodies is the outer block.
    v_pos := position('BEGIN' in upper(v_src));
    IF v_pos < 1 THEN
      RAISE EXCEPTION 'Could not locate outer BEGIN in %', item.signature;
    END IF;

    v_new_src :=
      substr(v_src, 1, v_pos + 4) ||
      E'\n  ' || v_guard || E'\n' ||
      substr(v_src, v_pos + 5);

    SELECT pg_get_functiondef(v_oid) INTO v_def;
    IF position(v_src in v_def) = 0 THEN
      RAISE EXCEPTION 'Could not safely locate full definition for %', item.signature;
    END IF;

    v_def := replace(v_def, v_src, v_new_src);
    EXECUTE v_def;
  END LOOP;
END
$security_hardening$;
;
