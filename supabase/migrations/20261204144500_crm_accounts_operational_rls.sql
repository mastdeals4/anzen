-- Idempotent version-controlled migration reproducing and completing CRM
-- operational RLS policies for the `accounts` role (matching production).
-- Does NOT grant DELETE on CRM records and does NOT grant access to
-- `crm_inquiry_pricing_options` or internal pricing tables/functions.

-- 1. crm_activities
DROP POLICY IF EXISTS "Accounts can view CRM activities" ON public.crm_activities;
CREATE POLICY "Accounts can view CRM activities"
  ON public.crm_activities FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id = (SELECT auth.uid() AS uid) AND up.role = 'accounts' AND up.is_active = true));

DROP POLICY IF EXISTS "Accounts can create CRM activities" ON public.crm_activities;
CREATE POLICY "Accounts can create CRM activities"
  ON public.crm_activities FOR INSERT TO authenticated
  WITH CHECK (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id = (SELECT auth.uid() AS uid) AND up.role = 'accounts' AND up.is_active = true));

DROP POLICY IF EXISTS "Accounts can edit CRM activities" ON public.crm_activities;
CREATE POLICY "Accounts can edit CRM activities"
  ON public.crm_activities FOR UPDATE TO authenticated
  USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id = (SELECT auth.uid() AS uid) AND up.role = 'accounts' AND up.is_active = true))
  WITH CHECK (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id = (SELECT auth.uid() AS uid) AND up.role = 'accounts' AND up.is_active = true));

-- 2. crm_activity_logs
DROP POLICY IF EXISTS "Accounts can view CRM activity logs" ON public.crm_activity_logs;
CREATE POLICY "Accounts can view CRM activity logs"
  ON public.crm_activity_logs FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id = (SELECT auth.uid() AS uid) AND up.role = 'accounts' AND up.is_active = true));

-- 3. crm_contacts
DROP POLICY IF EXISTS "Accounts can view CRM contacts" ON public.crm_contacts;
CREATE POLICY "Accounts can view CRM contacts"
  ON public.crm_contacts FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id = (SELECT auth.uid() AS uid) AND up.role = 'accounts' AND up.is_active = true));

DROP POLICY IF EXISTS "Accounts can create CRM contacts" ON public.crm_contacts;
CREATE POLICY "Accounts can create CRM contacts"
  ON public.crm_contacts FOR INSERT TO authenticated
  WITH CHECK (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id = (SELECT auth.uid() AS uid) AND up.role = 'accounts' AND up.is_active = true));

DROP POLICY IF EXISTS "Accounts can edit CRM contacts" ON public.crm_contacts;
CREATE POLICY "Accounts can edit CRM contacts"
  ON public.crm_contacts FOR UPDATE TO authenticated
  USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id = (SELECT auth.uid() AS uid) AND up.role = 'accounts' AND up.is_active = true))
  WITH CHECK (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id = (SELECT auth.uid() AS uid) AND up.role = 'accounts' AND up.is_active = true));

-- 4. crm_email_activities
DROP POLICY IF EXISTS "Accounts can view CRM email activities" ON public.crm_email_activities;
CREATE POLICY "Accounts can view CRM email activities"
  ON public.crm_email_activities FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id = (SELECT auth.uid() AS uid) AND up.role = 'accounts' AND up.is_active = true));

DROP POLICY IF EXISTS "Accounts can create CRM email activities" ON public.crm_email_activities;
CREATE POLICY "Accounts can create CRM email activities"
  ON public.crm_email_activities FOR INSERT TO authenticated
  WITH CHECK (
    created_by = (SELECT auth.uid() AS uid)
    AND EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id = (SELECT auth.uid() AS uid) AND up.role = 'accounts' AND up.is_active = true)
    AND (inquiry_id IS NULL OR EXISTS (SELECT 1 FROM public.crm_inquiries ci WHERE ci.id = crm_email_activities.inquiry_id))
  );

-- 5. crm_email_inbox
DROP POLICY IF EXISTS "Accounts can view CRM email inbox" ON public.crm_email_inbox;
CREATE POLICY "Accounts can view CRM email inbox"
  ON public.crm_email_inbox FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id = (SELECT auth.uid() AS uid) AND up.role = 'accounts' AND up.is_active = true));

DROP POLICY IF EXISTS "Accounts can create CRM email inbox records" ON public.crm_email_inbox;
CREATE POLICY "Accounts can create CRM email inbox records"
  ON public.crm_email_inbox FOR INSERT TO authenticated
  WITH CHECK (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id = (SELECT auth.uid() AS uid) AND up.role = 'accounts' AND up.is_active = true));

DROP POLICY IF EXISTS "Accounts can update CRM email inbox records" ON public.crm_email_inbox;
CREATE POLICY "Accounts can update CRM email inbox records"
  ON public.crm_email_inbox FOR UPDATE TO authenticated
  USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id = (SELECT auth.uid() AS uid) AND up.role = 'accounts' AND up.is_active = true))
  WITH CHECK (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id = (SELECT auth.uid() AS uid) AND up.role = 'accounts' AND up.is_active = true));

-- 6. crm_email_templates
DROP POLICY IF EXISTS "Accounts can view CRM email templates" ON public.crm_email_templates;
CREATE POLICY "Accounts can view CRM email templates"
  ON public.crm_email_templates FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id = (SELECT auth.uid() AS uid) AND up.role = 'accounts' AND up.is_active = true));

-- 7. crm_emails
DROP POLICY IF EXISTS "Accounts can view CRM emails" ON public.crm_emails;
CREATE POLICY "Accounts can view CRM emails"
  ON public.crm_emails FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id = (SELECT auth.uid() AS uid) AND up.role = 'accounts' AND up.is_active = true));

-- 8. crm_inquiries
DROP POLICY IF EXISTS "Accounts can view CRM operational records" ON public.crm_inquiries;
CREATE POLICY "Accounts can view CRM operational records"
  ON public.crm_inquiries FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id = (SELECT auth.uid() AS uid) AND up.role = 'accounts' AND up.is_active = true));

DROP POLICY IF EXISTS "Accounts can create CRM inquiries" ON public.crm_inquiries;
CREATE POLICY "Accounts can create CRM inquiries"
  ON public.crm_inquiries FOR INSERT TO authenticated
  WITH CHECK (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id = (SELECT auth.uid() AS uid) AND up.role = 'accounts' AND up.is_active = true));

DROP POLICY IF EXISTS "Accounts can edit CRM inquiries" ON public.crm_inquiries;
CREATE POLICY "Accounts can edit CRM inquiries"
  ON public.crm_inquiries FOR UPDATE TO authenticated
  USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id = (SELECT auth.uid() AS uid) AND up.role = 'accounts' AND up.is_active = true))
  WITH CHECK (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id = (SELECT auth.uid() AS uid) AND up.role = 'accounts' AND up.is_active = true));

-- 9. crm_inquiry_items (required for multi-product inquiry viewing, creation, editing, and follow-ups)
DROP POLICY IF EXISTS "Accounts can view CRM inquiry items" ON public.crm_inquiry_items;
CREATE POLICY "Accounts can view CRM inquiry items"
  ON public.crm_inquiry_items FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id = (SELECT auth.uid() AS uid) AND up.role = 'accounts' AND up.is_active = true));

DROP POLICY IF EXISTS "Accounts can create CRM inquiry items" ON public.crm_inquiry_items;
CREATE POLICY "Accounts can create CRM inquiry items"
  ON public.crm_inquiry_items FOR INSERT TO authenticated
  WITH CHECK (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id = (SELECT auth.uid() AS uid) AND up.role = 'accounts' AND up.is_active = true));

DROP POLICY IF EXISTS "Accounts can edit CRM inquiry items" ON public.crm_inquiry_items;
CREATE POLICY "Accounts can edit CRM inquiry items"
  ON public.crm_inquiry_items FOR UPDATE TO authenticated
  USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id = (SELECT auth.uid() AS uid) AND up.role = 'accounts' AND up.is_active = true))
  WITH CHECK (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id = (SELECT auth.uid() AS uid) AND up.role = 'accounts' AND up.is_active = true));

-- 10. crm_inquiry_timeline
DROP POLICY IF EXISTS "Accounts can view CRM timeline" ON public.crm_inquiry_timeline;
CREATE POLICY "Accounts can view CRM timeline"
  ON public.crm_inquiry_timeline FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id = (SELECT auth.uid() AS uid) AND up.role = 'accounts' AND up.is_active = true));

-- 11. crm_leads
DROP POLICY IF EXISTS "Accounts can view CRM leads" ON public.crm_leads;
CREATE POLICY "Accounts can view CRM leads"
  ON public.crm_leads FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id = (SELECT auth.uid() AS uid) AND up.role = 'accounts' AND up.is_active = true));

DROP POLICY IF EXISTS "Accounts can create CRM leads" ON public.crm_leads;
CREATE POLICY "Accounts can create CRM leads"
  ON public.crm_leads FOR INSERT TO authenticated
  WITH CHECK (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id = (SELECT auth.uid() AS uid) AND up.role = 'accounts' AND up.is_active = true));

DROP POLICY IF EXISTS "Accounts can edit CRM leads" ON public.crm_leads;
CREATE POLICY "Accounts can edit CRM leads"
  ON public.crm_leads FOR UPDATE TO authenticated
  USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id = (SELECT auth.uid() AS uid) AND up.role = 'accounts' AND up.is_active = true))
  WITH CHECK (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id = (SELECT auth.uid() AS uid) AND up.role = 'accounts' AND up.is_active = true));

-- 12. crm_product_documents
DROP POLICY IF EXISTS "Accounts can view CRM product documents" ON public.crm_product_documents;
CREATE POLICY "Accounts can view CRM product documents"
  ON public.crm_product_documents FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id = (SELECT auth.uid() AS uid) AND up.role = 'accounts' AND up.is_active = true));

-- 13. crm_quick_actions_log
DROP POLICY IF EXISTS "Accounts can view CRM quick action logs" ON public.crm_quick_actions_log;
CREATE POLICY "Accounts can view CRM quick action logs"
  ON public.crm_quick_actions_log FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id = (SELECT auth.uid() AS uid) AND up.role = 'accounts' AND up.is_active = true));

-- 14. crm_quotation_items
DROP POLICY IF EXISTS "Accounts can view CRM quotation items" ON public.crm_quotation_items;
CREATE POLICY "Accounts can view CRM quotation items"
  ON public.crm_quotation_items FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id = (SELECT auth.uid() AS uid) AND up.role = 'accounts' AND up.is_active = true));

DROP POLICY IF EXISTS "Accounts can create CRM quotation items" ON public.crm_quotation_items;
CREATE POLICY "Accounts can create CRM quotation items"
  ON public.crm_quotation_items FOR INSERT TO authenticated
  WITH CHECK (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id = (SELECT auth.uid() AS uid) AND up.role = 'accounts' AND up.is_active = true));

DROP POLICY IF EXISTS "Accounts can edit CRM quotation items" ON public.crm_quotation_items;
CREATE POLICY "Accounts can edit CRM quotation items"
  ON public.crm_quotation_items FOR UPDATE TO authenticated
  USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id = (SELECT auth.uid() AS uid) AND up.role = 'accounts' AND up.is_active = true))
  WITH CHECK (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id = (SELECT auth.uid() AS uid) AND up.role = 'accounts' AND up.is_active = true));

-- 15. crm_quotations
DROP POLICY IF EXISTS "Accounts can view CRM quotations" ON public.crm_quotations;
CREATE POLICY "Accounts can view CRM quotations"
  ON public.crm_quotations FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id = (SELECT auth.uid() AS uid) AND up.role = 'accounts' AND up.is_active = true));

DROP POLICY IF EXISTS "Accounts can create CRM quotations" ON public.crm_quotations;
CREATE POLICY "Accounts can create CRM quotations"
  ON public.crm_quotations FOR INSERT TO authenticated
  WITH CHECK (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id = (SELECT auth.uid() AS uid) AND up.role = 'accounts' AND up.is_active = true));

DROP POLICY IF EXISTS "Accounts can edit CRM quotations" ON public.crm_quotations;
CREATE POLICY "Accounts can edit CRM quotations"
  ON public.crm_quotations FOR UPDATE TO authenticated
  USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id = (SELECT auth.uid() AS uid) AND up.role = 'accounts' AND up.is_active = true))
  WITH CHECK (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id = (SELECT auth.uid() AS uid) AND up.role = 'accounts' AND up.is_active = true));
