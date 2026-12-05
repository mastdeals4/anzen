
BEGIN;

-- Read-only applies to every inactive profile as well as the CA Auditor.
-- Service-role backend calls keep their existing bypass.
CREATE OR REPLACE FUNCTION public.is_read_only_user()
RETURNS boolean
LANGUAGE plpgsql
STABLE
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
DECLARE
  v_role text;
  v_active boolean;
BEGIN
  IF COALESCE((SELECT auth.jwt()) ->> 'role', '') = 'service_role' THEN
    RETURN false;
  END IF;

  SELECT up.role, up.is_active
    INTO v_role, v_active
  FROM public.user_profiles up
  WHERE up.id = (SELECT auth.uid());

  RETURN COALESCE(v_active, false) IS NOT TRUE
      OR v_role = 'auditor_ca';
END;
$function$;

-- Price-request communication timeline must use the scoped pricing policies.
DROP POLICY IF EXISTS ct_select ON public.communication_timeline;
DROP POLICY IF EXISTS ct_insert ON public.communication_timeline;

-- Customer documents are CRM/Finance evidence. Require the active uploader
-- and bind the upload attribution to that user.
DROP POLICY IF EXISTS "Authenticated users can insert customer documents" ON public.customer_documents;
CREATE POLICY customer_documents_insert_business_roles
  ON public.customer_documents
  FOR INSERT TO authenticated
  WITH CHECK (
    uploaded_by = (SELECT auth.uid())
    AND EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.is_active = true
        AND up.role IN ('admin', 'manager', 'accounts', 'sales')
    )
  );

-- Product file and product technical-document uploads must record the actual
-- caller. Operational users can upload, but cannot spoof another uploader.
DROP POLICY IF EXISTS "Authenticated users can insert product files" ON public.product_files;
CREATE POLICY product_files_insert_active_business_roles
  ON public.product_files
  FOR INSERT TO authenticated
  WITH CHECK (
    uploaded_by = (SELECT auth.uid())
    AND EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.is_active = true
        AND up.role IN ('admin', 'manager', 'accounts', 'sales', 'warehouse')
    )
  );

DROP POLICY IF EXISTS "Authenticated users can upload product documents" ON public.product_documents;
CREATE POLICY product_documents_insert_active_business_roles
  ON public.product_documents
  FOR INSERT TO authenticated
  WITH CHECK (
    uploaded_by = (SELECT auth.uid())
    AND EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.is_active = true
        AND up.role IN ('admin', 'manager', 'accounts', 'sales', 'warehouse')
    )
  );

COMMIT;
;
