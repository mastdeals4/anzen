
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
  WITH cfg AS (
    SELECT enforcement_started_at
    FROM public.inventory_engine_certification
    WHERE singleton
  ),
  canonical_movements AS (
    SELECT
      it.product_id,
      it.transaction_date,
      it.quantity,
      it.id
    FROM public.inventory_transactions it
    CROSS JOIN cfg
    WHERE (
      it.metadata->>'canonical_engine_version' = '1.0'
      OR it.created_at >= cfg.enforcement_started_at
    )
      AND COALESCE((it.metadata->>'superseded')::boolean, false) = false
  ),
  legacy_base AS (
    SELECT
      it.id,
      it.product_id,
      it.batch_id,
      it.transaction_date,
      it.quantity,
      it.transaction_type,
      it.reference_type,
      it.reference_id,
      it.reference_number,
      it.metadata,
      COALESCE(h.classification, '') AS classification
    FROM public.inventory_transactions it
    CROSS JOIN cfg
    LEFT JOIN public.inventory_historical_movement_classifications h
      ON h.transaction_id = it.id
    WHERE it.created_at < cfg.enforcement_started_at
      AND it.transaction_type IN (
        'purchase',
        'sale',
        'return',
        'adjustment',
        'delivery_challan'
      )
      AND COALESCE((it.metadata->>'superseded')::boolean, false) = false
      AND COALESCE(h.classification, '') NOT IN (
        'deterministic_duplicate_evidence',
        'legacy_nonphysical_reservation_evidence',
        'legacy_lifecycle_compensation_evidence'
      )
      AND COALESCE(it.reference_type, '') <> 'historical_stock_adjustment'
  ),
  legacy_physical_movements AS (
    SELECT lb.*
    FROM legacy_base lb
    WHERE
      lb.classification <> 'legacy_invoice_movement_evidence'
      OR NOT EXISTS (
        SELECT 1
        FROM public.delivery_challan_items dci
        JOIN public.delivery_challans dc
          ON dc.id = dci.challan_id
        WHERE dci.product_id = lb.product_id
          AND dci.batch_id = lb.batch_id
          AND ABS(dci.quantity) = ABS(lb.quantity)
          AND dc.challan_date BETWEEN lb.transaction_date - 2 AND lb.transaction_date + 2
          AND COALESCE(dc.approval_status, 'approved') <> 'rejected'
      )
  ),
  derived_missing_receipts AS (
    SELECT
      b.product_id,
      b.import_date AS transaction_date,
      b.import_quantity AS quantity,
      b.id AS batch_id
    FROM public.batches b
    WHERE COALESCE(b.is_active, true)
      AND COALESCE(b.import_quantity, 0) > 0
      AND b.import_date IS NOT NULL
      AND NOT EXISTS (
        SELECT 1
        FROM public.inventory_transactions it
        WHERE it.batch_id = b.id
          AND it.transaction_type = 'purchase'
      )
  ),
  physical_movements AS (
    SELECT product_id, transaction_date, quantity
    FROM canonical_movements

    UNION ALL

    SELECT product_id, transaction_date, quantity
    FROM legacy_physical_movements

    UNION ALL

    SELECT product_id, transaction_date, quantity
    FROM derived_missing_receipts
  ),
  movement_totals AS (
    SELECT
      pm.product_id,
      COALESCE(
        SUM(pm.quantity) FILTER (
          WHERE pm.transaction_date < p_date_from
        ),
        0
      ) AS opening,
      COALESCE(
        SUM(pm.quantity) FILTER (
          WHERE pm.transaction_date BETWEEN p_date_from AND p_date_to
            AND pm.quantity > 0
        ),
        0
      ) AS in_qty,
      COALESCE(
        ABS(
          SUM(pm.quantity) FILTER (
            WHERE pm.transaction_date BETWEEN p_date_from AND p_date_to
              AND pm.quantity < 0
          )
        ),
        0
      ) AS out_qty
    FROM physical_movements pm
    GROUP BY pm.product_id
  ),
  reservations AS (
    SELECT
      sr.product_id,
      COALESCE(SUM(sr.reserved_quantity), 0) AS reserved_qty
    FROM public.stock_reservations sr
    WHERE sr.status = 'active'
    GROUP BY sr.product_id
  )
  SELECT
    p.id AS product_id,
    p.product_code,
    p.product_name,
    COALESCE(p.unit, 'PCS') AS unit,
    COALESCE(mt.opening, 0) AS opening,
    COALESCE(mt.in_qty, 0) AS in_qty,
    COALESCE(mt.out_qty, 0) AS out_qty,
    COALESCE(r.reserved_qty, 0) AS reserved_qty,
    COALESCE(mt.opening, 0)
      + COALESCE(mt.in_qty, 0)
      - COALESCE(mt.out_qty, 0) AS closing,
    COALESCE(p.current_stock, 0) AS current_stock
  FROM public.products p
  LEFT JOIN movement_totals mt
    ON mt.product_id = p.id
  LEFT JOIN reservations r
    ON r.product_id = p.id
  WHERE COALESCE(mt.opening, 0) <> 0
     OR COALESCE(mt.in_qty, 0) <> 0
     OR COALESCE(mt.out_qty, 0) <> 0
     OR COALESCE(r.reserved_qty, 0) <> 0
  ORDER BY p.product_code, p.product_name;
$function$;
;
