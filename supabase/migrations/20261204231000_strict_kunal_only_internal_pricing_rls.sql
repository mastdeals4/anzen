-- =============================================================================
-- Migration: 20261204231000_strict_kunal_only_internal_pricing_rls
-- Purpose:
--   Enforce strict Kunal-only access (kunal@avira.co.id /
--   1075a773-bb55-4296-bc71-af2eab9a0780) for internal pricing, supplier
--   pricing options, landed costs, AI pricing reviews, pricing ledger, and
--   the Pricing Worksheet — removing automatic access from other Admin,
--   Manager, Sales, and Accounts users.
-- =============================================================================

-- 1. Restrict current_user_can_access_internal_pricing() strictly to service_role
--    or Kunal's active authenticated user profile.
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
        )
    );
$function$;

-- 2. Restrict internal pricing & pricing-worksheet permission keys inside
--    user_has_permission() strictly to Kunal's active profile (even for other admins).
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

  -- Strict Kunal-only gate for internal pricing & Pricing Worksheet modules
  IF p_permission_key = ANY (ARRAY[
    'sensitive.crm.internal_pricing',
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
          'tasks','inventory','document-bank','reports','pricing-dashboard','settings'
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
$function$;

-- 3. Restrict sourcing_parser_results to Kunal only via current_user_can_access_internal_pricing()
DROP POLICY IF EXISTS "parser_results_read" ON public.sourcing_parser_results;
CREATE POLICY "parser_results_read"
  ON public.sourcing_parser_results
  FOR SELECT
  TO authenticated
  USING (public.current_user_can_access_internal_pricing());

DROP POLICY IF EXISTS "parser_results_insert" ON public.sourcing_parser_results;
CREATE POLICY "parser_results_insert"
  ON public.sourcing_parser_results
  FOR INSERT
  TO authenticated
  WITH CHECK (public.current_user_can_access_internal_pricing());

DROP POLICY IF EXISTS "parser_results_update" ON public.sourcing_parser_results;
CREATE POLICY "parser_results_update"
  ON public.sourcing_parser_results
  FOR UPDATE
  TO authenticated
  USING (public.current_user_can_access_internal_pricing())
  WITH CHECK (public.current_user_can_access_internal_pricing());
