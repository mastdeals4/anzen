-- Allow one consolidated Gmail message / send_attempt_id to associate with
-- multiple distinct inquiry_id rows in crm_email_activities, while still
-- preventing duplicate activity rows for the same (gmail_message_id, inquiry_id)
-- or (send_attempt_id, inquiry_id).

DROP INDEX IF EXISTS public.idx_crm_email_activities_gmail_msg_id;
CREATE UNIQUE INDEX IF NOT EXISTS idx_crm_email_activities_gmail_msg_inquiry_uidx
  ON public.crm_email_activities (
    gmail_message_id,
    COALESCE(inquiry_id, '00000000-0000-0000-0000-000000000000'::uuid)
  )
  WHERE gmail_message_id IS NOT NULL;

DROP INDEX IF EXISTS public.uq_crm_email_activities_send_attempt_id;
CREATE UNIQUE INDEX IF NOT EXISTS uq_crm_email_activities_send_attempt_inquiry_uidx
  ON public.crm_email_activities (
    send_attempt_id,
    COALESCE(inquiry_id, '00000000-0000-0000-0000-000000000000'::uuid)
  )
  WHERE send_attempt_id IS NOT NULL;
