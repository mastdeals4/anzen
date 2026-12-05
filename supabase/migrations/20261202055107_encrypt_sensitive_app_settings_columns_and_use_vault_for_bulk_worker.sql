
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM vault.secrets WHERE name='app_settings_secret_encryption_key'
  ) THEN
    PERFORM vault.create_secret(
      encode(extensions.gen_random_bytes(48), 'hex'),
      'app_settings_secret_encryption_key',
      'Application-level encryption key for SMTP and bulk email worker settings'
    );
  END IF;
END $$;

CREATE OR REPLACE FUNCTION private.encrypt_app_settings_secrets()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, extensions, vault, private, pg_temp
AS $function$
DECLARE
  v_key text;
BEGIN
  SELECT decrypted_secret
    INTO v_key
  FROM vault.decrypted_secrets
  WHERE name = 'app_settings_secret_encryption_key'
  LIMIT 1;

  IF v_key IS NULL OR length(v_key) < 48 THEN
    RAISE EXCEPTION 'Application settings encryption key is missing or invalid';
  END IF;

  IF NEW.smtp_password IS NOT NULL AND left(NEW.smtp_password, 7) <> 'enc:v1:' THEN
    NEW.smtp_password := 'enc:v1:' || encode(
      extensions.pgp_sym_encrypt(NEW.smtp_password, v_key),
      'base64'
    );
  END IF;

  IF NEW.bulk_email_worker_secret IS NOT NULL AND left(NEW.bulk_email_worker_secret, 7) <> 'enc:v1:' THEN
    NEW.bulk_email_worker_secret := 'enc:v1:' || encode(
      extensions.pgp_sym_encrypt(NEW.bulk_email_worker_secret, v_key),
      'base64'
    );
  END IF;

  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION private.encrypt_app_settings_secrets()
  FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS trg_encrypt_app_settings_secrets
  ON public.app_settings;

CREATE TRIGGER trg_encrypt_app_settings_secrets
BEFORE INSERT OR UPDATE OF smtp_password, bulk_email_worker_secret
ON public.app_settings
FOR EACH ROW
EXECUTE FUNCTION private.encrypt_app_settings_secrets();

CREATE OR REPLACE FUNCTION public.verify_bulk_email_worker_secret(p_supplied_secret text)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, vault, public, pg_temp
AS $function$
DECLARE
  v_secret text;
BEGIN
  IF p_supplied_secret IS NULL OR length(p_supplied_secret) < 32 THEN
    RETURN false;
  END IF;

  SELECT decrypted_secret
    INTO v_secret
  FROM vault.decrypted_secrets
  WHERE name = 'bulk_email_worker_secret'
  LIMIT 1;

  RETURN v_secret IS NOT NULL AND v_secret = p_supplied_secret;
END;
$function$;

REVOKE ALL ON FUNCTION public.verify_bulk_email_worker_secret(text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.verify_bulk_email_worker_secret(text)
  TO service_role;

CREATE OR REPLACE FUNCTION public.invoke_bulk_email_worker()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, vault, pg_catalog
AS $function$
DECLARE
  v_due_count integer;
  v_worker_url text;
  v_worker_secret text;
BEGIN
  SELECT count(*) INTO v_due_count
  FROM public.bulk_email_campaigns
  WHERE status = 'in_progress'
    AND (next_run_at IS NULL OR next_run_at <= now())
    AND (worker_lock_until IS NULL OR worker_lock_until < now());

  IF v_due_count = 0 THEN
    RETURN;
  END IF;

  SELECT bulk_email_worker_url INTO v_worker_url
  FROM public.app_settings
  LIMIT 1;

  SELECT decrypted_secret INTO v_worker_secret
  FROM vault.decrypted_secrets
  WHERE name = 'bulk_email_worker_secret'
  LIMIT 1;

  IF v_worker_url IS NULL OR v_worker_url = ''
     OR v_worker_secret IS NULL OR length(v_worker_secret) < 32 THEN
    RAISE LOG 'bulk email worker cron skipped: Vault worker secret or URL not configured';
    RETURN;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_net') THEN
    PERFORM net.http_post(
      url := v_worker_url,
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'X-Bulk-Email-Worker-Secret', v_worker_secret
      ),
      body := '{}'::jsonb,
      timeout_milliseconds := 25000
    );
  END IF;
END;
$function$;

UPDATE public.app_settings
SET smtp_password = smtp_password,
    bulk_email_worker_secret = bulk_email_worker_secret
WHERE smtp_password IS NOT NULL OR bulk_email_worker_secret IS NOT NULL;
;
