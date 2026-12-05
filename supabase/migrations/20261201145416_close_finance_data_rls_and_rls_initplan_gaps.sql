
BEGIN;

-- Bank statements are restricted to finance/audit roles; a legacy TRUE policy
-- was overriding the existing role-scoped policy.
DROP POLICY IF EXISTS "Users can view bank statement lines" ON public.bank_statement_lines;
DROP POLICY IF EXISTS "Allow users to view bank_statement_lines" ON public.bank_statement_lines;
CREATE POLICY bank_statement_lines_select_finance_roles
  ON public.bank_statement_lines
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.is_active = true
        AND up.role IN ('admin', 'accounts', 'auditor_ca')
    )
  );

DROP POLICY IF EXISTS "Users can view bank statement uploads" ON public.bank_statement_uploads;
CREATE POLICY bank_statement_uploads_select_finance_roles
  ON public.bank_statement_uploads
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.is_active = true
        AND up.role IN ('admin', 'accounts', 'auditor_ca')
    )
  );

-- Payroll/BPJS reads must remain limited to active Admin and Accounts users.
-- The existing bpjs_*_all policies already enforce this for writes and continue
-- to provide the permitted SELECT access once the permissive TRUE policies go.
DROP POLICY IF EXISTS bpjs_items_select ON public.bpjs_monthly_register_items;
DROP POLICY IF EXISTS bpjs_registers_select ON public.bpjs_monthly_registers;

-- Capital injections and customer receipts are finance records.
DROP POLICY IF EXISTS "Authenticated users can view capital contributions" ON public.capital_contributions;
CREATE POLICY capital_contributions_select_finance_roles
  ON public.capital_contributions
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.is_active = true
        AND up.role IN ('admin', 'accounts', 'auditor_ca')
    )
  );

DROP POLICY IF EXISTS "Authenticated users can view customer payments" ON public.customer_payments;
CREATE POLICY customer_payments_select_finance_roles
  ON public.customer_payments
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.is_active = true
        AND up.role IN ('admin', 'accounts', 'auditor_ca')
    )
  );

-- Preserve a user's ability to see their own transfer while keeping the
-- company-wide transfer ledger private to finance/audit roles.
DROP POLICY IF EXISTS "Users can view all fund transfers" ON public.fund_transfers;
CREATE POLICY fund_transfers_select_owner_or_finance
  ON public.fund_transfers
  FOR SELECT TO authenticated
  USING (
    created_by = (SELECT auth.uid())
    OR EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.is_active = true
        AND up.role IN ('admin', 'accounts', 'auditor_ca')
    )
  );

-- Remove the permissive petty-cash SELECT policies; retain only finance/audit.
DROP POLICY IF EXISTS "Users can view petty cash transactions" ON public.petty_cash_transactions;
DROP POLICY IF EXISTS "Allow users to view petty_cash_transactions" ON public.petty_cash_transactions;
CREATE POLICY petty_cash_transactions_select_finance_roles
  ON public.petty_cash_transactions
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.is_active = true
        AND up.role IN ('admin', 'accounts', 'auditor_ca')
    )
  );

-- Tax compliance access follows the existing write-role model, including
-- explicitly permissioned warehouse users.
DROP POLICY IF EXISTS tax_payments_select ON public.tax_payments;
CREATE POLICY tax_payments_select_tax_roles
  ON public.tax_payments
  FOR SELECT TO authenticated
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
  );

DROP POLICY IF EXISTS tax_periods_select ON public.tax_periods;
CREATE POLICY tax_periods_select_tax_roles
  ON public.tax_periods
  FOR SELECT TO authenticated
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
  );

-- Vendor AP and payment records are finance/audit data.
DROP POLICY IF EXISTS "Authenticated users can view vendor bills" ON public.vendor_bills;
CREATE POLICY vendor_bills_select_finance_roles
  ON public.vendor_bills
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.is_active = true
        AND up.role IN ('admin', 'accounts', 'auditor_ca')
    )
  );

DROP POLICY IF EXISTS "Authenticated users can view vendor payments" ON public.vendor_payments;
CREATE POLICY vendor_payments_select_finance_roles
  ON public.vendor_payments
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.is_active = true
        AND up.role IN ('admin', 'accounts', 'auditor_ca')
    )
  );

-- Staff finance master contains payroll/personnel data.
DROP POLICY IF EXISTS staff_master_read ON public.finance_staff_master;
CREATE POLICY staff_master_read_finance_roles
  ON public.finance_staff_master
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.is_active = true
        AND up.role IN ('admin', 'accounts')
    )
  );

-- App settings are used by Admin and Accounts in Settings.tsx. Do not expose
-- SMTP credentials or worker secrets to all authenticated staff.
DROP POLICY IF EXISTS "All authenticated users can view settings" ON public.app_settings;
CREATE POLICY app_settings_select_admin_accounts
  ON public.app_settings
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.is_active = true
        AND up.role IN ('admin', 'accounts')
    )
  );

-- CRM email inbox contains original correspondence. Limit the cross-mailbox
-- inbox to the roles operating CRM; mailbox tokens remain governed separately.
DROP POLICY IF EXISTS "Authenticated users can view emails" ON public.crm_email_inbox;
CREATE POLICY crm_email_inbox_select_crm_roles
  ON public.crm_email_inbox
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.is_active = true
        AND up.role IN ('admin', 'manager', 'sales')
    )
  );

-- Supabase recommends wrapping auth.<function>() in SELECT so it is evaluated
-- once per statement rather than once per row. Convert only the 202 affected
-- policies that still use a direct auth.uid() call.
DO $$
DECLARE
  p record;
  v_using text;
  v_check text;
  v_sql text;
BEGIN
  FOR p IN
    SELECT schemaname, tablename, policyname, qual, with_check
    FROM pg_policies
    WHERE schemaname = 'public'
      AND (
        COALESCE(qual, '') ~* 'auth\.uid\s*\(\s*\)'
        OR COALESCE(with_check, '') ~* 'auth\.uid\s*\(\s*\)'
      )
      AND NOT (
        COALESCE(qual, '') ~* 'select\s+auth\.uid\s*\(\s*\)'
        OR COALESCE(with_check, '') ~* 'select\s+auth\.uid\s*\(\s*\)'
      )
  LOOP
    v_using := CASE
      WHEN p.qual IS NULL THEN NULL
      ELSE regexp_replace(p.qual, 'auth\.uid\s*\(\s*\)', '(SELECT auth.uid())', 'gi')
    END;
    v_check := CASE
      WHEN p.with_check IS NULL THEN NULL
      ELSE regexp_replace(p.with_check, 'auth\.uid\s*\(\s*\)', '(SELECT auth.uid())', 'gi')
    END;

    v_sql := format('ALTER POLICY %I ON %I.%I', p.policyname, p.schemaname, p.tablename);
    IF v_using IS NOT NULL THEN
      v_sql := v_sql || format(' USING (%s)', v_using);
    END IF;
    IF v_check IS NOT NULL THEN
      v_sql := v_sql || format(' WITH CHECK (%s)', v_check);
    END IF;
    EXECUTE v_sql;
  END LOOP;
END;
$$;

COMMIT;
;
