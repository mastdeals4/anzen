
ALTER POLICY "Admins can manage tax period amendments"
ON public.tax_period_amendment_authorizations
USING (
  EXISTS (
    SELECT 1
    FROM public.user_profiles up
    WHERE up.id = (SELECT auth.uid())
      AND up.role IN ('admin', 'super_admin')
  )
  OR (SELECT current_setting('request.jwt.claim.role', true)) = 'service_role'
);
;
