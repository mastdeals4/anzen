-- ==============================================================================
-- Migration: 20261129034500_petty_cash_sales_profitability_inclusion.sql
-- Purpose:
--   1. Idempotently ensure petty_cash_transactions.sales_order_allocations exists
--      (preserving the column added directly in production).
--   2. Update get_sales_profitability_line_expenses(date, date) so approved
--      Petty Cash expense records (transaction_type = 'expense') with either:
--        - a valid delivery_challan_id (regardless of expense_category, e.g.
--          travel_conveyance / fuel linked to a customer DO), OR
--        - non-empty sales_order_allocations
--      are included, while excluding records linked to finance_expense_id or
--      mirrored in finance_expenses.petty_cash_transaction_id.
--   3. Preserve strict priority:
--        Priority 1: explicit product/DO-item allocations in sales_order_allocations
--        Priority 2: single-DO delivery_challan_id (only when sales_order_allocations is empty)
--      Never apply both to the same voucher.
-- ==============================================================================

BEGIN;

ALTER TABLE public.petty_cash_transactions
  ADD COLUMN IF NOT EXISTS sales_order_allocations jsonb;

CREATE OR REPLACE FUNCTION public.get_sales_profitability_line_expenses(
  p_start_date date,
  p_end_date date
)
RETURNS TABLE(line_id uuid, sales_expense numeric)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
WITH scoped AS MATERIALIZED (
  SELECT sii.id AS line_id,
         sii.delivery_challan_item_id AS dci_id,
         dci.challan_id AS dc_id,
         si.sales_order_id AS so_id,
         ROUND(sii.quantity * sii.unit_price, 2) AS line_sales,
         sii.quantity,
         COALESCE(dci.quantity, 0) AS dci_quantity
  FROM public.sales_invoice_items sii
  JOIN public.sales_invoices si ON si.id = sii.invoice_id
  LEFT JOIN public.delivery_challan_items dci ON dci.id = sii.delivery_challan_item_id
  WHERE si.invoice_date BETWEEN p_start_date AND p_end_date
    AND NOT COALESCE(si.is_draft, false)
    AND COALESCE(si.document_status, 'posted') = 'posted'
    AND NOT (COALESCE(si.notes, '') LIKE '[CANCELLED%' OR LOWER(COALESCE(si.notes, '')) LIKE 'cancelled%')
),
target_dc AS MATERIALIZED (
  SELECT DISTINCT dc_id
  FROM scoped
  WHERE dc_id IS NOT NULL
),
target_so AS MATERIALIZED (
  SELECT DISTINCT so_id
  FROM scoped
  WHERE so_id IS NOT NULL
),
target_dci AS MATERIALIZED (
  SELECT DISTINCT dci_id
  FROM scoped
  WHERE dci_id IS NOT NULL
),
sales_category_keys AS MATERIALIZED (
  SELECT 'delivery_sales' AS category_key
  UNION
  SELECT 'loading_sales'
  UNION
  SELECT 'marketing_advertising'
  UNION
  SELECT 'other_sales'
  UNION
  SELECT category_key FROM public.expense_categories WHERE category_type = 'sales'
),
eligible_sales_expenses AS MATERIALIZED (
  SELECT fe.id,
         fe.amount,
         fe.delivery_challan_id,
         fe.sales_order_id,
         fe.sales_order_allocations
  FROM public.finance_expenses fe
  JOIN sales_category_keys sck ON sck.category_key = fe.expense_category
  WHERE fe.approval_status = 'approved'

  UNION ALL

  -- Approved Petty Cash expense records linked to a DO or explicit sales_order_allocations,
  -- regardless of expense_category (e.g. travel_conveyance, fuel), excluding FE mirrors.
  SELECT pct.id,
         pct.amount,
         pct.delivery_challan_id,
         NULL::uuid AS sales_order_id,
         pct.sales_order_allocations
  FROM public.petty_cash_transactions pct
  WHERE pct.approval_status = 'approved'
    AND pct.transaction_type = 'expense'
    AND pct.finance_expense_id IS NULL
    AND NOT EXISTS (
      SELECT 1
      FROM public.finance_expenses fe_pc
      WHERE fe_pc.petty_cash_transaction_id = pct.id
    )
    AND (
      pct.delivery_challan_id IS NOT NULL
      OR (
        pct.sales_order_allocations IS NOT NULL
        AND jsonb_typeof(pct.sales_order_allocations) = 'array'
        AND jsonb_array_length(pct.sales_order_allocations) > 0
      )
    )
),
-- Priority 1: Product/DO-item level allocations (delivery_challan_item_id in sales_order_allocations)
dci_allocated_expenses AS MATERIALIZED (
  SELECT
    tdci.dci_id,
    SUM(COALESCE((alloc.elem->>'allocated_amount')::numeric, 0)) AS total_allocated_expense
  FROM (
    SELECT sales_order_allocations
    FROM eligible_sales_expenses
    WHERE sales_order_allocations IS NOT NULL
      AND jsonb_typeof(sales_order_allocations) = 'array'
      AND jsonb_array_length(sales_order_allocations) > 0
  ) ee,
  LATERAL jsonb_array_elements(ee.sales_order_allocations) AS alloc(elem)
  JOIN target_dci tdci ON tdci.dci_id = CASE
    WHEN (alloc.elem->>'delivery_challan_item_id') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    THEN (alloc.elem->>'delivery_challan_item_id')::uuid
    ELSE NULL
  END
  GROUP BY tdci.dci_id
),
-- Priority 2: Legacy single-DO expenses (only when sales_order_allocations is empty, preventing double-counting)
dc_totals AS MATERIALIZED (
  SELECT dci.challan_id AS dc_id,
         SUM(ROUND(sii.quantity * sii.unit_price, 2)) AS total_sales,
         SUM(sii.quantity) AS total_qty
  FROM target_dc tdc
  JOIN public.delivery_challan_items dci ON dci.challan_id = tdc.dc_id
  JOIN public.sales_invoice_items sii ON sii.delivery_challan_item_id = dci.id
  JOIN public.sales_invoices si ON si.id = sii.invoice_id
  WHERE NOT COALESCE(si.is_draft, false)
    AND COALESCE(si.document_status, 'posted') = 'posted'
    AND NOT (COALESCE(si.notes, '') LIKE '[CANCELLED%' OR LOWER(COALESCE(si.notes, '')) LIKE 'cancelled%')
  GROUP BY dci.challan_id
),
dc_expenses AS MATERIALIZED (
  SELECT ee.delivery_challan_id AS dc_id,
         SUM(ee.amount) AS total_expense
  FROM target_dc tdc
  JOIN eligible_sales_expenses ee ON ee.delivery_challan_id = tdc.dc_id
  WHERE (
    ee.sales_order_allocations IS NULL
    OR ee.sales_order_allocations = '[]'::jsonb
    OR jsonb_typeof(ee.sales_order_allocations) != 'array'
    OR jsonb_array_length(ee.sales_order_allocations) = 0
  )
  GROUP BY ee.delivery_challan_id
),
-- Priority 3: Legacy Multi-SO allocations (elements without delivery_challan_item_id)
so_totals AS MATERIALIZED (
  SELECT si.sales_order_id AS so_id,
         SUM(ROUND(sii.quantity * sii.unit_price, 2)) AS total_sales,
         SUM(sii.quantity) AS total_qty
  FROM target_so tso
  JOIN public.sales_invoices si ON si.sales_order_id = tso.so_id
  JOIN public.sales_invoice_items sii ON sii.invoice_id = si.id
  WHERE NOT COALESCE(si.is_draft, false)
    AND COALESCE(si.document_status, 'posted') = 'posted'
    AND NOT (COALESCE(si.notes, '') LIKE '[CANCELLED%' OR LOWER(COALESCE(si.notes, '')) LIKE 'cancelled%')
  GROUP BY si.sales_order_id
),
so_allocated_expenses AS MATERIALIZED (
  SELECT
    tso.so_id,
    SUM(COALESCE((alloc.elem->>'allocated_amount')::numeric, 0)) AS total_allocated_expense
  FROM (
    SELECT sales_order_allocations
    FROM eligible_sales_expenses
    WHERE sales_order_allocations IS NOT NULL
      AND jsonb_typeof(sales_order_allocations) = 'array'
      AND jsonb_array_length(sales_order_allocations) > 0
  ) ee,
  LATERAL jsonb_array_elements(ee.sales_order_allocations) AS alloc(elem)
  JOIN target_so tso ON tso.so_id = CASE
    WHEN COALESCE(alloc.elem->>'delivery_challan_item_id', '') = ''
     AND (alloc.elem->>'sales_order_id') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    THEN (alloc.elem->>'sales_order_id')::uuid
    ELSE NULL
  END
  GROUP BY tso.so_id
),
so_direct_expenses AS MATERIALIZED (
  SELECT ee.sales_order_id AS so_id,
         SUM(ee.amount) AS total_expense
  FROM target_so tso
  JOIN eligible_sales_expenses ee ON ee.sales_order_id = tso.so_id
  WHERE ee.delivery_challan_id IS NULL
    AND (
      ee.sales_order_allocations IS NULL
      OR ee.sales_order_allocations = '[]'::jsonb
      OR jsonb_typeof(ee.sales_order_allocations) != 'array'
      OR jsonb_array_length(ee.sales_order_allocations) = 0
    )
  GROUP BY ee.sales_order_id
)
SELECT
  s.line_id,
  ROUND(
    COALESCE(
      CASE WHEN s.dci_quantity > 0 AND dcia.total_allocated_expense IS NOT NULL
           THEN (s.quantity / s.dci_quantity) * dcia.total_allocated_expense
           ELSE 0 END, 0
    ) +
    COALESCE(
      CASE WHEN COALESCE(dct.total_sales, 0) > 0 THEN (s.line_sales / dct.total_sales) * dce.total_expense
           WHEN COALESCE(dct.total_qty, 0) > 0 THEN (s.quantity / dct.total_qty) * dce.total_expense
           ELSE 0 END, 0
    ) +
    COALESCE(
      CASE WHEN COALESCE(sot.total_sales, 0) > 0 THEN (s.line_sales / sot.total_sales) * soa.total_allocated_expense
           WHEN COALESCE(sot.total_qty, 0) > 0 THEN (s.quantity / sot.total_qty) * soa.total_allocated_expense
           ELSE 0 END, 0
    ) +
    COALESCE(
      CASE WHEN COALESCE(sot.total_sales, 0) > 0 THEN (s.line_sales / sot.total_sales) * sod.total_expense
           WHEN COALESCE(sot.total_qty, 0) > 0 THEN (s.quantity / sot.total_qty) * sod.total_expense
           ELSE 0 END, 0
    ),
    2
  ) AS sales_expense
FROM scoped s
LEFT JOIN dci_allocated_expenses dcia ON dcia.dci_id = s.dci_id
LEFT JOIN dc_totals dct ON dct.dc_id = s.dc_id
LEFT JOIN dc_expenses dce ON dce.dc_id = s.dc_id
LEFT JOIN so_totals sot ON sot.so_id = s.so_id
LEFT JOIN so_allocated_expenses soa ON soa.so_id = s.so_id
LEFT JOIN so_direct_expenses sod ON sod.so_id = s.so_id;
$$;

GRANT EXECUTE ON FUNCTION public.get_sales_profitability_line_expenses(date, date) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.update_petty_cash_analytical_allocation(
  p_pc_id uuid,
  p_delivery_challan_id uuid DEFAULT NULL,
  p_allocations jsonb DEFAULT '[]'::jsonb
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_pc public.petty_cash_transactions%ROWTYPE;
  v_alloc_sum numeric := 0;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Not authenticated';
  END IF;

  PERFORM public._sec_check_finance_role();

  SELECT * INTO v_pc FROM public.petty_cash_transactions WHERE id = p_pc_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Petty cash transaction not found';
  END IF;

  IF p_allocations IS NOT NULL AND jsonb_typeof(p_allocations) = 'array' AND jsonb_array_length(p_allocations) > 0 THEN
    SELECT COALESCE(SUM(COALESCE((elem->>'allocated_amount')::numeric, 0)), 0)
      INTO v_alloc_sum
      FROM jsonb_array_elements(p_allocations) AS elem;
    IF v_alloc_sum > COALESCE(v_pc.amount, 0) + 0.05 THEN
      RAISE EXCEPTION 'Allocated total (%) exceeds petty cash amount (%)', v_alloc_sum, v_pc.amount;
    END IF;
  END IF;

  UPDATE public.petty_cash_transactions
     SET delivery_challan_id = p_delivery_challan_id,
         sales_order_allocations = COALESCE(p_allocations, '[]'::jsonb)
   WHERE id = p_pc_id;

  RETURN p_pc_id;
END;
$$;

GRANT EXECUTE ON FUNCTION public.update_petty_cash_analytical_allocation(uuid, uuid, jsonb) TO authenticated, service_role;

COMMIT;
