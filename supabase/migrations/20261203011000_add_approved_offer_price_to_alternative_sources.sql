-- Extend get_inquiry_alternative_sources(uuid[]) to return ONLY the approved
-- customer-facing selling_price and selling_currency when:
--   1. parent crm_inquiries.price_ready = true
--   2. option include_in_customer_quote = true
--   3. option selling_price > 0
-- Otherwise returns NULL for selling_price and selling_currency.
-- Never exposes source_price, landed_cost_usd, suggested_quote_usd, margin_pct, or remarks.

DROP FUNCTION IF EXISTS public.get_inquiry_alternative_sources(uuid[]);

CREATE FUNCTION public.get_inquiry_alternative_sources(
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
  is_alternative boolean,
  selling_price numeric,
  selling_currency text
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
    ) AS is_alternative,
    CASE
      WHEN i.price_ready = true
        AND COALESCE(o.include_in_customer_quote, true) = true
        AND o.selling_price IS NOT NULL
        AND o.selling_price > 0
      THEN o.selling_price
      ELSE NULL::numeric
    END AS selling_price,
    CASE
      WHEN i.price_ready = true
        AND COALESCE(o.include_in_customer_quote, true) = true
        AND o.selling_price IS NOT NULL
        AND o.selling_price > 0
      THEN COALESCE(NULLIF(BTRIM(o.selling_currency), ''), 'USD')::text
      ELSE NULL::text
    END AS selling_currency
  FROM public.crm_inquiry_pricing_options o
  JOIN public.crm_inquiries i ON i.id = o.inquiry_id
  WHERE o.inquiry_id = ANY(COALESCE(p_inquiry_ids, ARRAY[]::uuid[]))
  ORDER BY o.inquiry_id, o.is_selected DESC, o.created_at ASC;
END;
$$;

REVOKE ALL ON FUNCTION public.get_inquiry_alternative_sources(uuid[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_inquiry_alternative_sources(uuid[]) TO authenticated, service_role;
