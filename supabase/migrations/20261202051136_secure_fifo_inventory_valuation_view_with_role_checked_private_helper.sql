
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
BEGIN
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

CREATE OR REPLACE VIEW public.inventory_gl_valuation_reconciliation
WITH (security_invoker = true)
AS
WITH current_recon AS (
  SELECT *
  FROM private.get_inventory_reconciliation_as_of_for_app(CURRENT_DATE)
),
physical_qty AS (
  SELECT COALESCE(SUM(b.current_stock), 0::numeric) AS physical_stock_quantity
  FROM public.batches b
  WHERE COALESCE(b.is_active, true)
),
in_transit_qty AS (
  SELECT COALESCE(SUM(GREATEST(
    COALESCE(pii.quantity, 0::numeric) - COALESCE(receiving.received_quantity, 0::numeric),
    0::numeric
  )), 0::numeric) AS in_transit_quantity
  FROM public.purchase_invoices pi
  JOIN public.purchase_invoice_items pii
    ON pii.purchase_invoice_id = pi.id
   AND pii.item_type::text = 'inventory'::text
  LEFT JOIN LATERAL (
    SELECT COALESCE(SUM(pira.received_quantity), 0::numeric) AS received_quantity
    FROM public.purchase_invoice_receiving_allocations pira
    WHERE pira.purchase_invoice_item_id = pii.id
      AND pira.status = 'received'::text
  ) receiving ON true
  WHERE COALESCE(pi.status, ''::character varying)::text <> ALL (
    ARRAY['cancelled'::character varying::text, 'void'::character varying::text]
  )
    AND COALESCE(pii.quantity, 0::numeric) > COALESCE(receiving.received_quantity, 0::numeric)
)
SELECT
  r.gl_1130_as_of AS inventory_gl,
  ROUND(r.physical_batch_valuation_as_of + r.in_transit_valuation_as_of, 2) AS batch_valuation,
  r.net_unexplained_variance AS variance,
  r.physical_batch_valuation_as_of AS physical_batch_valuation,
  pq.physical_stock_quantity,
  r.in_transit_valuation_as_of AS in_transit_valuation,
  tq.in_transit_quantity,
  r.new_arrival_pending_as_of AS new_arrival_pending_erp_update,
  r.total_supported_valuation_as_of AS total_supported_valuation,
  r.net_unexplained_variance AS remaining_historical_variance
FROM current_recon r
CROSS JOIN physical_qty pq
CROSS JOIN in_transit_qty tq;
;
