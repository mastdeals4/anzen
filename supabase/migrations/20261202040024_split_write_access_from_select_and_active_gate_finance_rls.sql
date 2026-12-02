-- Production migration already applied on 2026-12-02.
-- Replace overlapping ALL policies with command-specific write policies and keep
-- explicit read policies. Active staff permissions are preserved; inactive users
-- are no longer carried by older role-only write policies.

-- Capital contributions.
DROP POLICY IF EXISTS "Admins and accounts can manage capital contributions" ON public.capital_contributions;
CREATE POLICY "Admins and accounts can manage capital contributions insert" ON public.capital_contributions FOR INSERT TO authenticated WITH CHECK (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','accounts')));
CREATE POLICY "Admins and accounts can manage capital contributions update" ON public.capital_contributions FOR UPDATE TO authenticated USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','accounts'))) WITH CHECK (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','accounts')));
CREATE POLICY "Admins and accounts can manage capital contributions delete" ON public.capital_contributions FOR DELETE TO authenticated USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','accounts')));

-- Chart of accounts.
DROP POLICY IF EXISTS "Admin and accounts manage chart_of_accounts" ON public.chart_of_accounts;
CREATE POLICY "Admin and accounts manage chart_of_accounts insert" ON public.chart_of_accounts FOR INSERT TO authenticated WITH CHECK (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','accounts')));
CREATE POLICY "Admin and accounts manage chart_of_accounts update" ON public.chart_of_accounts FOR UPDATE TO authenticated USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','accounts'))) WITH CHECK (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','accounts')));
CREATE POLICY "Admin and accounts manage chart_of_accounts delete" ON public.chart_of_accounts FOR DELETE TO authenticated USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','accounts')));
DROP POLICY IF EXISTS "Allow users to view chart_of_accounts" ON public.chart_of_accounts;
CREATE POLICY "Active roles can view chart_of_accounts" ON public.chart_of_accounts FOR SELECT TO authenticated USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','accounts','sales','auditor_ca')));

-- Directors.
DROP POLICY IF EXISTS "Admins and accounts can manage directors" ON public.directors;
CREATE POLICY "Admins and accounts can manage directors insert" ON public.directors FOR INSERT TO authenticated WITH CHECK (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','accounts')));
CREATE POLICY "Admins and accounts can manage directors update" ON public.directors FOR UPDATE TO authenticated USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','accounts'))) WITH CHECK (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','accounts')));
CREATE POLICY "Admins and accounts can manage directors delete" ON public.directors FOR DELETE TO authenticated USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','accounts')));

-- Finance staff and utility masters.
DROP POLICY IF EXISTS "staff_master_write" ON public.finance_staff_master;
CREATE POLICY "staff_master_write insert" ON public.finance_staff_master FOR INSERT TO authenticated WITH CHECK (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','accounts')));
CREATE POLICY "staff_master_write update" ON public.finance_staff_master FOR UPDATE TO authenticated USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','accounts'))) WITH CHECK (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','accounts')));
CREATE POLICY "staff_master_write delete" ON public.finance_staff_master FOR DELETE TO authenticated USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','accounts')));
DROP POLICY IF EXISTS "utility_master_write" ON public.finance_utility_master;
CREATE POLICY "utility_master_write insert" ON public.finance_utility_master FOR INSERT TO authenticated WITH CHECK (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','accounts')));
CREATE POLICY "utility_master_write update" ON public.finance_utility_master FOR UPDATE TO authenticated USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','accounts'))) WITH CHECK (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','accounts')));
CREATE POLICY "utility_master_write delete" ON public.finance_utility_master FOR DELETE TO authenticated USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','accounts')));

-- Invoice rounding adjustments.
DROP POLICY IF EXISTS "invoice_rounding_adjustments_manage_finance" ON public.invoice_rounding_adjustments;
CREATE POLICY "invoice_rounding_adjustments_manage_finance insert" ON public.invoice_rounding_adjustments FOR INSERT TO authenticated WITH CHECK (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','accounts')));
CREATE POLICY "invoice_rounding_adjustments_manage_finance update" ON public.invoice_rounding_adjustments FOR UPDATE TO authenticated USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','accounts'))) WITH CHECK (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','accounts')));
CREATE POLICY "invoice_rounding_adjustments_manage_finance delete" ON public.invoice_rounding_adjustments FOR DELETE TO authenticated USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','accounts')));

-- Journal entries and lines: Finance writes; Finance and Auditor read.
DROP POLICY IF EXISTS "admin_accounts_manage_journal_entries" ON public.journal_entries;
CREATE POLICY "admin_accounts_manage_journal_entries insert" ON public.journal_entries FOR INSERT TO authenticated WITH CHECK (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','accounts')));
CREATE POLICY "admin_accounts_manage_journal_entries update" ON public.journal_entries FOR UPDATE TO authenticated USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','accounts'))) WITH CHECK (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','accounts')));
CREATE POLICY "admin_accounts_manage_journal_entries delete" ON public.journal_entries FOR DELETE TO authenticated USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','accounts')));
DROP POLICY IF EXISTS "Allow users to view journal_entries" ON public.journal_entries;
CREATE POLICY "Active finance roles can view journal_entries" ON public.journal_entries FOR SELECT TO authenticated USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','accounts','auditor_ca')));

DROP POLICY IF EXISTS "admin_accounts_manage_journal_entry_lines" ON public.journal_entry_lines;
CREATE POLICY "admin_accounts_manage_journal_entry_lines insert" ON public.journal_entry_lines FOR INSERT TO authenticated WITH CHECK (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','accounts')));
CREATE POLICY "admin_accounts_manage_journal_entry_lines update" ON public.journal_entry_lines FOR UPDATE TO authenticated USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','accounts'))) WITH CHECK (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','accounts')));
CREATE POLICY "admin_accounts_manage_journal_entry_lines delete" ON public.journal_entry_lines FOR DELETE TO authenticated USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','accounts')));
DROP POLICY IF EXISTS "Allow users to view journal_entry_lines" ON public.journal_entry_lines;
CREATE POLICY "Active finance roles can view journal_entry_lines" ON public.journal_entry_lines FOR SELECT TO authenticated USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','accounts','auditor_ca')));

-- Petty cash vouchers and receipt vouchers: writes stay with Finance; Auditor/Sales read-only as previously allowed.
DROP POLICY IF EXISTS "Admin and accounts manage petty_cash_vouchers" ON public.petty_cash_vouchers;
CREATE POLICY "Admin and accounts manage petty_cash_vouchers insert" ON public.petty_cash_vouchers FOR INSERT TO authenticated WITH CHECK (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','accounts')));
CREATE POLICY "Admin and accounts manage petty_cash_vouchers update" ON public.petty_cash_vouchers FOR UPDATE TO authenticated USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','accounts'))) WITH CHECK (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','accounts')));
CREATE POLICY "Admin and accounts manage petty_cash_vouchers delete" ON public.petty_cash_vouchers FOR DELETE TO authenticated USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','accounts')));
DROP POLICY IF EXISTS "admin_accounts_manage_receipt_vouchers" ON public.receipt_vouchers;
CREATE POLICY "admin_accounts_manage_receipt_vouchers insert" ON public.receipt_vouchers FOR INSERT TO authenticated WITH CHECK (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','accounts')));
CREATE POLICY "admin_accounts_manage_receipt_vouchers update" ON public.receipt_vouchers FOR UPDATE TO authenticated USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','accounts'))) WITH CHECK (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','accounts')));
CREATE POLICY "admin_accounts_manage_receipt_vouchers delete" ON public.receipt_vouchers FOR DELETE TO authenticated USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','accounts')));

-- Pending batch-cost adjustments: preserve the internal role helper for all write operations.
DROP POLICY IF EXISTS "pending_batch_cost_adjustments_write" ON public.pending_batch_cost_adjustments;
CREATE POLICY "pending_batch_cost_adjustments_write insert" ON public.pending_batch_cost_adjustments FOR INSERT TO authenticated WITH CHECK (public.inventory_v1_actor_allowed(ARRAY['admin'::text,'accounts'::text]));
CREATE POLICY "pending_batch_cost_adjustments_write update" ON public.pending_batch_cost_adjustments FOR UPDATE TO authenticated USING (public.inventory_v1_actor_allowed(ARRAY['admin'::text,'accounts'::text])) WITH CHECK (public.inventory_v1_actor_allowed(ARRAY['admin'::text,'accounts'::text]));
CREATE POLICY "pending_batch_cost_adjustments_write delete" ON public.pending_batch_cost_adjustments FOR DELETE TO authenticated USING (public.inventory_v1_actor_allowed(ARRAY['admin'::text,'accounts'::text]));

-- Tax calendar: reads remain available to signed-in users; writes Admin-only.
DROP POLICY IF EXISTS "tax_calendar_config_write" ON public.tax_calendar_config;
CREATE POLICY "tax_calendar_config_write insert" ON public.tax_calendar_config FOR INSERT TO authenticated WITH CHECK (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role='admin'));
CREATE POLICY "tax_calendar_config_write update" ON public.tax_calendar_config FOR UPDATE TO authenticated USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role='admin')) WITH CHECK (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role='admin'));
CREATE POLICY "tax_calendar_config_write delete" ON public.tax_calendar_config FOR DELETE TO authenticated USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role='admin'));

-- Stock reservations: active operational roles write; Auditor read-only.
DROP POLICY IF EXISTS "Operational roles manage stock_reservations" ON public.stock_reservations;
CREATE POLICY "Operational roles manage stock_reservations insert" ON public.stock_reservations FOR INSERT TO authenticated WITH CHECK (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','sales','warehouse','accounts','manager')));
CREATE POLICY "Operational roles manage stock_reservations update" ON public.stock_reservations FOR UPDATE TO authenticated USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','sales','warehouse','accounts','manager'))) WITH CHECK (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','sales','warehouse','accounts','manager')));
CREATE POLICY "Operational roles manage stock_reservations delete" ON public.stock_reservations FOR DELETE TO authenticated USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','sales','warehouse','accounts','manager')));
DROP POLICY IF EXISTS "Allow users to view stock_rejections" ON public.stock_reservations;
DROP POLICY IF EXISTS "Allow users to view stock_reservations" ON public.stock_reservations;
CREATE POLICY "Active roles can view stock_reservations" ON public.stock_reservations FOR SELECT TO authenticated USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','sales','warehouse','accounts','manager','auditor_ca')));

-- Suppliers: add Manager to read roles because the former ALL policy allowed it to SELECT.
DROP POLICY IF EXISTS "Operational roles manage suppliers" ON public.suppliers;
CREATE POLICY "Operational roles manage suppliers insert" ON public.suppliers FOR INSERT TO authenticated WITH CHECK (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','accounts','sales','warehouse','manager')));
CREATE POLICY "Operational roles manage suppliers update" ON public.suppliers FOR UPDATE TO authenticated USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','accounts','sales','warehouse','manager'))) WITH CHECK (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','accounts','sales','warehouse','manager')));
CREATE POLICY "Operational roles manage suppliers delete" ON public.suppliers FOR DELETE TO authenticated USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','accounts','sales','warehouse','manager')));
DROP POLICY IF EXISTS "Allow users to view suppliers" ON public.suppliers;
CREATE POLICY "Active roles can view suppliers" ON public.suppliers FOR SELECT TO authenticated USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','accounts','sales','warehouse','manager','auditor_ca')));

-- Company profiles: preserve authenticated reads, Admin insert/delete, Admin and Accounts update.
DROP POLICY IF EXISTS "company_profiles_admin_all" ON public.company_profiles;
DROP POLICY IF EXISTS "company_profiles_branding_update" ON public.company_profiles;
CREATE POLICY "Active admins insert company profiles" ON public.company_profiles FOR INSERT TO authenticated WITH CHECK (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role='admin'));
CREATE POLICY "Active admins update company profiles" ON public.company_profiles FOR UPDATE TO authenticated USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','accounts'))) WITH CHECK (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','accounts')));
CREATE POLICY "Active admins delete company profiles" ON public.company_profiles FOR DELETE TO authenticated USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role='admin'));
