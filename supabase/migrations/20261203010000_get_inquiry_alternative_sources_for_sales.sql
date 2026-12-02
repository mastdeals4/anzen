-- Provide a restricted, names-only RPC so Sales can view alternative manufacturer
-- options for an inquiry without exposing any internal pricing, supplier costs,
-- landed costs, margins, or unapproved quote prices.

CREATE OR REPLACE FUNCTION public.get_inquiry_alternative_sources(
  p_inquiry_ids uuid[]
)
RETURNS TABLE (
  id uuid,
  inquiry_id uuid,
  offered_make text,
  include_in_customer_quote boolean,
  is_selected boolean,
  specification text,
  availability text,
  origin text,
  is_alternative boolean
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
    RAISE EXCEPTION 'Forbidden: CRM access required'
      USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  SELECT
    o.id,
    o.inquiry_id,
    COALESCE(NULLIF(BTRIM(o.offered_make), ''), NULLIF(BTRIM(o.supplier), ''), 'Unspecified')::text AS offered_make,
    COALESCE(o.include_in_customer_quote, true) AS include_in_customer_quote,
    COALESCE(o.is_selected, false) AS is_selected,
    o.specification,
    o.availability,
    o.origin,
    (
      NULLIF(BTRIM(i.requested_make), '') IS NOT NULL
      AND LOWER(BTRIM(COALESCE(NULLIF(BTRIM(o.offered_make), ''), NULLIF(BTRIM(o.supplier), ''), '')))
          <> LOWER(BTRIM(i.requested_make))
    ) AS is_alternative
  FROM public.crm_inquiry_pricing_options o
  JOIN public.crm_inquiries i ON i.id = o.inquiry_id
  WHERE o.inquiry_id = ANY(COALESCE(p_inquiry_ids, ARRAY[]::uuid[]))
  ORDER BY o.inquiry_id, o.is_selected DESC, o.created_at ASC;
END;
$$;

REVOKE ALL ON FUNCTION public.get_inquiry_alternative_sources(uuid[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_inquiry_alternative_sources(uuid[]) TO authenticated, service_role;
