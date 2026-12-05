
CREATE OR REPLACE FUNCTION private.assert_active_user_roles(
  p_roles text[] DEFAULT NULL,
  p_allow_finance_permission boolean DEFAULT false
)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
DECLARE
  v_user_id uuid := auth.uid();
  v_role text;
BEGIN
  -- Explicit privileged service JWTs are trusted; SQL/cron maintenance runs
  -- without a user identity and remains trusted only in postgres-owned sessions.
  IF auth.role() IN ('service_role', 'reporting_ai_role')
     OR (v_user_id IS NULL AND session_user IN ('postgres', 'supabase_admin')) THEN
    RETURN true;
  END IF;

  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'Not authenticated' USING ERRCODE = '42501';
  END IF;

  SELECT up.role
    INTO v_role
    FROM public.user_profiles up
   WHERE up.id = v_user_id
     AND up.is_active = true;

  IF v_role IS NULL THEN
    RAISE EXCEPTION 'Permission denied: an active user profile is required'
      USING ERRCODE = '42501';
  END IF;

  IF p_roles IS NULL OR v_role = ANY(p_roles) THEN
    RETURN true;
  END IF;

  IF p_allow_finance_permission AND EXISTS (
    SELECT 1
      FROM public.user_permissions permission
     WHERE permission.user_id = v_user_id
       AND permission.module = 'finance'
       AND permission.can_access = true
  ) THEN
    RETURN true;
  END IF;

  RAISE EXCEPTION 'Permission denied for active role %', v_role
    USING ERRCODE = '42501';
END;
$function$;

REVOKE ALL ON FUNCTION private.assert_active_user_roles(text[], boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION private.assert_active_user_roles(text[], boolean)
  TO authenticated, service_role, reporting_ai_role;
;
