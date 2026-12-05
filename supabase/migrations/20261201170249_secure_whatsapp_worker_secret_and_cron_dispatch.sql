-- Create a dedicated random WhatsApp worker secret in Supabase Vault if missing.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM vault.decrypted_secrets
    WHERE name = 'whatsapp_worker_secret'
  ) THEN
    PERFORM vault.create_secret(
      replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''),
      'whatsapp_worker_secret',
      'Dedicated shared secret for the WhatsApp campaign cron worker'
    );
  END IF;
END;
$$;

-- This helper is only callable by the Edge Function's service-role client.
CREATE OR REPLACE FUNCTION public.get_whatsapp_worker_secret()
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $function$
  SELECT ds.decrypted_secret
  FROM vault.decrypted_secrets AS ds
  WHERE ds.name = 'whatsapp_worker_secret'
  LIMIT 1;
$function$;

REVOKE ALL ON FUNCTION public.get_whatsapp_worker_secret() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_whatsapp_worker_secret() TO service_role;

-- Remove the hard-coded fallback. Do not call the Edge Function without a Vault secret.
CREATE OR REPLACE FUNCTION public.invoke_process_whatsapp_campaign()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'extensions'
AS $function$
DECLARE
  v_due_count integer;
  v_worker_url text;
  v_worker_secret text;
BEGIN
  SELECT count(*) INTO v_due_count
  FROM public.whatsapp_campaigns
  WHERE status = 'in_progress'
    AND (next_run_at IS NULL OR next_run_at <= now())
    AND (worker_lock_until IS NULL OR worker_lock_until < now());

  IF v_due_count = 0 THEN
    RETURN;
  END IF;

  SELECT decrypted_secret INTO v_worker_secret
  FROM vault.decrypted_secrets
  WHERE name = 'whatsapp_worker_secret'
  LIMIT 1;

  IF v_worker_secret IS NULL OR length(v_worker_secret) < 32 THEN
    RAISE WARNING 'WhatsApp worker secret is missing or invalid; dispatch skipped';
    RETURN;
  END IF;

  v_worker_url := 'https://dkrtsqienlhpouohmfki.supabase.co/functions/v1/process-whatsapp-campaign';

  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_net') THEN
    PERFORM net.http_post(
      url := v_worker_url,
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'X-WhatsApp-Worker-Secret', v_worker_secret
      ),
      body := jsonb_build_object(
        'source', 'pg_cron',
        'scheduled', true
      ),
      timeout_milliseconds := 25000
    );
  END IF;
END;
$function$;;
