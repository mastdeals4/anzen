
BEGIN;

CREATE OR REPLACE FUNCTION public.guard_universal_document_review_fields()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
DECLARE
  v_role text;
  v_active boolean;
BEGIN
  IF COALESCE((SELECT auth.jwt()) ->> 'role', '') = 'service_role' THEN
    RETURN NEW;
  END IF;

  IF NEW.created_by IS DISTINCT FROM OLD.created_by THEN
    RAISE EXCEPTION 'Document creator cannot be changed';
  END IF;

  SELECT up.role, up.is_active
    INTO v_role, v_active
  FROM public.user_profiles up
  WHERE up.id = (SELECT auth.uid());

  IF COALESCE(v_active, false) IS NOT TRUE THEN
    RAISE EXCEPTION 'Active user profile required';
  END IF;

  IF (
    NEW.lifecycle_status IS DISTINCT FROM OLD.lifecycle_status
    OR NEW.reviewed_by IS DISTINCT FROM OLD.reviewed_by
    OR NEW.reviewed_at IS DISTINCT FROM OLD.reviewed_at
    OR NEW.is_confidential IS DISTINCT FROM OLD.is_confidential
  ) AND v_role NOT IN ('admin', 'manager') THEN
    RAISE EXCEPTION 'Only Admin or Manager can change document review status or confidentiality';
  END IF;

  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS guard_universal_document_review_fields ON public.universal_documents;
CREATE TRIGGER guard_universal_document_review_fields
  BEFORE UPDATE ON public.universal_documents
  FOR EACH ROW
  EXECUTE FUNCTION public.guard_universal_document_review_fields();

-- Document headers: new records must be owned by the caller, created in TEMP
-- status, and use allowed operational roles. Only Admin/Manager may create
-- confidential records or promote them later via the review trigger.
DROP POLICY IF EXISTS universal_documents_insert_policy ON public.universal_documents;
CREATE POLICY universal_documents_insert_policy
  ON public.universal_documents
  FOR INSERT TO authenticated
  WITH CHECK (
    created_by = (SELECT auth.uid())
    AND lifecycle_status = 'TEMP'
    AND reviewed_by IS NULL
    AND reviewed_at IS NULL
    AND EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.is_active = true
        AND up.role IN ('admin', 'manager', 'accounts', 'sales', 'warehouse')
        AND (
          is_confidential = false
          OR up.role IN ('admin', 'manager')
        )
    )
  );

DROP POLICY IF EXISTS universal_documents_read_policy ON public.universal_documents;
CREATE POLICY universal_documents_read_policy
  ON public.universal_documents
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.is_active = true
    )
    AND (
      NOT is_confidential
      OR created_by = (SELECT auth.uid())
      OR EXISTS (
        SELECT 1 FROM public.user_profiles up
        WHERE up.id = (SELECT auth.uid())
          AND up.is_active = true
          AND up.role IN ('admin', 'manager')
      )
    )
  );

DROP POLICY IF EXISTS universal_documents_update_policy ON public.universal_documents;
CREATE POLICY universal_documents_update_policy
  ON public.universal_documents
  FOR UPDATE TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.is_active = true
    )
    AND (
      created_by = (SELECT auth.uid())
      OR EXISTS (
        SELECT 1 FROM public.user_profiles up
        WHERE up.id = (SELECT auth.uid())
          AND up.is_active = true
          AND up.role IN ('admin', 'manager', 'sales')
      )
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.is_active = true
    )
    AND (
      created_by = (SELECT auth.uid())
      OR EXISTS (
        SELECT 1 FROM public.user_profiles up
        WHERE up.id = (SELECT auth.uid())
          AND up.is_active = true
          AND up.role IN ('admin', 'manager', 'sales')
      )
    )
  );

DROP POLICY IF EXISTS universal_documents_delete_policy ON public.universal_documents;
CREATE POLICY universal_documents_delete_policy
  ON public.universal_documents
  FOR DELETE TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.is_active = true
    )
    AND (
      EXISTS (
        SELECT 1 FROM public.user_profiles up
        WHERE up.id = (SELECT auth.uid())
          AND up.is_active = true
          AND up.role IN ('admin', 'manager')
      )
      OR (
        created_by = (SELECT auth.uid())
        AND lifecycle_status = 'TEMP'
      )
    )
  );

-- Versions must belong to the authenticated uploader and an accessible
-- non-confidential document (or the caller's own/Admin-managed document).
DROP POLICY IF EXISTS universal_document_versions_insert_policy ON public.universal_document_versions;
CREATE POLICY universal_document_versions_insert_policy
  ON public.universal_document_versions
  FOR INSERT TO authenticated
  WITH CHECK (
    uploaded_by = (SELECT auth.uid())
    AND EXISTS (
      SELECT 1
      FROM public.user_profiles up
      JOIN public.universal_documents d
        ON d.id = universal_document_versions.document_id
      WHERE up.id = (SELECT auth.uid())
        AND up.is_active = true
        AND up.role IN ('admin', 'manager', 'accounts', 'sales', 'warehouse')
        AND (
          NOT d.is_confidential
          OR d.created_by = up.id
          OR up.role IN ('admin', 'manager')
        )
    )
  );

DROP POLICY IF EXISTS universal_document_versions_read_policy ON public.universal_document_versions;
CREATE POLICY universal_document_versions_read_policy
  ON public.universal_document_versions
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM public.user_profiles up
      JOIN public.universal_documents d
        ON d.id = universal_document_versions.document_id
      WHERE up.id = (SELECT auth.uid())
        AND up.is_active = true
        AND (
          NOT d.is_confidential
          OR d.created_by = up.id
          OR up.role IN ('admin', 'manager')
        )
    )
  );

DROP POLICY IF EXISTS universal_document_versions_update_policy ON public.universal_document_versions;
CREATE POLICY universal_document_versions_update_policy
  ON public.universal_document_versions
  FOR UPDATE TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM public.user_profiles up
      JOIN public.universal_documents d
        ON d.id = universal_document_versions.document_id
      WHERE up.id = (SELECT auth.uid())
        AND up.is_active = true
        AND (
          uploaded_by = up.id
          OR up.role IN ('admin', 'manager')
        )
        AND (
          NOT d.is_confidential
          OR d.created_by = up.id
          OR up.role IN ('admin', 'manager')
        )
    )
  )
  WITH CHECK (
    uploaded_by = (SELECT auth.uid())
    OR EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.is_active = true
        AND up.role IN ('admin', 'manager')
    )
  );

DROP POLICY IF EXISTS universal_document_versions_delete_policy ON public.universal_document_versions;
CREATE POLICY universal_document_versions_delete_policy
  ON public.universal_document_versions
  FOR DELETE TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.is_active = true
        AND up.role IN ('admin', 'manager')
    )
  );

-- Links must be created by the caller and attached only to a document the
-- caller is allowed to access.
DROP POLICY IF EXISTS universal_document_links_insert_policy ON public.universal_document_links;
CREATE POLICY universal_document_links_insert_policy
  ON public.universal_document_links
  FOR INSERT TO authenticated
  WITH CHECK (
    created_by = (SELECT auth.uid())
    AND EXISTS (
      SELECT 1
      FROM public.user_profiles up
      JOIN public.universal_documents d
        ON d.id = universal_document_links.document_id
      WHERE up.id = (SELECT auth.uid())
        AND up.is_active = true
        AND up.role IN ('admin', 'manager', 'accounts', 'sales', 'warehouse')
        AND (
          NOT d.is_confidential
          OR d.created_by = up.id
          OR up.role IN ('admin', 'manager')
        )
    )
  );

DROP POLICY IF EXISTS universal_document_links_read_policy ON public.universal_document_links;
CREATE POLICY universal_document_links_read_policy
  ON public.universal_document_links
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM public.user_profiles up
      JOIN public.universal_documents d
        ON d.id = universal_document_links.document_id
      WHERE up.id = (SELECT auth.uid())
        AND up.is_active = true
        AND (
          NOT d.is_confidential
          OR d.created_by = up.id
          OR up.role IN ('admin', 'manager')
        )
    )
  );

DROP POLICY IF EXISTS universal_document_links_update_policy ON public.universal_document_links;
CREATE POLICY universal_document_links_update_policy
  ON public.universal_document_links
  FOR UPDATE TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM public.user_profiles up
      JOIN public.universal_documents d
        ON d.id = universal_document_links.document_id
      WHERE up.id = (SELECT auth.uid())
        AND up.is_active = true
        AND (
          created_by = up.id
          OR up.role IN ('admin', 'manager', 'sales')
        )
        AND (
          NOT d.is_confidential
          OR d.created_by = up.id
          OR up.role IN ('admin', 'manager')
        )
    )
  )
  WITH CHECK (
    created_by = (SELECT auth.uid())
    AND EXISTS (
      SELECT 1
      FROM public.user_profiles up
      JOIN public.universal_documents d
        ON d.id = universal_document_links.document_id
      WHERE up.id = (SELECT auth.uid())
        AND up.is_active = true
        AND up.role IN ('admin', 'manager', 'sales', 'warehouse', 'accounts')
        AND (
          NOT d.is_confidential
          OR d.created_by = up.id
          OR up.role IN ('admin', 'manager')
        )
    )
  );

DROP POLICY IF EXISTS universal_document_links_delete_policy ON public.universal_document_links;
CREATE POLICY universal_document_links_delete_policy
  ON public.universal_document_links
  FOR DELETE TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.is_active = true
        AND up.role IN ('admin', 'manager', 'sales')
    )
  );

COMMIT;
;
