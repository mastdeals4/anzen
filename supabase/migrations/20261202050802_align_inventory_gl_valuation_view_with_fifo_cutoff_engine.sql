
CREATE OR REPLACE VIEW public.inventory_gl_valuation_reconciliation AS
WITH current_recon AS (
  SELECT *
  FROM public.get_inventory_reconciliation_as_of(CURRENT_DATE)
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
