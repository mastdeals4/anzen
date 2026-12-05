
BEGIN;

-- Users must not be able to delete their own authorization profile.
-- The auth.users row would remain, creating a confusing/orphaned login.
DROP POLICY IF EXISTS "Users can delete own profile" ON public.user_profiles;

-- Keep self-service updates limited to harmless preferences. All identity,
-- email, role, activation and username changes go through admin workflows.
DROP POLICY IF EXISTS "Users can update own profile" ON public.user_profiles;
CREATE POLICY user_profiles_update_own_preferences
  ON public.user_profiles
  FOR UPDATE TO authenticated
  USING (id = (SELECT auth.uid()))
  WITH CHECK (id = (SELECT auth.uid()));

REVOKE UPDATE ON TABLE public.user_profiles FROM authenticated;
GRANT UPDATE (language, notifications_read_at)
  ON TABLE public.user_profiles TO authenticated;

-- New profiles are created by the auth.users trigger as ordinary Sales users.
-- The direct self-insert path must not be usable to self-assign a privileged role.
DROP POLICY IF EXISTS "Allow profile creation" ON public.user_profiles;
CREATE POLICY user_profiles_self_insert_sales_only
  ON public.user_profiles
  FOR INSERT TO authenticated
  WITH CHECK (
    id = (SELECT auth.uid())
    AND role = 'sales'
    AND COALESCE(is_active, true) = true
    AND lower(trim(email)) = lower(trim(COALESCE(auth.jwt() ->> 'email', '')))
  );

COMMIT;
;
