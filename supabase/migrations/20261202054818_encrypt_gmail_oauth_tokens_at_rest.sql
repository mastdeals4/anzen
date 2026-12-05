
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM vault.secrets WHERE name = 'gmail_oauth_encryption_key'
  ) THEN
    PERFORM vault.create_secret(
      encode(extensions.gen_random_bytes(48), 'hex'),
      'gmail_oauth_encryption_key',
      'Application-level encryption key for stored Gmail OAuth access and refresh tokens'
    );
  END IF;
END $$;

CREATE OR REPLACE FUNCTION private.encrypt_gmail_connection_oauth_tokens()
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
  WHERE name = 'gmail_oauth_encryption_key'
  LIMIT 1;

  IF v_key IS NULL OR length(v_key) < 48 THEN
    RAISE EXCEPTION 'Gmail token encryption key is missing or invalid';
  END IF;

  IF NEW.access_token IS NOT NULL AND left(NEW.access_token, 7) <> 'enc:v1:' THEN
    NEW.access_token := 'enc:v1:' || encode(
      extensions.pgp_sym_encrypt(NEW.access_token, v_key),
      'base64'
    );
  END IF;

  IF NEW.refresh_token IS NOT NULL AND left(NEW.refresh_token, 7) <> 'enc:v1:' THEN
    NEW.refresh_token := 'enc:v1:' || encode(
      extensions.pgp_sym_encrypt(NEW.refresh_token, v_key),
      'base64'
    );
  END IF;

  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION private.encrypt_gmail_connection_oauth_tokens()
  FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS trg_encrypt_gmail_connection_oauth_tokens
  ON public.gmail_connections;

CREATE TRIGGER trg_encrypt_gmail_connection_oauth_tokens
BEFORE INSERT OR UPDATE OF access_token, refresh_token
ON public.gmail_connections
FOR EACH ROW
EXECUTE FUNCTION private.encrypt_gmail_connection_oauth_tokens();

CREATE OR REPLACE FUNCTION public.get_gmail_connection_secret(
  p_connection_id uuid DEFAULT NULL,
  p_user_id uuid DEFAULT NULL
)
RETURNS TABLE(
  id uuid,
  user_id uuid,
  email_address text,
  access_token text,
  refresh_token text,
  access_token_expires_at timestamptz,
  is_connected boolean,
  sync_enabled boolean,
  last_sync timestamptz,
  sync_frequency_minutes integer
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, extensions, vault, pg_temp
AS $function$
DECLARE
  v_key text;
BEGIN
  IF auth.role() <> 'service_role' THEN
    IF auth.uid() IS NULL THEN
      RAISE EXCEPTION 'Not authenticated';
    END IF;

    IF p_connection_id IS NULL AND p_user_id IS NULL THEN
      RAISE EXCEPTION 'A connection_id or user_id must be provided';
    END IF;

    IF p_user_id IS NOT NULL AND p_user_id <> auth.uid() THEN
      RAISE EXCEPTION 'Forbidden';
    END IF;

    IF p_user_id IS NULL AND p_connection_id IS NOT NULL AND NOT EXISTS (
      SELECT 1
      FROM public.gmail_connections gc
      WHERE gc.id = p_connection_id
        AND gc.user_id = auth.uid()
    ) THEN
      RAISE EXCEPTION 'Forbidden';
    END IF;
  END IF;

  SELECT decrypted_secret
    INTO v_key
  FROM vault.decrypted_secrets
  WHERE name = 'gmail_oauth_encryption_key'
  LIMIT 1;

  IF v_key IS NULL OR length(v_key) < 48 THEN
    RAISE EXCEPTION 'Gmail token decryption key unavailable';
  END IF;

  UPDATE public.gmail_connections gc
  SET token_accessed_at = now()
  WHERE (p_connection_id IS NULL OR gc.id = p_connection_id)
    AND (p_user_id IS NULL OR gc.user_id = p_user_id)
    AND gc.is_connected = true;

  RETURN QUERY
  SELECT
    gc.id,
    gc.user_id,
    gc.email_address,
    CASE
      WHEN gc.access_token IS NULL THEN NULL
      WHEN left(gc.access_token, 7) = 'enc:v1:' THEN
        extensions.pgp_sym_decrypt(
          decode(substr(gc.access_token, 8), 'base64'),
          v_key
        )
      ELSE NULL
    END AS access_token,
    CASE
      WHEN gc.refresh_token IS NULL THEN NULL
      WHEN left(gc.refresh_token, 7) = 'enc:v1:' THEN
        extensions.pgp_sym_decrypt(
          decode(substr(gc.refresh_token, 8), 'base64'),
          v_key
        )
      ELSE NULL
    END AS refresh_token,
    gc.access_token_expires_at,
    gc.is_connected,
    gc.sync_enabled,
    gc.last_sync,
    gc.sync_frequency_minutes
  FROM public.gmail_connections gc
  WHERE (p_connection_id IS NULL OR gc.id = p_connection_id)
    AND (p_user_id IS NULL OR gc.user_id = p_user_id)
    AND gc.is_connected = true;
END;
$function$;

REVOKE ALL ON FUNCTION public.get_gmail_connection_secret(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_gmail_connection_secret(uuid, uuid)
  TO authenticated, service_role;

UPDATE public.gmail_connections
SET access_token = access_token,
    refresh_token = refresh_token
WHERE access_token IS NOT NULL OR refresh_token IS NOT NULL;
;
