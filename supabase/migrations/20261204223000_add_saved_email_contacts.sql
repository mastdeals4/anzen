-- =============================================================================
-- Migration: 20261204223000_add_saved_email_contacts
-- Purpose:
--   1. Add `saved_contacts jsonb NOT NULL DEFAULT '[]'::jsonb` to
--      `public.sourcing_email_recipients`.
--   2. Extend `sourcing_email_recipients_route_chk` idempotently to allow
--      'saved_contacts' alongside existing routes.
--   3. Seed an empty 'saved_contacts' row idempotently (ON CONFLICT DO NOTHING)
--      without hardcoding any email addresses.
-- =============================================================================

DO $$
BEGIN
  -- 1. Add saved_contacts jsonb column if not present
  ALTER TABLE public.sourcing_email_recipients
    ADD COLUMN IF NOT EXISTS saved_contacts jsonb NOT NULL DEFAULT '[]'::jsonb;

  -- 2. Extend route CHECK constraint idempotently
  ALTER TABLE public.sourcing_email_recipients
    DROP CONSTRAINT IF EXISTS sourcing_email_recipients_route_chk;

  ALTER TABLE public.sourcing_email_recipients
    ADD CONSTRAINT sourcing_email_recipients_route_chk
    CHECK (
      route = ANY (
        ARRAY[
          'india'::text,
          'china'::text,
          'local'::text,
          'customer'::text,
          'sender_sales'::text,
          'sender_kunal'::text,
          'saved_contacts'::text
        ]
      )
    );

  -- 3. Seed empty saved_contacts row idempotently
  INSERT INTO public.sourcing_email_recipients (
    route, to_emails, cc_emails, bcc_emails, saved_contacts
  )
  VALUES (
    'saved_contacts', ARRAY[]::text[], ARRAY[]::text[], ARRAY[]::text[], '[]'::jsonb
  )
  ON CONFLICT (route) DO NOTHING;
END;
$$;
