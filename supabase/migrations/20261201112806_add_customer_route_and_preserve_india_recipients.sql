-- =============================================================================
-- Migration: 20261201112806_add_customer_route_and_preserve_india_recipients
-- Purpose:
--   1. Extend sourcing_email_recipients_route_chk to allow 'customer'.
--   2. Seed an empty 'customer' route row idempotently (ON CONFLICT DO NOTHING).
--   3. Preserve 'devansh@shubham.co.in' in route = 'india' to_emails only if not
--      already present (case-insensitive), without replacing existing arrays,
--      creating duplicates, or resetting updated_by.
-- =============================================================================

DO $$
BEGIN
  -- 1. Extend route CHECK constraint idempotently to include 'customer'
  ALTER TABLE public.sourcing_email_recipients
    DROP CONSTRAINT IF EXISTS sourcing_email_recipients_route_chk;

  ALTER TABLE public.sourcing_email_recipients
    ADD CONSTRAINT sourcing_email_recipients_route_chk
    CHECK (route = ANY (ARRAY['india'::text, 'china'::text, 'local'::text, 'customer'::text]));

  -- 2. Seed empty 'customer' route row if absent
  INSERT INTO public.sourcing_email_recipients (route, to_emails, cc_emails, bcc_emails)
  VALUES ('customer', ARRAY[]::text[], ARRAY[]::text[], ARRAY[]::text[])
  ON CONFLICT (route) DO NOTHING;

  -- 3. Preserve 'devansh@shubham.co.in' in India To list without duplicating or overwriting
  UPDATE public.sourcing_email_recipients
  SET to_emails = array_append(COALESCE(to_emails, ARRAY[]::text[]), 'devansh@shubham.co.in'),
      updated_at = now()
  WHERE route = 'india'
    AND NOT EXISTS (
      SELECT 1
      FROM unnest(COALESCE(to_emails, ARRAY[]::text[])) AS existing_email
      WHERE lower(btrim(existing_email)) = 'devansh@shubham.co.in'
    );
END;
$$;
