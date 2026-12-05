-- ============================================================================
-- REVOCABLE PERMANENT TOKEN ACCESS FOR LIVE INDIA SUPPLIER RFQ SPREADSHEET
-- ============================================================================

-- Remove obsolete OTP email allowlist RPC
DROP FUNCTION IF EXISTS public.check_supplier_email_allowed(text);

-- 1. Hash-only revocable supplier access tokens
CREATE TABLE IF NOT EXISTS public.supplier_access_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  route text NOT NULL DEFAULT 'india' CHECK (route IN ('india', 'china', 'local')),
  label text NOT NULL DEFAULT 'India Live RFQ Sheet',
  token_hash text NOT NULL UNIQUE,
  token_prefix text NOT NULL,
  expires_at timestamptz,
  revoked_at timestamptz,
  created_by uuid REFERENCES auth.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz
);

CREATE INDEX IF NOT EXISTS idx_supplier_access_tokens_route_active
  ON public.supplier_access_tokens (route, created_at DESC)
  WHERE revoked_at IS NULL;

ALTER TABLE public.supplier_access_tokens ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Admins manage supplier_access_tokens" ON public.supplier_access_tokens;
CREATE POLICY "Admins manage supplier_access_tokens"
  ON public.supplier_access_tokens
  FOR SELECT
  TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = auth.uid()
        AND up.is_active IS NOT FALSE
        AND up.role = 'admin'
    )
  );

-- 2. Service-role-only Vault helpers so 9:00 AM daily reminder & Admin can retrieve the active permanent link
CREATE OR REPLACE FUNCTION public.store_supplier_rfq_token_in_vault(p_route text, p_token text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, vault, extensions
AS $$
DECLARE
  v_name text := format('%s_supplier_rfq_token', lower(btrim(coalesce(p_route, 'india'))));
  v_existing_id uuid;
BEGIN
  IF p_token IS NULL OR btrim(p_token) = '' THEN
    RAISE EXCEPTION 'Token value is required';
  END IF;

  SELECT id INTO v_existing_id FROM vault.secrets WHERE name = v_name LIMIT 1;
  IF v_existing_id IS NOT NULL THEN
    PERFORM vault.update_secret(v_existing_id, p_token, v_name, 'Permanent supplier RFQ spreadsheet token');
  ELSE
    PERFORM vault.create_secret(p_token, v_name, 'Permanent supplier RFQ spreadsheet token');
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.store_supplier_rfq_token_in_vault(text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.store_supplier_rfq_token_in_vault(text, text) TO service_role;

CREATE OR REPLACE FUNCTION public.clear_supplier_rfq_token_from_vault(p_route text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, vault, extensions
AS $$
DECLARE
  v_name text := format('%s_supplier_rfq_token', lower(btrim(coalesce(p_route, 'india'))));
BEGIN
  DELETE FROM vault.secrets WHERE name = v_name;
END;
$$;

REVOKE ALL ON FUNCTION public.clear_supplier_rfq_token_from_vault(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.clear_supplier_rfq_token_from_vault(text) TO service_role;

CREATE OR REPLACE FUNCTION public.get_active_supplier_rfq_token(p_route text DEFAULT 'india')
RETURNS text
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, vault, extensions
AS $$
DECLARE
  v_route text := lower(btrim(coalesce(p_route, 'india')));
  v_name text := format('%s_supplier_rfq_token', v_route);
  v_raw text;
  v_hash text;
  v_exists boolean;
BEGIN
  SELECT decrypted_secret INTO v_raw
  FROM vault.decrypted_secrets
  WHERE name = v_name
  LIMIT 1;

  IF v_raw IS NULL OR v_raw = '' THEN
    RETURN NULL;
  END IF;

  v_hash := encode(digest(v_raw, 'sha256'), 'hex');
  SELECT EXISTS (
    SELECT 1 FROM public.supplier_access_tokens sat
    WHERE sat.route = v_route
      AND sat.token_hash = v_hash
      AND sat.revoked_at IS NULL
      AND (sat.expires_at IS NULL OR sat.expires_at > now())
  ) INTO v_exists;

  IF NOT v_exists THEN
    RETURN NULL;
  END IF;

  RETURN v_raw;
END;
$$;

REVOKE ALL ON FUNCTION public.get_active_supplier_rfq_token(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_active_supplier_rfq_token(text) TO service_role;
