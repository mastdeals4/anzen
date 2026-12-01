-- Security Hardening Migration: RLS, Least-Privilege Policies, View Security Invoker,
-- Function Search Path, and SECURITY DEFINER Execute Privilege Restrictions.

-- 1. Enable RLS on the 4 unprotected audit/reconciliation/queue tables
ALTER TABLE public.legacy_cash_import_cost_audit ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.historical_layer_cogs_reconciliations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.inventory_month_end_snapshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.inventory_recalculation_queue ENABLE ROW LEVEL SECURITY;

-- Defense-in-depth: revoke table privileges from PUBLIC/anon and write privileges from authenticated
REVOKE ALL ON TABLE
  public.legacy_cash_import_cost_audit,
  public.historical_layer_cogs_reconciliations,
  public.inventory_month_end_snapshots,
  public.inventory_recalculation_queue
FROM PUBLIC, anon, authenticated;

GRANT SELECT ON TABLE
  public.legacy_cash_import_cost_audit,
  public.historical_layer_cogs_reconciliations,
  public.inventory_month_end_snapshots,
  public.inventory_recalculation_queue
TO authenticated;

GRANT ALL ON TABLE
  public.legacy_cash_import_cost_audit,
  public.historical_layer_cogs_reconciliations,
  public.inventory_month_end_snapshots,
  public.inventory_recalculation_queue
TO service_role;

-- Least-privilege read-only SELECT policies for finance/audit roles (admin, accounts, auditor_ca).
-- Writes remain restricted to service_role and SECURITY DEFINER triggers/functions.
DROP POLICY IF EXISTS "Finance and audit can view legacy_cash_import_cost_audit" ON public.legacy_cash_import_cost_audit;
CREATE POLICY "Finance and audit can view legacy_cash_import_cost_audit"
  ON public.legacy_cash_import_cost_audit
  FOR SELECT
  TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.is_active = true
        AND up.role IN ('admin', 'accounts', 'auditor_ca')
    )
  );

DROP POLICY IF EXISTS "Finance and audit can view layer COGS reconciliations" ON public.historical_layer_cogs_reconciliations;
CREATE POLICY "Finance and audit can view layer COGS reconciliations"
  ON public.historical_layer_cogs_reconciliations
  FOR SELECT
  TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.is_active = true
        AND up.role IN ('admin', 'accounts', 'auditor_ca')
    )
  );

DROP POLICY IF EXISTS "Finance and audit can view inventory_month_end_snapshots" ON public.inventory_month_end_snapshots;
CREATE POLICY "Finance and audit can view inventory_month_end_snapshots"
  ON public.inventory_month_end_snapshots
  FOR SELECT
  TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.is_active = true
        AND up.role IN ('admin', 'accounts', 'auditor_ca')
    )
  );

DROP POLICY IF EXISTS "Finance and audit can view inventory_recalculation_queue" ON public.inventory_recalculation_queue;
CREATE POLICY "Finance and audit can view inventory_recalculation_queue"
  ON public.inventory_recalculation_queue
  FOR SELECT
  TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.is_active = true
        AND up.role IN ('admin', 'accounts', 'auditor_ca')
    )
  );

-- 2. Convert inventory_gl_valuation_reconciliation from SECURITY DEFINER to security_invoker
ALTER VIEW public.inventory_gl_valuation_reconciliation SET (security_invoker = true);
REVOKE ALL ON public.inventory_gl_valuation_reconciliation FROM PUBLIC, anon;
GRANT SELECT ON public.inventory_gl_valuation_reconciliation TO authenticated, service_role;

-- 3. Fix mutable search_path on to_month_end
ALTER FUNCTION public.to_month_end(date) SET search_path = pg_catalog, public, pg_temp;

-- 4. Restrict SECURITY DEFINER trigger functions (triggers execute automatically on DML)
REVOKE ALL ON FUNCTION public.trg_enforce_residual_approval_security() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.trg_enqueue_historical_inventory_recalc() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.trg_fx_exchange_rates_security_and_audit() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.trg_sales_invoice_items_propagate_cogs() FROM PUBLIC, anon, authenticated;

-- 5. Restrict internal queue, snapshot, dry-run, and backend-only SECURITY DEFINER functions to service_role
REVOKE ALL ON FUNCTION public.enqueue_historical_inventory_recalc(text, uuid, text, date, date, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.enqueue_historical_inventory_recalc(text, uuid, text, date, date, text) TO service_role;

REVOKE ALL ON FUNCTION public.get_inventory_recalculation_status() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_inventory_recalculation_status() TO service_role;

REVOKE ALL ON FUNCTION public.process_inventory_recalculation_queue(integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.process_inventory_recalculation_queue(integer) TO service_role;

REVOKE ALL ON FUNCTION public.refresh_inventory_month_end_snapshots(date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.refresh_inventory_month_end_snapshots(date) TO service_role;

REVOKE ALL ON FUNCTION public.dry_run_dynamic_costing_reconciliation() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.dry_run_dynamic_costing_reconciliation() TO service_role;

REVOKE ALL ON FUNCTION public.get_accounting_subledger_reconciliation(date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_accounting_subledger_reconciliation(date) TO service_role;

REVOKE ALL ON FUNCTION public.get_approved_fx_rate(text, date, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_approved_fx_rate(text, date, text) TO service_role;

REVOKE ALL ON FUNCTION public.get_cogs_period_timing_bridge(date, date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_cogs_period_timing_bridge(date, date) TO service_role;

REVOKE ALL ON FUNCTION public.get_financial_pnl_and_fx_reconciliation(date, date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_financial_pnl_and_fx_reconciliation(date, date) TO service_role;

REVOKE ALL ON FUNCTION public.get_full_costing_dry_run_report() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_full_costing_dry_run_report() TO service_role;

REVOKE ALL ON FUNCTION public.get_inventory_1130_as_of_variance(date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_inventory_1130_as_of_variance(date) TO service_role;

REVOKE ALL ON FUNCTION public.get_inventory_reconciliation_as_of(date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_inventory_reconciliation_as_of(date) TO service_role;

REVOKE ALL ON FUNCTION public.get_inventory_valuation_as_of(date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_inventory_valuation_as_of(date) TO service_role;

REVOKE ALL ON FUNCTION public.preview_fx_rate_correction_impact(text, date, numeric) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.preview_fx_rate_correction_impact(text, date, numeric) TO service_role;

REVOKE ALL ON FUNCTION public.resolve_bank_line_matched_entries(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.resolve_bank_line_matched_entries(uuid) TO service_role;

-- 6. Remove PUBLIC and anon execute on ERP-called SECURITY DEFINER functions (authenticated + internal role checks retained)
REVOKE ALL ON FUNCTION public.recalculate_locked_batch_with_authorization(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.recalculate_locked_batch_with_authorization(uuid, text) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.revise_posted_sales_invoice(uuid, jsonb, numeric, numeric, numeric, numeric, numeric, date, integer, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.revise_posted_sales_invoice(uuid, jsonb, numeric, numeric, numeric, numeric, numeric, date, integer, text, text) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.update_finance_expense_analytical_allocation(uuid, uuid, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_finance_expense_analytical_allocation(uuid, uuid, jsonb) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.update_petty_cash_analytical_allocation(uuid, uuid, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_petty_cash_analytical_allocation(uuid, uuid, jsonb) TO authenticated, service_role;

-- Note: public.lookup_login_email(text) intentionally retains anon + authenticated EXECUTE for pre-login username resolution.
