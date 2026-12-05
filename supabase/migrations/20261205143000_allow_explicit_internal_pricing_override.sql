-- =============================================================================
-- Migration: 20261205143000_allow_explicit_internal_pricing_override
-- Purpose:
--   Preserve Kunal-only default access for P.Price / internal pricing, while
--   allowing Kunal to explicitly grant or revoke `sensitive.crm.internal_pricing`
--   for Admin/Manager/other users via `public.user_permission_overrides`
--   (Permission Toolbox).
-- =============================================================================

CREATE OR REPLACE FUNCTION public.current_user_can_access_internal_pricing()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
  SELECT
    auth.role() = 'service_role'
    OR EXISTS (
      SELECT 1
      FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND COALESCE(up.is_active, true) = true
        AND (
          up.id = '1075a773-bb55-4296-bc71-af2eab9a0780'::uuid
          OR lower(btrim(up.email)) = 'kunal@avira.co.id'
          OR EXISTS (
            SELECT 1
            FROM public.user_permission_overrides ov
            WHERE ov.user_id = up.id
              AND ov.permission_key = 'sensitive.crm.internal_pricing'
              AND ov.effect = 'allow'
          )
        )
    );
$function$;

CREATE OR REPLACE FUNCTION public.user_has_permission(
  p_permission_key text,
  p_user_id uuid DEFAULT auth.uid()
)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_role text;
  v_email text;
  v_is_active boolean;
  v_override text;
  v_mod_access boolean;
  v_has_full_finance boolean;
  v_has_pi boolean;
  v_has_tax boolean;
BEGIN
  IF p_user_id IS NULL OR p_permission_key IS NULL OR btrim(p_permission_key) = '' THEN
    RETURN false;
  END IF;

  SELECT role, email, COALESCE(is_active, false)
  INTO v_role, v_email, v_is_active
  FROM public.user_profiles
  WHERE id = p_user_id;

  IF NOT FOUND OR NOT v_is_active THEN
    RETURN false;
  END IF;

  -- Kunal-only module pages (remain strictly Kunal-only)
  IF p_permission_key = ANY (ARRAY[
    'module.pricing-worksheet',
    'module.pricing-desk',
    'module.pricing-ledger',
    'module.pricing-parser-review',
    'module.sourcing-outbox',
    'module.price-requests'
  ]) THEN
    RETURN (
      p_user_id = '1075a773-bb55-4296-bc71-af2eab9a0780'::uuid
      OR lower(btrim(COALESCE(v_email, ''))) = 'kunal@avira.co.id'
    );
  END IF;

  -- Internal pricing (P.Price): Kunal by default, or explicit Permission Toolbox override
  IF p_permission_key = 'sensitive.crm.internal_pricing' THEN
    SELECT effect
    INTO v_override
    FROM public.user_permission_overrides
    WHERE user_id = p_user_id
      AND permission_key = p_permission_key;

    IF v_override = 'deny' THEN
      RETURN false;
    ELSIF v_override = 'allow' THEN
      RETURN true;
    END IF;

    RETURN (
      p_user_id = '1075a773-bb55-4296-bc71-af2eab9a0780'::uuid
      OR lower(btrim(COALESCE(v_email, ''))) = 'kunal@avira.co.id'
    );
  END IF;

  IF v_role = 'admin' THEN
    RETURN true;
  END IF;

  SELECT effect
  INTO v_override
  FROM public.user_permission_overrides
  WHERE user_id = p_user_id
    AND permission_key = p_permission_key;

  IF v_override = 'deny' THEN
    RETURN false;
  ELSIF v_override = 'allow' THEN
    RETURN true;
  END IF;

  IF p_permission_key LIKE 'module.%' THEN
    IF p_permission_key = 'module.tax-compliance' AND v_role = 'warehouse' THEN
      RETURN false;
    END IF;
    IF p_permission_key IN ('module.purchase-orders', 'module.sales-orders', 'module.delivery-challan') THEN
      RETURN true;
    END IF;
    SELECT can_access
    INTO v_mod_access
    FROM public.user_permissions
    WHERE user_id = p_user_id
      AND module = substring(p_permission_key from 8);
    IF FOUND THEN
      RETURN COALESCE(v_mod_access, false);
    END IF;
    IF EXISTS (SELECT 1 FROM public.user_permissions WHERE user_id = p_user_id) THEN
      RETURN false;
    END IF;
    RETURN (
      CASE v_role
        WHEN 'manager' THEN true
        WHEN 'sales' THEN substring(p_permission_key from 8) IN ('dashboard', 'crm', 'inventory', 'products', 'tasks')
        WHEN 'accounts' THEN substring(p_permission_key from 8) IN ('dashboard', 'crm', 'inventory', 'products', 'finance', 'purchase-orders', 'sales-orders', 'delivery-challan', 'purchase-invoices', 'sales', 'reports', 'tax-compliance', 'tasks', 'settings')
        WHEN 'warehouse' THEN substring(p_permission_key from 8) IN ('dashboard', 'inventory', 'products', 'purchase-orders', 'sales-orders', 'delivery-challan', 'purchase-invoices', 'sales', 'tasks')
        WHEN 'auditor_ca' THEN substring(p_permission_key from 8) IN ('dashboard', 'finance', 'reports', 'tax-compliance', 'purchase-orders', 'sales-orders', 'delivery-challan', 'purchase-invoices', 'sales', 'inventory', 'products', 'batches', 'crm')
        ELSE false
      END
    );
  END IF;

  IF v_role = 'accounts' AND p_permission_key LIKE 'finance.%' THEN
    SELECT can_access INTO v_has_full_finance FROM public.user_permissions WHERE user_id = p_user_id AND module = 'finance';
    SELECT can_access INTO v_has_pi FROM public.user_permissions WHERE user_id = p_user_id AND module = 'purchase-invoices';
    SELECT can_access INTO v_has_tax FROM public.user_permissions WHERE user_id = p_user_id AND module = 'tax-compliance';
    IF COALESCE(v_has_full_finance, false) THEN
      RETURN true;
    END IF;
    IF p_permission_key = 'finance.purchase' AND COALESCE(v_has_pi, false) THEN
      RETURN true;
    END IF;
    IF p_permission_key = 'finance.tax' AND COALESCE(v_has_tax, false) THEN
      RETURN true;
    END IF;
  END IF;

  RETURN (
    CASE v_role
      WHEN 'manager' THEN p_permission_key = ANY (ARRAY[
        'finance.purchase','action.finance.purchase.view','action.finance.purchase.create','action.finance.purchase.edit',
        'action.crm.view','action.crm.create_inquiry','action.crm.edit_inquiry','action.crm.send_quotation','action.crm.send_email','action.crm.export',
        'action.batches.view','action.batches.create','action.batches.edit','action.batches.manage_docs',
        'action.products.manage','action.sales_orders.manage','action.delivery_challan.manage','action.sales.manage',
        'action.purchase_orders.manage','action.import_containers.manage','sensitive.crm.alternative_sources'
      ])
      WHEN 'sales' THEN p_permission_key = ANY (ARRAY[
        'action.crm.view','action.crm.create_inquiry','action.crm.edit_inquiry','action.crm.send_quotation','action.crm.send_email','action.crm.export',
        'action.products.manage','action.purchase_orders.manage','action.sales_orders.manage','action.delivery_challan.manage','action.sales.manage',
        'sensitive.crm.alternative_sources','sensitive.crm.final_quote'
      ])
      WHEN 'accounts' THEN p_permission_key = ANY (ARRAY[
        'finance.dashboard','finance.purchase','finance.expenses','finance.petty_cash','finance.vouchers','finance.fund_transfers',
        'finance.bank_ledger','finance.bank_recon','finance.payables','finance.receivables','finance.party_ledger','finance.journal',
        'finance.reports','finance.ca_reports','finance.fx_dashboard','finance.fx_report','finance.tax','finance.masters',
        'action.finance.purchase.view','action.finance.expenses.view','action.finance.expenses.create','action.finance.expenses.edit',
        'action.finance.expenses.approve','action.finance.expenses.delete','action.finance.vouchers.create','action.finance.vouchers.post',
        'action.finance.vouchers.reverse','action.finance.vouchers.delete','action.finance.bank_recon.edit','action.finance.tax.edit',
        'action.finance.masters.manage','action.crm.view','action.crm.create_inquiry','action.crm.edit_inquiry','action.crm.send_quotation',
        'action.crm.send_email','action.crm.export','action.batches.view','action.products.manage','action.purchase_orders.manage',
        'action.sales_orders.manage','action.delivery_challan.manage','action.import_containers.manage',
        'sensitive.crm.alternative_sources','sensitive.crm.final_quote',
        'sensitive.finance.bank_balances','sensitive.finance.expense_details','sensitive.finance.salary_bpjs'
      ])
      WHEN 'warehouse' THEN p_permission_key = ANY (ARRAY[
        'finance.purchase','action.finance.purchase.view','action.finance.purchase.create','action.finance.purchase.edit',
        'action.finance.purchase.submit','action.finance.purchase.receive','action.batches.view','action.batches.create',
        'action.batches.edit','action.batches.manage_docs','action.products.manage','action.sales_orders.manage',
        'action.delivery_challan.manage','action.sales.manage','action.purchase_orders.manage','action.import_containers.manage'
      ])
      WHEN 'auditor_ca' THEN p_permission_key = ANY (ARRAY[
        'finance.dashboard','finance.purchase','finance.expenses','finance.petty_cash','finance.vouchers','finance.fund_transfers',
        'finance.bank_ledger','finance.bank_recon','finance.payables','finance.receivables','finance.party_ledger','finance.journal',
        'finance.reports','finance.ca_reports','finance.fx_dashboard','finance.fx_report','finance.tax',
        'action.finance.purchase.view','action.finance.expenses.view','action.crm.view','action.batches.view',
        'sensitive.finance.bank_balances','sensitive.finance.expense_details','sensitive.finance.salary_bpjs'
      ])
      ELSE false
    END
  );
END;
$function$;
