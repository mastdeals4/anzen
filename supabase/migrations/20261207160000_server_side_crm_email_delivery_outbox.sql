-- Server-side durable email delivery outbox and idempotent CRM reconciliation processor.
-- Ensures Gmail delivery events are durably persisted on the server before returning
-- success to the UI, and processes CRM activity + quotation status updates with
-- bounded retries without ever re-sending Gmail messages.

CREATE TABLE IF NOT EXISTS public.crm_email_delivery_outbox (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  send_attempt_id text NOT NULL,
  gmail_message_id text,
  gmail_thread_id text,
  sender_mailbox text NOT NULL,
  to_emails text[] NOT NULL DEFAULT '{}'::text[],
  cc_emails text[] NOT NULL DEFAULT '{}'::text[],
  bcc_emails text[] NOT NULL DEFAULT '{}'::text[],
  subject text NOT NULL DEFAULT '',
  body text,
  mode text NOT NULL DEFAULT 'price',
  is_customer_directed boolean NOT NULL DEFAULT false,
  inquiry_ids uuid[] NOT NULL DEFAULT '{}'::uuid[],
  quoted_inquiry_ids uuid[] NOT NULL DEFAULT '{}'::uuid[],
  pending_inquiry_ids uuid[] NOT NULL DEFAULT '{}'::uuid[],
  attachment_paths text[] NOT NULL DEFAULT '{}'::text[],
  delivered_at timestamptz NOT NULL DEFAULT now(),
  crm_logging_status text NOT NULL DEFAULT 'pending'
    CHECK (crm_logging_status IN ('pending', 'retrying', 'completed', 'failed')),
  attempt_count integer NOT NULL DEFAULT 0,
  last_error text,
  next_retry_at timestamptz,
  completed_at timestamptz,
  created_by uuid REFERENCES auth.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_crm_email_delivery_outbox_send_attempt
  ON public.crm_email_delivery_outbox (send_attempt_id);

CREATE UNIQUE INDEX IF NOT EXISTS uq_crm_email_delivery_outbox_gmail_msg
  ON public.crm_email_delivery_outbox (gmail_message_id)
  WHERE gmail_message_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_crm_email_delivery_outbox_pending
  ON public.crm_email_delivery_outbox (crm_logging_status, next_retry_at)
  WHERE crm_logging_status IN ('pending', 'retrying');

ALTER TABLE public.crm_email_delivery_outbox ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "CRM roles can view delivery outbox" ON public.crm_email_delivery_outbox;
CREATE POLICY "CRM roles can view delivery outbox"
  ON public.crm_email_delivery_outbox
  FOR SELECT
  TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND COALESCE(up.is_active, true) = true
        AND up.role IN ('admin', 'manager', 'sales')
    )
  );

DROP POLICY IF EXISTS "CRM roles can insert own delivery outbox" ON public.crm_email_delivery_outbox;
CREATE POLICY "CRM roles can insert own delivery outbox"
  ON public.crm_email_delivery_outbox
  FOR INSERT
  TO authenticated
  WITH CHECK (
    (created_by IS NULL OR created_by = (SELECT auth.uid()))
    AND EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND COALESCE(up.is_active, true) = true
        AND up.role IN ('admin', 'manager', 'sales')
    )
  );

DROP POLICY IF EXISTS "CRM roles can update delivery outbox" ON public.crm_email_delivery_outbox;
CREATE POLICY "CRM roles can update delivery outbox"
  ON public.crm_email_delivery_outbox
  FOR UPDATE
  TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND COALESCE(up.is_active, true) = true
        AND up.role IN ('admin', 'manager', 'sales')
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND COALESCE(up.is_active, true) = true
        AND up.role IN ('admin', 'manager', 'sales')
    )
  );

CREATE OR REPLACE FUNCTION public.process_crm_email_delivery_outbox(
  p_outbox_id uuid DEFAULT NULL
)
RETURNS TABLE (
  outbox_id uuid,
  status text,
  error_message text
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_row public.crm_email_delivery_outbox%ROWTYPE;
  v_inq_id uuid;
  v_act_id uuid;
  v_is_pending boolean;
  v_link_type text;
  v_event_title text;
  v_event_desc text;
  v_prev_quote_status text;
  v_new_quote_status text;
  v_next_attempt integer;
  v_err text;
  v_delivered_date date;
BEGIN
  IF NOT (
    auth.role() = 'service_role'
    OR EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND COALESCE(up.is_active, true) = true
        AND up.role IN ('admin', 'manager', 'sales')
    )
  ) THEN
    RAISE EXCEPTION 'Forbidden: CRM access required'
      USING ERRCODE = '42501';
  END IF;

  FOR v_row IN
    SELECT *
    FROM public.crm_email_delivery_outbox o
    WHERE (p_outbox_id IS NOT NULL AND o.id = p_outbox_id)
       OR (
         p_outbox_id IS NULL
         AND o.crm_logging_status IN ('pending', 'retrying')
         AND (o.next_retry_at IS NULL OR o.next_retry_at <= now())
         AND o.attempt_count < 5
       )
    ORDER BY o.created_at ASC
    LIMIT 25
    FOR UPDATE SKIP LOCKED
  LOOP
    IF v_row.crm_logging_status = 'completed' THEN
      outbox_id := v_row.id;
      status := 'completed';
      error_message := NULL;
      RETURN NEXT;
      CONTINUE;
    END IF;

    BEGIN
      v_delivered_date := (v_row.delivered_at AT TIME ZONE 'UTC')::date;

      FOREACH v_inq_id IN ARRAY COALESCE(v_row.inquiry_ids, ARRAY[]::uuid[])
      LOOP
        v_is_pending := (v_inq_id = ANY(COALESCE(v_row.pending_inquiry_ids, ARRAY[]::uuid[])));

        -- 1. email_inquiry_links (idempotent)
        IF v_row.gmail_message_id IS NOT NULL OR v_row.gmail_thread_id IS NOT NULL THEN
          v_link_type := CASE
            WHEN v_row.mode = 'india' THEN 'india_rfq'
            WHEN v_row.mode = 'price' THEN
              CASE WHEN v_is_pending OR NOT v_row.is_customer_directed THEN 'customer_inquiry' ELSE 'customer_quote' END
            WHEN v_row.mode = 'followup' THEN 'customer_quote'
            ELSE 'generic'
          END;

          IF NOT EXISTS (
            SELECT 1 FROM public.email_inquiry_links eil
            WHERE eil.inquiry_id = v_inq_id
              AND eil.gmail_message_id = v_row.gmail_message_id
          ) THEN
            INSERT INTO public.email_inquiry_links (
              gmail_message_id, gmail_thread_id, inquiry_id, link_type
            ) VALUES (
              v_row.gmail_message_id, v_row.gmail_thread_id, v_inq_id, v_link_type
            )
            ON CONFLICT DO NOTHING;
          END IF;
        END IF;

        -- 2. crm_email_activities (composite-key idempotent per (gmail_message_id/send_attempt_id, inquiry_id))
        INSERT INTO public.crm_email_activities (
          inquiry_id, email_type, from_email, to_email, cc_email, bcc_email,
          subject, body, attachment_urls, sent_date, created_by,
          gmail_message_id, gmail_thread_id, send_attempt_id
        ) VALUES (
          v_inq_id,
          'sent',
          v_row.sender_mailbox,
          v_row.to_emails,
          NULLIF(v_row.cc_emails, ARRAY[]::text[]),
          NULLIF(v_row.bcc_emails, ARRAY[]::text[]),
          v_row.subject,
          COALESCE(v_row.body, ''),
          NULLIF(v_row.attachment_paths, ARRAY[]::text[]),
          v_row.delivered_at,
          v_row.created_by,
          v_row.gmail_message_id,
          v_row.gmail_thread_id,
          v_row.send_attempt_id
        )
        ON CONFLICT DO NOTHING;

        SELECT id INTO v_act_id
        FROM public.crm_email_activities cea
        WHERE cea.inquiry_id = v_inq_id
          AND (
            (v_row.gmail_message_id IS NOT NULL AND cea.gmail_message_id = v_row.gmail_message_id)
            OR cea.send_attempt_id = v_row.send_attempt_id
          )
        LIMIT 1;

        -- 3. Timeline & Activity Log (idempotent by inquiry_id + event_timestamp + event_title)
        SELECT COALESCE(ci.quote_status, 'not_sent') INTO v_prev_quote_status
        FROM public.crm_inquiries ci
        WHERE ci.id = v_inq_id;

        IF v_row.mode = 'price' AND NOT v_row.is_customer_directed THEN
          v_event_title := 'Internal email sent (quotation not marked sent)';
          v_event_desc := format('Internal/non-customer email sent. Quotation remains not sent. Subject: %s', v_row.subject);
          v_new_quote_status := v_prev_quote_status;
        ELSIF v_row.mode = 'price' AND v_is_pending THEN
          v_event_title := 'Partial quotation update sent (product pending)';
          v_event_desc := format('Customer informed that pricing is pending. Subject: %s', v_row.subject);
          v_new_quote_status := v_prev_quote_status;
        ELSIF v_row.mode = 'price' THEN
          v_event_title := 'Quotation email sent';
          v_event_desc := format('Subject: %s', v_row.subject);
          v_new_quote_status := 'sent';
        ELSIF v_row.mode = 'followup' THEN
          v_event_title := 'Follow-up reminder email sent';
          v_event_desc := format('Subject: %s', v_row.subject);
          v_new_quote_status := NULL;
        ELSIF v_row.mode = 'coa' THEN
          v_event_title := 'COA/MSDS email sent';
          v_event_desc := format('Subject: %s', v_row.subject);
          v_new_quote_status := NULL;
        ELSIF v_row.mode = 'india' THEN
          v_event_title := 'Sent To India';
          v_event_desc := format('Subject: %s', v_row.subject);
          v_new_quote_status := NULL;
        ELSIF v_row.mode = 'china' THEN
          v_event_title := 'Sent To China Team';
          v_event_desc := format('Subject: %s', v_row.subject);
          v_new_quote_status := NULL;
        ELSE
          v_event_title := 'Email sent';
          v_event_desc := format('Subject: %s', v_row.subject);
          v_new_quote_status := NULL;
        END IF;

        IF NOT EXISTS (
          SELECT 1 FROM public.crm_inquiry_timeline cit
          WHERE cit.inquiry_id = v_inq_id
            AND cit.event_timestamp = v_row.delivered_at
            AND cit.event_type = 'email_sent'
        ) THEN
          INSERT INTO public.crm_inquiry_timeline (
            inquiry_id, event_type, event_title, event_description,
            old_value, new_value, related_email_id, performed_by, event_timestamp
          ) VALUES (
            v_inq_id, 'email_sent', v_event_title, v_event_desc,
            v_prev_quote_status, v_new_quote_status, v_act_id, v_row.created_by, v_row.delivered_at
          );
        END IF;

        IF NOT EXISTS (
          SELECT 1 FROM public.crm_activity_logs cal
          WHERE cal.inquiry_id = v_inq_id
            AND cal.activity_date = v_row.delivered_at
            AND cal.activity_type = 'email_sent'
        ) THEN
          INSERT INTO public.crm_activity_logs (
            inquiry_id, activity_type, activity_title, activity_description,
            activity_date, attachments, created_by
          ) VALUES (
            v_inq_id, 'email_sent', v_event_title, v_event_desc,
            v_row.delivered_at, NULLIF(v_row.attachment_paths, ARRAY[]::text[]), v_row.created_by
          );
        END IF;

        -- 4. Product-specific status update (never mark internal-only or pending items as sent)
        IF v_row.mode = 'price' THEN
          IF v_row.is_customer_directed AND NOT v_is_pending THEN
            UPDATE public.crm_inquiries
            SET price_quoted = true,
                price_quoted_date = v_delivered_date,
                status = 'price_quoted',
                price_sent_at = v_row.delivered_at,
                quote_status = 'sent',
                quote_sent_at = v_row.delivered_at,
                last_contact_date = v_row.delivered_at
            WHERE id = v_inq_id;
          ELSE
            UPDATE public.crm_inquiries
            SET last_contact_date = v_row.delivered_at
            WHERE id = v_inq_id;
          END IF;
        ELSIF v_row.mode = 'followup' THEN
          UPDATE public.crm_inquiries
          SET last_reminder_sent_at = v_row.delivered_at,
              last_contact_date = v_row.delivered_at,
              reminder_count = COALESCE(reminder_count, 0) + 1
          WHERE id = v_inq_id;
        ELSIF v_row.mode = 'coa' THEN
          UPDATE public.crm_inquiries
          SET coa_sent = true,
              coa_sent_date = v_delivered_date,
              coa_sent_at = v_row.delivered_at
          WHERE id = v_inq_id;
        END IF;
      END LOOP;

      UPDATE public.crm_email_delivery_outbox
      SET crm_logging_status = 'completed',
          attempt_count = attempt_count + 1,
          last_error = NULL,
          next_retry_at = NULL,
          completed_at = now(),
          updated_at = now()
      WHERE id = v_row.id;

      outbox_id := v_row.id;
      status := 'completed';
      error_message := NULL;
      RETURN NEXT;
    EXCEPTION WHEN OTHERS THEN
      v_err := SQLERRM;
      v_next_attempt := v_row.attempt_count + 1;
      UPDATE public.crm_email_delivery_outbox
      SET crm_logging_status = CASE WHEN v_next_attempt >= 5 THEN 'failed' ELSE 'retrying' END,
          attempt_count = v_next_attempt,
          last_error = v_err,
          next_retry_at = CASE
            WHEN v_next_attempt >= 5 THEN NULL
            ELSE now() + make_interval(secs => LEAST(300, POWER(2, v_next_attempt)::int * 5))
          END,
          updated_at = now()
      WHERE id = v_row.id;

      outbox_id := v_row.id;
      status := CASE WHEN v_next_attempt >= 5 THEN 'failed' ELSE 'retrying' END;
      error_message := v_err;
      RETURN NEXT;
    END;
  END LOOP;
END;
$$;

REVOKE ALL ON FUNCTION public.process_crm_email_delivery_outbox(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.process_crm_email_delivery_outbox(uuid) TO authenticated, service_role;
