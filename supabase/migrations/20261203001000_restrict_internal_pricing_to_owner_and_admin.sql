-- Restrict all internal pricing tables, RPCs, and options to Owner (kunal@avira.co.id) and Admin only.
-- Sales / Manager / other roles cannot query internal pricing, supplier costs, landed costs, or unapproved options.
-- Sales can only read approved customer-facing quote options via get_approved_customer_quote_options(uuid[]).

CREATE OR REPLACE FUNCTION public.current_user_can_access_internal_pricing()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT
    auth.role() = 'service_role'
    OR EXISTS (
      SELECT 1
      FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND COALESCE(up.is_active, true) = true
        AND (
          up.role = 'admin'
          OR up.id = '1075a773-bb55-4296-bc71-af2eab9a0780'::uuid
        )
    );
$$;

REVOKE ALL ON FUNCTION public.current_user_can_access_internal_pricing() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.current_user_can_access_internal_pricing() TO authenticated, service_role;

-- 1. Tighten crm_inquiry_pricing_options RLS (Owner + Admin only)
DROP POLICY IF EXISTS pricing_options_read ON public.crm_inquiry_pricing_options;
DROP POLICY IF EXISTS pricing_options_insert ON public.crm_inquiry_pricing_options;
DROP POLICY IF EXISTS pricing_options_update ON public.crm_inquiry_pricing_options;
DROP POLICY IF EXISTS pricing_options_delete ON public.crm_inquiry_pricing_options;

CREATE POLICY pricing_options_read
  ON public.crm_inquiry_pricing_options
  FOR SELECT
  TO authenticated, service_role
  USING (public.current_user_can_access_internal_pricing());

CREATE POLICY pricing_options_insert
  ON public.crm_inquiry_pricing_options
  FOR INSERT
  TO authenticated, service_role
  WITH CHECK (public.current_user_can_access_internal_pricing());

CREATE POLICY pricing_options_update
  ON public.crm_inquiry_pricing_options
  FOR UPDATE
  TO authenticated, service_role
  USING (public.current_user_can_access_internal_pricing())
  WITH CHECK (public.current_user_can_access_internal_pricing());

CREATE POLICY pricing_options_delete
  ON public.crm_inquiry_pricing_options
  FOR DELETE
  TO authenticated, service_role
  USING (public.current_user_can_access_internal_pricing());

-- 2. Tighten kunal_ai_email_reviews RLS (Owner + Admin only; remove manager)
DROP POLICY IF EXISTS kunal_ai_reviews_select ON public.kunal_ai_email_reviews;
DROP POLICY IF EXISTS kunal_ai_reviews_insert ON public.kunal_ai_email_reviews;
DROP POLICY IF EXISTS kunal_ai_reviews_update ON public.kunal_ai_email_reviews;

CREATE POLICY kunal_ai_reviews_select
  ON public.kunal_ai_email_reviews
  FOR SELECT
  TO authenticated
  USING (public.current_user_can_access_internal_pricing());

CREATE POLICY kunal_ai_reviews_insert
  ON public.kunal_ai_email_reviews
  FOR INSERT
  TO authenticated
  WITH CHECK (public.current_user_can_access_internal_pricing());

CREATE POLICY kunal_ai_reviews_update
  ON public.kunal_ai_email_reviews
  FOR UPDATE
  TO authenticated
  USING (public.current_user_can_access_internal_pricing())
  WITH CHECK (public.current_user_can_access_internal_pricing());

-- 3. Tighten pricing_ledger RLS (Owner + Admin only; remove manager)
DROP POLICY IF EXISTS pricing_ledger_read ON public.pricing_ledger;
DROP POLICY IF EXISTS pricing_ledger_insert ON public.pricing_ledger;
DROP POLICY IF EXISTS pricing_ledger_update ON public.pricing_ledger;

CREATE POLICY pricing_ledger_read
  ON public.pricing_ledger
  FOR SELECT
  TO authenticated
  USING (public.current_user_can_access_internal_pricing());

CREATE POLICY pricing_ledger_insert
  ON public.pricing_ledger
  FOR INSERT
  TO authenticated
  WITH CHECK (public.current_user_can_access_internal_pricing());

CREATE POLICY pricing_ledger_update
  ON public.pricing_ledger
  FOR UPDATE
  TO authenticated
  USING (public.current_user_can_access_internal_pricing())
  WITH CHECK (public.current_user_can_access_internal_pricing());

-- 4. Guard save_crm_inquiry_pricing_options RPC & lock down private impl
CREATE OR REPLACE FUNCTION public.save_crm_inquiry_pricing_options(
  p_inquiry_id uuid,
  p_options jsonb,
  p_selected_option_id uuid DEFAULT NULL::uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
BEGIN
  IF NOT public.current_user_can_access_internal_pricing() THEN
    RAISE EXCEPTION 'Forbidden: internal pricing access is restricted to owner and admin'
      USING ERRCODE = '42501';
  END IF;

  RETURN private.save_crm_inquiry_pricing_options_impl_205992(
    p_inquiry_id,
    p_options,
    p_selected_option_id
  );
END;
$$;

REVOKE ALL ON FUNCTION public.save_crm_inquiry_pricing_options(uuid, jsonb, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.save_crm_inquiry_pricing_options(uuid, jsonb, uuid) TO authenticated, service_role;

REVOKE ALL ON FUNCTION private.save_crm_inquiry_pricing_options_impl_205992(uuid, jsonb, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.save_crm_inquiry_pricing_options_impl_205992(uuid, jsonb, uuid) TO service_role;

-- 5. Restricted customer-facing quote options RPC (no internal costs, suppliers, or unapproved options)
CREATE OR REPLACE FUNCTION public.get_approved_customer_quote_options(
  p_inquiry_ids uuid[]
)
RETURNS TABLE (
  id uuid,
  inquiry_id uuid,
  offered_make text,
  selling_price numeric,
  selling_currency text,
  include_in_customer_quote boolean,
  is_selected boolean,
  specification text
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NOT (
    auth.role() = 'service_role'
    OR EXISTS (
      SELECT 1
      FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND COALESCE(up.is_active, true) = true
        AND up.role IN ('admin', 'sales', 'manager')
    )
  ) THEN
    RAISE EXCEPTION 'Forbidden: CRM quote access required'
      USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  SELECT
    o.id,
    o.inquiry_id,
    o.offered_make,
    o.selling_price,
    o.selling_currency,
    o.include_in_customer_quote,
    o.is_selected,
    o.specification
  FROM public.crm_inquiry_pricing_options o
  JOIN public.crm_inquiries i ON i.id = o.inquiry_id
  WHERE o.inquiry_id = ANY(COALESCE(p_inquiry_ids, ARRAY[]::uuid[]))
    AND o.include_in_customer_quote = true
    AND o.selling_price IS NOT NULL
    AND o.selling_price > 0
    AND i.price_ready = true
  ORDER BY o.inquiry_id, o.is_selected DESC, o.created_at ASC;
END;
$$;

REVOKE ALL ON FUNCTION public.get_approved_customer_quote_options(uuid[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_approved_customer_quote_options(uuid[]) TO authenticated, service_role;
