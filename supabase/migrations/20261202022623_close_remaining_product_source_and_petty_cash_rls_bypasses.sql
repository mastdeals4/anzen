-- Production migration already applied on 2026-12-02.
DROP POLICY IF EXISTS "Authenticated users can manage petty cash vouchers" ON public.petty_cash_vouchers;

-- Product-source master data: active operational roles write; active auditors read only.
DROP POLICY IF EXISTS "Authenticated users can read product sources" ON public.product_sources;
DROP POLICY IF EXISTS "Authenticated users can insert product sources" ON public.product_sources;
DROP POLICY IF EXISTS "Authenticated users can update product sources" ON public.product_sources;
DROP POLICY IF EXISTS "Authenticated users can delete product sources" ON public.product_sources;
CREATE POLICY "Active operational roles read product sources" ON public.product_sources FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','manager','sales','accounts','warehouse','auditor_ca')));
CREATE POLICY "Operational roles insert product sources" ON public.product_sources FOR INSERT TO authenticated
  WITH CHECK (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','manager','sales','accounts','warehouse')));
CREATE POLICY "Operational roles update product sources" ON public.product_sources FOR UPDATE TO authenticated
  USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','manager','sales','accounts','warehouse')))
  WITH CHECK (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','manager','sales','accounts','warehouse')));
CREATE POLICY "Operational roles delete product sources" ON public.product_sources FOR DELETE TO authenticated
  USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','manager','sales','accounts','warehouse')));

DROP POLICY IF EXISTS "Authenticated users can read source documents" ON public.product_source_documents;
DROP POLICY IF EXISTS "Authenticated users can insert source documents" ON public.product_source_documents;
DROP POLICY IF EXISTS "Authenticated users can update source documents" ON public.product_source_documents;
DROP POLICY IF EXISTS "Authenticated users can delete source documents" ON public.product_source_documents;
CREATE POLICY "Active operational roles read source documents" ON public.product_source_documents FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','manager','sales','accounts','warehouse','auditor_ca')));
CREATE POLICY "Operational roles insert source documents" ON public.product_source_documents FOR INSERT TO authenticated
  WITH CHECK (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','manager','sales','accounts','warehouse')));
CREATE POLICY "Operational roles update source documents" ON public.product_source_documents FOR UPDATE TO authenticated
  USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','manager','sales','accounts','warehouse')))
  WITH CHECK (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','manager','sales','accounts','warehouse')));
CREATE POLICY "Operational roles delete source documents" ON public.product_source_documents FOR DELETE TO authenticated
  USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','manager','sales','accounts','warehouse')));
