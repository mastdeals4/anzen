
BEGIN;

-- Pricing/sourcing security: remove legacy policies that allow every logged-in
-- user to bypass the current_user_has_pricing_role policies.
DROP POLICY IF EXISTS "Authenticated users can view price request items" ON public.price_request_items;
DROP POLICY IF EXISTS pri_select ON public.price_request_items;
DROP POLICY IF EXISTS pri_insert ON public.price_request_items;
DROP POLICY IF EXISTS pri_update ON public.price_request_items;
DROP POLICY IF EXISTS pri_delete ON public.price_request_items;

DROP POLICY IF EXISTS "Authenticated users can view price requests" ON public.price_requests;
DROP POLICY IF EXISTS pr_select ON public.price_requests;
DROP POLICY IF EXISTS pr_insert ON public.price_requests;
DROP POLICY IF EXISTS pr_update ON public.price_requests;
DROP POLICY IF EXISTS pr_delete ON public.price_requests;

DROP POLICY IF EXISTS "Authenticated users can view communications" ON public.price_request_communications;

-- CRM email/activity, inquiry details and quotes are restricted to CRM operators.
DROP POLICY IF EXISTS "All users can view activity logs" ON public.crm_activity_logs;
CREATE POLICY crm_activity_logs_select_crm_roles
  ON public.crm_activity_logs
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.is_active = true
        AND up.role IN ('admin', 'manager', 'sales')
    )
  );

DROP POLICY IF EXISTS "Users can view inquiry items" ON public.crm_inquiry_items;
CREATE POLICY crm_inquiry_items_select_crm_roles
  ON public.crm_inquiry_items
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.is_active = true
        AND up.role IN ('admin', 'manager', 'sales')
    )
  );

DROP POLICY IF EXISTS "All users can view inquiry timeline" ON public.crm_inquiry_timeline;
CREATE POLICY crm_inquiry_timeline_select_crm_roles
  ON public.crm_inquiry_timeline
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.is_active = true
        AND up.role IN ('admin', 'manager', 'sales')
    )
  );

DROP POLICY IF EXISTS "All users can view quick actions" ON public.crm_quick_actions_log;
CREATE POLICY crm_quick_actions_log_select_crm_roles
  ON public.crm_quick_actions_log
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.is_active = true
        AND up.role IN ('admin', 'manager', 'sales')
    )
  );

DROP POLICY IF EXISTS "Authenticated users can view email templates" ON public.crm_email_templates;
CREATE POLICY crm_email_templates_select_crm_roles
  ON public.crm_email_templates
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.is_active = true
        AND up.role IN ('admin', 'manager', 'sales')
    )
  );

DROP POLICY IF EXISTS "Users can view all quotations" ON public.crm_quotations;
CREATE POLICY crm_quotations_select_crm_roles
  ON public.crm_quotations
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.is_active = true
        AND up.role IN ('admin', 'manager', 'sales')
    )
  );

-- Customer document files are handled by the customer-facing CRM/Finance roles.
DROP POLICY IF EXISTS "All authenticated users can view customer documents" ON public.customer_documents;
CREATE POLICY customer_documents_select_business_roles
  ON public.customer_documents
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.is_active = true
        AND up.role IN ('admin', 'manager', 'accounts', 'sales')
    )
  );

-- Import cost sheets and their detailed allocations are Finance/Accounts,
-- Auditor, and Warehouse operational data; Sales does not need unit cost/tax
-- allocation detail.
DROP POLICY IF EXISTS import_cost_headers_select ON public.import_cost_headers;
CREATE POLICY import_cost_headers_select_roles
  ON public.import_cost_headers
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.is_active = true
        AND up.role IN ('admin', 'accounts', 'auditor_ca', 'warehouse')
    )
  );

DROP POLICY IF EXISTS import_cost_items_select ON public.import_cost_items;
CREATE POLICY import_cost_items_select_roles
  ON public.import_cost_items
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.is_active = true
        AND up.role IN ('admin', 'accounts', 'auditor_ca', 'warehouse')
    )
  );

-- Keep the already-scoped Import Container policy; remove the legacy TRUE read.
DROP POLICY IF EXISTS "Users can view import containers" ON public.import_containers;

-- Historical batch cost audit and landed-cost reclassification are Finance/Audit.
DROP POLICY IF EXISTS locked_batch_audit_select ON public.locked_batch_recalculation_audit;
CREATE POLICY locked_batch_audit_select_finance
  ON public.locked_batch_recalculation_audit
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.is_active = true
        AND up.role IN ('admin', 'accounts', 'auditor_ca')
    )
  );

DROP POLICY IF EXISTS landed_cost_reclass_allocations_select ON public.landed_cost_reclass_allocations;
CREATE POLICY landed_cost_reclass_allocations_select_finance
  ON public.landed_cost_reclass_allocations
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.is_active = true
        AND up.role IN ('admin', 'accounts', 'auditor_ca')
    )
  );

-- Receiving allocations/rejections include purchase invoice linkage and unit
-- costs. Warehouse can see the operational receiving record; Sales cannot.
DROP POLICY IF EXISTS purchase_invoice_inward_rejections_read ON public.purchase_invoice_inward_rejections;
CREATE POLICY purchase_invoice_inward_rejections_read_roles
  ON public.purchase_invoice_inward_rejections
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.is_active = true
        AND up.role IN ('admin', 'accounts', 'auditor_ca', 'warehouse')
    )
  );

DROP POLICY IF EXISTS purchase_invoice_receiving_allocations_read ON public.purchase_invoice_receiving_allocations;
CREATE POLICY purchase_invoice_receiving_allocations_read_roles
  ON public.purchase_invoice_receiving_allocations
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.is_active = true
        AND up.role IN ('admin', 'accounts', 'auditor_ca', 'warehouse')
    )
  );

COMMIT;
;
