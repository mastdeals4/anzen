
DO $$
DECLARE
  v_secret text := encode(extensions.gen_random_bytes(48), 'hex');
  v_secret_id uuid;
BEGIN
  SELECT id INTO v_secret_id
  FROM vault.secrets
  WHERE name = 'sapj_agent_secret'
  LIMIT 1;

  IF v_secret_id IS NULL THEN
    PERFORM vault.create_secret(
      v_secret,
      'sapj_agent_secret',
      'Rotated high-entropy secret used only by the scheduled SAPJ Gmail agent',
      NULL
    );
  ELSE
    PERFORM vault.update_secret(
      v_secret_id,
      v_secret,
      'sapj_agent_secret',
      'Rotated high-entropy secret used only by the scheduled SAPJ Gmail agent',
      NULL
    );
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.verify_gmail_agent_cron_secret(p_supplied_secret text)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, vault
AS $function$
  SELECT p_supplied_secret IS NOT NULL
     AND length(p_supplied_secret) >= 48
     AND EXISTS (
       SELECT 1
       FROM vault.decrypted_secrets
       WHERE name = 'sapj_agent_secret'
         AND decrypted_secret = p_supplied_secret
     );
$function$;

REVOKE ALL ON FUNCTION public.verify_gmail_agent_cron_secret(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.verify_gmail_agent_cron_secret(text) TO service_role;

CREATE OR REPLACE FUNCTION public.invoke_sapj_gmail_agent()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, vault, pg_catalog
AS $function$
DECLARE
  v_url text;
  v_agent_secret text;
BEGIN
  SELECT bulk_email_worker_url INTO v_url
  FROM public.app_settings
  LIMIT 1;

  IF v_url IS NOT NULL AND v_url <> '' THEN
    v_url := regexp_replace(v_url, '/functions/v1/.*$', '/functions/v1/sapj-gmail-agent');
  ELSE
    v_url := 'https://dkrtsqienlhpouohmfki.supabase.co/functions/v1/sapj-gmail-agent';
  END IF;

  SELECT decrypted_secret INTO v_agent_secret
  FROM vault.decrypted_secrets
  WHERE name = 'sapj_agent_secret'
  LIMIT 1;

  IF v_agent_secret IS NULL OR length(v_agent_secret) < 48 THEN
    RAISE LOG 'invoke_sapj_gmail_agent: secure worker secret missing or invalid; dispatch skipped';
    RETURN;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_net') THEN
    PERFORM net.http_post(
      url := v_url,
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'X-Agent-Secret', v_agent_secret
      ),
      body := jsonb_build_object(
        'source', 'pg_cron',
        'scheduled', true
      ),
      timeout_milliseconds := 60000
    );
  ELSE
    RAISE LOG 'invoke_sapj_gmail_agent: pg_net extension not enabled, skipping HTTP dispatch';
  END IF;
END;
$function$;

REVOKE ALL ON FUNCTION public.invoke_sapj_gmail_agent() FROM PUBLIC, anon, authenticated;
;
