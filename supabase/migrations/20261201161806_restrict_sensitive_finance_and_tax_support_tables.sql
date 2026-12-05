
BEGIN;

-- Finance settlement and tax allocation details.
DROP POLICY IF EXISTS "Users can view invoice payment allocations" ON public.invoice_payment_allocations;
CREATE POLICY invoice_payment_allocations_select_finance
  ON public.invoice_payment_allocations
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.is_active = true
        AND up.role IN ('admin', 'accounts', 'auditor_ca')
    )
  );

DROP POLICY IF EXISTS "Authenticated users can view expense pph allocations" ON public.finance_expense_pph_allocations;
CREATE POLICY finance_expense_pph_allocations_select_finance
  ON public.finance_expense_pph_allocations
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.is_active = true
        AND up.role IN ('admin', 'accounts', 'auditor_ca')
    )
  );

-- Indonesian VAT documents / Coretax evidence follow the existing
-- tax-compliance permission model, not the general authenticated role.
DROP POLICY IF EXISTS faktur_pajak_select ON public.faktur_pajak;
CREATE POLICY faktur_pajak_select_tax_roles
  ON public.faktur_pajak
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

DROP POLICY IF EXISTS faktur_pajak_files_select ON public.faktur_pajak_files;
CREATE POLICY faktur_pajak_files_select_tax_roles
  ON public.faktur_pajak_files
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

DROP POLICY IF EXISTS tax_payment_files_select ON public.tax_payment_files;
CREATE POLICY tax_payment_files_select_tax_roles
  ON public.tax_payment_files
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

-- Petty cash evidence is part of the finance record, and is restricted
-- consistently with petty_cash_transactions.
DROP POLICY IF EXISTS "Users can view petty cash documents" ON public.petty_cash_documents;
CREATE POLICY petty_cash_documents_select_finance
  ON public.petty_cash_documents
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.is_active = true
        AND up.role IN ('admin', 'accounts', 'auditor_ca')
    )
  );

-- FX revaluation records and their audit trail disclose unrealised gain/loss
-- positions and underlying supplier/customer exposures.
DROP POLICY IF EXISTS "Allow select on fx_revaluation_lines for authenticated" ON public.fx_revaluation_lines;
CREATE POLICY fx_revaluation_lines_select_finance
  ON public.fx_revaluation_lines
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.is_active = true
        AND up.role IN ('admin', 'accounts', 'auditor_ca')
    )
  );

DROP POLICY IF EXISTS "Allow select on fx_revaluations for authenticated" ON public.fx_revaluations;
CREATE POLICY fx_revaluations_select_finance
  ON public.fx_revaluations
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.is_active = true
        AND up.role IN ('admin', 'accounts', 'auditor_ca')
    )
  );

DROP POLICY IF EXISTS fx_rate_audit_select ON public.fx_exchange_rate_audit_log;
CREATE POLICY fx_exchange_rate_audit_select_finance
  ON public.fx_exchange_rate_audit_log
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.is_active = true
        AND up.role IN ('admin', 'accounts', 'auditor_ca')
    )
  );

-- COGS true-up allocations are detailed cost-layer accounting data.
DROP POLICY IF EXISTS cogs_trueup_allocations_select ON public.cogs_trueup_allocations;
CREATE POLICY cogs_trueup_allocations_select_finance
  ON public.cogs_trueup_allocations
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.is_active = true
        AND up.role IN ('admin', 'accounts', 'auditor_ca')
    )
  );

-- Director contact/address data and utility account numbers are restricted
-- to the Finance administration team.
DROP POLICY IF EXISTS "Authenticated users can view directors" ON public.directors;
CREATE POLICY directors_select_admin_accounts
  ON public.directors
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.is_active = true
        AND up.role IN ('admin', 'accounts')
    )
  );

DROP POLICY IF EXISTS utility_master_read ON public.finance_utility_master;
CREATE POLICY finance_utility_master_select_admin_accounts
  ON public.finance_utility_master
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.is_active = true
        AND up.role IN ('admin', 'accounts')
    )
  );

-- Employee directory records contain contact details.
DROP POLICY IF EXISTS "Users can view staff members" ON public.staff_members;
CREATE POLICY staff_members_select_finance
  ON public.staff_members
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.is_active = true
        AND up.role IN ('admin', 'accounts', 'auditor_ca')
    )
  );

-- Residual approval history is an accounting-control record.
DROP POLICY IF EXISTS reconciliation_residual_approvals_select ON public.reconciliation_residual_approvals;
CREATE POLICY reconciliation_residual_approvals_select_finance
  ON public.reconciliation_residual_approvals
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.is_active = true
        AND up.role IN ('admin', 'accounts', 'auditor_ca')
    )
  );

COMMIT;
;
