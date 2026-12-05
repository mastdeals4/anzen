BEGIN;

CREATE OR REPLACE FUNCTION public._sec_check_crm_admin_role()
RETURNS void
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
BEGIN
  IF auth.role() = 'service_role' THEN RETURN; END IF;
  IF auth.uid() IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.user_profiles up
    WHERE up.id = auth.uid()
      AND up.is_active = true
      AND up.role IN ('admin', 'manager', 'accounts')
  ) THEN
    RAISE EXCEPTION 'Permission denied: CRM administration access is required';
  END IF;
END;
$function$;
REVOKE ALL ON FUNCTION public._sec_check_crm_admin_role() FROM PUBLIC, anon, authenticated;


CREATE OR REPLACE FUNCTION public.get_company_profile_reference_counts()
 RETURNS TABLE(profile_id uuid, ref_count bigint)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
#variable_conflict use_column
BEGIN
  PERFORM public._sec_check_admin_accounts_role();
  RETURN QUERY
  WITH refs AS (
    SELECT NULLIF(company_snapshot->>'id','')::uuid AS pid FROM sales_invoices     WHERE company_snapshot ? 'id'
    UNION ALL SELECT NULLIF(company_snapshot->>'id','')::uuid FROM delivery_challans  WHERE company_snapshot ? 'id'
    UNION ALL SELECT NULLIF(company_snapshot->>'id','')::uuid FROM credit_notes      WHERE company_snapshot ? 'id'
    UNION ALL SELECT NULLIF(company_snapshot->>'id','')::uuid FROM material_returns  WHERE company_snapshot ? 'id'
    UNION ALL SELECT NULLIF(company_snapshot->>'id','')::uuid FROM stock_rejections  WHERE company_snapshot ? 'id'
    UNION ALL SELECT NULLIF(company_snapshot->>'id','')::uuid FROM purchase_orders   WHERE company_snapshot ? 'id'
    UNION ALL SELECT NULLIF(company_snapshot->>'id','')::uuid FROM payment_vouchers  WHERE company_snapshot ? 'id'
    UNION ALL SELECT NULLIF(company_snapshot->>'id','')::uuid FROM receipt_vouchers  WHERE company_snapshot ? 'id'
    UNION ALL SELECT NULLIF(company_snapshot->>'id','')::uuid FROM purchase_invoices WHERE company_snapshot ? 'id'
    UNION ALL SELECT NULLIF(company_snapshot->>'id','')::uuid FROM sales_orders      WHERE company_snapshot ? 'id'
  )
  SELECT pid AS profile_id, count(*)::bigint AS ref_count
  FROM refs
  WHERE pid IS NOT NULL
  GROUP BY pid;
END;
$function$;

CREATE OR REPLACE FUNCTION public.get_crm_document_bank_stats()
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'storage'
AS $function$
DECLARE
  result jsonb;
BEGIN
  PERFORM public._sec_check_crm_admin_role();
  SELECT jsonb_build_object(
    'total_documents', (SELECT COUNT(*) FROM crm_product_documents),
    'total_document_bytes', (SELECT COALESCE(SUM(file_size), 0) FROM crm_product_documents),
    'temp_count', (SELECT COUNT(*) FROM crm_product_documents WHERE lifecycle_status = 'TEMP'),
    'reviewed_count', (SELECT COUNT(*) FROM crm_product_documents WHERE lifecycle_status = 'REVIEWED'),
    'banked_count', (SELECT COUNT(*) FROM crm_product_documents WHERE lifecycle_status = 'BANKED'),
    'archived_count', (SELECT COUNT(*) FROM crm_product_documents WHERE lifecycle_status = 'ARCHIVED'),
    'bucket_total_objects', (SELECT COUNT(*) FROM storage.objects WHERE bucket_id = 'crm-documents'),
    'bucket_total_bytes', (SELECT COALESCE(SUM((metadata->>'size')::bigint), 0) FROM storage.objects WHERE bucket_id = 'crm-documents'),
    'unlinked_objects_count', (
      SELECT COUNT(*) 
      FROM storage.objects so 
      LEFT JOIN crm_product_documents cpd ON so.bucket_id = 'crm-documents' AND so.name = cpd.storage_path 
      WHERE so.bucket_id = 'crm-documents' AND cpd.id IS NULL
    ),
    'unlinked_objects_bytes', (
      SELECT COALESCE(SUM((so.metadata->>'size')::bigint), 0) 
      FROM storage.objects so 
      LEFT JOIN crm_product_documents cpd ON so.bucket_id = 'crm-documents' AND so.name = cpd.storage_path 
      WHERE so.bucket_id = 'crm-documents' AND cpd.id IS NULL
    ),
    'permanent_count', (SELECT COUNT(*) FROM crm_product_documents WHERE lifecycle_status = 'BANKED'),
    'linked_inquiry_count', (SELECT COUNT(*) FROM crm_product_documents WHERE inquiry_id IS NOT NULL),
    'linked_pricing_option_count', (SELECT COUNT(*) FROM crm_product_documents WHERE pricing_option_id IS NOT NULL)
  ) INTO result;
  RETURN result;
END;
$function$;

CREATE OR REPLACE FUNCTION public.get_crm_unlinked_storage_objects()
 RETURNS TABLE(id text, name text, size_bytes bigint, mime_type text, created_at timestamp with time zone, folder text, detected_reference text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'storage'
AS $function$
      BEGIN
        PERFORM public._sec_check_crm_admin_role();
        RETURN QUERY
        SELECT 
          so.id::text,
          so.name,
          COALESCE((so.metadata->>'size')::bigint, 0) AS size_bytes,
          COALESCE(so.metadata->>'mimetype', 'unknown') AS mime_type,
          so.created_at,
          split_part(so.name, '/', 1) AS folder,
          CASE
            WHEN so.name LIKE 'bulk-email/%' THEN 'bulk_email_campaigns'
            WHEN so.name LIKE 'requirement-documents/%' THEN 'import_requirements'
            WHEN so.name LIKE 'whatsapp/%' THEN 'whatsapp_messaging'
            ELSE 'unreferenced'
          END AS detected_reference
        FROM storage.objects so
        LEFT JOIN crm_product_documents cpd 
          ON so.bucket_id = 'crm-documents' AND so.name = cpd.storage_path
        WHERE so.bucket_id = 'crm-documents'
          AND cpd.id IS NULL
        ORDER BY size_bytes DESC;
      END;
      $function$;
COMMIT;;
