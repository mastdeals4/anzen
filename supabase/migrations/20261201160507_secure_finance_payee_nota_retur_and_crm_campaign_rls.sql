
BEGIN;

-- Finance payees contain national IDs, NPWP and bank account numbers.
-- Keep these records inside the Finance administration team.
DROP POLICY IF EXISTS "Allow authenticated insert/update on finance_payees" ON public.finance_payees;
DROP POLICY IF EXISTS "Allow authenticated read on finance_payees" ON public.finance_payees;

CREATE POLICY finance_payees_read_admin_accounts
  ON public.finance_payees
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.is_active = true
        AND up.role IN ('admin', 'accounts')
    )
  );

CREATE POLICY finance_payees_manage_admin_accounts
  ON public.finance_payees
  FOR ALL TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.is_active = true
        AND up.role IN ('admin', 'accounts')
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.is_active = true
        AND up.role IN ('admin', 'accounts')
    )
  );

-- Rounding adjustments affect the financial settlement of posted documents.
DROP POLICY IF EXISTS "Allow read for authenticated" ON public.invoice_rounding_adjustments;
DROP POLICY IF EXISTS "Allow write for authenticated" ON public.invoice_rounding_adjustments;

CREATE POLICY invoice_rounding_adjustments_read_finance
  ON public.invoice_rounding_adjustments
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.is_active = true
        AND up.role IN ('admin', 'accounts', 'auditor_ca')
    )
  );

CREATE POLICY invoice_rounding_adjustments_manage_finance
  ON public.invoice_rounding_adjustments
  FOR ALL TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.is_active = true
        AND up.role IN ('admin', 'accounts')
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.is_active = true
        AND up.role IN ('admin', 'accounts')
    )
  );

-- Coretax / Nota Retur follows the existing Tax Compliance module permissions.
-- Warehouse can access only when explicitly granted tax-compliance permission.
DROP POLICY IF EXISTS "Authenticated users full access to nota_retur" ON public.nota_retur;
DROP POLICY IF EXISTS "Authenticated users full access to nota_retur_items" ON public.nota_retur_items;

CREATE POLICY nota_retur_tax_compliance_access
  ON public.nota_retur
  FOR ALL TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.is_active = true
        AND (
          up.role IN ('admin', 'manager', 'accounts')
          OR (
            up.role = 'warehouse'
            AND EXISTS (
              SELECT 1 FROM public.user_permissions permission
              WHERE permission.user_id = up.id
                AND permission.module = 'tax-compliance'
                AND permission.can_access = true
            )
          )
        )
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1
      FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.is_active = true
        AND (
          up.role IN ('admin', 'manager', 'accounts')
          OR (
            up.role = 'warehouse'
            AND EXISTS (
              SELECT 1 FROM public.user_permissions permission
              WHERE permission.user_id = up.id
                AND permission.module = 'tax-compliance'
                AND permission.can_access = true
            )
          )
        )
    )
  );

CREATE POLICY nota_retur_items_tax_compliance_access
  ON public.nota_retur_items
  FOR ALL TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.is_active = true
        AND (
          up.role IN ('admin', 'manager', 'accounts')
          OR (
            up.role = 'warehouse'
            AND EXISTS (
              SELECT 1 FROM public.user_permissions permission
              WHERE permission.user_id = up.id
                AND permission.module = 'tax-compliance'
                AND permission.can_access = true
            )
          )
        )
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1
      FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.is_active = true
        AND (
          up.role IN ('admin', 'manager', 'accounts')
          OR (
            up.role = 'warehouse'
            AND EXISTS (
              SELECT 1 FROM public.user_permissions permission
              WHERE permission.user_id = up.id
                AND permission.module = 'tax-compliance'
                AND permission.can_access = true
            )
          )
        )
    )
  );

-- CRM phone data and campaign audiences are managed by CRM operators.
DROP POLICY IF EXISTS "Allow authenticated delete crm_contact_phones" ON public.crm_contact_phones;
DROP POLICY IF EXISTS "Allow authenticated insert crm_contact_phones" ON public.crm_contact_phones;
DROP POLICY IF EXISTS "Allow authenticated read crm_contact_phones" ON public.crm_contact_phones;
DROP POLICY IF EXISTS "Allow authenticated update crm_contact_phones" ON public.crm_contact_phones;

CREATE POLICY crm_contact_phones_select_crm_roles
  ON public.crm_contact_phones
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.is_active = true
        AND up.role IN ('admin', 'manager', 'sales')
    )
  );

CREATE POLICY crm_contact_phones_manage_crm_roles
  ON public.crm_contact_phones
  FOR ALL TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.is_active = true
        AND up.role IN ('admin', 'manager', 'sales')
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.is_active = true
        AND up.role IN ('admin', 'manager', 'sales')
    )
  );

-- Outbound WhatsApp campaigns can contact customers and must be restricted
-- to CRM operators. The queue worker uses service_role and is unaffected.
DROP POLICY IF EXISTS "Allow authenticated read whatsapp_campaigns" ON public.whatsapp_campaigns;
DROP POLICY IF EXISTS "Allow authenticated write whatsapp_campaigns" ON public.whatsapp_campaigns;
DROP POLICY IF EXISTS "Allow authenticated read whatsapp_campaign_recipients" ON public.whatsapp_campaign_recipients;
DROP POLICY IF EXISTS "Allow authenticated write whatsapp_campaign_recipients" ON public.whatsapp_campaign_recipients;

CREATE POLICY whatsapp_campaigns_select_crm_roles
  ON public.whatsapp_campaigns
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.is_active = true
        AND up.role IN ('admin', 'manager', 'sales')
    )
  );

CREATE POLICY whatsapp_campaigns_manage_crm_roles
  ON public.whatsapp_campaigns
  FOR ALL TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.is_active = true
        AND up.role IN ('admin', 'manager', 'sales')
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.is_active = true
        AND up.role IN ('admin', 'manager', 'sales')
    )
  );

CREATE POLICY whatsapp_campaign_recipients_select_crm_roles
  ON public.whatsapp_campaign_recipients
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.is_active = true
        AND up.role IN ('admin', 'manager', 'sales')
    )
  );

CREATE POLICY whatsapp_campaign_recipients_manage_crm_roles
  ON public.whatsapp_campaign_recipients
  FOR ALL TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.is_active = true
        AND up.role IN ('admin', 'manager', 'sales')
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.is_active = true
        AND up.role IN ('admin', 'manager', 'sales')
    )
  );

COMMIT;
;
