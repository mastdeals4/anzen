
CREATE OR REPLACE FUNCTION private.get_inventory_reconciliation_as_of_for_app(p_as_of_date date)
RETURNS TABLE(
  as_of_date date,
  gl_1130_as_of numeric,
  physical_batch_valuation_as_of numeric,
  post_date_cost_adjustments numeric,
  in_transit_valuation_as_of numeric,
  new_arrival_pending_as_of numeric,
  total_supported_valuation_as_of numeric,
  invoices_posted_not_delivered_as_of numeric,
  delivered_not_posted_as_of numeric,
  delivery_invoice_timing_bridge_as_of numeric,
  unneutralized_migration_bridge_as_of numeric,
  invoice_vs_container_cogs_delta_as_of numeric,
  reconciled_gl_benchmark_as_of numeric,
  net_unexplained_variance numeric
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, private, pg_temp
AS $function$
DECLARE
  v_role text;
  v_jwt_role text := auth.role();
BEGIN
  -- Trusted service/database execution is used by internal reporting and scheduled jobs.
  IF v_jwt_role IS NULL OR v_jwt_role = 'service_role' THEN
    RETURN QUERY SELECT * FROM public.get_inventory_reconciliation_as_of(p_as_of_date);
    RETURN;
  END IF;

  IF v_jwt_role <> 'authenticated' THEN
    RAISE EXCEPTION 'Not authorized to view inventory GL reconciliation'
      USING ERRCODE = '42501';
  END IF;

  SELECT up.role
    INTO v_role
  FROM public.user_profiles up
  WHERE up.id = auth.uid()
    AND up.is_active = true;

  IF v_role IS NULL OR v_role NOT IN ('admin', 'accounts', 'auditor_ca') THEN
    RAISE EXCEPTION 'Not authorized to view inventory GL reconciliation'
      USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  SELECT *
  FROM public.get_inventory_reconciliation_as_of(p_as_of_date);
END;
$function$;

REVOKE ALL ON FUNCTION private.get_inventory_reconciliation_as_of_for_app(date) FROM PUBLIC, anon;
GRANT USAGE ON SCHEMA private TO authenticated;
GRANT EXECUTE ON FUNCTION private.get_inventory_reconciliation_as_of_for_app(date) TO authenticated;
ALTER VIEW public.inventory_gl_valuation_reconciliation SET (security_invoker = true);
;
