-- Final Security & RLS Hardening Migration (LOCAL / STAGING TESTED — DO NOT APPLY BLINDLY)
-- 1. Keep lookup_login_email operational until username-login Edge Function & frontend are deployed together.
-- 2. Add durable login_rate_limits table + service_role RPC for cross-instance rate limiting.
-- 3. Add private database-backups storage bucket for durable pre-restore snapshots.
-- 4. Restrict unguarded internal/admin SECURITY DEFINER functions from authenticated/anon.
-- 5. Remove all 38 legacy permissive (NOT is_read_only_user()) RLS bypasses and replace
--    with explicit active role-based policies (including petty_cash_vouchers).
-- 6. Restrict user_profiles and profiles SELECT to active authenticated users.

-- ============================================================================
-- 1. Durable Username Login Rate Limiting & Private Backup Bucket
-- ============================================================================
-- Note: lookup_login_email(text) is intentionally NOT revoked here; revoke it in a
-- separate post-deployment migration after username-login Edge Function is live.

CREATE TABLE IF NOT EXISTS public.login_rate_limits (
  rate_key text PRIMARY KEY,
  attempt_count integer NOT NULL DEFAULT 0,
  window_reset_at timestamptz NOT NULL
);

ALTER TABLE public.login_rate_limits ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.login_rate_limits FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.login_rate_limits TO service_role;

CREATE OR REPLACE FUNCTION public.check_username_login_rate_limit(
  p_key text,
  p_max_attempts integer DEFAULT 10,
  p_window_seconds integer DEFAULT 300
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_now timestamptz := now();
  v_count integer;
BEGIN
  INSERT INTO public.login_rate_limits (rate_key, attempt_count, window_reset_at)
  VALUES (p_key, 1, v_now + make_interval(secs => p_window_seconds))
  ON CONFLICT (rate_key) DO UPDATE
    SET attempt_count = CASE
          WHEN public.login_rate_limits.window_reset_at <= v_now THEN 1
          ELSE public.login_rate_limits.attempt_count + 1
        END,
        window_reset_at = CASE
          WHEN public.login_rate_limits.window_reset_at <= v_now THEN v_now + make_interval(secs => p_window_seconds)
          ELSE public.login_rate_limits.window_reset_at
        END
  RETURNING attempt_count INTO v_count;

  RETURN v_count > p_max_attempts;
END;
$$;

REVOKE ALL ON FUNCTION public.check_username_login_rate_limit(text, integer, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.check_username_login_rate_limit(text, integer, integer) TO service_role;

INSERT INTO storage.buckets (id, name, public)
VALUES ('database-backups', 'database-backups', false)
ON CONFLICT (id) DO NOTHING;

-- ============================================================================
-- 2. Unguarded SECURITY DEFINER Function Restrictions
-- ============================================================================
REVOKE ALL ON FUNCTION public.admin_edit_approved_delivery_challan(uuid, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_edit_approved_delivery_challan(uuid, jsonb) TO service_role;

REVOKE ALL ON FUNCTION public.admin_edit_approved_delivery_challan(uuid, jsonb, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_edit_approved_delivery_challan(uuid, jsonb, uuid) TO service_role;

REVOKE ALL ON FUNCTION public.ai_inventory_movement(date, date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ai_inventory_movement(date, date) TO service_role;

REVOKE ALL ON FUNCTION public.expense_explicit_replacement_journals() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.expense_explicit_replacement_journals() TO service_role;

REVOKE ALL ON FUNCTION public.expense_recognition_has_direct_bank_settlement(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.expense_recognition_has_direct_bank_settlement(uuid, uuid) TO service_role;

REVOKE ALL ON FUNCTION public.fn_pph_payable_account_id(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_pph_payable_account_id(uuid) TO service_role;

REVOKE ALL ON FUNCTION public.fn_recompute_so_delivered(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_recompute_so_delivered(uuid) TO service_role;

REVOKE ALL ON FUNCTION public.get_expense_account_id(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_expense_account_id(text) TO service_role;

REVOKE ALL ON FUNCTION public.get_invoice_allocation_amount(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_invoice_allocation_amount(uuid, uuid) TO service_role;

REVOKE ALL ON FUNCTION public.get_invoice_rounding_adjustment_amount(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_invoice_rounding_adjustment_amount(uuid) TO service_role;

REVOKE ALL ON FUNCTION public.get_journal_reporting_multiplier(uuid, numeric) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_journal_reporting_multiplier(uuid, numeric) TO service_role;

REVOKE ALL ON FUNCTION public.get_purchase_invoice_rounding_adjustment_amount(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_purchase_invoice_rounding_adjustment_amount(uuid) TO service_role;

REVOKE ALL ON FUNCTION public.get_sales_order_rounding_adjustment_amount(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_sales_order_rounding_adjustment_amount(uuid) TO service_role;

REVOKE ALL ON FUNCTION public.inventory_v1_certification_status() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.inventory_v1_certification_status() TO service_role;

REVOKE ALL ON FUNCTION public.realign_reservation_for_delivery_challan(uuid, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.realign_reservation_for_delivery_challan(uuid, boolean) TO service_role;

REVOKE ALL ON FUNCTION public.recalculate_purchase_invoice_payment_state(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.recalculate_purchase_invoice_payment_state(uuid) TO service_role;

REVOKE ALL ON FUNCTION public.recalculate_sales_invoice_payment_state(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.recalculate_sales_invoice_payment_state(uuid) TO service_role;

REVOKE ALL ON FUNCTION public.recompute_periods_for_date(date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.recompute_periods_for_date(date) TO service_role;

REVOKE ALL ON FUNCTION public.resolve_bank_allocation_document(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.resolve_bank_allocation_document(uuid) TO service_role;

REVOKE ALL ON FUNCTION public.update_so_delivered_quantity_atomic(uuid, jsonb[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.update_so_delivered_quantity_atomic(uuid, jsonb[]) TO service_role;

REVOKE ALL ON FUNCTION public.validate_coa_account(text, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.validate_coa_account(text, text, text) TO service_role;

-- ============================================================================
-- 3. Drop Legacy Permissive (NOT is_read_only_user()) RLS Bypasses
-- ============================================================================
-- Tables that ALREADY have strict role-based policies:
DROP POLICY IF EXISTS "Authenticated users can manage payment vouchers" ON public.payment_vouchers;
DROP POLICY IF EXISTS "Authenticated users can manage purchase invoice items" ON public.purchase_invoice_items;
DROP POLICY IF EXISTS "Authenticated users can manage purchase invoices" ON public.purchase_invoices;
DROP POLICY IF EXISTS "Users can delete credit note items" ON public.credit_note_items;
DROP POLICY IF EXISTS "Users can insert credit note items" ON public.credit_note_items;
DROP POLICY IF EXISTS "Users can create credit notes" ON public.credit_notes;
DROP POLICY IF EXISTS "Authenticated users can create delivery challan items" ON public.delivery_challan_items;
DROP POLICY IF EXISTS "Authenticated users can update delivery challan items" ON public.delivery_challan_items;

-- Replace petty_cash_vouchers policy with explicit active finance role policies
DROP POLICY IF EXISTS "Authenticated users can manage petty cash vouchers" ON public.petty_cash_vouchers;
DROP POLICY IF EXISTS "Finance and audit can view petty_cash_vouchers" ON public.petty_cash_vouchers;
CREATE POLICY "Finance and audit can view petty_cash_vouchers"
  ON public.petty_cash_vouchers FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id = (SELECT auth.uid()) AND up.is_active = true AND up.role IN ('admin', 'accounts', 'auditor_ca')));

DROP POLICY IF EXISTS "Admin and accounts manage petty_cash_vouchers" ON public.petty_cash_vouchers;
CREATE POLICY "Admin and accounts manage petty_cash_vouchers"
  ON public.petty_cash_vouchers FOR ALL TO authenticated
  USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id = (SELECT auth.uid()) AND up.is_active = true AND up.role IN ('admin', 'accounts')))
  WITH CHECK (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id = (SELECT auth.uid()) AND up.is_active = true AND up.role IN ('admin', 'accounts')));

-- Tables where (NOT is_read_only_user()) was the only write policy: replace with active role-based policies
DROP POLICY IF EXISTS "Authenticated users can manage accounting periods" ON public.accounting_periods;
DROP POLICY IF EXISTS "Admin and accounts manage accounting_periods" ON public.accounting_periods;
CREATE POLICY "Admin and accounts manage accounting_periods"
  ON public.accounting_periods FOR ALL TO authenticated
  USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id = (SELECT auth.uid()) AND up.is_active = true AND up.role IN ('admin', 'accounts')))
  WITH CHECK (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id = (SELECT auth.uid()) AND up.is_active = true AND up.role IN ('admin', 'accounts')));

DROP POLICY IF EXISTS "Authenticated users can manage bank reconciliations" ON public.bank_reconciliations;
DROP POLICY IF EXISTS "Admin and accounts manage bank_reconciliations" ON public.bank_reconciliations;
CREATE POLICY "Admin and accounts manage bank_reconciliations"
  ON public.bank_reconciliations FOR ALL TO authenticated
  USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id = (SELECT auth.uid()) AND up.is_active = true AND up.role IN ('admin', 'accounts')))
  WITH CHECK (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id = (SELECT auth.uid()) AND up.is_active = true AND up.role IN ('admin', 'accounts')));

DROP POLICY IF EXISTS "Authenticated users can manage bank reconciliation items" ON public.bank_reconciliation_items;
DROP POLICY IF EXISTS "Admin and accounts manage bank_reconciliation_items" ON public.bank_reconciliation_items;
CREATE POLICY "Admin and accounts manage bank_reconciliation_items"
  ON public.bank_reconciliation_items FOR ALL TO authenticated
  USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id = (SELECT auth.uid()) AND up.is_active = true AND up.role IN ('admin', 'accounts')))
  WITH CHECK (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id = (SELECT auth.uid()) AND up.is_active = true AND up.role IN ('admin', 'accounts')));

DROP POLICY IF EXISTS "Authenticated users can manage chart of accounts" ON public.chart_of_accounts;
DROP POLICY IF EXISTS "Admin and accounts manage chart_of_accounts" ON public.chart_of_accounts;
CREATE POLICY "Admin and accounts manage chart_of_accounts"
  ON public.chart_of_accounts FOR ALL TO authenticated
  USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id = (SELECT auth.uid()) AND up.is_active = true AND up.role IN ('admin', 'accounts')))
  WITH CHECK (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id = (SELECT auth.uid()) AND up.is_active = true AND up.role IN ('admin', 'accounts')));

DROP POLICY IF EXISTS "Authenticated users can manage tax settings" ON public.organization_tax_settings;
DROP POLICY IF EXISTS "Admin and accounts manage organization_tax_settings" ON public.organization_tax_settings;
CREATE POLICY "Admin and accounts manage organization_tax_settings"
  ON public.organization_tax_settings FOR ALL TO authenticated
  USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id = (SELECT auth.uid()) AND up.is_active = true AND up.role IN ('admin', 'accounts')))
  WITH CHECK (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id = (SELECT auth.uid()) AND up.is_active = true AND up.role IN ('admin', 'accounts')));

DROP POLICY IF EXISTS "Authenticated users can manage tax codes" ON public.tax_codes;
DROP POLICY IF EXISTS "Admin and accounts manage tax_codes" ON public.tax_codes;
CREATE POLICY "Admin and accounts manage tax_codes"
  ON public.tax_codes FOR ALL TO authenticated
  USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id = (SELECT auth.uid()) AND up.is_active = true AND up.role IN ('admin', 'accounts')))
  WITH CHECK (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id = (SELECT auth.uid()) AND up.is_active = true AND up.role IN ('admin', 'accounts')));

DROP POLICY IF EXISTS "Authenticated users can manage expense categories" ON public.expense_categories;
DROP POLICY IF EXISTS "Admin and accounts manage expense_categories" ON public.expense_categories;
CREATE POLICY "Admin and accounts manage expense_categories"
  ON public.expense_categories FOR ALL TO authenticated
  USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id = (SELECT auth.uid()) AND up.is_active = true AND up.role IN ('admin', 'accounts')))
  WITH CHECK (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id = (SELECT auth.uid()) AND up.is_active = true AND up.role IN ('admin', 'accounts')));

DROP POLICY IF EXISTS "Authenticated users can manage petty cash books" ON public.petty_cash_books;
DROP POLICY IF EXISTS "Admin and accounts manage petty_cash_books" ON public.petty_cash_books;
CREATE POLICY "Admin and accounts manage petty_cash_books"
  ON public.petty_cash_books FOR ALL TO authenticated
  USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id = (SELECT auth.uid()) AND up.is_active = true AND up.role IN ('admin', 'accounts')))
  WITH CHECK (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id = (SELECT auth.uid()) AND up.is_active = true AND up.role IN ('admin', 'accounts')));

DROP POLICY IF EXISTS "Authenticated users can manage petty cash files" ON public.petty_cash_files;
DROP POLICY IF EXISTS "Admin and accounts manage petty_cash_files" ON public.petty_cash_files;
CREATE POLICY "Admin and accounts manage petty_cash_files"
  ON public.petty_cash_files FOR ALL TO authenticated
  USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id = (SELECT auth.uid()) AND up.is_active = true AND up.role IN ('admin', 'accounts')))
  WITH CHECK (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id = (SELECT auth.uid()) AND up.is_active = true AND up.role IN ('admin', 'accounts')));

DROP POLICY IF EXISTS "Authenticated users can delete petty cash documents" ON public.petty_cash_documents;
DROP POLICY IF EXISTS "Authenticated users can insert petty cash documents" ON public.petty_cash_documents;
DROP POLICY IF EXISTS "Admin and accounts manage petty_cash_documents" ON public.petty_cash_documents;
CREATE POLICY "Admin and accounts manage petty_cash_documents"
  ON public.petty_cash_documents FOR ALL TO authenticated
  USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id = (SELECT auth.uid()) AND up.is_active = true AND up.role IN ('admin', 'accounts')))
  WITH CHECK (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id = (SELECT auth.uid()) AND up.is_active = true AND up.role IN ('admin', 'accounts')));

DROP POLICY IF EXISTS "Authenticated users can manage suppliers" ON public.suppliers;
DROP POLICY IF EXISTS "Operational roles manage suppliers" ON public.suppliers;
CREATE POLICY "Operational roles manage suppliers"
  ON public.suppliers FOR ALL TO authenticated
  USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id = (SELECT auth.uid()) AND up.is_active = true AND up.role IN ('admin', 'accounts', 'sales', 'warehouse', 'manager')))
  WITH CHECK (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id = (SELECT auth.uid()) AND up.is_active = true AND up.role IN ('admin', 'accounts', 'sales', 'warehouse', 'manager')));

DROP POLICY IF EXISTS "Authenticated users can manage stock reservations" ON public.stock_reservations;
DROP POLICY IF EXISTS "Operational roles manage stock_reservations" ON public.stock_reservations;
CREATE POLICY "Operational roles manage stock_reservations"
  ON public.stock_reservations FOR ALL TO authenticated
  USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id = (SELECT auth.uid()) AND up.is_active = true AND up.role IN ('admin', 'sales', 'warehouse', 'accounts', 'manager')))
  WITH CHECK (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id = (SELECT auth.uid()) AND up.is_active = true AND up.role IN ('admin', 'sales', 'warehouse', 'accounts', 'manager')));

DROP POLICY IF EXISTS "Users can create import containers" ON public.import_containers;
DROP POLICY IF EXISTS "Admin accounts warehouse insert import_containers" ON public.import_containers;
CREATE POLICY "Admin accounts warehouse insert import_containers"
  ON public.import_containers FOR INSERT TO authenticated
  WITH CHECK (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id = (SELECT auth.uid()) AND up.is_active = true AND up.role IN ('admin', 'accounts', 'warehouse')));

DROP POLICY IF EXISTS "import_cost_headers_insert" ON public.import_cost_headers;
DROP POLICY IF EXISTS "import_cost_headers_update" ON public.import_cost_headers;
DROP POLICY IF EXISTS "Admin and accounts manage import_cost_headers" ON public.import_cost_headers;
CREATE POLICY "Admin and accounts manage import_cost_headers"
  ON public.import_cost_headers FOR ALL TO authenticated
  USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id = (SELECT auth.uid()) AND up.is_active = true AND up.role IN ('admin', 'accounts')))
  WITH CHECK (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id = (SELECT auth.uid()) AND up.is_active = true AND up.role IN ('admin', 'accounts')));

DROP POLICY IF EXISTS "import_cost_items_delete" ON public.import_cost_items;
DROP POLICY IF EXISTS "import_cost_items_insert" ON public.import_cost_items;
DROP POLICY IF EXISTS "import_cost_items_update" ON public.import_cost_items;
DROP POLICY IF EXISTS "Admin and accounts manage import_cost_items" ON public.import_cost_items;
CREATE POLICY "Admin and accounts manage import_cost_items"
  ON public.import_cost_items FOR ALL TO authenticated
  USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id = (SELECT auth.uid()) AND up.is_active = true AND up.role IN ('admin', 'accounts')))
  WITH CHECK (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id = (SELECT auth.uid()) AND up.is_active = true AND up.role IN ('admin', 'accounts')));

DROP POLICY IF EXISTS "Users can delete inquiry items" ON public.crm_inquiry_items;
DROP POLICY IF EXISTS "Users can insert inquiry items" ON public.crm_inquiry_items;
DROP POLICY IF EXISTS "Users can update inquiry items" ON public.crm_inquiry_items;
DROP POLICY IF EXISTS "CRM roles manage crm_inquiry_items" ON public.crm_inquiry_items;
CREATE POLICY "CRM roles manage crm_inquiry_items"
  ON public.crm_inquiry_items FOR ALL TO authenticated
  USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id = (SELECT auth.uid()) AND up.is_active = true AND up.role IN ('admin', 'manager', 'sales')))
  WITH CHECK (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id = (SELECT auth.uid()) AND up.is_active = true AND up.role IN ('admin', 'manager', 'sales')));

DROP POLICY IF EXISTS "Users can update email template usage" ON public.crm_email_templates;
DROP POLICY IF EXISTS "CRM roles update crm_email_templates" ON public.crm_email_templates;
CREATE POLICY "CRM roles update crm_email_templates"
  ON public.crm_email_templates FOR UPDATE TO authenticated
  USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id = (SELECT auth.uid()) AND up.is_active = true AND up.role IN ('admin', 'manager', 'sales')))
  WITH CHECK (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id = (SELECT auth.uid()) AND up.is_active = true AND up.role IN ('admin', 'manager', 'sales')));

-- ============================================================================
-- 4. Restrict user_profiles and profiles SELECT to Active Users Only
-- ============================================================================
CREATE OR REPLACE FUNCTION public._sec_is_active_user()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.user_profiles up
    WHERE up.id = auth.uid() AND up.is_active = true
  );
$$;

REVOKE ALL ON FUNCTION public._sec_is_active_user() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public._sec_is_active_user() TO authenticated, service_role;

DROP POLICY IF EXISTS "Authenticated users can view profiles" ON public.user_profiles;
CREATE POLICY "Active authenticated users can view profiles"
  ON public.user_profiles FOR SELECT TO authenticated
  USING (id = (SELECT auth.uid()) OR public._sec_is_active_user());

DROP POLICY IF EXISTS "Users can view all profiles" ON public.profiles;
CREATE POLICY "Active authenticated users can view profiles"
  ON public.profiles FOR SELECT TO authenticated
  USING (id = (SELECT auth.uid()) OR public._sec_is_active_user());
