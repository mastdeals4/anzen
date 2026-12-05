-- ============================================================================
-- CRON VAULT SYNC, DAILY INDIA REMINDER RUN LOG & 09:00 WIB SCHEDULE
-- ============================================================================

-- 1. Service-role-only helper to keep Vault secret in sync with Edge Runtime AGENT_SECRET
CREATE OR REPLACE FUNCTION public.sync_cron_vault_secret(p_name text, p_secret text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, vault, extensions
AS $$
DECLARE
  v_existing_id uuid;
BEGIN
  IF p_name IS NULL OR btrim(p_name) = '' OR p_secret IS NULL OR btrim(p_secret) = '' THEN
    RAISE EXCEPTION 'Secret name and value are required';
  END IF;

  SELECT id INTO v_existing_id
  FROM vault.secrets
  WHERE name = p_name
  LIMIT 1;

  IF v_existing_id IS NOT NULL THEN
    PERFORM vault.update_secret(v_existing_id, p_secret, p_name, 'SAPJ internal cron secret');
  ELSE
    PERFORM vault.create_secret(p_secret, p_name, 'SAPJ internal cron secret');
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.sync_cron_vault_secret(text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sync_cron_vault_secret(text, text) TO service_role;

-- 2. Idempotency and audit table for daily consolidated India reminders
CREATE TABLE IF NOT EXISTS public.daily_sourcing_reminder_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_date date NOT NULL,
  route text NOT NULL DEFAULT 'india',
  status text NOT NULL CHECK (status IN ('processing', 'sent', 'skipped_empty', 'failed')),
  item_count integer NOT NULL DEFAULT 0,
  recipient_to text[] NOT NULL DEFAULT '{}'::text[],
  recipient_cc text[] NOT NULL DEFAULT '{}'::text[],
  recipient_bcc text[] NOT NULL DEFAULT '{}'::text[],
  gmail_message_id text,
  error_message text,
  created_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_daily_sourcing_reminder_sent_per_day
  ON public.daily_sourcing_reminder_runs (route, run_date)
  WHERE status = 'sent';

ALTER TABLE public.daily_sourcing_reminder_runs ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Admins and managers can view daily reminder runs" ON public.daily_sourcing_reminder_runs;
CREATE POLICY "Admins and managers can view daily reminder runs"
  ON public.daily_sourcing_reminder_runs
  FOR SELECT
  TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = auth.uid()
        AND up.is_active IS NOT FALSE
        AND up.role IN ('admin', 'manager')
    )
  );

-- 3. Ensure India sourcing_email_recipients has sales@avira.co.id in BCC by default if currently empty
UPDATE public.sourcing_email_recipients
SET bcc_emails = ARRAY['sales@avira.co.id']::text[],
    updated_at = now()
WHERE route = 'india'
  AND (bcc_emails IS NULL OR cardinality(bcc_emails) = 0);

-- 4. Server-side pg_cron -> pg_net dispatcher for 09:00 AM Asia/Jakarta (02:00 UTC)
CREATE OR REPLACE FUNCTION public.invoke_daily_sourcing_reminder()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  v_url text;
  v_vault_secret text;
BEGIN
  SELECT bulk_email_worker_url INTO v_url FROM public.app_settings LIMIT 1;

  IF v_url IS NOT NULL AND v_url <> '' THEN
    v_url := regexp_replace(v_url, '/functions/v1/.*$', '/functions/v1/daily-sourcing-reminder');
  ELSE
    v_url := 'https://dkrtsqienlhpouohmfki.supabase.co/functions/v1/daily-sourcing-reminder';
  END IF;

  SELECT decrypted_secret INTO v_vault_secret
  FROM vault.decrypted_secrets
  WHERE name = 'sapj_agent_secret'
  LIMIT 1;

  IF v_vault_secret IS NULL OR v_vault_secret = '' THEN
    RAISE LOG 'invoke_daily_sourcing_reminder: sapj_agent_secret not found in vault.decrypted_secrets';
    RETURN;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_net') THEN
    PERFORM net.http_post(
      url := v_url,
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'X-Agent-Secret', v_vault_secret
      ),
      body := jsonb_build_object(
        'source', 'pg_cron',
        'scheduled', true,
        'route', 'india'
      ),
      timeout_milliseconds := 60000
    );
  ELSE
    RAISE LOG 'invoke_daily_sourcing_reminder: pg_net extension not enabled, skipping HTTP dispatch';
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.invoke_daily_sourcing_reminder() FROM PUBLIC, anon, authenticated;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
    IF EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'daily-sourcing-reminder-0900-wib') THEN
      PERFORM cron.unschedule('daily-sourcing-reminder-0900-wib');
    END IF;

    -- 09:00 WIB (Asia/Jakarta) = 02:00 UTC daily
    PERFORM cron.schedule(
      'daily-sourcing-reminder-0900-wib',
      '0 2 * * *',
      'SELECT public.invoke_daily_sourcing_reminder();'
    );

    RAISE LOG 'daily-sourcing-reminder-0900-wib scheduled for 09:00 WIB (02:00 UTC)';
  END IF;
END $$;
