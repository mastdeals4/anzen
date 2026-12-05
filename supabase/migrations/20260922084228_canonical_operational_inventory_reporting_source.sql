
-- Canonical physical inventory movement source for operational reporting/AI.
-- Legacy inventory_transactions remain preserved for audit, but are not part of
-- this operational movement source.

DROP VIEW IF EXISTS public.inventory_operational_physical_ledger;

CREATE VIEW public.inventory_operational_physical_ledger AS
WITH cfg AS (
  SELECT enforcement_started_at
  FROM public.inventory_engine_certification
  WHERE singleton
),
batch_receipts AS (
  SELECT
    b.id AS source_id,
    b.product_id,
    b.id AS batch_id,
    b.import_date AS transaction_date,
    b.import_quantity AS quantity,
    'batch_receipt'::text AS source_type,
    b.batch_number AS reference_number
  FROM public.batches b
  WHERE COALESCE(b.import_quantity, 0) > 0
    AND b.import_date IS NOT NULL
),
approved_deliveries AS (
  SELECT
    dci.id AS source_id,
    dci.product_id,
    dci.batch_id,
    dc.challan_date AS transaction_date,
    -ABS(COALESCE(dci.quantity, 0)) AS quantity,
    'delivery_challan'::text AS source_type,
    dc.challan_number AS reference_number
  FROM public.delivery_challan_items dci
  JOIN public.delivery_challans dc
    ON dc.id = dci.challan_id
  WHERE dc.approval_status = 'approved'
    AND COALESCE(dci.quantity, 0) > 0
),
canonical_post_cutover_changes AS (
  SELECT
    it.id AS source_id,
    it.product_id,
    it.batch_id,
    it.transaction_date,
    it.quantity,
    CASE
      WHEN it.transaction_type = 'return' THEN 'canonical_return'
      ELSE 'canonical_adjustment'
    END AS source_type,
    it.reference_number
  FROM public.inventory_transactions it
  CROSS JOIN cfg
  WHERE it.created_at >= cfg.enforcement_started_at
    AND it.transaction_type IN ('return', 'adjustment')
    AND it.metadata->>'canonical_engine_version' = '1.0'
    AND COALESCE((it.metadata->>'superseded')::boolean, false) = false
    AND COALESCE(it.reference_type, '') NOT IN (
      'purchase_invoice_receiving',
      'historical_stock_repair'
    )
)
SELECT
  source_id,
  product_id,
  batch_id,
  transaction_date,
  quantity,
  source_type,
  reference_number
FROM batch_receipts
UNION ALL
SELECT
  source_id,
  product_id,
  batch_id,
  transaction_date,
  quantity,
  source_type,
  reference_number
FROM approved_deliveries
UNION ALL
SELECT
  source_id,
  product_id,
  batch_id,
  transaction_date,
  quantity,
  source_type,
  reference_number
FROM canonical_post_cutover_changes;

COMMENT ON VIEW public.inventory_operational_physical_ledger IS
'Canonical physical inventory movement source for operational reports and AI. Uses batch receipts, approved delivery challans, and genuine canonical post-cutover returns/adjustments. Legacy inventory_transactions evidence, reservations, repairs, and duplicate invoice movement rows are excluded. Do not independently sum legacy inventory_transactions for operational stock.';

CREATE OR REPLACE FUNCTION public.inventory_v1_movement_report(
  p_date_from date,
  p_date_to date
)
RETURNS TABLE(
  product_id uuid,
  product_code text,
  product_name text,
  unit text,
  opening numeric,
  in_qty numeric,
  out_qty numeric,
  reserved_qty numeric,
  closing numeric,
  current_stock numeric
)
LANGUAGE sql
STABLE
SET search_path TO 'public'
AS $function$
  WITH movement_totals AS (
    SELECT
      m.product_id,
      COALESCE(SUM(m.quantity) FILTER (
        WHERE m.transaction_date < p_date_from
      ), 0) AS opening,
      COALESCE(SUM(m.quantity) FILTER (
        WHERE m.transaction_date BETWEEN p_date_from AND p_date_to
          AND m.quantity > 0
      ), 0) AS in_qty,
      COALESCE(ABS(SUM(m.quantity) FILTER (
        WHERE m.transaction_date BETWEEN p_date_from AND p_date_to
          AND m.quantity < 0
      )), 0) AS out_qty
    FROM public.inventory_operational_physical_ledger m
    GROUP BY m.product_id
  ),
  stock AS (
    SELECT
      s.product_id,
      COALESCE(s.total_current_stock, 0) AS current_stock,
      COALESCE(s.reserved_stock, 0) AS reserved_qty
    FROM public.inventory_v1_stock_summary s
  )
  SELECT
    p.id AS product_id,
    p.product_code,
    p.product_name,
    COALESCE(p.unit, 'PCS') AS unit,
    COALESCE(mt.opening, 0) AS opening,
    COALESCE(mt.in_qty, 0) AS in_qty,
    COALESCE(mt.out_qty, 0) AS out_qty,
    COALESCE(st.reserved_qty, 0) AS reserved_qty,
    COALESCE(mt.opening, 0)
      + COALESCE(mt.in_qty, 0)
      - COALESCE(mt.out_qty, 0) AS closing,
    COALESCE(st.current_stock, 0) AS current_stock
  FROM public.products p
  LEFT JOIN movement_totals mt ON mt.product_id = p.id
  LEFT JOIN stock st ON st.product_id = p.id
  WHERE COALESCE(mt.opening, 0) <> 0
     OR COALESCE(mt.in_qty, 0) <> 0
     OR COALESCE(mt.out_qty, 0) <> 0
     OR COALESCE(st.reserved_qty, 0) <> 0
     OR COALESCE(st.current_stock, 0) <> 0
  ORDER BY p.product_code, p.product_name;
$function$;
;
