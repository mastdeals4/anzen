-- Historical CRM Archive Architecture (Cutoff: 2026-10-15)
-- Separates historical inquiries (inquiry_date < DATE '2026-10-15') from active CRM workflows
-- without deleting any historical records, communications, documents, or pricing history.

-- 1. crm_inquiries archive columns & partial indexes
ALTER TABLE public.crm_inquiries
  ADD COLUMN IF NOT EXISTS is_archived boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS archived_at timestamptz NULL,
  ADD COLUMN IF NOT EXISTS archive_reason text NULL;

CREATE INDEX IF NOT EXISTS idx_crm_inquiries_active_date
  ON public.crm_inquiries (inquiry_date DESC, created_at DESC)
  WHERE is_archived = false;

CREATE INDEX IF NOT EXISTS idx_crm_inquiries_archived_date
  ON public.crm_inquiries (archived_at DESC NULLS LAST, inquiry_date DESC)
  WHERE is_archived = true;

CREATE INDEX IF NOT EXISTS idx_crm_inquiries_active_price_ready
  ON public.crm_inquiries (inquiry_date DESC)
  WHERE is_archived = false AND price_ready = true;

-- 2. crm_inquiry_pricing_options archive metadata
ALTER TABLE public.crm_inquiry_pricing_options
  ADD COLUMN IF NOT EXISTS is_archived boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS archived_at timestamptz NULL;

CREATE INDEX IF NOT EXISTS idx_crm_inquiry_pricing_options_active
  ON public.crm_inquiry_pricing_options (inquiry_id)
  WHERE is_archived = false;

-- 3. kunal_ai_email_reviews archive metadata
ALTER TABLE public.kunal_ai_email_reviews
  ADD COLUMN IF NOT EXISTS is_archived boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS archived_at timestamptz NULL;

CREATE INDEX IF NOT EXISTS idx_kunal_ai_email_reviews_active
  ON public.kunal_ai_email_reviews (action_status, scanned_at DESC)
  WHERE is_archived = false;

-- 4. crm_reminders cancellation columns & active partial index
ALTER TABLE public.crm_reminders
  ADD COLUMN IF NOT EXISTS is_cancelled boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS cancelled_at timestamptz NULL,
  ADD COLUMN IF NOT EXISTS cancellation_reason text NULL;

CREATE INDEX IF NOT EXISTS idx_crm_reminders_active_due
  ON public.crm_reminders (due_date ASC)
  WHERE is_completed = false AND is_cancelled = false;

-- 5. Prevent new active reminders from being created on archived inquiries
CREATE OR REPLACE FUNCTION public.prevent_reminder_on_archived_inquiry()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NEW.inquiry_id IS NOT NULL AND COALESCE(NEW.is_cancelled, false) = false THEN
    IF EXISTS (
      SELECT 1 FROM public.crm_inquiries ci
      WHERE ci.id = NEW.inquiry_id AND ci.is_archived = true
    ) THEN
      RAISE EXCEPTION 'Cannot create an active reminder for an archived inquiry (%). Reopen the inquiry first.', NEW.inquiry_id
        USING ERRCODE = 'P0001';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_prevent_reminder_on_archived_inquiry ON public.crm_reminders;
CREATE TRIGGER trg_prevent_reminder_on_archived_inquiry
  BEFORE INSERT ON public.crm_reminders
  FOR EACH ROW
  EXECUTE FUNCTION public.prevent_reminder_on_archived_inquiry();

-- 6. Backfill historical archive (strictly inquiry_date < DATE '2026-10-15')
UPDATE public.crm_inquiries
SET is_archived = true,
    archived_at = COALESCE(archived_at, now()),
    archive_reason = COALESCE(archive_reason, 'historical_cutoff_2026_10_15')
WHERE inquiry_date < DATE '2026-10-15'
  AND is_archived = false;

-- Archive pricing options belonging to archived inquiries
UPDATE public.crm_inquiry_pricing_options o
SET is_archived = true,
    archived_at = COALESCE(o.archived_at, now())
FROM public.crm_inquiries ci
WHERE o.inquiry_id = ci.id
  AND ci.is_archived = true
  AND o.is_archived = false;

-- Archive AI email reviews matched to archived inquiries
UPDATE public.kunal_ai_email_reviews r
SET is_archived = true,
    archived_at = COALESCE(r.archived_at, now())
FROM public.crm_inquiries ci
WHERE r.matched_inquiry_id = ci.id
  AND ci.is_archived = true
  AND r.is_archived = false;

-- Cancel ONLY outstanding reminders linked to archived inquiries (preserve completed reminders)
UPDATE public.crm_reminders rem
SET is_cancelled = true,
    cancelled_at = COALESCE(rem.cancelled_at, now()),
    cancellation_reason = COALESCE(rem.cancellation_reason, 'inquiry_archived_cutoff_2026_10_15')
FROM public.crm_inquiries ci
WHERE rem.inquiry_id = ci.id
  AND ci.is_archived = true
  AND COALESCE(rem.is_completed, false) = false
  AND COALESCE(rem.is_cancelled, false) = false;

-- Dismiss ONLY outstanding tasks linked to archived inquiries using existing dismissal lifecycle
UPDATE public.tasks t
SET dismissed_at = COALESCE(t.dismissed_at, now()),
    dismissal_reason = COALESCE(t.dismissal_reason, 'Inquiry archived (cutoff 2026-10-15)')
FROM public.crm_inquiries ci
WHERE t.inquiry_id = ci.id
  AND ci.is_archived = true
  AND t.status <> 'completed'
  AND COALESCE(t.is_deleted, false) = false
  AND t.dismissed_at IS NULL;

-- 7. Secure Reopen RPC (requires authorized CRM role; never restores old cancelled reminders or dismissed tasks)
CREATE OR REPLACE FUNCTION public.reopen_archived_inquiry(
  p_inquiry_id uuid,
  p_restore_status text DEFAULT 'in_progress'
)
RETURNS public.crm_inquiries
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_actor uuid;
  v_row public.crm_inquiries%ROWTYPE;
  v_next_pipeline text;
BEGIN
  v_actor := (SELECT auth.uid());

  IF NOT (
    auth.role() = 'service_role'
    OR EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = v_actor
        AND COALESCE(up.is_active, true) = true
        AND up.role IN ('admin', 'manager', 'sales')
    )
  ) THEN
    RAISE EXCEPTION 'Forbidden: CRM reopen permission required'
      USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_row
  FROM public.crm_inquiries
  WHERE id = p_inquiry_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Inquiry not found: %', p_inquiry_id
      USING ERRCODE = 'P0002';
  END IF;

  v_next_pipeline := CASE
    WHEN COALESCE(v_row.pipeline_status::text, 'new') = 'lost' THEN COALESCE(NULLIF(p_restore_status, ''), 'in_progress')
    ELSE COALESCE(v_row.pipeline_status::text, 'new')
  END;

  UPDATE public.crm_inquiries
  SET is_archived = false,
      archived_at = NULL,
      archive_reason = NULL,
      pipeline_status = v_next_pipeline::pipeline_status_enum,
      lost_reason = CASE WHEN v_row.pipeline_status::text = 'lost' THEN NULL ELSE lost_reason END,
      lost_at = CASE WHEN v_row.pipeline_status::text = 'lost' THEN NULL ELSE lost_at END,
      competitor_name = CASE WHEN v_row.pipeline_status::text = 'lost' THEN NULL ELSE competitor_name END,
      competitor_price = CASE WHEN v_row.pipeline_status::text = 'lost' THEN NULL ELSE competitor_price END,
      updated_at = now()
  WHERE id = p_inquiry_id
  RETURNING * INTO v_row;

  UPDATE public.crm_inquiry_pricing_options
  SET is_archived = false,
      archived_at = NULL
  WHERE inquiry_id = p_inquiry_id
    AND is_archived = true;

  UPDATE public.kunal_ai_email_reviews
  SET is_archived = false,
      archived_at = NULL
  WHERE matched_inquiry_id = p_inquiry_id
    AND is_archived = true;

  INSERT INTO public.crm_inquiry_timeline (
    inquiry_id,
    event_type,
    event_title,
    event_description,
    old_value,
    new_value,
    performed_by,
    event_timestamp
  ) VALUES (
    p_inquiry_id,
    'status_changed',
    'Archived inquiry reopened',
    'Inquiry restored to active CRM workflow (cancelled reminders and dismissed tasks remain historical).',
    'archived',
    v_next_pipeline,
    v_actor,
    now()
  );

  RETURN v_row;
END;
$$;

REVOKE ALL ON FUNCTION public.reopen_archived_inquiry(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.reopen_archived_inquiry(uuid, text) TO authenticated, service_role;
