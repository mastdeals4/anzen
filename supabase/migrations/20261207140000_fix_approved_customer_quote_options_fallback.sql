-- Fix get_approved_customer_quote_options(uuid[]) so inquiries with price_ready = true
-- and an accepted/selected pricing option (selling_price > 0) still return their
-- customer-facing offered_make and selling_price even if include_in_customer_quote was
-- left false on that selected option.
--
-- Strictly preserves internal pricing isolation: never returns supplier, source_price,
-- landed_cost_usd, or options for inquiries where price_ready is false.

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
    AND o.selling_price IS NOT NULL
    AND o.selling_price > 0
    AND i.price_ready = true
    AND (
      o.include_in_customer_quote = true
      OR (
        NOT EXISTS (
          SELECT 1
          FROM public.crm_inquiry_pricing_options o2
          WHERE o2.inquiry_id = o.inquiry_id
            AND o2.include_in_customer_quote = true
            AND o2.selling_price IS NOT NULL
            AND o2.selling_price > 0
        )
        AND (
          o.id = i.accepted_pricing_option_id
          OR o.is_accepted = true
          OR o.is_selected = true
        )
      )
    )
  ORDER BY o.inquiry_id,
           (o.id = i.accepted_pricing_option_id) DESC NULLS LAST,
           o.is_accepted DESC,
           o.is_selected DESC,
           o.created_at ASC;
END;
$$;

REVOKE ALL ON FUNCTION public.get_approved_customer_quote_options(uuid[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_approved_customer_quote_options(uuid[]) TO authenticated, service_role;
