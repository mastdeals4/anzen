-- Production migration already applied on 2026-12-02.
-- Closes legacy RLS write bypasses and restricts only internal helpers whose
-- callers are SECURITY DEFINER functions/triggers. User-facing workflow helpers
-- that are also called by SECURITY INVOKER code are intentionally left callable.

REVOKE ALL ON FUNCTION public.fn_pph_payable_account_id(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_pph_payable_account_id(uuid) TO service_role;
REVOKE ALL ON FUNCTION public.get_journal_reporting_multiplier(uuid, numeric) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_journal_reporting_multiplier(uuid, numeric) TO service_role;
REVOKE ALL ON FUNCTION public.get_purchase_invoice_rounding_adjustment_amount(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_purchase_invoice_rounding_adjustment_amount(uuid) TO service_role;
REVOKE ALL ON FUNCTION public.recalculate_purchase_invoice_payment_state(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.recalculate_purchase_invoice_payment_state(uuid) TO service_role;
REVOKE ALL ON FUNCTION public.recalculate_sales_invoice_payment_state(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.recalculate_sales_invoice_payment_state(uuid) TO service_role;
REVOKE ALL ON FUNCTION public.recompute_periods_for_date(date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.recompute_periods_for_date(date) TO service_role;
REVOKE ALL ON FUNCTION public.resolve_bank_allocation_document(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.resolve_bank_allocation_document(uuid) TO service_role;
REVOKE ALL ON FUNCTION public.validate_coa_account(text, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.validate_coa_account(text, text, text) TO service_role;

-- Remove legacy broad policies that were superseded by role-specific policies.
DROP POLICY IF EXISTS "Authenticated users can manage payment vouchers" ON public.payment_vouchers;
DROP POLICY IF EXISTS "Authenticated users can manage purchase invoice items" ON public.purchase_invoice_items;
DROP POLICY IF EXISTS "Authenticated users can manage purchase invoices" ON public.purchase_invoices;
DROP POLICY IF EXISTS "Users can delete credit note items" ON public.credit_note_items;
DROP POLICY IF EXISTS "Users can insert credit note items" ON public.credit_note_items;
DROP POLICY IF EXISTS "Users can create credit notes" ON public.credit_notes;
DROP POLICY IF EXISTS "Authenticated users can create delivery challan items" ON public.delivery_challan_items;
DROP POLICY IF EXISTS "Authenticated users can update delivery challan items" ON public.delivery_challan_items;

-- Finance masters and journals: active Admin / Accounts only for writes.
DO $do$
DECLARE
  t text;
  old_name text;
  new_name text;
  p text := $pred$
    EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.is_active = true
        AND up.role IN ('admin', 'accounts')
    )
  $pred$;
BEGIN
  FOR t, old_name, new_name IN
    SELECT * FROM (VALUES
      ('accounting_periods','Authenticated users can manage accounting periods','Admin and accounts manage accounting_periods'),
      ('bank_reconciliations','Authenticated users can manage bank reconciliations','Admin and accounts manage bank_reconciliations'),
      ('bank_reconciliation_items','Authenticated users can manage bank reconciliation items','Admin and accounts manage bank_reconciliation_items'),
      ('chart_of_accounts','Authenticated users can manage chart of accounts','Admin and accounts manage chart_of_accounts'),
      ('organization_tax_settings','Authenticated users can manage tax settings','Admin and accounts manage organization_tax_settings'),
      ('tax_codes','Authenticated users can manage tax codes','Admin and accounts manage tax_codes'),
      ('expense_categories','Authenticated users can manage expense categories','Admin and accounts manage expense_categories'),
      ('petty_cash_books','Authenticated users can manage petty cash books','Admin and accounts manage petty_cash_books'),
      ('petty_cash_files','Authenticated users can manage petty cash files','Admin and accounts manage petty_cash_files')
    ) AS v(table_name, old_policy, new_policy)
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', old_name, t);
    EXECUTE format('CREATE POLICY %I ON public.%I FOR ALL TO authenticated USING (%s) WITH CHECK (%s)', new_name, t, p, p);
  END LOOP;
END
$do$;

CREATE POLICY "Admin and accounts manage petty_cash_vouchers"
  ON public.petty_cash_vouchers FOR ALL TO authenticated
  USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','accounts')))
  WITH CHECK (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','accounts')));
DROP POLICY IF EXISTS "Finance and audit can view petty_cash_vouchers" ON public.petty_cash_vouchers;
CREATE POLICY "Finance and audit can view petty_cash_vouchers"
  ON public.petty_cash_vouchers FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','accounts','auditor_ca')));

-- Petty-cash supporting documents: Finance can upload/delete; Auditor is read-only.
DROP POLICY IF EXISTS "Authenticated users can delete petty cash documents" ON public.petty_cash_documents;
DROP POLICY IF EXISTS "Authenticated users can insert petty cash documents" ON public.petty_cash_documents;
CREATE POLICY "Admin and accounts insert petty_cash_documents" ON public.petty_cash_documents FOR INSERT TO authenticated
  WITH CHECK (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','accounts')));
CREATE POLICY "Admin and accounts delete petty_cash_documents" ON public.petty_cash_documents FOR DELETE TO authenticated
  USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','accounts')));
DROP POLICY IF EXISTS "petty_cash_documents_select_finance" ON public.petty_cash_documents;
CREATE POLICY "petty_cash_documents_select_finance" ON public.petty_cash_documents FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','accounts','auditor_ca')));

-- Supplier and reservation operational access.
DROP POLICY IF EXISTS "Authenticated users can manage suppliers" ON public.suppliers;
CREATE POLICY "Operational roles manage suppliers" ON public.suppliers FOR ALL TO authenticated
  USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','accounts','sales','warehouse','manager')))
  WITH CHECK (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','accounts','sales','warehouse','manager')));
DROP POLICY IF EXISTS "Authenticated users can manage stock reservations" ON public.stock_reservations;
CREATE POLICY "Operational roles manage stock_reservations" ON public.stock_reservations FOR ALL TO authenticated
  USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','sales','warehouse','accounts','manager')))
  WITH CHECK (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','sales','warehouse','accounts','manager')));

-- Import containers: retain Admin UPDATE; restrict INSERT to Admin/Accounts/Warehouse.
DROP POLICY IF EXISTS "Users can create import containers" ON public.import_containers;
CREATE POLICY "Admin accounts warehouse insert import_containers" ON public.import_containers FOR INSERT TO authenticated
  WITH CHECK (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','accounts','warehouse')));

-- Import costing: Accounts/Admin may create and edit; existing draft-only header DELETE remains unchanged.
DROP POLICY IF EXISTS "import_cost_headers_insert" ON public.import_cost_headers;
DROP POLICY IF EXISTS "import_cost_headers_update" ON public.import_cost_headers;
CREATE POLICY "Admin and accounts insert import_cost_headers" ON public.import_cost_headers FOR INSERT TO authenticated
  WITH CHECK (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','accounts')));
CREATE POLICY "Admin and accounts update import_cost_headers" ON public.import_cost_headers FOR UPDATE TO authenticated
  USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','accounts')))
  WITH CHECK (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','accounts')));
DROP POLICY IF EXISTS "import_cost_items_delete" ON public.import_cost_items;
DROP POLICY IF EXISTS "import_cost_items_insert" ON public.import_cost_items;
DROP POLICY IF EXISTS "import_cost_items_update" ON public.import_cost_items;
CREATE POLICY "Admin and accounts insert import_cost_items" ON public.import_cost_items FOR INSERT TO authenticated
  WITH CHECK (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','accounts')));
CREATE POLICY "Admin and accounts update import_cost_items" ON public.import_cost_items FOR UPDATE TO authenticated
  USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','accounts')))
  WITH CHECK (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','accounts')));
CREATE POLICY "Admin and accounts delete import_cost_items" ON public.import_cost_items FOR DELETE TO authenticated
  USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','accounts')));

-- CRM inquiry items.
DROP POLICY IF EXISTS "Users can delete inquiry items" ON public.crm_inquiry_items;
DROP POLICY IF EXISTS "Users can insert inquiry items" ON public.crm_inquiry_items;
DROP POLICY IF EXISTS "Users can update inquiry items" ON public.crm_inquiry_items;
CREATE POLICY "CRM roles manage crm_inquiry_items" ON public.crm_inquiry_items FOR ALL TO authenticated
  USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','manager','sales')))
  WITH CHECK (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','manager','sales')));

-- CRM email template usage: retain active CRM roles.
DROP POLICY IF EXISTS "Users can update email template usage" ON public.crm_email_templates;
CREATE POLICY "CRM roles update crm_email_templates" ON public.crm_email_templates FOR UPDATE TO authenticated
  USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','manager','sales')))
  WITH CHECK (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','manager','sales')));

-- Active user helper avoids recursive user_profiles RLS checks.
CREATE OR REPLACE FUNCTION public._sec_is_active_user()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $function$
  SELECT EXISTS (
    SELECT 1 FROM public.user_profiles up
    WHERE up.id = auth.uid() AND up.is_active = true
  );
$function$;
REVOKE ALL ON FUNCTION public._sec_is_active_user() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public._sec_is_active_user() TO authenticated, service_role;

DROP POLICY IF EXISTS "Authenticated users can view profiles" ON public.user_profiles;
DROP POLICY IF EXISTS "Active authenticated users can view profiles" ON public.user_profiles;
CREATE POLICY "Active authenticated users can view profiles" ON public.user_profiles FOR SELECT TO authenticated
  USING (id=(SELECT auth.uid()) OR public._sec_is_active_user());
DROP POLICY IF EXISTS "Users can view all profiles" ON public.profiles;
DROP POLICY IF EXISTS "Active authenticated users can view profiles" ON public.profiles;
CREATE POLICY "Active authenticated users can view profiles" ON public.profiles FOR SELECT TO authenticated
  USING (id=(SELECT auth.uid()) OR public._sec_is_active_user());
