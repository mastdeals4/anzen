
BEGIN;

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
  );

COMMIT;
;
