-- Keep the active-user helper out of the exposed public API schema.
CREATE SCHEMA IF NOT EXISTS private AUTHORIZATION postgres;
ALTER FUNCTION public._sec_is_active_user() SET SCHEMA private;
REVOKE ALL ON SCHEMA private FROM PUBLIC, anon;
GRANT USAGE ON SCHEMA private TO authenticated, service_role;
REVOKE ALL ON FUNCTION private._sec_is_active_user() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION private._sec_is_active_user() TO authenticated, service_role;

-- Merge credit-note update permissions into a single active-user predicate.
DROP POLICY IF EXISTS "Admin, sales, and warehouse can update credit_notes" ON public.credit_notes;
DROP POLICY IF EXISTS "Users can update own credit notes" ON public.credit_notes;
CREATE POLICY "Active users can update authorized credit notes"
  ON public.credit_notes FOR UPDATE TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id=(SELECT auth.uid())
        AND up.is_active=true
        AND (
          up.role IN ('admin','manager','sales','warehouse')
          OR public.credit_notes.created_by=up.id
        )
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id=(SELECT auth.uid())
        AND up.is_active=true
        AND (
          up.role IN ('admin','manager','sales','warehouse')
          OR public.credit_notes.created_by=up.id
        )
    )
  );

-- CRM email activity UI always sets created_by to the authenticated user.
-- Keep the stricter active-role + inquiry validation policy as the sole INSERT policy.
DROP POLICY IF EXISTS "Sales and admin can insert email activities" ON public.crm_email_activities;

-- The manager-only inquiry UPDATE policy is a subset of the active CRM-role policy.
DROP POLICY IF EXISTS crm_inquiries_update_manager ON public.crm_inquiries;

-- Remove subset/duplicate DELETE/UPDATE policies where the broader active policy remains.
DROP POLICY IF EXISTS "Admin can delete leads" ON public.crm_leads;
DROP POLICY IF EXISTS "Admin can delete delivery_challan_items" ON public.delivery_challan_items;
DROP POLICY IF EXISTS "Admin can delete sales_invoice_items" ON public.sales_invoice_items;
DROP POLICY IF EXISTS "Admin, sales, and warehouse can update products" ON public.products;

-- Tighten CRM lead deletion to active Admin/Sales and keep one policy.
DROP POLICY IF EXISTS "Sales and admin can delete crm_leads" ON public.crm_leads;
CREATE POLICY "Active sales and admins can delete crm_leads"
  ON public.crm_leads FOR DELETE TO authenticated
  USING (EXISTS (
    SELECT 1 FROM public.user_profiles up
    WHERE up.id=(SELECT auth.uid())
      AND up.is_active=true
      AND up.role IN ('admin','sales')
  ));

-- Consolidate finance expense SELECT to active Admin/Accounts/Auditor; auditor stays read-only.
DROP POLICY IF EXISTS "Admin and accounts can view expenses" ON public.finance_expenses;
DROP POLICY IF EXISTS "Allow users to view finance_expenses" ON public.finance_expenses;
CREATE POLICY "Active finance roles can view finance_expenses"
  ON public.finance_expenses FOR SELECT TO authenticated
  USING (EXISTS (
    SELECT 1 FROM public.user_profiles up
    WHERE up.id=(SELECT auth.uid())
      AND up.is_active=true
      AND up.role IN ('admin','accounts','auditor_ca')
  ));

-- Import requirements: split writes from SELECT and preserve the union of the prior
-- Admin/Manager ALL policy and the separate Admin/Warehouse/Sales/Auditor read policy.
DROP POLICY IF EXISTS "Admins can manage import requirements" ON public.import_requirements;
DROP POLICY IF EXISTS "Allow users to view import_requirements" ON public.import_requirements;
CREATE POLICY "Active roles can view import_requirements"
  ON public.import_requirements FOR SELECT TO authenticated
  USING (EXISTS (
    SELECT 1 FROM public.user_profiles up
    WHERE up.id=(SELECT auth.uid())
      AND up.is_active=true
      AND up.role IN ('admin','manager','warehouse','sales','auditor_ca')
  ));
CREATE POLICY "Active admins and managers insert import_requirements"
  ON public.import_requirements FOR INSERT TO authenticated
  WITH CHECK (EXISTS (
    SELECT 1 FROM public.user_profiles up
    WHERE up.id=(SELECT auth.uid())
      AND up.is_active=true
      AND up.role IN ('admin','manager')
  ));
CREATE POLICY "Active admins and managers update import_requirements"
  ON public.import_requirements FOR UPDATE TO authenticated
  USING (EXISTS (
    SELECT 1 FROM public.user_profiles up
    WHERE up.id=(SELECT auth.uid())
      AND up.is_active=true
      AND up.role IN ('admin','manager')
  ))
  WITH CHECK (EXISTS (
    SELECT 1 FROM public.user_profiles up
    WHERE up.id=(SELECT auth.uid())
      AND up.is_active=true
      AND up.role IN ('admin','manager')
  ));
CREATE POLICY "Active admins and managers delete import_requirements"
  ON public.import_requirements FOR DELETE TO authenticated
  USING (EXISTS (
    SELECT 1 FROM public.user_profiles up
    WHERE up.id=(SELECT auth.uid())
      AND up.is_active=true
      AND up.role IN ('admin','manager')
  ));
