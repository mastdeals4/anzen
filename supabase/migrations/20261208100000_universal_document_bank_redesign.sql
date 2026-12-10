-- Universal Document Bank Redesign & Safe TEMP Deduplication Migration (Revised)
-- STATUS: PREPARED FOR REVIEW — DO NOT APPLY UNTIL REVIEWED
--
-- Rollback instructions:
--   Run supabase/migrations/20261208100000_universal_document_bank_redesign.rollback.sql
--   1. Restores original universal_documents, versions, links, and crm_product_documents
--      from private.*_backup_20261208 snapshot tables.
--   2. Drops public.universal_document_source_map and added columns on universal_documents.
--   3. Restores prior public.vw_universal_document_bank (with security_invoker = true) and grants.
--   4. Restores prior public.fn_sync_crm_doc_to_universal() trigger function.

BEGIN;

-- Allow migration/rollback execution under postgres/SQL editor alongside service_role
SET LOCAL request.jwt.claims = '{"role":"service_role"}';

-- 0. Ensure private schema exists and is NOT exposed to anon/authenticated
CREATE SCHEMA IF NOT EXISTS private;
REVOKE ALL ON SCHEMA private FROM PUBLIC, anon, authenticated;
GRANT USAGE ON SCHEMA private TO postgres, service_role;

-- 1. Smallest safe schema extension on universal_documents:
--    Separate actual Manufacturer / Make from forwarding Supplier, and store resolved product_name + email provenance.
ALTER TABLE public.universal_documents
  ADD COLUMN IF NOT EXISTS product_name text,
  ADD COLUMN IF NOT EXISTS manufacturer_name text,
  ADD COLUMN IF NOT EXISTS supplier_name text,
  ADD COLUMN IF NOT EXISTS source_gmail_message_id text,
  ADD COLUMN IF NOT EXISTS source_email_subject text;

-- 2. Snapshot ALL affected universal_documents, versions, links, and crm_product_documents into private schema
CREATE TABLE IF NOT EXISTS private.universal_documents_backup_20261208 AS
SELECT * FROM public.universal_documents WHERE lifecycle_status = 'TEMP';

CREATE TABLE IF NOT EXISTS private.universal_document_versions_backup_20261208 AS
SELECT v.* FROM public.universal_document_versions v
JOIN public.universal_documents d ON d.id = v.document_id
WHERE d.lifecycle_status = 'TEMP';

CREATE TABLE IF NOT EXISTS private.universal_document_links_backup_20261208 AS
SELECT l.* FROM public.universal_document_links l
JOIN public.universal_documents d ON d.id = l.document_id
WHERE d.lifecycle_status = 'TEMP';

CREATE TABLE IF NOT EXISTS private.crm_product_documents_backup_20261208 AS
SELECT c.* FROM public.crm_product_documents c
WHERE c.id IN (
  'e1111111-2222-3333-4444-555555555555',
  '15376c19-9ed0-4c34-8142-4f4648012c76',
  'b3f90ccc-e54b-4b74-a7aa-1432fdb0ab1e'
)
OR c.id IN (
  SELECT legacy_source_id FROM public.universal_documents
  WHERE legacy_source_table = 'crm_product_documents' AND lifecycle_status = 'TEMP' AND legacy_source_id IS NOT NULL
);

-- Explicitly lock down all 4 backup tables (no PUBLIC/anon/authenticated access + RLS enabled)
REVOKE ALL ON private.universal_documents_backup_20261208 FROM PUBLIC, anon, authenticated;
REVOKE ALL ON private.universal_document_versions_backup_20261208 FROM PUBLIC, anon, authenticated;
REVOKE ALL ON private.universal_document_links_backup_20261208 FROM PUBLIC, anon, authenticated;
REVOKE ALL ON private.crm_product_documents_backup_20261208 FROM PUBLIC, anon, authenticated;

GRANT SELECT, INSERT, UPDATE, DELETE ON private.universal_documents_backup_20261208 TO postgres, service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON private.universal_document_versions_backup_20261208 TO postgres, service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON private.universal_document_links_backup_20261208 TO postgres, service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON private.crm_product_documents_backup_20261208 TO postgres, service_role;

ALTER TABLE private.universal_documents_backup_20261208 ENABLE ROW LEVEL SECURITY;
ALTER TABLE private.universal_document_versions_backup_20261208 ENABLE ROW LEVEL SECURITY;
ALTER TABLE private.universal_document_links_backup_20261208 ENABLE ROW LEVEL SECURITY;
ALTER TABLE private.crm_product_documents_backup_20261208 ENABLE ROW LEVEL SECURITY;

-- 3. Durable many-source -> one-master mapping table
CREATE TABLE IF NOT EXISTS public.universal_document_source_map (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  document_id uuid NOT NULL REFERENCES public.universal_documents(id) ON DELETE CASCADE,
  source_table text NOT NULL DEFAULT 'crm_product_documents',
  source_id uuid NOT NULL,
  inquiry_id uuid,
  pricing_option_id uuid,
  product_name text,
  manufacturer_name text,
  supplier_name text,
  source_gmail_message_id text,
  source_email_subject text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (source_table, source_id)
);

CREATE INDEX IF NOT EXISTS idx_udsm_document_id ON public.universal_document_source_map(document_id);
CREATE INDEX IF NOT EXISTS idx_udsm_inquiry_id ON public.universal_document_source_map(inquiry_id) WHERE inquiry_id IS NOT NULL;

ALTER TABLE public.universal_document_source_map ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.universal_document_source_map FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.universal_document_source_map TO authenticated, service_role;

DROP POLICY IF EXISTS "udsm_authenticated_all" ON public.universal_document_source_map;
CREATE POLICY "udsm_authenticated_all" ON public.universal_document_source_map
  FOR ALL
  TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid()) AND COALESCE(up.is_active, true) = true
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid()) AND COALESCE(up.is_active, true) = true
    )
  );

-- Backfill source mappings from existing universal_documents + crm_product_documents BEFORE consolidation
INSERT INTO public.universal_document_source_map (
  document_id, source_table, source_id, inquiry_id, pricing_option_id,
  product_name, manufacturer_name, supplier_name, source_gmail_message_id, source_email_subject, created_at
)
SELECT
  d.id,
  'crm_product_documents',
  cpd.id,
  cpd.inquiry_id,
  cpd.pricing_option_id,
  NULLIF(BTRIM(COALESCE(cpd.product_name, '')), ''),
  CASE
    WHEN cpd.make IS NOT NULL AND cpd.make !~* '(shubham|sonal gangawane|aanvi|devansh|logistics|accounts|supplier|^")'
    THEN NULLIF(BTRIM(cpd.make), '')
    ELSE NULL
  END,
  CASE
    WHEN cpd.make IS NOT NULL AND cpd.make ~* '(shubham|sonal gangawane|aanvi|devansh|logistics|accounts|supplier)'
    THEN NULLIF(BTRIM(cpd.make), '')
    ELSE NULL
  END,
  cpd.source_gmail_message_id,
  cpd.source_email_subject,
  COALESCE(cpd.created_at, now())
FROM public.universal_documents d
JOIN public.crm_product_documents cpd
  ON d.legacy_source_table = 'crm_product_documents'
 AND d.legacy_source_id = cpd.id
ON CONFLICT (source_table, source_id) DO NOTHING;

-- Also map any crm_product_documents sharing physical storage_path with an existing universal_document_versions row
INSERT INTO public.universal_document_source_map (
  document_id, source_table, source_id, inquiry_id, pricing_option_id,
  product_name, manufacturer_name, source_gmail_message_id, source_email_subject, created_at
)
SELECT DISTINCT ON (cpd.id)
  uv.document_id,
  'crm_product_documents',
  cpd.id,
  cpd.inquiry_id,
  cpd.pricing_option_id,
  NULLIF(BTRIM(COALESCE(cpd.product_name, '')), ''),
  CASE
    WHEN cpd.make IS NOT NULL AND cpd.make !~* '(shubham|sonal gangawane|aanvi|devansh|logistics|accounts|supplier|^")'
    THEN NULLIF(BTRIM(cpd.make), '')
    ELSE NULL
  END,
  cpd.source_gmail_message_id,
  cpd.source_email_subject,
  COALESCE(cpd.created_at, now())
FROM public.crm_product_documents cpd
JOIN public.universal_document_versions uv
  ON uv.storage_bucket = COALESCE(cpd.storage_bucket, 'crm-documents')
 AND uv.storage_path = cpd.storage_path
WHERE COALESCE(cpd.storage_path, '') <> ''
ORDER BY cpd.id, uv.created_at ASC
ON CONFLICT (source_table, source_id) DO NOTHING;

-- 4. Update fn_sync_crm_doc_to_universal() to enforce:
--    ONE PHYSICAL FILE -> ONE MASTER DOCUMENT -> MANY SOURCE MAPPINGS & LINKS
CREATE OR REPLACE FUNCTION public.fn_sync_crm_doc_to_universal()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_doc_id UUID;
  v_ver_id UUID;
  v_doc_type TEXT;
  v_bucket TEXT;
  v_path TEXT;
  v_status TEXT;
  v_link_count INT;
  v_map_count INT;
  v_next_source_id UUID;
  v_clean_product TEXT;
  v_clean_make TEXT;
  v_clean_supplier TEXT;
BEGIN
  IF pg_trigger_depth() > 1 THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
  END IF;

  IF TG_OP = 'DELETE' THEN
    SELECT document_id INTO v_doc_id
    FROM public.universal_document_source_map
    WHERE source_table = 'crm_product_documents' AND source_id = OLD.id
    LIMIT 1;

    IF v_doc_id IS NULL THEN
      SELECT id INTO v_doc_id
      FROM public.universal_documents
      WHERE legacy_source_table = 'crm_product_documents' AND legacy_source_id = OLD.id
      LIMIT 1;
    END IF;

    IF v_doc_id IS NOT NULL THEN
      SELECT lifecycle_status INTO v_status FROM public.universal_documents WHERE id = v_doc_id;

      -- Remove only this CRM source row's mapping
      DELETE FROM public.universal_document_source_map
      WHERE source_table = 'crm_product_documents' AND source_id = OLD.id;

      -- Remove inquiry/quote link only if no other remaining source mapping for this master uses that inquiry/quote
      IF OLD.inquiry_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM public.universal_document_source_map m
        WHERE m.document_id = v_doc_id AND m.inquiry_id = OLD.inquiry_id
      ) THEN
        DELETE FROM public.universal_document_links
        WHERE document_id = v_doc_id AND entity_type = 'crm_inquiry' AND entity_id = OLD.inquiry_id;
      END IF;

      IF OLD.pricing_option_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM public.universal_document_source_map m
        WHERE m.document_id = v_doc_id AND m.pricing_option_id = OLD.pricing_option_id
      ) THEN
        DELETE FROM public.universal_document_links
        WHERE document_id = v_doc_id AND entity_type = 'crm_quote' AND entity_id = OLD.pricing_option_id;
      END IF;

      -- Reassign legacy_source_id if it pointed to OLD.id
      SELECT source_id INTO v_next_source_id
      FROM public.universal_document_source_map
      WHERE document_id = v_doc_id AND source_table = 'crm_product_documents'
      ORDER BY created_at ASC
      LIMIT 1;

      UPDATE public.universal_documents
      SET legacy_source_id = v_next_source_id
      WHERE id = v_doc_id AND legacy_source_table = 'crm_product_documents' AND legacy_source_id = OLD.id;

      IF v_status = 'TEMP' THEN
        SELECT count(*) INTO v_link_count FROM public.universal_document_links WHERE document_id = v_doc_id;
        SELECT count(*) INTO v_map_count FROM public.universal_document_source_map WHERE document_id = v_doc_id;
        IF v_link_count = 0 AND v_map_count = 0 THEN
          UPDATE public.universal_documents SET current_version_id = NULL WHERE id = v_doc_id;
          DELETE FROM public.universal_document_versions WHERE document_id = v_doc_id;
          DELETE FROM public.universal_documents WHERE id = v_doc_id;
        END IF;
      END IF;
    END IF;
    RETURN OLD;
  END IF;

  v_clean_product := NULLIF(BTRIM(COALESCE(NEW.product_name, '')), '');
  IF v_clean_product = 'Chemical Item' THEN
    v_clean_product := NULL;
  END IF;

  -- Separate Manufacturer / Make from forwarding Supplier (never treat supplier rep as manufacturer)
  v_clean_make := NULLIF(BTRIM(COALESCE(NEW.make, '')), '');
  v_clean_supplier := NULL;
  IF v_clean_make ~* '(shubham|sonal gangawane|aanvi|devansh|logistics|accounts|supplier)' THEN
    v_clean_supplier := v_clean_make;
    v_clean_make := NULL;
  ELSIF v_clean_make ~* '^"' THEN
    v_clean_make := NULL;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    SELECT document_id INTO v_doc_id
    FROM public.universal_document_source_map
    WHERE source_table = 'crm_product_documents' AND source_id = NEW.id
    LIMIT 1;

    IF v_doc_id IS NULL THEN
      SELECT id INTO v_doc_id FROM public.universal_documents
      WHERE legacy_source_table = 'crm_product_documents' AND legacy_source_id = NEW.id
      LIMIT 1;
    END IF;

    IF v_doc_id IS NOT NULL THEN
      v_status := COALESCE(NEW.lifecycle_status, CASE WHEN NEW.is_permanent THEN 'BANKED' ELSE 'TEMP' END);

      UPDATE public.universal_document_source_map
      SET
        inquiry_id = NEW.inquiry_id,
        pricing_option_id = NEW.pricing_option_id,
        product_name = COALESCE(v_clean_product, product_name),
        manufacturer_name = COALESCE(v_clean_make, manufacturer_name),
        supplier_name = COALESCE(v_clean_supplier, supplier_name),
        source_gmail_message_id = COALESCE(NEW.source_gmail_message_id, source_gmail_message_id),
        source_email_subject = COALESCE(NEW.source_email_subject, source_email_subject),
        updated_at = now()
      WHERE source_table = 'crm_product_documents' AND source_id = NEW.id;

      UPDATE public.universal_documents
      SET
        lifecycle_status = CASE
          WHEN universal_documents.lifecycle_status = 'BANKED' THEN 'BANKED'
          ELSE v_status
        END,
        specification = COALESCE(NEW.specification, universal_documents.specification),
        product_name = COALESCE(v_clean_product, universal_documents.product_name),
        manufacturer_name = COALESCE(v_clean_make, universal_documents.manufacturer_name),
        supplier_name = COALESCE(v_clean_supplier, universal_documents.supplier_name),
        source_gmail_message_id = COALESCE(NEW.source_gmail_message_id, universal_documents.source_gmail_message_id),
        source_email_subject = COALESCE(NEW.source_email_subject, universal_documents.source_email_subject),
        primary_product_id = COALESCE(NEW.product_id, universal_documents.primary_product_id),
        primary_product_source_id = COALESCE(NEW.product_source_id, universal_documents.primary_product_source_id),
        primary_batch_id = COALESCE(NEW.batch_id, universal_documents.primary_batch_id),
        batch_number = COALESCE(NEW.batch_number, universal_documents.batch_number),
        valid_until = COALESCE(NEW.valid_until, universal_documents.valid_until),
        reviewed_by = COALESCE(NEW.reviewed_by, universal_documents.reviewed_by),
        reviewed_at = COALESCE(NEW.reviewed_at, universal_documents.reviewed_at),
        updated_at = now()
      WHERE id = v_doc_id;
    END IF;
    RETURN NEW;
  END IF;

  -- TG_OP = 'INSERT'
  SELECT document_id INTO v_doc_id
  FROM public.universal_document_source_map
  WHERE source_table = 'crm_product_documents' AND source_id = NEW.id
  LIMIT 1;

  IF v_doc_id IS NOT NULL THEN
    RETURN NEW;
  END IF;

  IF EXISTS (SELECT 1 FROM public.universal_documents WHERE legacy_source_table = 'crm_product_documents' AND legacy_source_id = NEW.id) THEN
    RETURN NEW;
  END IF;

  v_doc_type := COALESCE(NEW.document_type, 'OTHER TECHNICAL');
  IF v_doc_type = 'SPEC' THEN
    v_doc_type := 'SPECIFICATION';
  END IF;
  v_status := COALESCE(NEW.lifecycle_status, CASE WHEN NEW.is_permanent THEN 'BANKED' ELSE 'TEMP' END);
  v_bucket := COALESCE(NEW.storage_bucket, 'crm-documents');
  v_path := COALESCE(NEW.storage_path, '');

  -- Deduplicate by physical storage identity (or sha256 when provided)
  IF v_path <> '' THEN
    SELECT uv.document_id, uv.id INTO v_doc_id, v_ver_id
    FROM public.universal_document_versions uv
    WHERE uv.storage_bucket = v_bucket AND uv.storage_path = v_path
    ORDER BY uv.created_at ASC
    LIMIT 1;
  END IF;

  IF v_doc_id IS NULL AND NEW.sha256 IS NOT NULL AND NEW.sha256 <> '' THEN
    SELECT uv.document_id, uv.id INTO v_doc_id, v_ver_id
    FROM public.universal_document_versions uv
    WHERE uv.sha256 = NEW.sha256
    ORDER BY uv.created_at ASC
    LIMIT 1;
  END IF;

  IF v_doc_id IS NULL THEN
    INSERT INTO public.universal_documents (
      title, document_type, specification, lifecycle_status, source_module,
      primary_product_id, primary_product_source_id, primary_batch_id, batch_number,
      product_name, manufacturer_name, supplier_name, source_gmail_message_id, source_email_subject,
      valid_until, reviewed_by, reviewed_at,
      legacy_source_table, legacy_source_id, created_by, created_at, updated_at
    ) VALUES (
      COALESCE(NEW.display_file_name, NEW.original_file_name, 'CRM Document'),
      v_doc_type,
      NEW.specification,
      v_status,
      'crm',
      NEW.product_id,
      NEW.product_source_id,
      NEW.batch_id,
      NEW.batch_number,
      v_clean_product,
      v_clean_make,
      v_clean_supplier,
      NEW.source_gmail_message_id,
      NEW.source_email_subject,
      NEW.valid_until,
      NEW.reviewed_by,
      NEW.reviewed_at,
      'crm_product_documents',
      NEW.id,
      NEW.uploaded_by,
      COALESCE(NEW.created_at, now()),
      now()
    ) RETURNING id INTO v_doc_id;

    INSERT INTO public.universal_document_versions (
      document_id, version_number, storage_bucket, storage_path, file_url,
      original_file_name, file_size, mime_type, sha256, change_summary, is_current, uploaded_by, created_at
    ) VALUES (
      v_doc_id, 1, v_bucket, v_path, NULL,
      COALESCE(NEW.original_file_name, 'CRM Document'),
      COALESCE(NEW.file_size, 0),
      NEW.mime_type,
      NEW.sha256,
      'Synced from crm_product_documents',
      true,
      NEW.uploaded_by,
      COALESCE(NEW.created_at, now())
    ) RETURNING id INTO v_ver_id;

    UPDATE public.universal_documents SET current_version_id = v_ver_id WHERE id = v_doc_id;
  ELSE
    -- Reuse existing master document and enrich missing metadata
    UPDATE public.universal_documents
    SET
      product_name = COALESCE(universal_documents.product_name, v_clean_product),
      manufacturer_name = COALESCE(universal_documents.manufacturer_name, v_clean_make),
      supplier_name = COALESCE(universal_documents.supplier_name, v_clean_supplier),
      source_gmail_message_id = COALESCE(universal_documents.source_gmail_message_id, NEW.source_gmail_message_id),
      source_email_subject = COALESCE(universal_documents.source_email_subject, NEW.source_email_subject),
      updated_at = now()
    WHERE id = v_doc_id;
  END IF;

  -- Record durable mapping for this CRM source row
  INSERT INTO public.universal_document_source_map (
    document_id, source_table, source_id, inquiry_id, pricing_option_id,
    product_name, manufacturer_name, supplier_name, source_gmail_message_id, source_email_subject, created_at
  ) VALUES (
    v_doc_id, 'crm_product_documents', NEW.id, NEW.inquiry_id, NEW.pricing_option_id,
    v_clean_product, v_clean_make, v_clean_supplier, NEW.source_gmail_message_id, NEW.source_email_subject, COALESCE(NEW.created_at, now())
  )
  ON CONFLICT (source_table, source_id) DO UPDATE SET
    document_id = EXCLUDED.document_id,
    inquiry_id = EXCLUDED.inquiry_id,
    pricing_option_id = EXCLUDED.pricing_option_id,
    updated_at = now();

  IF NEW.inquiry_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.universal_document_links
    WHERE document_id = v_doc_id AND entity_type = 'crm_inquiry' AND entity_id = NEW.inquiry_id
  ) THEN
    INSERT INTO public.universal_document_links (
      document_id, document_version_id, entity_type, entity_id,
      product_id, product_source_id, batch_id, batch_number, is_primary, created_by, created_at
    ) VALUES (
      v_doc_id, v_ver_id, 'crm_inquiry', NEW.inquiry_id,
      NEW.product_id, NEW.product_source_id, NEW.batch_id, NEW.batch_number, false, NEW.uploaded_by, COALESCE(NEW.created_at, now())
    );
  END IF;

  IF NEW.pricing_option_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.universal_document_links
    WHERE document_id = v_doc_id AND entity_type = 'crm_quote' AND entity_id = NEW.pricing_option_id
  ) THEN
    INSERT INTO public.universal_document_links (
      document_id, document_version_id, entity_type, entity_id,
      product_id, product_source_id, batch_id, batch_number, is_primary, created_by, created_at
    ) VALUES (
      v_doc_id, v_ver_id, 'crm_quote', NEW.pricing_option_id,
      NEW.product_id, NEW.product_source_id, NEW.batch_id, NEW.batch_number, false, NEW.uploaded_by, COALESCE(NEW.created_at, now())
    );
  END IF;

  IF NEW.product_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.universal_document_links
    WHERE document_id = v_doc_id AND entity_type = 'product' AND entity_id = NEW.product_id
  ) THEN
    INSERT INTO public.universal_document_links (
      document_id, document_version_id, entity_type, entity_id,
      product_id, product_source_id, batch_id, batch_number, is_primary, created_by, created_at
    ) VALUES (
      v_doc_id, v_ver_id, 'product', NEW.product_id,
      NEW.product_id, NEW.product_source_id, NEW.batch_id, NEW.batch_number, true, NEW.uploaded_by, COALESCE(NEW.created_at, now())
    );
  END IF;

  RETURN NEW;
END;
$function$;

-- 5. Update vw_universal_document_bank with security_invoker = true,
--    strict Manufacturer vs Supplier separation (NO ps.supplier_name fallback in make_name),
--    and minimum required SELECT-only grants for authenticated & service_role.
CREATE OR REPLACE VIEW public.vw_universal_document_bank
WITH (security_invoker = true) AS
SELECT
  d.id,
  d.title,
  d.document_type,
  d.specification,
  d.document_date,
  d.valid_until,
  d.lifecycle_status,
  d.source_module,
  d.notes,
  d.is_confidential,
  d.primary_product_id,
  d.primary_product_source_id,
  d.primary_batch_id,
  d.batch_number,
  d.current_version_id,
  d.legacy_source_table,
  d.legacy_source_id,
  d.created_by,
  d.created_at,
  d.updated_at,
  d.reviewed_by,
  d.reviewed_at,
  COALESCE(
    p.product_name,
    NULLIF(d.product_name, 'Chemical Item'),
    NULLIF(cpd.product_name, 'Chemical Item')
  ) AS product_name,
  p.category AS product_category,
  p.hsn_code,
  COALESCE(
    NULLIF(BTRIM(d.manufacturer_name), ''),
    CASE
      WHEN cpd.make IS NOT NULL AND cpd.make !~* '(shubham|sonal gangawane|aanvi|devansh|logistics|accounts|supplier|^")'
      THEN NULLIF(BTRIM(cpd.make), '')
      ELSE NULL
    END
  ) AS make_name,
  ps.grade AS make_grade,
  ps.country AS make_country,
  b.batch_number AS linked_batch_number,
  v.version_number,
  v.storage_bucket,
  v.storage_path,
  v.file_url,
  v.original_file_name,
  v.file_size,
  v.mime_type,
  v.sha256,
  v.change_summary,
  (SELECT count(*)::integer FROM public.universal_document_versions uv WHERE uv.document_id = d.id) AS version_count,
  (SELECT count(*)::integer FROM public.universal_document_links ul WHERE ul.document_id = d.id) AS link_count,
  CASE
    WHEN d.valid_until IS NOT NULL AND d.valid_until < CURRENT_DATE THEN true
    ELSE false
  END AS is_expired,
  NULLIF(BTRIM(d.manufacturer_name), '') AS manufacturer_name,
  COALESCE(NULLIF(BTRIM(d.supplier_name), ''), ps.supplier_name) AS supplier_name,
  COALESCE(d.source_gmail_message_id, cpd.source_gmail_message_id) AS source_gmail_message_id,
  COALESCE(d.source_email_subject, cpd.source_email_subject) AS source_email_subject
FROM public.universal_documents d
LEFT JOIN public.universal_document_versions v ON d.current_version_id = v.id
LEFT JOIN public.products p ON d.primary_product_id = p.id
LEFT JOIN public.product_sources ps ON d.primary_product_source_id = ps.id
LEFT JOIN public.batches b ON d.primary_batch_id = b.id
LEFT JOIN public.crm_product_documents cpd
  ON d.legacy_source_table = 'crm_product_documents'
 AND d.legacy_source_id = cpd.id;

REVOKE ALL ON public.vw_universal_document_bank FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.vw_universal_document_bank TO authenticated, service_role;

-- 6. Consolidate the 9 duplicate PEG masters into 3 masters (1 HALAL, 1 GMP, 1 MSDS)
--    preserving ALL source mappings in universal_document_source_map and ALL physical files in storage.
--    HALAL keep: 3f5e2e81-271a-4a12-baf7-b2f93c6b7dd5; merge c0342373-0ee5-44c1-a787-c2ffae228ee6, ed911ec0-aacb-4310-9fbf-c458bcc8ab22
UPDATE public.universal_document_source_map
SET document_id = '3f5e2e81-271a-4a12-baf7-b2f93c6b7dd5'::uuid, updated_at = now()
WHERE document_id IN ('c0342373-0ee5-44c1-a787-c2ffae228ee6', 'ed911ec0-aacb-4310-9fbf-c458bcc8ab22');

INSERT INTO public.universal_document_links (document_id, document_version_id, entity_type, entity_id, is_primary, created_at)
SELECT '3f5e2e81-271a-4a12-baf7-b2f93c6b7dd5'::uuid,
       (SELECT current_version_id FROM public.universal_documents WHERE id = '3f5e2e81-271a-4a12-baf7-b2f93c6b7dd5'),
       ul.entity_type, ul.entity_id, ul.is_primary, ul.created_at
FROM public.universal_document_links ul
WHERE ul.document_id IN ('c0342373-0ee5-44c1-a787-c2ffae228ee6', 'ed911ec0-aacb-4310-9fbf-c458bcc8ab22')
  AND NOT EXISTS (
    SELECT 1 FROM public.universal_document_links ex
    WHERE ex.document_id = '3f5e2e81-271a-4a12-baf7-b2f93c6b7dd5'
      AND ex.entity_type = ul.entity_type
      AND ex.entity_id = ul.entity_id
  );
DELETE FROM public.universal_document_links WHERE document_id IN ('c0342373-0ee5-44c1-a787-c2ffae228ee6', 'ed911ec0-aacb-4310-9fbf-c458bcc8ab22');
UPDATE public.universal_documents SET current_version_id = NULL WHERE id IN ('c0342373-0ee5-44c1-a787-c2ffae228ee6', 'ed911ec0-aacb-4310-9fbf-c458bcc8ab22');
DELETE FROM public.universal_document_versions WHERE document_id IN ('c0342373-0ee5-44c1-a787-c2ffae228ee6', 'ed911ec0-aacb-4310-9fbf-c458bcc8ab22');
DELETE FROM public.universal_documents WHERE id IN ('c0342373-0ee5-44c1-a787-c2ffae228ee6', 'ed911ec0-aacb-4310-9fbf-c458bcc8ab22');

--    GMP keep: 0ed74408-a18d-4c62-922f-a5ad61157e57; merge 3cc4ab69-29c1-4ae9-9ec3-1e1e55f70553, 8f25ced7-1f73-4e0d-9a75-9db519095e37
UPDATE public.universal_document_source_map
SET document_id = '0ed74408-a18d-4c62-922f-a5ad61157e57'::uuid, updated_at = now()
WHERE document_id IN ('3cc4ab69-29c1-4ae9-9ec3-1e1e55f70553', '8f25ced7-1f73-4e0d-9a75-9db519095e37');

INSERT INTO public.universal_document_links (document_id, document_version_id, entity_type, entity_id, is_primary, created_at)
SELECT '0ed74408-a18d-4c62-922f-a5ad61157e57'::uuid,
       (SELECT current_version_id FROM public.universal_documents WHERE id = '0ed74408-a18d-4c62-922f-a5ad61157e57'),
       ul.entity_type, ul.entity_id, ul.is_primary, ul.created_at
FROM public.universal_document_links ul
WHERE ul.document_id IN ('3cc4ab69-29c1-4ae9-9ec3-1e1e55f70553', '8f25ced7-1f73-4e0d-9a75-9db519095e37')
  AND NOT EXISTS (
    SELECT 1 FROM public.universal_document_links ex
    WHERE ex.document_id = '0ed74408-a18d-4c62-922f-a5ad61157e57'
      AND ex.entity_type = ul.entity_type
      AND ex.entity_id = ul.entity_id
  );
DELETE FROM public.universal_document_links WHERE document_id IN ('3cc4ab69-29c1-4ae9-9ec3-1e1e55f70553', '8f25ced7-1f73-4e0d-9a75-9db519095e37');
UPDATE public.universal_documents SET current_version_id = NULL WHERE id IN ('3cc4ab69-29c1-4ae9-9ec3-1e1e55f70553', '8f25ced7-1f73-4e0d-9a75-9db519095e37');
DELETE FROM public.universal_document_versions WHERE document_id IN ('3cc4ab69-29c1-4ae9-9ec3-1e1e55f70553', '8f25ced7-1f73-4e0d-9a75-9db519095e37');
DELETE FROM public.universal_documents WHERE id IN ('3cc4ab69-29c1-4ae9-9ec3-1e1e55f70553', '8f25ced7-1f73-4e0d-9a75-9db519095e37');

--    MSDS keep: 5b361259-5bd8-4678-911c-74dd39d2cdf3; merge 949df5e3-7d42-48a9-a9e5-9e6e498001db, 97ec7b7b-b6f7-4821-ae00-36bf95874804
UPDATE public.universal_document_source_map
SET document_id = '5b361259-5bd8-4678-911c-74dd39d2cdf3'::uuid, updated_at = now()
WHERE document_id IN ('949df5e3-7d42-48a9-a9e5-9e6e498001db', '97ec7b7b-b6f7-4821-ae00-36bf95874804');

INSERT INTO public.universal_document_links (document_id, document_version_id, entity_type, entity_id, is_primary, created_at)
SELECT '5b361259-5bd8-4678-911c-74dd39d2cdf3'::uuid,
       (SELECT current_version_id FROM public.universal_documents WHERE id = '5b361259-5bd8-4678-911c-74dd39d2cdf3'),
       ul.entity_type, ul.entity_id, ul.is_primary, ul.created_at
FROM public.universal_document_links ul
WHERE ul.document_id IN ('949df5e3-7d42-48a9-a9e5-9e6e498001db', '97ec7b7b-b6f7-4821-ae00-36bf95874804')
  AND NOT EXISTS (
    SELECT 1 FROM public.universal_document_links ex
    WHERE ex.document_id = '5b361259-5bd8-4678-911c-74dd39d2cdf3'
      AND ex.entity_type = ul.entity_type
      AND ex.entity_id = ul.entity_id
  );
DELETE FROM public.universal_document_links WHERE document_id IN ('949df5e3-7d42-48a9-a9e5-9e6e498001db', '97ec7b7b-b6f7-4821-ae00-36bf95874804');
UPDATE public.universal_documents SET current_version_id = NULL WHERE id IN ('949df5e3-7d42-48a9-a9e5-9e6e498001db', '97ec7b7b-b6f7-4821-ae00-36bf95874804');
DELETE FROM public.universal_document_versions WHERE document_id IN ('949df5e3-7d42-48a9-a9e5-9e6e498001db', '97ec7b7b-b6f7-4821-ae00-36bf95874804');
DELETE FROM public.universal_documents WHERE id IN ('949df5e3-7d42-48a9-a9e5-9e6e498001db', '97ec7b7b-b6f7-4821-ae00-36bf95874804');

-- 7. Enrich the 6 PEG masters with clean Manufacturer (Pharcos Speciality) vs Supplier (Shubham Pharmachem Pvt Ltd)
UPDATE public.universal_documents
SET
  manufacturer_name = 'Pharcos Speciality',
  supplier_name = 'Shubham Pharmachem Pvt Ltd',
  product_name = CASE
    WHEN id = '275cf350-2ade-40bb-a5c9-93ff229450ee' THEN 'PEG 1000'
    WHEN id = 'fbfa3959-aabe-4c58-a0c8-08d20724f79b' THEN 'PEG 1500'
    WHEN id = '275798d2-db56-4568-abca-7b29a41172e4' THEN 'PEG 3350'
    WHEN id IN ('3f5e2e81-271a-4a12-baf7-b2f93c6b7dd5', '0ed74408-a18d-4c62-922f-a5ad61157e57', '5b361259-5bd8-4678-911c-74dd39d2cdf3')
      THEN 'PEG 1000, PEG 1500, PEG 3350'
    ELSE product_name
  END
WHERE id IN (
  '275cf350-2ade-40bb-a5c9-93ff229450ee',
  'fbfa3959-aabe-4c58-a0c8-08d20724f79b',
  '275798d2-db56-4568-abca-7b29a41172e4',
  '3f5e2e81-271a-4a12-baf7-b2f93c6b7dd5',
  '0ed74408-a18d-4c62-922f-a5ad61157e57',
  '5b361259-5bd8-4678-911c-74dd39d2cdf3'
);

-- 8. Safely remove the 3 verified zero-byte test artifacts (0 real inquiry references)
DELETE FROM public.universal_document_source_map WHERE document_id IN ('7cf152e3-5a7b-44d5-b5a4-6c8f3c4b6d46', '77a909ce-f50e-4661-9e8f-93833914c50c', 'b343b34c-86b1-4c6d-a364-0c28d208ff2b');
DELETE FROM public.universal_document_links WHERE document_id IN ('7cf152e3-5a7b-44d5-b5a4-6c8f3c4b6d46', '77a909ce-f50e-4661-9e8f-93833914c50c', 'b343b34c-86b1-4c6d-a364-0c28d208ff2b');
UPDATE public.universal_documents SET current_version_id = NULL WHERE id IN ('7cf152e3-5a7b-44d5-b5a4-6c8f3c4b6d46', '77a909ce-f50e-4661-9e8f-93833914c50c', 'b343b34c-86b1-4c6d-a364-0c28d208ff2b');
DELETE FROM public.universal_document_versions WHERE document_id IN ('7cf152e3-5a7b-44d5-b5a4-6c8f3c4b6d46', '77a909ce-f50e-4661-9e8f-93833914c50c', 'b343b34c-86b1-4c6d-a364-0c28d208ff2b');
DELETE FROM public.universal_documents WHERE id IN ('7cf152e3-5a7b-44d5-b5a4-6c8f3c4b6d46', '77a909ce-f50e-4661-9e8f-93833914c50c', 'b343b34c-86b1-4c6d-a364-0c28d208ff2b');
DELETE FROM public.crm_product_documents WHERE id IN ('e1111111-2222-3333-4444-555555555555', '15376c19-9ed0-4c34-8142-4f4648012c76', 'b3f90ccc-e54b-4b74-a7aa-1432fdb0ab1e');

COMMIT;
