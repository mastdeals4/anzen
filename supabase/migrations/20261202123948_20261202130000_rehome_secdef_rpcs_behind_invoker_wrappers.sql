
SET LOCAL search_path TO public, extensions, pg_catalog;

CREATE OR REPLACE FUNCTION private.assert_active_user_roles(
  p_roles text[] DEFAULT NULL,
  p_allow_finance_permission boolean DEFAULT false
)
RETURNS boolean LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path TO 'pg_catalog','public','pg_temp'
AS $function$
DECLARE v_user_id uuid:=auth.uid(); v_role text;
BEGIN
  IF auth.role() IN ('service_role','reporting_ai_role')
     OR session_user IN ('postgres','supabase_admin') THEN RETURN true; END IF;
  IF v_user_id IS NULL THEN RAISE EXCEPTION 'Not authenticated' USING ERRCODE='42501'; END IF;
  SELECT up.role INTO v_role FROM public.user_profiles up
   WHERE up.id=v_user_id AND up.is_active=true;
  IF v_role IS NULL THEN RAISE EXCEPTION 'Permission denied: an active user profile is required' USING ERRCODE='42501'; END IF;
  IF p_roles IS NULL OR v_role=ANY(p_roles) THEN RETURN true; END IF;
  IF p_allow_finance_permission AND EXISTS (
    SELECT 1 FROM public.user_permissions permission
     WHERE permission.user_id=v_user_id AND permission.module='finance' AND permission.can_access=true
  ) THEN RETURN true; END IF;
  RAISE EXCEPTION 'Permission denied for active role %',v_role USING ERRCODE='42501';
END;
$function$;

REVOKE ALL ON FUNCTION private.assert_active_user_roles(text[],boolean) FROM PUBLIC,anon;
GRANT EXECUTE ON FUNCTION private.assert_active_user_roles(text[],boolean)
  TO authenticated,service_role,reporting_ai_role;

CREATE TEMP TABLE _sd_public_functions ON COMMIT DROP AS
SELECT p.oid,p.proname,p.proowner,p.proacl,
       left(p.proname,42)||'_impl_'||p.oid::text AS impl_name,
       replace(replace(pg_get_function_arguments(p.oid),'task_priority','public.task_priority'),'task_origin_enum','public.task_origin_enum') AS full_args,
       replace(replace(pg_get_function_result(p.oid),'task_priority','public.task_priority'),'task_origin_enum','public.task_origin_enum') AS result_type,
       p.proretset,p.provolatile,p.proparallel,p.proisstrict,
       COALESCE((SELECT string_agg(format_type(a.type_oid,NULL),', ' ORDER BY a.ordinality)
         FROM unnest(p.proargtypes::oid[]) WITH ORDINALITY AS a(type_oid,ordinality)),'') AS identity_types,
       COALESCE((SELECT string_agg(
           CASE WHEN nsp.nspname='pg_catalog' THEN format('$%s::%s',a.ordinality,format_type(t.oid,NULL))
                ELSE format('$%s::%I.%I',a.ordinality,nsp.nspname,t.typname) END,
           ', ' ORDER BY a.ordinality)
         FROM unnest(p.proargtypes::oid[]) WITH ORDINALITY AS a(type_oid,ordinality)
         JOIN pg_type t ON t.oid=a.type_oid
         JOIN pg_namespace nsp ON nsp.oid=t.typnamespace),'') AS call_args,
       (SELECT substring(cfg FROM length('search_path=')+1)
          FROM unnest(p.proconfig) cfg WHERE cfg LIKE 'search_path=%' LIMIT 1) AS function_search_path
FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
WHERE n.nspname='public' AND p.prosecdef=true
  AND has_function_privilege('authenticated',p.oid,'EXECUTE');

CREATE TEMP TABLE _sd_guard_policy (
 signature text PRIMARY KEY, allowed_roles text[], allow_finance_permission boolean NOT NULL DEFAULT false
) ON COMMIT DROP;

INSERT INTO _sd_guard_policy VALUES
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
('public.get_monthly_sales_report(date,date)',ARRAY['admin','accounts','auditor_ca','sales','manager']::text[],true),
('public.get_pnl_summary(date,date)',ARRAY['admin','accounts','auditor_ca']::text[],true),
('public.get_pnl_summary(date,date,numeric)',ARRAY['admin','accounts','auditor_ca']::text[],true),
('public.get_product_performance_report(date,date)',ARRAY['admin','accounts','auditor_ca','sales','manager']::text[],true),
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

DO $security_definer_rehome$
DECLARE
 item record; acl_item record; v_signature text; v_impl_signature text;
 v_body text; v_sql text; v_volatility text; v_parallel text; v_search_path text;
 v_policy_roles text[]; v_policy_finance boolean; v_roles_expr text;
 v_oid oid; v_src text; v_new_src text; v_def text; v_old_guard text; v_grantee text;
BEGIN
 IF (SELECT count(*) FROM _sd_public_functions)<>249 THEN
   RAISE EXCEPTION 'Expected 249 public SECURITY DEFINER RPCs; found %',(SELECT count(*) FROM _sd_public_functions);
 END IF;

 v_oid:=to_regprocedure('public.update_container_customs_ndpbm(uuid,numeric)');
 SELECT prosrc INTO v_src FROM pg_proc WHERE oid=v_oid;
 v_old_guard :=
   E'  IF session_user NOT IN (''postgres'', ''service_role'') AND current_user NOT IN (''postgres'', ''service_role'') THEN\n' ||
   E'    IF NOT EXISTS (\n' ||
   E'      SELECT 1 FROM public.user_profiles up\n' ||
   E'      WHERE up.id = auth.uid()\n' ||
   E'        AND up.role IN (''admin'', ''director'', ''accounts'')\n' ||
   E'    ) THEN\n' ||
   E'      RAISE EXCEPTION ''Access Denied: update_container_customs_ndpbm requires admin, director, or accounts authorization'';\n' ||
   E'    END IF;\n' ||
   E'  END IF;';
 v_new_src:=replace(v_src,v_old_guard,
   E'  PERFORM private.assert_active_user_roles(ARRAY[''admin'',''director'',''accounts'']::text[],false);');
 IF v_new_src=v_src THEN RAISE EXCEPTION 'Could not replace customs updater role guard'; END IF;
 SELECT pg_get_functiondef(v_oid) INTO v_def;
 EXECUTE replace(v_def,v_src,v_new_src);

 FOR item IN SELECT * FROM _sd_public_functions ORDER BY proname,identity_types LOOP
   v_signature:=format('public.%I(%s)',item.proname,item.identity_types);
   v_impl_signature:=format('private.%I(%s)',item.proname,item.identity_types);
   EXECUTE format('ALTER FUNCTION %s SET SCHEMA private',v_signature);
   EXECUTE format('ALTER FUNCTION %s RENAME TO %I',v_impl_signature,item.impl_name);
 END LOOP;

 FOR item IN SELECT * FROM _sd_public_functions ORDER BY proname,identity_types LOOP
   v_signature:=format('public.%I(%s)',item.proname,item.identity_types);
   v_volatility:=CASE item.provolatile WHEN 'i' THEN 'IMMUTABLE' WHEN 's' THEN 'STABLE' ELSE 'VOLATILE' END;
   v_parallel:=CASE item.proparallel WHEN 's' THEN 'PARALLEL SAFE' WHEN 'r' THEN 'PARALLEL RESTRICTED' ELSE 'PARALLEL UNSAFE' END;
   v_search_path:=CASE WHEN item.function_search_path IS NULL THEN ''
      ELSE format(' SET search_path TO %L',item.function_search_path) END;

   SELECT allowed_roles,allow_finance_permission INTO v_policy_roles,v_policy_finance
     FROM _sd_guard_policy WHERE signature=v_signature;

   IF FOUND THEN
     v_roles_expr:=CASE WHEN v_policy_roles IS NULL THEN 'NULL::text[]'
       ELSE 'ARRAY['||(SELECT string_agg(quote_literal(r),',') FROM unnest(v_policy_roles) AS roles(r))||']::text[]' END;
     IF item.proretset THEN
       v_body:=format(
        'WITH authz AS MATERIALIZED (SELECT private.assert_active_user_roles(%s,%L::boolean) AS allowed) '||
        'SELECT result.* FROM authz CROSS JOIN LATERAL '||
        '(SELECT * FROM private.%I(%s) WHERE authz.allowed) AS result',
        v_roles_expr,v_policy_finance,item.impl_name,item.call_args);
     ELSE
       v_body:=format(
        'WITH authz AS MATERIALIZED (SELECT private.assert_active_user_roles(%s,%L::boolean) AS allowed) '||
        'SELECT private.%I(%s) FROM authz WHERE authz.allowed',
        v_roles_expr,v_policy_finance,item.impl_name,item.call_args);
     END IF;
   ELSE
     IF item.proretset THEN v_body:=format('SELECT * FROM private.%I(%s)',item.impl_name,item.call_args);
     ELSE v_body:=format('SELECT private.%I(%s)',item.impl_name,item.call_args); END IF;
   END IF;

   v_sql:=format(
     'CREATE FUNCTION public.%I(%s) RETURNS %s LANGUAGE sql %s %s SECURITY INVOKER%s AS %L',
     item.proname,item.full_args,item.result_type,v_volatility,v_parallel,v_search_path,v_body);
   EXECUTE v_sql;

   EXECUTE format('REVOKE ALL PRIVILEGES ON FUNCTION %s FROM PUBLIC,anon,authenticated,service_role,reporting_ai_role',v_signature);

   FOR acl_item IN
     SELECT e.grantee,e.is_grantable
     FROM aclexplode(COALESCE(item.proacl,acldefault('f',item.proowner))) e
     WHERE e.privilege_type='EXECUTE' AND e.grantee<>item.proowner
   LOOP
     IF acl_item.grantee=0 THEN v_grantee:='PUBLIC';
     ELSE
       SELECT quote_ident(rolname) INTO v_grantee FROM pg_roles WHERE oid=acl_item.grantee;
       IF v_grantee IS NULL THEN RAISE EXCEPTION 'Missing original grantee role OID % for %',acl_item.grantee,v_signature; END IF;
     END IF;
     EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO %s%s',
       v_signature,v_grantee,CASE WHEN acl_item.is_grantable THEN ' WITH GRANT OPTION' ELSE '' END);
   END LOOP;
 END LOOP;

 GRANT USAGE ON SCHEMA private TO authenticated,service_role,anon,reporting_ai_role;
 GRANT EXECUTE ON FUNCTION private.assert_active_user_roles(text[],boolean) TO authenticated,service_role,reporting_ai_role;

 IF EXISTS(SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
           WHERE n.nspname='public' AND p.prosecdef=true
             AND has_function_privilege('authenticated',p.oid,'EXECUTE')) THEN
   RAISE EXCEPTION 'Authenticated SECURITY DEFINER RPCs remain exposed in public';
 END IF;

 FOR item IN SELECT * FROM _sd_public_functions LOOP
   v_signature:=format('public.%I(%s)',item.proname,item.identity_types);
   v_oid:=to_regprocedure(v_signature);
   IF v_oid IS NULL OR (SELECT prosecdef FROM pg_proc WHERE oid=v_oid) THEN
     RAISE EXCEPTION 'Invoker wrapper verification failed for %',v_signature;
   END IF;
 END LOOP;
END
$security_definer_rehome$;

NOTIFY pgrst,'reload schema';
;
