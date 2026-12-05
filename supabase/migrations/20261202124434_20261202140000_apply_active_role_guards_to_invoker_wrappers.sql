
SET LOCAL search_path TO public, extensions, pg_catalog;
CREATE TEMP TABLE _sd_guard_policy_v2 (
 signature text PRIMARY KEY, allowed_roles text[], allow_finance_permission boolean NOT NULL DEFAULT false
) ON COMMIT DROP;
INSERT INTO _sd_guard_policy_v2 VALUES
('public.admin_edit_approved_delivery_challan(uuid,jsonb)',ARRAY['admin']::text[],false),
('public.ai_inventory_movement(date,date)',ARRAY['admin','accounts','warehouse','sales','manager','auditor_ca']::text[],false),
('public.compute_tax_due_dates(text,integer,integer)',ARRAY['admin','accounts','warehouse','sales']::text[],false),
('public.expense_explicit_replacement_journals()',ARRAY['admin','accounts','auditor_ca']::text[],true),
('public.expense_recognition_has_direct_bank_settlement(uuid,uuid)',ARRAY['admin','accounts','auditor_ca']::text[],true),
('public.fn_recompute_so_delivered(uuid)',ARRAY['admin','accounts','warehouse']::text[],false),
('public.generate_fund_transfer_number()',ARRAY['admin','accounts']::text[],false),
('public.generate_nota_retur_number(date)',ARRAY['admin','accounts']::text[],false),
('public.get_balance_sheet(date)',ARRAY['admin','accounts','auditor_ca']::text[],true),
('public.get_current_company_profile()',NULL::text[],false),
('public.get_expense_account_id(text)',ARRAY['admin','accounts','warehouse']::text[],true),
('public.get_invoice_allocation_amount(uuid,uuid)',ARRAY['admin','accounts','auditor_ca','sales','manager']::text[],true),
('public.get_invoice_rounding_adjustment_amount(uuid)',ARRAY['admin','accounts','auditor_ca','sales','manager']::text[],true),
('public.get_monthly_sales_report(date,date)',ARRAY['admin','accounts','auditor_ca']::text[],true),
('public.get_pnl_summary(date,date)',ARRAY['admin','accounts','auditor_ca']::text[],true),
('public.get_pnl_summary(date,date,numeric)',ARRAY['admin','accounts','auditor_ca']::text[],true),
('public.get_product_performance_report(date,date)',ARRAY['admin','accounts','auditor_ca']::text[],true),
('public.get_sales_order_rounding_adjustment_amount(uuid)',ARRAY['admin','accounts','auditor_ca','sales','manager']::text[],true),
('public.get_trial_balance(date,date)',ARRAY['admin','accounts','auditor_ca']::text[],true),
('public.inventory_v1_certification_status()',ARRAY['admin','accounts','warehouse','auditor_ca']::text[],false),
('public.is_setup_mode()',NULL::text[],false),
('public.next_capital_contribution_number(date)',ARRAY['admin','accounts']::text[],false),
('public.next_credit_note_allocation_number()',ARRAY['admin','accounts','manager']::text[],false),
('public.next_expense_voucher_number(date)',ARRAY['admin','accounts']::text[],false),
('public.next_loan_number(date)',ARRAY['admin','accounts']::text[],false),
('public.next_loan_transaction_number(date)',ARRAY['admin','accounts']::text[],false),
('public.next_payment_voucher_number(date)',ARRAY['admin','accounts']::text[],false),
('public.next_receipt_voucher_number(date)',ARRAY['admin','accounts']::text[],false),
('public.product_available_to_promise(uuid,uuid)',ARRAY['admin','accounts','warehouse','sales','manager']::text[],false),
('public.purchase_invoice_item_received_quantity(uuid)',ARRAY['admin','accounts','warehouse']::text[],false),
('public.purchase_invoice_item_received_totals(uuid[])',ARRAY['admin','accounts','warehouse']::text[],false),
('public.realign_reservation_for_delivery_challan(uuid,boolean)',ARRAY['admin','accounts','warehouse']::text[],false),
('public.update_so_delivered_quantity_atomic(uuid,jsonb[])',ARRAY['admin','accounts','warehouse']::text[],false),
('public.authorize_tax_period_amendment(uuid,text,integer)',ARRAY['admin','super_admin']::text[],false),
('public.delete_company_profile(uuid)',ARRAY['admin']::text[],false),
('public.get_gmail_connection_secret(uuid,uuid)',NULL::text[],false),
('public.log_export(text,text,jsonb,integer,text)',NULL::text[],false),
('public.update_container_customs_ndpbm(uuid,numeric)',ARRAY['admin','director','accounts']::text[],false),
('public.update_sales_order_commercial_rate(uuid,numeric,text)',ARRAY['admin','manager','accounts','sales']::text[],false),
('public.upsert_notification(uuid,text,text,text,uuid,text)',NULL::text[],false);

DO $apply_api_role_guards$
DECLARE
  item record;
  fnmeta record;
  v_oid oid;
  v_impl_name text;
  v_roles_expr text;
  v_body text;
  v_sql text;
  v_volatility text;
  v_parallel text;
  v_search_path text;
BEGIN
  FOR item IN SELECT * FROM _sd_guard_policy_v2 ORDER BY signature LOOP
    v_oid := to_regprocedure(item.signature);
    IF v_oid IS NULL THEN RAISE EXCEPTION 'Public wrapper missing for %',item.signature; END IF;

    SELECT f.oid,f.proname,f.proargtypes::oid[] AS argtypes,
           replace(replace(pg_get_function_arguments(f.oid),'task_priority','public.task_priority'),'task_origin_enum','public.task_origin_enum') AS full_args,
           replace(replace(pg_get_function_result(f.oid),'task_priority','public.task_priority'),'task_origin_enum','public.task_origin_enum') AS result_type,
           f.proretset,f.provolatile,f.proparallel,
           COALESCE((SELECT string_agg(
             CASE WHEN ns.nspname='pg_catalog' THEN format('$%s::%s',a.ordinality,format_type(t.oid,NULL))
                  ELSE format('$%s::%I.%I',a.ordinality,ns.nspname,t.typname) END,
             ', ' ORDER BY a.ordinality)
             FROM unnest(f.proargtypes::oid[]) WITH ORDINALITY a(type_oid,ordinality)
             JOIN pg_type t ON t.oid=a.type_oid
             JOIN pg_namespace ns ON ns.oid=t.typnamespace),'') AS call_args,
           (SELECT substring(cfg FROM length('search_path=')+1)
              FROM unnest(f.proconfig) cfg WHERE cfg LIKE 'search_path=%' LIMIT 1) AS function_search_path
      INTO fnmeta
      FROM pg_proc f WHERE f.oid=v_oid;

    SELECT q.proname INTO v_impl_name
      FROM pg_proc q JOIN pg_namespace n ON n.oid=q.pronamespace
     WHERE n.nspname='private'
       AND q.proargtypes::oid[] = fnmeta.argtypes
       AND q.proname LIKE left(fnmeta.proname,42)||'_impl_%'
     LIMIT 1;
    IF v_impl_name IS NULL THEN RAISE EXCEPTION 'Private implementation missing for %',item.signature; END IF;

    v_roles_expr:=CASE WHEN item.allowed_roles IS NULL THEN 'NULL::text[]'
      ELSE 'ARRAY['||(SELECT string_agg(quote_literal(r),',') FROM unnest(item.allowed_roles) AS roles(r))||']::text[]' END;
    IF fnmeta.proretset THEN
      v_body:=format(
       'WITH authz AS MATERIALIZED (SELECT private.assert_active_user_roles(%s,%L::boolean) AS allowed) '||
       'SELECT result.* FROM authz CROSS JOIN LATERAL '||
       '(SELECT * FROM private.%I(%s) WHERE authz.allowed) AS result',
       v_roles_expr,item.allow_finance_permission,v_impl_name,fnmeta.call_args);
    ELSE
      v_body:=format(
       'WITH authz AS MATERIALIZED (SELECT private.assert_active_user_roles(%s,%L::boolean) AS allowed) '||
       'SELECT private.%I(%s) FROM authz WHERE authz.allowed',
       v_roles_expr,item.allow_finance_permission,v_impl_name,fnmeta.call_args);
    END IF;

    v_volatility:=CASE fnmeta.provolatile WHEN 'i' THEN 'IMMUTABLE' WHEN 's' THEN 'STABLE' ELSE 'VOLATILE' END;
    v_parallel:=CASE fnmeta.proparallel WHEN 's' THEN 'PARALLEL SAFE' WHEN 'r' THEN 'PARALLEL RESTRICTED' ELSE 'PARALLEL UNSAFE' END;
    v_search_path:=CASE WHEN fnmeta.function_search_path IS NULL THEN ''
       ELSE format(' SET search_path TO %L',fnmeta.function_search_path) END;

    v_sql:=format(
      'CREATE OR REPLACE FUNCTION public.%I(%s) RETURNS %s LANGUAGE sql %s %s SECURITY INVOKER%s AS %L',
      fnmeta.proname,fnmeta.full_args,fnmeta.result_type,v_volatility,v_parallel,v_search_path,v_body);
    EXECUTE v_sql;
  END LOOP;
END
$apply_api_role_guards$;
NOTIFY pgrst,'reload schema';
;
