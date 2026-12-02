-- Add send_attempt_id to crm_email_activities with a UNIQUE partial index for
-- atomic pre-dispatch claim & idempotent retry handling.

ALTER TABLE public.crm_email_activities
  ADD COLUMN IF NOT EXISTS send_attempt_id text;

DROP INDEX IF EXISTS public.idx_crm_email_activities_send_attempt_id;

CREATE UNIQUE INDEX IF NOT EXISTS uq_crm_email_activities_send_attempt_id
  ON public.crm_email_activities (send_attempt_id)
  WHERE send_attempt_id IS NOT NULL;

-- Ensure legacy dedup trigger never suppresses rows that carry an explicit send_attempt_id
CREATE OR REPLACE FUNCTION public.fn_crm_email_activities_dedup()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
DECLARE
  v_existing_id UUID;
BEGIN
  IF NEW.gmail_message_id IS NOT NULL OR NEW.send_attempt_id IS NOT NULL THEN
    RETURN NEW;
  END IF;

  SELECT id INTO v_existing_id
  FROM public.crm_email_activities
  WHERE gmail_message_id IS NOT NULL
    AND created_by IS NOT DISTINCT FROM NEW.created_by
    AND subject = NEW.subject
    AND inquiry_id IS NOT DISTINCT FROM NEW.inquiry_id
    AND sent_date >= (COALESCE(NEW.sent_date, now()) - INTERVAL '2 minutes')
    AND sent_date <= (COALESCE(NEW.sent_date, now()) + INTERVAL '2 minutes')
  ORDER BY sent_date DESC
  LIMIT 1;

  IF v_existing_id IS NOT NULL THEN
    UPDATE public.crm_email_activities
    SET
      contact_id = COALESCE(crm_email_activities.contact_id, NEW.contact_id),
      template_id = COALESCE(crm_email_activities.template_id, NEW.template_id),
      attachment_urls = COALESCE(crm_email_activities.attachment_urls, NEW.attachment_urls)
    WHERE id = v_existing_id;

    RETURN NULL;
  END IF;

  RETURN NEW;
END;
$function$;
