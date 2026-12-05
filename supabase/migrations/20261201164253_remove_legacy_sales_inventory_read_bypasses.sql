
BEGIN;

-- Credit note header and item reads retain all legitimate operational roles,
-- but require a live profile and no longer rely on broad legacy policies.
DROP POLICY IF EXISTS "Allow users to view credit_notes" ON public.credit_notes;
CREATE POLICY credit_notes_select_active_operational_roles
  ON public.credit_notes
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.is_active = true
        AND up.role IN ('admin', 'manager', 'accounts', 'sales', 'warehouse', 'auditor_ca')
    )
  );

CREATE POLICY credit_note_items_select_active_operational_roles
  ON public.credit_note_items
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.is_active = true
        AND up.role IN ('admin', 'manager', 'accounts', 'sales', 'warehouse', 'auditor_ca')
    )
  );

-- Delivery challan items should be visible only to the active operational roles.
DROP POLICY IF EXISTS "Authenticated users can view delivery challan items" ON public.delivery_challan_items;
DROP POLICY IF EXISTS "Allow authenticated users to view delivery_challan_items" ON public.delivery_challan_items;
DROP POLICY IF EXISTS "Allow users to view delivery_challan_items" ON public.delivery_challan_items;
CREATE POLICY delivery_challan_items_select_active_roles
  ON public.delivery_challan_items
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.is_active = true
        AND up.role IN ('admin', 'sales', 'accounts', 'auditor_ca', 'warehouse')
    )
  );

-- Sales invoice items include unit prices and FIFO COGS detail. The intended
-- role list mirrors the parent Sales Invoice workflow, with active status.
DROP POLICY IF EXISTS "All authenticated users can view invoice items" ON public.sales_invoice_items;
DROP POLICY IF EXISTS "Allow users to view sales_invoice_items" ON public.sales_invoice_items;
CREATE POLICY sales_invoice_items_select_active_roles
  ON public.sales_invoice_items
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.is_active = true
        AND up.role IN ('admin', 'sales', 'accounts', 'auditor_ca', 'warehouse')
    )
  );

-- Inventory movement reads remain Admin/Warehouse/Accounts/Auditor. Remove
-- the broad TRUE policy and its duplicate role policy.
DROP POLICY IF EXISTS "All authenticated users can view transactions" ON public.inventory_transactions;
DROP POLICY IF EXISTS "Authenticated users can view inventory transactions" ON public.inventory_transactions;
DROP POLICY IF EXISTS "Allow all authenticated users to view inventory_transactions" ON public.inventory_transactions;
CREATE POLICY inventory_transactions_select_active_roles
  ON public.inventory_transactions
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.is_active = true
        AND up.role IN ('admin', 'warehouse', 'accounts', 'auditor_ca')
    )
  );

-- Sales Orders and their child items require active commercial/warehouse
-- access. Keep the broadest intended role list and remove redundant policy.
DROP POLICY IF EXISTS "Allow users to view sales_orders" ON public.sales_orders;
CREATE POLICY sales_orders_select_active_roles
  ON public.sales_orders
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.is_active = true
        AND up.role IN ('admin', 'sales', 'accounts', 'auditor_ca', 'warehouse')
    )
  );

DROP POLICY IF EXISTS "Allow all authenticated users to view sales_order_items" ON public.sales_order_items;
DROP POLICY IF EXISTS "Allow users to view sales_order_items" ON public.sales_order_items;
CREATE POLICY sales_order_items_select_active_roles
  ON public.sales_order_items
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.is_active = true
        AND up.role IN ('admin', 'sales', 'accounts', 'auditor_ca', 'warehouse')
    )
  );

DROP POLICY IF EXISTS "Allow users to view delivery_challans" ON public.delivery_challans;
CREATE POLICY delivery_challans_select_active_roles
  ON public.delivery_challans
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.is_active = true
        AND up.role IN ('admin', 'sales', 'accounts', 'auditor_ca', 'warehouse')
    )
  );

DROP POLICY IF EXISTS "Allow users to view import_containers" ON public.import_containers;
CREATE POLICY import_containers_select_active_roles
  ON public.import_containers
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.is_active = true
        AND up.role IN ('admin', 'warehouse', 'accounts', 'auditor_ca')
    )
  );

COMMIT;
;
