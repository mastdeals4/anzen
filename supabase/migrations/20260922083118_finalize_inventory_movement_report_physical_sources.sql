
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
  /*
   * Inventory Movement is a PHYSICAL movement report.
   *
   * Historical / current physical sources:
   *   1) Batch import/receipt: batches.import_date + import_quantity
   *   2) Approved delivery: delivery_challans + delivery_challan_items
   *   3) Post-V1 genuine return/adjustment movements
   *
   * Legacy inventory_transactions are preserved evidence and must not be
   * replayed into this report because they contain duplicate invoice/DC
   * representations, reservation artifacts, historical repairs, and other
   * non-physical bookkeeping movements.
   */
  authoritative_receipts AS (
    SELECT
      b.product_id,
      b.import_date AS transaction_date,
      b.import_quantity AS quantity
    FROM public.batches b
    WHERE COALESCE(b.import_quantity, 0) > 0
      AND b.import_date IS NOT NULL
  ),
  authoritative_deliveries AS (
    SELECT
      dci.product_id,
      dc.challan_date AS transaction_date,
      -ABS(COALESCE(dci.quantity, 0)) AS quantity
    FROM public.delivery_challan_items dci
    JOIN public.delivery_challans dc
      ON dc.id = dci.challan_id
    WHERE dc.approval_status = 'approved'
      AND COALESCE(dci.quantity, 0) > 0
  ),
  canonical_physical_adjustments AS (
    SELECT
      it.product_id,
      it.transaction_date,
      it.quantity
    FROM public.inventory_transactions it
    CROSS JOIN cfg
    WHERE it.created_at >= cfg.enforcement_started_at
      AND it.transaction_type IN ('return', 'adjustment')
      AND it.metadata->>'canonical_engine_version' = '1.0'
      AND COALESCE((it.metadata->>'superseded')::boolean, false) = false
      /*
       * These are accounting/repair artifacts already represented by the
       * authoritative batch/DC sources and MUST NOT become physical movement
       * a second time.
       */
      AND COALESCE(it.reference_type, '') NOT IN (
        'purchase_invoice_receiving',
        'historical_stock_repair'
      )
  ),
  physical_movements AS (
    SELECT product_id, transaction_date, quantity
    FROM authoritative_receipts

    UNION ALL

    SELECT product_id, transaction_date, quantity
    FROM authoritative_deliveries

    UNION ALL

    SELECT product_id, transaction_date, quantity
    FROM canonical_physical_adjustments
  ),
  movement_totals AS (
    SELECT
      pm.product_id,
      COALESCE(
        SUM(pm.quantity) FILTER (WHERE pm.transaction_date < p_date_from),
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
