-- =============================================================================
-- Migration: 20261204190000_add_crm_sender_display_names
-- Purpose:
--   1. Add nullable `sender_display_name` column to `public.sourcing_email_recipients`.
--   2. Extend `sourcing_email_recipients_route_chk` idempotently to allow
--      'sender_sales' and 'sender_kunal' alongside existing routes.
--   3. Seed default sender display names idempotently:
--      - sender_sales -> 'SAPJ Sales Team' (for sales@avira.co.id)
--      - sender_kunal -> 'Kunal Lunkad'    (for kunal@avira.co.id)
-- =============================================================================

DO $$
BEGIN
  -- 1. Add sender_display_name column if not present
  ALTER TABLE public.sourcing_email_recipients
    ADD COLUMN IF NOT EXISTS sender_display_name text;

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
          'sender_kunal'::text
        ]
      )
    );

  -- 3. Seed default sender display name rows idempotently (preserve any custom edits)
  INSERT INTO public.sourcing_email_recipients (
    route, to_emails, cc_emails, bcc_emails, sender_display_name
  )
  VALUES (
    'sender_sales', ARRAY[]::text[], ARRAY[]::text[], ARRAY[]::text[], 'SAPJ Sales Team'
  )
  ON CONFLICT (route) DO UPDATE
    SET sender_display_name = COALESCE(
      NULLIF(btrim(public.sourcing_email_recipients.sender_display_name), ''),
      EXCLUDED.sender_display_name
    );

  INSERT INTO public.sourcing_email_recipients (
    route, to_emails, cc_emails, bcc_emails, sender_display_name
  )
  VALUES (
    'sender_kunal', ARRAY[]::text[], ARRAY[]::text[], ARRAY[]::text[], 'Kunal Lunkad'
  )
  ON CONFLICT (route) DO UPDATE
    SET sender_display_name = COALESCE(
      NULLIF(btrim(public.sourcing_email_recipients.sender_display_name), ''),
      EXCLUDED.sender_display_name
    );
END;
$$;
