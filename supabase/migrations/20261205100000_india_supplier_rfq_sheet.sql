-- ============================================================================
-- LIVE INDIA SUPPLIER RFQ SPREADSHEET — AUTH, RLS, SUBMISSIONS & PRIVATE DOCS
-- ============================================================================

-- 1. Extend user_profiles_role_check to support 'supplier' role safely
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'user_profiles_role_check'
      AND conrelid = 'public.user_profiles'::regclass
  ) THEN
    ALTER TABLE public.user_profiles DROP CONSTRAINT user_profiles_role_check;
  END IF;
  ALTER TABLE public.user_profiles
    ADD CONSTRAINT user_profiles_role_check
    CHECK (role = ANY (ARRAY['admin', 'manager', 'accounts', 'sales', 'warehouse', 'auditor_ca', 'supplier']::text[]));
END $$;

-- 2. Registered supplier accounts allowlist (scoped by route, e.g. 'india')
CREATE TABLE IF NOT EXISTS public.supplier_accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text NOT NULL,
  route text NOT NULL DEFAULT 'india' CHECK (route IN ('india', 'china', 'local')),
  supplier_name text NOT NULL DEFAULT 'India Sourcing Team',
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_supplier_accounts_email_lower
  ON public.supplier_accounts (lower(email));

ALTER TABLE public.supplier_accounts ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Admins and managers manage supplier_accounts" ON public.supplier_accounts;
CREATE POLICY "Admins and managers manage supplier_accounts"
  ON public.supplier_accounts
  FOR ALL
  TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = auth.uid()
        AND up.is_active IS NOT FALSE
        AND up.role IN ('admin', 'manager')
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = auth.uid()
        AND up.is_active IS NOT FALSE
        AND up.role IN ('admin', 'manager')
    )
  );

DROP POLICY IF EXISTS "Suppliers can read own supplier_accounts row" ON public.supplier_accounts;
CREATE POLICY "Suppliers can read own supplier_accounts row"
  ON public.supplier_accounts
  FOR SELECT
  TO authenticated
  USING (lower(email) = lower(coalesce(auth.jwt() ->> 'email', '')));

-- Seed active India recipients from sourcing_email_recipients into supplier_accounts
INSERT INTO public.supplier_accounts (email, route, supplier_name, is_active)
SELECT DISTINCT lower(btrim(e)), 'india', 'India Sourcing Team', true
FROM public.sourcing_email_recipients r,
     LATERAL unnest(coalesce(r.to_emails, '{}'::text[]) || coalesce(r.cc_emails, '{}'::text[])) AS e
WHERE r.route = 'india'
  AND btrim(e) <> ''
ON CONFLICT ((lower(email))) DO NOTHING;

-- 3. Traceability columns on crm_inquiry_pricing_options for supplier portal submissions
ALTER TABLE public.crm_inquiry_pricing_options
  ADD COLUMN IF NOT EXISTS source_channel text NOT NULL DEFAULT 'manual',
  ADD COLUMN IF NOT EXISTS submitted_by_email text,
  ADD COLUMN IF NOT EXISTS submitted_at timestamptz;

CREATE UNIQUE INDEX IF NOT EXISTS uq_crm_pricing_option_supplier_sheet
  ON public.crm_inquiry_pricing_options (inquiry_id, source_type)
  WHERE source_channel = 'supplier_sheet';

-- 4. Helper functions for strict supplier authorization
CREATE OR REPLACE FUNCTION public.is_active_india_supplier()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.supplier_accounts sa
    WHERE lower(sa.email) = lower(coalesce(auth.jwt() ->> 'email', ''))
      AND sa.is_active = true
      AND sa.route = 'india'
  );
$$;

CREATE OR REPLACE FUNCTION public.is_internal_sourcing_reviewer()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.user_profiles up
    WHERE up.id = auth.uid()
      AND up.is_active IS NOT FALSE
      AND up.role IN ('admin', 'manager')
  );
$$;

CREATE OR REPLACE FUNCTION public.check_supplier_email_allowed(p_email text)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.supplier_accounts sa
    WHERE lower(sa.email) = lower(btrim(coalesce(p_email, '')))
      AND sa.is_active = true
      AND sa.route = 'india'
  );
$$;

REVOKE ALL ON FUNCTION public.check_supplier_email_allowed(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.check_supplier_email_allowed(text) TO anon, authenticated;

-- Allow active suppliers to read active company profile (name & logo only)
DROP POLICY IF EXISTS "Suppliers can read company_profiles" ON public.company_profiles;
CREATE POLICY "Suppliers can read company_profiles"
  ON public.company_profiles
  FOR SELECT
  TO authenticated
  USING (public.is_active_india_supplier());

-- 5. Read RPC for Live India RFQ Spreadsheet (exposes ONLY India-assigned sent RFQs & safe fields)
CREATE OR REPLACE FUNCTION public.get_india_supplier_rfq_sheet()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_rows jsonb;
BEGIN
  IF NOT (public.is_active_india_supplier() OR public.is_internal_sourcing_reviewer()) THEN
    RAISE EXCEPTION 'Access denied: active India supplier session required';
  END IF;

  SELECT COALESCE(jsonb_agg(row_obj ORDER BY (row_obj->>'last_sourcing_sent_at') DESC), '[]'::jsonb)
  INTO v_rows
  FROM (
    SELECT jsonb_build_object(
      'inquiry_id', ci.id,
      'last_sourcing_sent_at', ci.last_sourcing_sent_at,
      'inquiry_number', ci.inquiry_number,
      'aceerp_no', ci.aceerp_no,
      'product_name', ci.product_name,
      'specification', ci.specification,
      'quantity', ci.quantity,
      'preferred_make', ci.supplier_name,
      'delivery_date', ci.delivery_date,
      'aging_days', GREATEST(0, (current_date AT TIME ZONE 'Asia/Jakarta')::date - (ci.last_sourcing_sent_at AT TIME ZONE 'Asia/Jakarta')::date),
      'reminder_count', COALESCE(ci.reminder_count, 0),
      'last_reminder_sent_at', ci.last_reminder_sent_at,
      'source_status', ci.source_status,
      'document_status', ci.document_status,
      'kunal_price_status', ci.kunal_price_status,
      'coa_required', COALESCE(ci.coa_required, true),
      'coa_sent_at', ci.coa_sent_at,
      'sample_required', COALESCE(ci.sample_required, false),
      'sample_sent_at', ci.sample_sent_at,
      'agency_letter_required', COALESCE(ci.agency_letter_required, false),
      'agency_letter_sent_at', ci.agency_letter_sent_at,
      'others_required', COALESCE(ci.others_required, false),
      'others_sent_at', ci.others_sent_at,
      'price_ready', COALESCE(ci.price_ready, false),
      'has_purchase_price', (ci.purchase_price IS NOT NULL AND ci.purchase_price > 0),
      'source_price', opt.source_price,
      'source_currency', COALESCE(opt.source_currency, 'INR'),
      'offered_make', opt.offered_make,
      'moq', opt.moq,
      'lead_time', opt.lead_time,
      'availability', COALESCE(opt.availability, CASE WHEN ci.source_status = 'unavailable' THEN 'na' ELSE 'available' END),
      'remark', opt.remark,
      'submitted_by_email', opt.submitted_by_email,
      'submitted_at', opt.submitted_at,
      'documents', COALESCE((
        SELECT jsonb_agg(jsonb_build_object(
          'id', d.id,
          'document_type', d.document_type,
          'file_name', COALESCE(d.display_file_name, d.original_file_name),
          'storage_path', d.storage_path,
          'created_at', d.created_at
        ) ORDER BY d.created_at DESC)
        FROM public.crm_product_documents d
        WHERE d.inquiry_id = ci.id
      ), '[]'::jsonb)
    ) AS row_obj
    FROM public.crm_inquiries ci
    LEFT JOIN LATERAL (
      SELECT o.*
      FROM public.crm_inquiry_pricing_options o
      WHERE o.inquiry_id = ci.id
        AND o.source_type = 'india'
      ORDER BY (o.source_channel = 'supplier_sheet') DESC, o.is_selected DESC, o.updated_at DESC NULLS LAST, o.created_at DESC
      LIMIT 1
    ) opt ON true
    WHERE ci.last_sourcing_sent_at IS NOT NULL
      AND COALESCE(ci.quote_status, 'not_sent') NOT IN ('won', 'lost')
      AND COALESCE(ci.pipeline_status, 'new') NOT IN ('won', 'lost')
      AND lower(COALESCE(ci.source_type, '')) <> 'china'
      AND lower(COALESCE(ci.source_type, '')) <> 'local'
      AND lower(COALESCE(ci.supplier_country, '')) <> 'china'
      AND lower(COALESCE(ci.supplier_name, '')) NOT LIKE '%china%'
      AND (
        -- Keep price-pending items OR price-received items with outstanding documents
        (
          ci.source_status <> 'unavailable'
          AND ci.kunal_price_status <> 'entered'
          AND NOT (ci.purchase_price IS NOT NULL AND ci.purchase_price > 0)
          AND COALESCE(ci.price_ready, false) = false
        )
        OR COALESCE(ci.document_status, 'pending') IN ('pending', 'partial')
      )
  ) sub;

  RETURN v_rows;
END;
$$;

REVOKE ALL ON FUNCTION public.get_india_supplier_rfq_sheet() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_india_supplier_rfq_sheet() TO authenticated;

-- 6. Upsert supplier response RPC (never finalizes Kunal pricing or sends customer quotes)
CREATE OR REPLACE FUNCTION public.upsert_india_supplier_rfq_response(
  p_inquiry_id uuid,
  p_price numeric,
  p_currency text,
  p_offered_make text,
  p_moq text,
  p_lead_time text,
  p_availability text,
  p_remark text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_email text;
  v_inq record;
  v_curr text;
  v_avail text;
  v_opt_id uuid;
  v_now timestamptz := now();
  v_next_source_status text;
BEGIN
  IF NOT (public.is_active_india_supplier() OR public.is_internal_sourcing_reviewer()) THEN
    RAISE EXCEPTION 'Access denied: active India supplier session required';
  END IF;

  v_email := lower(coalesce(auth.jwt() ->> 'email', 'supplier@avira.co.id'));

  SELECT id, inquiry_number, last_sourcing_sent_at, source_type, supplier_country, supplier_name, source_status, document_status
  INTO v_inq
  FROM public.crm_inquiries
  WHERE id = p_inquiry_id;

  IF v_inq.id IS NULL OR v_inq.last_sourcing_sent_at IS NULL THEN
    RAISE EXCEPTION 'RFQ inquiry not found or not sent';
  END IF;

  IF lower(COALESCE(v_inq.source_type, '')) IN ('china', 'local')
     OR lower(COALESCE(v_inq.supplier_country, '')) = 'china'
     OR lower(COALESCE(v_inq.supplier_name, '')) LIKE '%china%' THEN
    RAISE EXCEPTION 'Access denied: inquiry is not assigned to India route';
  END IF;

  v_curr := upper(btrim(coalesce(p_currency, 'INR')));
  IF v_curr NOT IN ('INR', 'USD', 'EUR', 'CNY', 'IDR') THEN
    v_curr := 'INR';
  END IF;

  v_avail := lower(btrim(coalesce(p_availability, 'available')));
  IF v_avail NOT IN ('available', 'partial', 'na') THEN
    v_avail := 'available';
  END IF;

  IF p_price IS NOT NULL AND p_price < 0 THEN
    RAISE EXCEPTION 'Price cannot be negative';
  END IF;

  INSERT INTO public.crm_inquiry_pricing_options (
    inquiry_id,
    source_type,
    source_channel,
    offered_make,
    source_price,
    source_currency,
    availability,
    document_status,
    supplier,
    moq,
    lead_time,
    remark,
    is_selected,
    submitted_by_email,
    submitted_at,
    created_by,
    updated_at
  )
  VALUES (
    p_inquiry_id,
    'india',
    'supplier_sheet',
    nullif(btrim(coalesce(p_offered_make, '')), ''),
    p_price,
    v_curr,
    v_avail,
    COALESCE(v_inq.document_status, 'pending'),
    v_email,
    nullif(btrim(coalesce(p_moq, '')), ''),
    nullif(btrim(coalesce(p_lead_time, '')), ''),
    nullif(btrim(coalesce(p_remark, '')), ''),
    false,
    v_email,
    v_now,
    auth.uid(),
    v_now
  )
  ON CONFLICT (inquiry_id, source_type) WHERE source_channel = 'supplier_sheet'
  DO UPDATE SET
    offered_make = EXCLUDED.offered_make,
    source_price = EXCLUDED.source_price,
    source_currency = EXCLUDED.source_currency,
    availability = EXCLUDED.availability,
    supplier = EXCLUDED.supplier,
    moq = EXCLUDED.moq,
    lead_time = EXCLUDED.lead_time,
    remark = EXCLUDED.remark,
    submitted_by_email = EXCLUDED.submitted_by_email,
    submitted_at = v_now,
    updated_at = v_now
  RETURNING id INTO v_opt_id;

  IF v_avail = 'na' THEN
    v_next_source_status := 'unavailable';
  ELSIF p_price IS NOT NULL AND p_price > 0 THEN
    v_next_source_status := 'received';
  ELSE
    v_next_source_status := v_inq.source_status;
  END IF;

  UPDATE public.crm_inquiries
  SET source_status = v_next_source_status
  WHERE id = p_inquiry_id;

  INSERT INTO public.crm_inquiry_timeline (
    inquiry_id,
    event_type,
    event_title,
    event_description,
    event_timestamp,
    created_by
  )
  VALUES (
    p_inquiry_id,
    'supplier_sheet_submission',
    'India Supplier Sheet Updated',
    format('Updated by %s: %s %s (%s)', v_email, COALESCE(p_price::text, 'NA'), v_curr, COALESCE(nullif(btrim(p_offered_make), ''), 'Make pending')),
    v_now,
    auth.uid()
  );

  RETURN jsonb_build_object(
    'success', true,
    'option_id', v_opt_id,
    'submitted_at', v_now,
    'submitted_by_email', v_email,
    'source_status', v_next_source_status
  );
END;
$$;

REVOKE ALL ON FUNCTION public.upsert_india_supplier_rfq_response(uuid, numeric, text, text, text, text, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.upsert_india_supplier_rfq_response(uuid, numeric, text, text, text, text, text, text) TO authenticated;

-- 7. Register supplier-uploaded document in crm_product_documents
CREATE OR REPLACE FUNCTION public.register_india_supplier_document(
  p_inquiry_id uuid,
  p_document_type text,
  p_file_name text,
  p_storage_path text,
  p_file_size bigint,
  p_mime_type text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_email text;
  v_inq record;
  v_doc_type text;
  v_opt_id uuid;
  v_doc_id uuid;
BEGIN
  IF NOT (public.is_active_india_supplier() OR public.is_internal_sourcing_reviewer()) THEN
    RAISE EXCEPTION 'Access denied: active India supplier session required';
  END IF;

  v_email := lower(coalesce(auth.jwt() ->> 'email', 'supplier@avira.co.id'));

  SELECT id, product_name, supplier_name, specification, last_sourcing_sent_at, source_type, supplier_country
  INTO v_inq
  FROM public.crm_inquiries
  WHERE id = p_inquiry_id;

  IF v_inq.id IS NULL OR v_inq.last_sourcing_sent_at IS NULL THEN
    RAISE EXCEPTION 'RFQ inquiry not found or not sent';
  END IF;

  IF lower(COALESCE(v_inq.source_type, '')) IN ('china', 'local')
     OR lower(COALESCE(v_inq.supplier_country, '')) = 'china' THEN
    RAISE EXCEPTION 'Access denied: inquiry is not assigned to India route';
  END IF;

  IF p_storage_path IS NULL OR p_storage_path NOT LIKE ('supplier-rfqs/' || p_inquiry_id::text || '/%') THEN
    RAISE EXCEPTION 'Invalid storage path for supplier upload';
  END IF;

  v_doc_type := upper(btrim(coalesce(p_document_type, 'OTHER')));
  IF v_doc_type NOT IN ('COA', 'MSDS', 'GMP', 'TDS', 'OTHER') THEN
    v_doc_type := 'OTHER';
  END IF;

  SELECT id INTO v_opt_id
  FROM public.crm_inquiry_pricing_options
  WHERE inquiry_id = p_inquiry_id AND source_type = 'india'
  ORDER BY (source_channel = 'supplier_sheet') DESC, updated_at DESC NULLS LAST
  LIMIT 1;

  INSERT INTO public.crm_product_documents (
    inquiry_id,
    pricing_option_id,
    product_name,
    make,
    specification,
    document_type,
    display_file_name,
    original_file_name,
    storage_bucket,
    storage_path,
    file_size,
    mime_type,
    uploaded_by
  )
  VALUES (
    p_inquiry_id,
    v_opt_id,
    v_inq.product_name,
    v_inq.supplier_name,
    v_inq.specification,
    v_doc_type,
    p_file_name,
    p_file_name,
    'crm-documents',
    p_storage_path,
    p_file_size,
    p_mime_type,
    auth.uid()
  )
  RETURNING id INTO v_doc_id;

  INSERT INTO public.crm_inquiry_timeline (
    inquiry_id,
    event_type,
    event_title,
    event_description,
    event_timestamp,
    created_by
  )
  VALUES (
    p_inquiry_id,
    'supplier_document_uploaded',
    format('Supplier Uploaded %s', v_doc_type),
    format('%s uploaded %s (%s)', v_email, p_file_name, v_doc_type),
    now(),
    auth.uid()
  );

  RETURN jsonb_build_object(
    'id', v_doc_id,
    'document_type', v_doc_type,
    'file_name', p_file_name,
    'storage_path', p_storage_path
  );
END;
$$;

REVOKE ALL ON FUNCTION public.register_india_supplier_document(uuid, text, text, text, bigint, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.register_india_supplier_document(uuid, text, text, text, bigint, text) TO authenticated;

-- 8. Private Storage RLS for India supplier uploads & downloads inside supplier-rfqs/<india_inquiry_id>/
DROP POLICY IF EXISTS "Suppliers upload assigned India RFQ docs" ON storage.objects;
CREATE POLICY "Suppliers upload assigned India RFQ docs"
  ON storage.objects
  FOR INSERT
  TO authenticated
  WITH CHECK (
    bucket_id = 'crm-documents'
    AND (public.is_active_india_supplier() OR public.is_internal_sourcing_reviewer())
    AND name LIKE 'supplier-rfqs/%'
    AND EXISTS (
      SELECT 1 FROM public.crm_inquiries ci
      WHERE ci.id::text = split_part(name, '/', 2)
        AND ci.last_sourcing_sent_at IS NOT NULL
        AND lower(COALESCE(ci.source_type, '')) NOT IN ('china', 'local')
        AND lower(COALESCE(ci.supplier_country, '')) <> 'china'
    )
  );

DROP POLICY IF EXISTS "Suppliers read assigned India RFQ docs" ON storage.objects;
CREATE POLICY "Suppliers read assigned India RFQ docs"
  ON storage.objects
  FOR SELECT
  TO authenticated
  USING (
    bucket_id = 'crm-documents'
    AND (public.is_active_india_supplier() OR public.is_internal_sourcing_reviewer())
    AND name LIKE 'supplier-rfqs/%'
    AND EXISTS (
      SELECT 1 FROM public.crm_inquiries ci
      WHERE ci.id::text = split_part(name, '/', 2)
        AND ci.last_sourcing_sent_at IS NOT NULL
        AND lower(COALESCE(ci.source_type, '')) NOT IN ('china', 'local')
        AND lower(COALESCE(ci.supplier_country, '')) <> 'china'
    )
  );
