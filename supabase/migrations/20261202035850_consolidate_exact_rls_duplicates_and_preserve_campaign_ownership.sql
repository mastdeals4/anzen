-- Production migration already applied on 2026-12-02.
-- Remove SELECT duplicates already supplied by identical ALL policies.
DROP POLICY IF EXISTS "crm_contact_phones_select_crm_roles" ON public.crm_contact_phones;
DROP POLICY IF EXISTS "crm_inquiry_items_select_crm_roles" ON public.crm_inquiry_items;
DROP POLICY IF EXISTS "faktur_pajak_select_tax_roles" ON public.faktur_pajak;
DROP POLICY IF EXISTS "faktur_pajak_files_select_tax_roles" ON public.faktur_pajak_files;
DROP POLICY IF EXISTS "finance_payees_read_admin_accounts" ON public.finance_payees;
DROP POLICY IF EXISTS "tax_payment_files_select_tax_roles" ON public.tax_payment_files;
DROP POLICY IF EXISTS "tax_payments_select_tax_roles" ON public.tax_payments;
DROP POLICY IF EXISTS "tax_periods_select_tax_roles" ON public.tax_periods;
DROP POLICY IF EXISTS "whatsapp_campaigns_select_crm_roles" ON public.whatsapp_campaigns;
DROP POLICY IF EXISTS "whatsapp_campaign_recipients_select_crm_roles" ON public.whatsapp_campaign_recipients;

-- Audit-log visibility: active Admin and Accounts only.
DROP POLICY IF EXISTS "Admin and accounts can view all audit logs" ON public.audit_logs;
DROP POLICY IF EXISTS "Admin can view audit logs" ON public.audit_logs;
CREATE POLICY "Active admin and accounts can view audit logs" ON public.audit_logs FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','accounts')));

-- Bank-account visibility: active Finance roles, with CA Auditor read-only.
DROP POLICY IF EXISTS "Admins and accounts can view bank accounts" ON public.bank_accounts;
DROP POLICY IF EXISTS "Allow users to view bank_accounts" ON public.bank_accounts;
CREATE POLICY "Active finance roles can view bank accounts" ON public.bank_accounts FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','accounts','auditor_ca')));

-- Consolidate bulk-email campaign UPDATE rules while preserving owner OR Admin/Manager.
DROP POLICY IF EXISTS "Admin and manager can update any campaign" ON public.bulk_email_campaigns;
DROP POLICY IF EXISTS "Campaign owner can update campaign" ON public.bulk_email_campaigns;
CREATE POLICY "Active owner or admin manager can update campaign" ON public.bulk_email_campaigns FOR UPDATE TO authenticated
  USING (
    EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','manager'))
    OR EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.id=public.bulk_email_campaigns.created_by)
  )
  WITH CHECK (
    EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','manager'))
    OR EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.id=public.bulk_email_campaigns.created_by)
  );

-- Consolidate bulk-email recipient UPDATE rules while retaining campaign ownership.
DROP POLICY IF EXISTS "Admin and manager can update any recipient" ON public.bulk_email_recipients;
DROP POLICY IF EXISTS "Authenticated users can update recipients" ON public.bulk_email_recipients;
CREATE POLICY "Active campaign owner or admin manager can update recipients" ON public.bulk_email_recipients FOR UPDATE TO authenticated
  USING (
    EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','manager'))
    OR EXISTS (
      SELECT 1 FROM public.bulk_email_campaigns c
      JOIN public.user_profiles up ON up.id=(SELECT auth.uid()) AND up.is_active=true
      WHERE c.id=public.bulk_email_recipients.campaign_id AND c.created_by=up.id
    )
  )
  WITH CHECK (
    EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','manager'))
    OR EXISTS (
      SELECT 1 FROM public.bulk_email_campaigns c
      JOIN public.user_profiles up ON up.id=(SELECT auth.uid()) AND up.is_active=true
      WHERE c.id=public.bulk_email_recipients.campaign_id AND c.created_by=up.id
    )
  );
