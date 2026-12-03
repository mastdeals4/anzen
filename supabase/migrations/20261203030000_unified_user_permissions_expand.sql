-- STAGE 1 (EXPAND): Unified 3-Level Individual User Permissions System
-- Safe to apply while the previous frontend remains live.
-- Must be applied BEFORE deploying the new frontend build.
-- Do not apply to production without review; test inside BEGIN; ... ROLLBACK; first.

-- 1. Allow 'manager' role in user_profiles_role_check
ALTER TABLE public.user_profiles
  DROP CONSTRAINT IF EXISTS user_profiles_role_check;

ALTER TABLE public.user_profiles
  ADD CONSTRAINT user_profiles_role_check
  CHECK (role = ANY (ARRAY['admin'::text, 'manager'::text, 'accounts'::text, 'sales'::text, 'warehouse'::text, 'auditor_ca'::text]));

-- 2. Per-user granular permission overrides (Finance tabs, actions, sensitive fields, module overrides)
CREATE TABLE IF NOT EXISTS public.user_permission_overrides (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.user_profiles(id) ON DELETE CASCADE,
  permission_key text NOT NULL,
  effect text NOT NULL CHECK (effect IN ('allow', 'deny')),
  updated_by uuid REFERENCES public.user_profiles(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, permission_key)
);

CREATE INDEX IF NOT EXISTS idx_user_permission_overrides_user_key
  ON public.user_permission_overrides (user_id, permission_key);

ALTER TABLE public.user_permission_overrides ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users can view own permission overrides" ON public.user_permission_overrides;
CREATE POLICY "Users can view own permission overrides"
  ON public.user_permission_overrides
  FOR SELECT
  TO authenticated
  USING (user_id = (SELECT auth.uid()));

DROP POLICY IF EXISTS "Active admins manage all permission overrides" ON public.user_permission_overrides;
CREATE POLICY "Active admins manage all permission overrides"
  ON public.user_permission_overrides
  FOR ALL
  TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.role = 'admin'
        AND up.is_active = true
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1
      FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.role = 'admin'
        AND up.is_active = true
    )
  );

-- 3. Role baseline granular permission helper (mirrors src/utils/permissionCatalog.ts)
CREATE OR REPLACE FUNCTION public.role_default_permissions(p_role text, p_permission_key text)
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
AS $$
BEGIN
  IF p_role = 'admin' THEN
    RETURN true;
  END IF;

  IF p_role = 'manager' THEN
    RETURN p_permission_key = ANY (ARRAY[
      'finance.purchase',
      'action.finance.purchase.view','action.finance.purchase.create','action.finance.purchase.edit',
      'action.crm.view','action.crm.create_inquiry','action.crm.edit_inquiry','action.crm.send_quotation','action.crm.send_email','action.crm.export',
      'action.batches.view','action.batches.create','action.batches.edit','action.batches.manage_docs',
      'action.products.manage',
      'action.sales_orders.manage','action.delivery_challan.manage','action.sales.manage','action.purchase_orders.manage','action.import_containers.manage',
      'sensitive.crm.alternative_sources'
    ]);
  END IF;

  IF p_role = 'accounts' THEN
    RETURN p_permission_key = ANY (ARRAY[
      'finance.purchase','finance.expenses','finance.petty_cash','finance.payment','finance.receipt',
      'finance.journal','finance.contra','finance.ledger','finance.journal_register','finance.party_ledger',
      'finance.bank_ledger','finance.bank_recon','finance.trial_balance','finance.pnl','finance.balance_sheet',
      'finance.receivables','finance.payables','finance.ageing','finance.tax','finance.ca_reports',
      'finance.fx_dashboard','finance.fx_report','finance.bpjs_register','finance.integrity_monitor',
      'finance.exception_correction','finance.coa','finance.expense_categories','finance.suppliers',
      'finance.banks','finance.staff_master','finance.payee_master','finance.utility_master',
      'finance.customers','finance.products',
      'action.finance.purchase.view',
      'action.finance.expenses.view','action.finance.expenses.create','action.finance.expenses.edit','action.finance.expenses.approve','action.finance.expenses.delete',
      'action.finance.vouchers.create','action.finance.vouchers.post','action.finance.vouchers.reverse','action.finance.vouchers.delete',
      'action.finance.bank_recon.edit','action.finance.tax.edit','action.finance.masters.manage',
      'action.crm.view','action.crm.create_inquiry','action.crm.edit_inquiry','action.crm.send_quotation','action.crm.send_email','action.crm.export',
      'action.batches.view','action.products.manage',
      'action.purchase_orders.manage','action.sales_orders.manage','action.delivery_challan.manage','action.import_containers.manage',
      'sensitive.crm.alternative_sources','sensitive.crm.final_quote',
      'sensitive.finance.bank_balances','sensitive.finance.expense_details','sensitive.finance.salary_bpjs'
    ]);
  END IF;

  IF p_role = 'warehouse' THEN
    RETURN p_permission_key = ANY (ARRAY[
      'finance.purchase',
      'action.finance.purchase.view','action.finance.purchase.create','action.finance.purchase.edit',
      'action.finance.purchase.submit','action.finance.purchase.receive',
      'action.batches.view','action.batches.create','action.batches.edit','action.batches.manage_docs',
      'action.products.manage','action.inventory.adjust',
      'action.sales_orders.manage','action.delivery_challan.manage','action.purchase_orders.manage','action.import_containers.manage',
      'sensitive.batches.edit_bm_duty','sensitive.batches.edit_ndpbm'
    ]);
  END IF;

  IF p_role = 'sales' THEN
    RETURN p_permission_key = ANY (ARRAY[
      'action.crm.view','action.crm.create_inquiry','action.crm.edit_inquiry','action.crm.send_quotation','action.crm.send_email','action.crm.export',
      'action.products.manage','action.purchase_orders.manage','action.sales_orders.manage','action.delivery_challan.manage','action.sales.manage',
      'sensitive.crm.alternative_sources','sensitive.crm.final_quote'
    ]);
  END IF;

  IF p_role = 'auditor_ca' THEN
    RETURN p_permission_key = ANY (ARRAY[
      'finance.purchase','finance.expenses','finance.petty_cash','finance.payment','finance.receipt',
      'finance.journal','finance.contra','finance.ledger','finance.journal_register','finance.party_ledger',
      'finance.bank_ledger','finance.bank_recon','finance.trial_balance','finance.pnl','finance.balance_sheet',
      'finance.receivables','finance.payables','finance.ageing','finance.tax','finance.ca_reports',
      'finance.fx_dashboard','finance.fx_report','finance.bpjs_register','finance.integrity_monitor',
      'action.finance.purchase.view','action.finance.expenses.view',
      'action.crm.view','action.batches.view',
      'sensitive.batches.purchase_price','sensitive.batches.landed_cost',
      'sensitive.finance.bank_balances','sensitive.finance.expense_details','sensitive.finance.salary_bpjs'
    ]);
  END IF;

  RETURN false;
END;
$$;

-- 4. Unified server-side permission resolver
CREATE OR REPLACE FUNCTION public.user_has_permission(
  p_permission_key text,
  p_user_id uuid DEFAULT auth.uid()
)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_role text;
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

  SELECT role, COALESCE(is_active, false)
  INTO v_role, v_is_active
  FROM public.user_profiles
  WHERE id = p_user_id;

  IF NOT FOUND OR NOT v_is_active THEN
    RETURN false;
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
        WHEN 'manager' THEN substring(p_permission_key from 8) = ANY (ARRAY[
          'dashboard','products','batches','stock','customers','sales-orders','delivery-challan','sales',
          'purchase-orders','import-requirements','import-containers','price-calculator','crm','command-center',
          'tasks','inventory','document-bank','reports','pricing-dashboard','sourcing-outbox',
          'pricing-worksheet','pricing-ledger','price-requests','pricing-desk','pricing-parser-review','settings'
        ])
        WHEN 'sales' THEN substring(p_permission_key from 8) = ANY (ARRAY[
          'dashboard','products','stock','customers','sales-orders','delivery-challan','sales',
          'price-calculator','crm','command-center','tasks','document-bank','pricing-dashboard',
          'credit-notes','material-returns','sales-team','settings'
        ])
        WHEN 'accounts' THEN substring(p_permission_key from 8) = ANY (ARRAY[
          'dashboard','batches','stock','customers','sales-orders','delivery-challan','sales',
          'purchase-orders','import-containers','finance','crm','tasks','document-bank','settings'
        ])
        WHEN 'warehouse' THEN substring(p_permission_key from 8) = ANY (ARRAY[
          'dashboard','products','batches','stock','customers','sales-orders','delivery-challan','sales',
          'purchase-orders','purchase-invoices','import-requirements','import-containers','inventory','tasks','document-bank','settings'
        ])
        WHEN 'auditor_ca' THEN substring(p_permission_key from 8) = ANY (ARRAY[
          'dashboard','sales','purchase-orders','sales-orders','delivery-challan','finance'
        ])
        ELSE false
      END
    );
  END IF;

  IF p_permission_key LIKE 'finance.%' THEN
    SELECT
      bool_or(module = 'finance' AND can_access),
      bool_or(module = 'purchase-invoices' AND can_access),
      bool_or(module = 'tax-compliance' AND can_access)
    INTO v_has_full_finance, v_has_pi, v_has_tax
    FROM public.user_permissions
    WHERE user_id = p_user_id
      AND module IN ('finance', 'purchase-invoices', 'tax-compliance');

    IF v_role <> 'warehouse' AND COALESCE(v_has_full_finance, false) THEN
      RETURN true;
    END IF;
    IF p_permission_key = 'finance.purchase' AND COALESCE(v_has_pi, false) THEN
      RETURN true;
    END IF;
    IF v_role <> 'warehouse' AND p_permission_key = 'finance.tax' AND COALESCE(v_has_tax, false) THEN
      RETURN true;
    END IF;
  END IF;

  RETURN public.role_default_permissions(v_role, p_permission_key);
END;
$$;

-- 5. Server-side RPC for updating Batch BM Duty % and Customs NDPBM without exposing purchase price
CREATE OR REPLACE FUNCTION public.update_batch_customs_duty_and_ndpbm(
  p_batch_id uuid,
  p_duty_percent numeric DEFAULT NULL,
  p_customs_ndpbm_rate numeric DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_batch RECORD;
  v_new_duty_pct numeric(5,2);
  v_new_ndpbm numeric(15,4);
  v_assessable_idr numeric(15,2);
  v_raw_total_duty numeric;
  v_total_duty numeric(15,2);
  v_per_unit_duty numeric(15,2);
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Authentication required' USING ERRCODE = '42501';
  END IF;

  IF p_duty_percent IS NOT NULL AND NOT public.user_has_permission('sensitive.batches.edit_bm_duty', v_uid) THEN
    RAISE EXCEPTION 'Permission denied: sensitive.batches.edit_bm_duty required' USING ERRCODE = '42501';
  END IF;

  IF p_customs_ndpbm_rate IS NOT NULL AND NOT public.user_has_permission('sensitive.batches.edit_ndpbm', v_uid) THEN
    RAISE EXCEPTION 'Permission denied: sensitive.batches.edit_ndpbm required' USING ERRCODE = '42501';
  END IF;

  IF p_duty_percent IS NOT NULL AND (p_duty_percent < 0 OR p_duty_percent > 100) THEN
    RAISE EXCEPTION 'Duty percent must be between 0 and 100' USING ERRCODE = '22023';
  END IF;

  IF p_customs_ndpbm_rate IS NOT NULL AND p_customs_ndpbm_rate <= 0 THEN
    RAISE EXCEPTION 'Customs NDPBM rate must be greater than 0' USING ERRCODE = '22023';
  END IF;

  SELECT id, import_price_usd, import_quantity, duty_percent, customs_ndpbm_rate,
         duty_charges, actual_duty_charges, estimated_duty_charges, customs_assessable_value_idr,
         import_container_id
  INTO v_batch
  FROM public.batches
  WHERE id = p_batch_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Batch not found' USING ERRCODE = 'P0002';
  END IF;

  v_new_duty_pct := COALESCE(p_duty_percent, v_batch.duty_percent, 0);
  v_new_ndpbm := COALESCE(p_customs_ndpbm_rate, v_batch.customs_ndpbm_rate);

  IF COALESCE(v_batch.import_price_usd, 0) > 0 AND COALESCE(v_new_ndpbm, 0) > 0 THEN
    v_assessable_idr := round(v_batch.import_price_usd * v_new_ndpbm * GREATEST(COALESCE(v_batch.import_quantity, 1), 1), 2);
    IF v_new_duty_pct > 0 THEN
      v_raw_total_duty := v_assessable_idr * (v_new_duty_pct / 100.0);
      v_total_duty := ceil(v_raw_total_duty / 1000.0) * 1000.0;
      v_per_unit_duty := round(v_total_duty / GREATEST(COALESCE(v_batch.import_quantity, 1), 1), 2);
    ELSE
      v_total_duty := 0;
      v_per_unit_duty := 0;
    END IF;
  ELSE
    v_assessable_idr := v_batch.customs_assessable_value_idr;
    v_total_duty := COALESCE(v_batch.actual_duty_charges, 0);
    v_per_unit_duty := COALESCE(v_batch.duty_charges, 0);
  END IF;

  UPDATE public.batches
  SET
    duty_percent = v_new_duty_pct,
    customs_ndpbm_rate = v_new_ndpbm,
    duty_charges = v_per_unit_duty,
    actual_duty_charges = v_total_duty,
    estimated_duty_charges = v_total_duty,
    customs_assessable_value_idr = v_assessable_idr
  WHERE id = p_batch_id;

  IF v_batch.import_container_id IS NOT NULL THEN
    PERFORM public.reallocate_container_costs(v_batch.import_container_id);
  END IF;

  RETURN jsonb_build_object(
    'success', true,
    'batch_id', p_batch_id,
    'duty_percent', v_new_duty_pct,
    'customs_ndpbm_rate', v_new_ndpbm
  );
END;
$$;

GRANT EXECUTE ON FUNCTION public.role_default_permissions(text, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.user_has_permission(text, uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.update_batch_customs_duty_and_ndpbm(uuid, numeric, numeric) TO authenticated;

-- 6. Sync internal pricing RLS helper with unified permission system
CREATE OR REPLACE FUNCTION public.current_user_can_access_internal_pricing()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT
    auth.role() = 'service_role'
    OR public.user_has_permission('sensitive.crm.internal_pricing', auth.uid())
    OR EXISTS (
      SELECT 1
      FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND COALESCE(up.is_active, true) = true
        AND up.id = '1075a773-bb55-4296-bc71-af2eab9a0780'::uuid
    );
$$;

-- 7. Restricted operational view & costing RPCs for batches
CREATE OR REPLACE VIEW public.batches_operational_v
WITH (security_invoker = true) AS
SELECT
  id,
  batch_number,
  product_id,
  make_id,
  import_date,
  import_quantity,
  current_stock,
  reserved_stock,
  packaging_details,
  expiry_date,
  is_active,
  import_container_id,
  cost_locked,
  duty_percent,
  customs_ndpbm_rate
FROM public.batches;

GRANT SELECT ON public.batches_operational_v TO authenticated;

CREATE OR REPLACE FUNCTION public.get_batch_costing_secure(p_batch_id uuid)
RETURNS TABLE (
  batch_id uuid,
  import_price numeric,
  import_price_usd numeric,
  exchange_rate_usd_to_idr numeric,
  duty_percent numeric,
  customs_ndpbm_rate numeric,
  duty_charges numeric,
  actual_duty_charges numeric,
  freight_charges numeric,
  other_charges numeric,
  landed_cost_per_unit numeric,
  final_landed_cost numeric
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NOT (
    public.user_has_permission('sensitive.batches.purchase_price', auth.uid())
    OR public.user_has_permission('sensitive.batches.landed_cost', auth.uid())
  ) THEN
    RAISE EXCEPTION 'Permission denied: batch costing access required' USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  SELECT
    b.id,
    CASE WHEN public.user_has_permission('sensitive.batches.purchase_price', auth.uid()) THEN b.import_price ELSE NULL END,
    CASE WHEN public.user_has_permission('sensitive.batches.purchase_price', auth.uid()) THEN b.import_price_usd ELSE NULL END,
    CASE WHEN public.user_has_permission('sensitive.batches.purchase_price', auth.uid()) THEN b.exchange_rate_usd_to_idr ELSE NULL END,
    b.duty_percent,
    b.customs_ndpbm_rate,
    CASE WHEN public.user_has_permission('sensitive.batches.landed_cost', auth.uid()) THEN b.duty_charges ELSE NULL END,
    CASE WHEN public.user_has_permission('sensitive.batches.landed_cost', auth.uid()) THEN b.actual_duty_charges ELSE NULL END,
    CASE WHEN public.user_has_permission('sensitive.batches.landed_cost', auth.uid()) THEN b.freight_charges ELSE NULL END,
    CASE WHEN public.user_has_permission('sensitive.batches.landed_cost', auth.uid()) THEN b.other_charges ELSE NULL END,
    CASE WHEN public.user_has_permission('sensitive.batches.landed_cost', auth.uid()) THEN b.landed_cost_per_unit ELSE NULL END,
    CASE WHEN public.user_has_permission('sensitive.batches.landed_cost', auth.uid()) THEN b.final_landed_cost ELSE NULL END
  FROM public.batches b
  WHERE b.id = p_batch_id;
END;
$$;

GRANT EXECUTE ON FUNCTION public.get_batch_costing_secure(uuid) TO authenticated;

CREATE OR REPLACE FUNCTION public.get_batches_costing_list()
RETURNS TABLE (
  id uuid,
  import_price numeric,
  import_price_usd numeric,
  exchange_rate_usd_to_idr numeric,
  duty_charges numeric,
  actual_duty_charges numeric,
  estimated_duty_charges numeric,
  freight_charges numeric,
  freight_charge_type text,
  other_charges numeric,
  other_charge_type text,
  landed_cost_per_unit numeric,
  final_landed_cost numeric,
  import_cost_allocated numeric,
  cost_per_unit numeric,
  customs_assessable_value_idr numeric,
  total_cost numeric,
  cost_per_pack numeric,
  import_price_per_unit numeric
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_can_price boolean := public.user_has_permission('sensitive.batches.purchase_price', auth.uid());
  v_can_landed boolean := public.user_has_permission('sensitive.batches.landed_cost', auth.uid());
  v_can_ca boolean := public.user_has_permission('finance.ca_reports', auth.uid()) OR public.user_has_permission('finance.fx_dashboard', auth.uid());
BEGIN
  IF NOT (v_can_price OR v_can_landed OR v_can_ca) THEN
    RAISE EXCEPTION 'Permission denied: batch costing access required' USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  SELECT
    b.id,
    CASE WHEN (v_can_price OR v_can_ca) THEN b.import_price ELSE NULL END,
    CASE WHEN (v_can_price OR v_can_ca) THEN b.import_price_usd ELSE NULL END,
    CASE WHEN (v_can_price OR v_can_ca) THEN b.exchange_rate_usd_to_idr ELSE NULL END,
    CASE WHEN (v_can_landed OR v_can_ca) THEN b.duty_charges ELSE NULL END,
    CASE WHEN (v_can_landed OR v_can_ca) THEN b.actual_duty_charges ELSE NULL END,
    CASE WHEN (v_can_landed OR v_can_ca) THEN b.estimated_duty_charges ELSE NULL END,
    CASE WHEN (v_can_landed OR v_can_ca) THEN b.freight_charges ELSE NULL END,
    b.freight_charge_type,
    CASE WHEN (v_can_landed OR v_can_ca) THEN b.other_charges ELSE NULL END,
    b.other_charge_type,
    CASE WHEN (v_can_landed OR v_can_ca) THEN b.landed_cost_per_unit ELSE NULL END,
    CASE WHEN (v_can_landed OR v_can_ca) THEN b.final_landed_cost ELSE NULL END,
    CASE WHEN (v_can_landed OR v_can_ca) THEN b.import_cost_allocated ELSE NULL END,
    CASE WHEN (v_can_landed OR v_can_ca) THEN b.cost_per_unit ELSE NULL END,
    CASE WHEN (v_can_landed OR v_can_ca) THEN b.customs_assessable_value_idr ELSE NULL END,
    CASE WHEN (v_can_landed OR v_can_ca) THEN b.total_cost ELSE NULL END,
    CASE WHEN (v_can_landed OR v_can_ca) THEN b.cost_per_pack ELSE NULL END,
    CASE WHEN (v_can_price OR v_can_ca) THEN b.import_price_per_unit ELSE NULL END
  FROM public.batches b;
END;
$$;

GRANT EXECUTE ON FUNCTION public.get_batches_costing_list() TO authenticated;
