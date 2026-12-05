-- =============================================================================
-- Migration: 20261205150000_canonical_inquiry_duplicate_linking
-- Purpose:
--   Implement a persistent canonical customer-requirement model on crm_inquiries
--   with DB-enforced cycle & cross-customer guards, audit logging, and RPCs.
-- =============================================================================

-- 1. Canonical linking & duplicate metadata columns on crm_inquiries
ALTER TABLE public.crm_inquiries
  ADD COLUMN IF NOT EXISTS canonical_inquiry_id uuid REFERENCES public.crm_inquiries(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS duplicate_match_confidence numeric(4,3),
  ADD COLUMN IF NOT EXISTS duplicate_match_status text NOT NULL DEFAULT 'none',
  ADD COLUMN IF NOT EXISTS duplicate_match_reason text,
  ADD COLUMN IF NOT EXISTS duplicate_linked_at timestamptz,
  ADD COLUMN IF NOT EXISTS duplicate_linked_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS is_revised_quotation boolean NOT NULL DEFAULT false;

ALTER TABLE public.crm_inquiries
  DROP CONSTRAINT IF EXISTS crm_inquiries_no_self_canonical_chk;
ALTER TABLE public.crm_inquiries
  ADD CONSTRAINT crm_inquiries_no_self_canonical_chk
  CHECK (canonical_inquiry_id IS NULL OR canonical_inquiry_id <> id);

ALTER TABLE public.crm_inquiries
  DROP CONSTRAINT IF EXISTS crm_inquiries_duplicate_match_status_chk;
ALTER TABLE public.crm_inquiries
  ADD CONSTRAINT crm_inquiries_duplicate_match_status_chk
  CHECK (duplicate_match_status IN ('none', 'suggested', 'linked', 'unlinked'));

CREATE INDEX IF NOT EXISTS idx_crm_inquiries_canonical_inquiry_id
  ON public.crm_inquiries (canonical_inquiry_id)
  WHERE canonical_inquiry_id IS NOT NULL;

-- 2. Audit log table for duplicate/canonical link changes
CREATE TABLE IF NOT EXISTS public.crm_inquiry_duplicate_audit (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  inquiry_id uuid NOT NULL REFERENCES public.crm_inquiries(id) ON DELETE CASCADE,
  canonical_inquiry_id uuid REFERENCES public.crm_inquiries(id) ON DELETE SET NULL,
  action text NOT NULL CHECK (action IN ('auto_linked', 'manual_linked', 'unlinked', 'suggested', 'dismissed')),
  confidence numeric(4,3),
  reason text,
  acted_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_crm_inquiry_duplicate_audit_inquiry
  ON public.crm_inquiry_duplicate_audit (inquiry_id, created_at DESC);

ALTER TABLE public.crm_inquiry_duplicate_audit ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "CRM users can view duplicate audit logs" ON public.crm_inquiry_duplicate_audit;
CREATE POLICY "CRM users can view duplicate audit logs"
  ON public.crm_inquiry_duplicate_audit
  FOR SELECT
  TO authenticated
  USING (
    public.user_has_permission('module.crm', auth.uid())
    OR public.user_has_permission('action.crm.view', auth.uid())
  );

DROP POLICY IF EXISTS "Authorized CRM users can insert duplicate audit logs" ON public.crm_inquiry_duplicate_audit;
CREATE POLICY "Authorized CRM users can insert duplicate audit logs"
  ON public.crm_inquiry_duplicate_audit
  FOR INSERT
  TO authenticated
  WITH CHECK (
    public.user_has_permission('action.crm.edit_inquiry', auth.uid())
    OR public.user_has_permission('module.crm', auth.uid())
  );

-- 3. Trigger function to prevent circular links and cross-customer links
CREATE OR REPLACE FUNCTION public.validate_crm_inquiry_canonical_link()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_target record;
  v_norm_new text;
  v_norm_target text;
  v_curr uuid;
  v_hops int := 0;
BEGIN
  IF NEW.canonical_inquiry_id IS NULL THEN
    RETURN NEW;
  END IF;

  IF NEW.canonical_inquiry_id = NEW.id THEN
    RAISE EXCEPTION 'Inquiry cannot link to itself as canonical';
  END IF;

  SELECT id, canonical_inquiry_id, company_name, customer_id
  INTO v_target
  FROM public.crm_inquiries
  WHERE id = NEW.canonical_inquiry_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Canonical inquiry % not found', NEW.canonical_inquiry_id;
  END IF;

  -- Enforce single-level canonical root (no chained or circular links)
  IF v_target.canonical_inquiry_id IS NOT NULL THEN
    RAISE EXCEPTION 'Target inquiry % is itself linked as a duplicate; link to its canonical inquiry % instead',
      v_target.id, v_target.canonical_inquiry_id;
  END IF;

  -- Walk reverse links in case a child is promoted while pointing elsewhere
  v_curr := v_target.canonical_inquiry_id;
  WHILE v_curr IS NOT NULL AND v_hops < 10 LOOP
    IF v_curr = NEW.id THEN
      RAISE EXCEPTION 'Circular canonical inquiry link detected';
    END IF;
    SELECT canonical_inquiry_id INTO v_curr FROM public.crm_inquiries WHERE id = v_curr;
    v_hops := v_hops + 1;
  END LOOP;

  -- Prevent cross-customer linking
  IF NEW.customer_id IS NOT NULL AND v_target.customer_id IS NOT NULL AND NEW.customer_id <> v_target.customer_id THEN
    RAISE EXCEPTION 'Cannot link inquiries belonging to different customers';
  END IF;

  v_norm_new := trim(regexp_replace(regexp_replace(lower(COALESCE(NEW.company_name, '')), '\m(pt|cv|tbk|ltd|pvt|inc|corp)\M\.?', ' ', 'g'), '[^a-z0-9]+', ' ', 'g'));
  v_norm_target := trim(regexp_replace(regexp_replace(lower(COALESCE(v_target.company_name, '')), '\m(pt|cv|tbk|ltd|pvt|inc|corp)\M\.?', ' ', 'g'), '[^a-z0-9]+', ' ', 'g'));

  IF v_norm_new <> '' AND v_norm_target <> '' AND v_norm_new <> v_norm_target THEN
    RAISE EXCEPTION 'Cannot link inquiry for "%" to different customer "%"', NEW.company_name, v_target.company_name;
  END IF;

  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS trg_crm_inquiries_validate_canonical_link ON public.crm_inquiries;
CREATE TRIGGER trg_crm_inquiries_validate_canonical_link
  BEFORE INSERT OR UPDATE OF canonical_inquiry_id, company_name, customer_id
  ON public.crm_inquiries
  FOR EACH ROW
  EXECUTE FUNCTION public.validate_crm_inquiry_canonical_link();

-- 4. Authorized RPCs for linking and unlinking duplicate inquiries with audit logging
CREATE OR REPLACE FUNCTION public.link_duplicate_inquiry(
  p_duplicate_id uuid,
  p_canonical_id uuid,
  p_reason text DEFAULT NULL,
  p_confidence numeric DEFAULT 1.0
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_uid uuid := auth.uid();
  v_is_service boolean := (auth.role() = 'service_role');
BEGIN
  IF NOT v_is_service AND (v_uid IS NULL OR NOT public.user_has_permission('action.crm.edit_inquiry', v_uid)) THEN
    RAISE EXCEPTION 'Permission denied to link duplicate inquiries';
  END IF;

  UPDATE public.crm_inquiries
  SET canonical_inquiry_id = p_canonical_id,
      duplicate_match_status = 'linked',
      duplicate_match_confidence = p_confidence,
      duplicate_match_reason = COALESCE(p_reason, 'Linked as duplicate requirement'),
      duplicate_linked_at = now(),
      duplicate_linked_by = v_uid
  WHERE id = p_duplicate_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Duplicate inquiry % not found', p_duplicate_id;
  END IF;

  INSERT INTO public.crm_inquiry_duplicate_audit (
    inquiry_id, canonical_inquiry_id, action, confidence, reason, acted_by
  ) VALUES (
    p_duplicate_id, p_canonical_id, 'manual_linked', p_confidence, COALESCE(p_reason, 'Linked as duplicate requirement'), v_uid
  );

  RETURN jsonb_build_object('success', true, 'inquiry_id', p_duplicate_id, 'canonical_inquiry_id', p_canonical_id);
END;
$function$;

CREATE OR REPLACE FUNCTION public.unlink_duplicate_inquiry(
  p_duplicate_id uuid,
  p_reason text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_uid uuid := auth.uid();
  v_is_service boolean := (auth.role() = 'service_role');
  v_prev_canonical uuid;
BEGIN
  IF NOT v_is_service AND (v_uid IS NULL OR NOT public.user_has_permission('action.crm.edit_inquiry', v_uid)) THEN
    RAISE EXCEPTION 'Permission denied to unlink duplicate inquiries';
  END IF;

  SELECT canonical_inquiry_id INTO v_prev_canonical
  FROM public.crm_inquiries
  WHERE id = p_duplicate_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Inquiry % not found', p_duplicate_id;
  END IF;

  UPDATE public.crm_inquiries
  SET canonical_inquiry_id = NULL,
      duplicate_match_status = 'unlinked',
      duplicate_match_reason = COALESCE(p_reason, 'Unlinked by authorized user'),
      duplicate_linked_at = NULL,
      duplicate_linked_by = NULL
  WHERE id = p_duplicate_id;

  INSERT INTO public.crm_inquiry_duplicate_audit (
    inquiry_id, canonical_inquiry_id, action, reason, acted_by
  ) VALUES (
    p_duplicate_id, v_prev_canonical, 'unlinked', COALESCE(p_reason, 'Unlinked by authorized user'), v_uid
  );

  RETURN jsonb_build_object('success', true, 'inquiry_id', p_duplicate_id, 'previous_canonical_id', v_prev_canonical);
END;
$function$;

REVOKE ALL ON FUNCTION public.link_duplicate_inquiry(uuid, uuid, text, numeric) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.link_duplicate_inquiry(uuid, uuid, text, numeric) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.unlink_duplicate_inquiry(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.unlink_duplicate_inquiry(uuid, text) TO authenticated, service_role;
