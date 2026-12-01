-- Reproducible source file for production migration 20261201071911.
-- IMPORTANT: This migration is ALREADY applied and recorded in production.
-- Add/commit this exact source file to mastdeals9/avira main for migration
-- history completeness, but DO NOT reapply it to production.
--
-- The change affects today's live physical inventory valuation only. Historical
-- as-of snapshots retain the previously deployed historical calculation.
-- No batch quantity, purchase layer, invoice, expense, petty cash, or journal is
-- edited by this reporting-function change.

DO $migration$
DECLARE
  v_definition text;
  v_old text;
  v_new text;
BEGIN
  SELECT pg_get_functiondef(
    'public.get_inventory_valuation_as_of(date)'::regprocedure
  ) INTO v_definition;

  v_old := $old$phys_current_cost AS (
  SELECT ROUND(COALESCE(SUM(ROUND(qty_as_of * unit_cost, 2)), 0), 2) AS val
  FROM stock_as_of
)$old$;

  v_new := $new$fifo_layer_remaining AS (
  -- FIFO sales consume the oldest receipt layers first; current on-hand stock
  -- therefore remains in the newest receipt layers.
  SELECT
    sa.id AS batch_id,
    pbc.id AS layer_id,
    GREATEST(
      LEAST(
        COALESCE(pbc.quantity, 0),
        sa.qty_as_of - (
          SUM(COALESCE(pbc.quantity, 0)) OVER (
            PARTITION BY pbc.batch_id
            ORDER BY COALESCE(pira.received_at, pbc.created_at), pbc.created_at, pbc.id
            ROWS BETWEEN CURRENT ROW AND UNBOUNDED FOLLOWING
          ) - COALESCE(pbc.quantity, 0)
        )
      ),
      0
    ) AS remaining_layer_qty,
    COALESCE(pbc.final_functional_unit_cost, pbc.functional_unit_cost, sa.unit_cost) AS layer_unit_cost
  FROM stock_as_of sa
  JOIN public.purchase_batch_cost_layers pbc ON pbc.batch_id = sa.id
  LEFT JOIN public.purchase_invoice_receiving_allocations pira
    ON pira.id = pbc.receiving_allocation_id
  WHERE sa.qty_as_of > 0
),
fifo_layer_values AS (
  SELECT
    batch_id,
    SUM(remaining_layer_qty) AS layer_qty,
    SUM(remaining_layer_qty * layer_unit_cost) AS layer_value
  FROM fifo_layer_remaining
  WHERE remaining_layer_qty > 0
  GROUP BY batch_id
),
phys_current_cost AS (
  SELECT ROUND(COALESCE(SUM(
    CASE
      WHEN p_as_of_date >= CURRENT_DATE THEN
        ROUND(
          COALESCE(flv.layer_value, 0)
          + GREATEST(sa.qty_as_of - COALESCE(flv.layer_qty, 0), 0) * sa.unit_cost,
          2
        )
      ELSE ROUND(sa.qty_as_of * sa.unit_cost, 2)
    END
  ), 0), 2) AS val
  FROM stock_as_of sa
  LEFT JOIN fifo_layer_values flv ON flv.batch_id = sa.id
)$new$;

  IF position(v_old IN v_definition) = 0 THEN
    RAISE EXCEPTION 'Expected pre-FIFO physical valuation block was not found. This migration may already be applied; do not force-reapply.';
  END IF;

  v_definition := replace(v_definition, v_old, v_new);
  EXECUTE v_definition;
END;
$migration$;
