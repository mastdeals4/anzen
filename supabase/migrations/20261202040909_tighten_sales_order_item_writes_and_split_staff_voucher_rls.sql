-- Staff master: preserve Active Admin/Accounts write and Auditor read-only.
DROP POLICY IF EXISTS "Admin and accounts can manage staff members" ON public.staff_members;
CREATE POLICY "Active Admin and Accounts insert staff members"
  ON public.staff_members FOR INSERT TO authenticated
  WITH CHECK (EXISTS (
    SELECT 1 FROM public.user_profiles up
    WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','accounts')
  ));
CREATE POLICY "Active Admin and Accounts update staff members"
  ON public.staff_members FOR UPDATE TO authenticated
  USING (EXISTS (
    SELECT 1 FROM public.user_profiles up
    WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','accounts')
  ))
  WITH CHECK (EXISTS (
    SELECT 1 FROM public.user_profiles up
    WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','accounts')
  ));
CREATE POLICY "Active Admin and Accounts delete staff members"
  ON public.staff_members FOR DELETE TO authenticated
  USING (EXISTS (
    SELECT 1 FROM public.user_profiles up
    WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','accounts')
  ));

-- Voucher allocations: preserve Admin/Accounts write, while Sales and Auditor remain read-only.
DROP POLICY IF EXISTS "admin_accounts_manage_voucher_allocations" ON public.voucher_allocations;
CREATE POLICY "Active Admin and Accounts insert voucher_allocations"
  ON public.voucher_allocations FOR INSERT TO authenticated
  WITH CHECK (EXISTS (
    SELECT 1 FROM public.user_profiles up
    WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','accounts')
  ));
CREATE POLICY "Active Admin and Accounts update voucher_allocations"
  ON public.voucher_allocations FOR UPDATE TO authenticated
  USING (EXISTS (
    SELECT 1 FROM public.user_profiles up
    WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','accounts')
  ))
  WITH CHECK (EXISTS (
    SELECT 1 FROM public.user_profiles up
    WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','accounts')
  ));
CREATE POLICY "Active Admin and Accounts delete voucher_allocations"
  ON public.voucher_allocations FOR DELETE TO authenticated
  USING (EXISTS (
    SELECT 1 FROM public.user_profiles up
    WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','accounts')
  ));

-- Sales order items already have explicit active Admin/Sales/Warehouse write policies
-- and an explicit active read policy for Admin/Sales/Accounts/Auditor/Warehouse.
-- Remove the older parent-row-only ALL policy that bypassed the intended write roles.
DROP POLICY IF EXISTS "Users can manage sales order items" ON public.sales_order_items;

-- Pricing config: the explicit Admin/Manager policy expresses intended UPDATE access.
-- Replace the contradictory legacy Admin-only rule with one active Admin/Manager policy.
DROP POLICY IF EXISTS "Only admin can update pricing settings" ON public.pricing_settings;
DROP POLICY IF EXISTS "admin_manager_update_pricing_settings" ON public.pricing_settings;
CREATE POLICY "Active Admin and Managers can update pricing settings"
  ON public.pricing_settings FOR UPDATE TO authenticated
  USING (EXISTS (
    SELECT 1 FROM public.user_profiles up
    WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','manager')
  ))
  WITH CHECK (EXISTS (
    SELECT 1 FROM public.user_profiles up
    WHERE up.id=(SELECT auth.uid()) AND up.is_active=true AND up.role IN ('admin','manager')
  ));
