
ALTER POLICY user_profiles_self_insert_sales_only
ON public.user_profiles
WITH CHECK (
  id = (SELECT auth.uid())
  AND role = 'sales'
  AND COALESCE(is_active, true) = true
  AND lower(trim(email)) = lower(trim(COALESCE((SELECT auth.jwt()) ->> 'email', '')))
);
;
