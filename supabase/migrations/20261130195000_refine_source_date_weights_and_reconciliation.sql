-- Migration: Align post-date cost adjustments in get_inventory_valuation_as_of(date) to receipt/in-transit dates
--
-- This replaces the pending 20261130150000_fix_historical_inventory_valuation_as_of.sql.
-- Do NOT keep both files or add a second migration with the same purpose.
--
-- Scope:
--   * Reporting function only: public.get_inventory_valuation_as_of(date).
--   * No journal entries, invoice snapshots, batch quantities, stock balances,
--     landed-cost records, or other source rows are inserted/updated/deleted.
--   * Post-date 1130 adjustments are rolled back only when their actual source
--     record can be linked to a dated receiving tranche or dated allocation.
--   * Unlinked/unsupported adjustments are NOT assigned an invented historical
--     date. They remain visible as a variance in the as-of reconciliation.
--
-- Important known exception:
--   HFR-260826-INV-001 is a posted legacy inventory bridge dated 2026-08-26.
--   HFR-260904-INV-NEUTRALIZE is dated 2026-09-04. This migration deliberately
--   does not move either journal or manufacture a date allocation for it.
--   The August month-end bridge must remain an explicitly reported exception
--   until separately supported by accounting evidence.
--
-- Effective date rule for source costs:
--   greatest(source expense / PI date, actual PIRA receiving date).
-- For source-linked costs split across receiving tranches, allocation is
-- proportional to received quantity (or the source allocation weight where
-- the source has a layer-level allocation).

CREATE OR REPLACE FUNCTION public.get_inventory_valuation_as_of(p_as_of_date date)
RETURNS TABLE(
  as_of_date date,
  gl_1130_as_of numeric,
  physical_batch_valuation_current_cost numeric,
  post_date_cost_adjustments numeric,
  physical_batch_valuation_as_of numeric,
  in_transit_valuation_as_of numeric,
  new_arrival_pending_as_of numeric,
  total_supported_valuation_as_of numeric,
  as_of_variance numeric
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
WITH gl_as_of AS (
  SELECT ROUND(COALESCE(SUM(jel.debit - jel.credit), 0), 2) AS val
  FROM public.journal_entry_lines jel
  JOIN public.journal_entries je ON je.id = jel.journal_entry_id
  JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
  WHERE coa.code = '1130'
    AND je.is_posted = true
    AND NOT COALESCE(je.is_reversed, false)
    AND NOT COALESCE(je.is_cancelled, false)
    AND je.entry_date <= p_as_of_date
),
receipt_splits AS (
  SELECT
    b.id AS batch_id,
    b.import_container_id,
    pira.purchase_invoice_id,
    pira.received_at::date AS received_date,
    SUM(COALESCE(pira.received_quantity, 0)) AS received_qty,
    SUM(COALESCE(pira.received_quantity, 0)) * GREATEST(COALESCE(b.landed_cost_per_unit, b.cost_per_unit, 0) - COALESCE(b.import_price_per_unit, 0), 0.01) AS received_lc_val,
    SUM(COALESCE(pira.received_quantity, 0)) * GREATEST(COALESCE(b.import_price_per_unit, b.cost_per_unit, 1), 0.01) AS received_base_val
  FROM public.purchase_invoice_receiving_allocations pira
  JOIN public.batches b ON b.id = pira.batch_id
  WHERE pira.status = 'received'
    AND pira.received_at IS NOT NULL
  GROUP BY
    b.id,
    b.import_container_id,
    pira.purchase_invoice_id,
    pira.received_at::date,
    b.landed_cost_per_unit,
    b.cost_per_unit,
    b.import_price_per_unit
),
batch_meta AS (
  SELECT
    b.id,
    b.current_stock,
    COALESCE(b.landed_cost_per_unit, b.cost_per_unit, b.import_price, 0) AS unit_cost,
    b.created_at::date AS created_dt,
    (
      SELECT MIN(pira.received_at::date)
      FROM public.purchase_invoice_receiving_allocations pira
      WHERE pira.batch_id = b.id
        AND pira.status = 'received'
        AND pira.received_at IS NOT NULL
    ) AS pira_dt,
    (
      SELECT MIN(dc.challan_date)
      FROM public.delivery_challan_items dci
      JOIN public.delivery_challans dc ON dc.id = dci.challan_id
      LEFT JOIN public.dc_batch_allocations dba
        ON dba.delivery_challan_item_id = dci.id
      WHERE dc.approval_status = 'approved'
        AND (dci.batch_id = b.id OR dba.batch_id = b.id)
    ) AS first_dc_dt,
    EXISTS (
      SELECT 1
      FROM public.inventory_transactions it
      WHERE it.batch_id = b.id
        AND it.transaction_type = 'purchase'
    ) AS has_pur_it
  FROM public.batches b
  WHERE COALESCE(b.is_active, true)
),
missing_dc_tx AS (
  SELECT
    COALESCE(dba.batch_id, dci.batch_id) AS batch_id,
    dc.challan_date AS tx_date,
    -COALESCE(dba.allocated_quantity, dci.quantity) AS qty
  FROM public.delivery_challans dc
  JOIN public.delivery_challan_items dci ON dci.challan_id = dc.id
  LEFT JOIN public.dc_batch_allocations dba
    ON dba.delivery_challan_item_id = dci.id
  WHERE dc.approval_status = 'approved'
    AND NOT EXISTS (
      SELECT 1
      FROM public.inventory_transactions it
      WHERE it.reference_type = 'delivery_challan'
        AND it.reference_id = dc.id
        AND it.batch_id = COALESCE(dba.batch_id, dci.batch_id)
    )
),
stock_as_of AS (
  SELECT
    bm.id,
    CASE
      WHEN COALESCE(bm.pira_dt, bm.created_dt) > p_as_of_date THEN 0
      ELSE GREATEST(
        bm.current_stock
        - COALESCE((
            SELECT SUM(it.quantity)
            FROM public.inventory_transactions it
            WHERE it.batch_id = bm.id
              AND it.transaction_date > p_as_of_date
              AND COALESCE(it.reference_type, '') <> 'historical_stock_repair'
          ), 0)
        - COALESCE((
            SELECT SUM(md.qty)
            FROM missing_dc_tx md
            WHERE md.batch_id = bm.id
              AND md.tx_date > p_as_of_date
          ), 0)
        - CASE
            WHEN NOT bm.has_pur_it THEN COALESCE((
              SELECT SUM(pira.received_quantity)
              FROM public.purchase_invoice_receiving_allocations pira
              WHERE pira.batch_id = bm.id
                AND pira.status = 'received'
                AND pira.received_at IS NOT NULL
                AND pira.received_at::date > p_as_of_date
            ), 0)
            ELSE 0
          END,
        0
      )
    END AS qty_as_of,
    bm.unit_cost
  FROM batch_meta bm
),
phys_current_cost AS (
  SELECT ROUND(COALESCE(SUM(ROUND(qty_as_of * unit_cost, 2)), 0), 2) AS val
  FROM stock_as_of
),
post_lines AS (
  SELECT
    je.id AS journal_id,
    je.entry_number,
    je.entry_date,
    je.source_module,
    je.reference_id,
    je.description AS journal_description,
    jel.id AS line_id,
    jel.description AS line_description,
    (jel.debit - jel.credit) AS line_amount
  FROM public.journal_entries je
  JOIN public.journal_entry_lines jel ON jel.journal_entry_id = je.id
  JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
  WHERE coa.code = '1130'
    AND je.is_posted = true
    AND NOT COALESCE(je.is_reversed, false)
    AND NOT COALESCE(je.is_cancelled, false)
    AND je.entry_date > p_as_of_date
),
source_date_weights AS (
  -- Expense journals directly linked to an approved PIB / broker expense.
  SELECT
    pl.line_id,
    rs.received_date AS effective_date,
    ABS(COALESCE(fe.amount, 0))
      * GREATEST(rs.received_lc_val, 0.01)
      / NULLIF(SUM(GREATEST(rs.received_lc_val, 0.01)) OVER (PARTITION BY pl.line_id, fe.id), 0) AS weight
  FROM post_lines pl
  JOIN public.finance_expenses fe ON fe.id = pl.reference_id
  JOIN receipt_splits rs
    ON (rs.batch_id = fe.batch_id OR (fe.batch_id IS NULL AND rs.import_container_id = fe.import_container_id))
  WHERE pl.source_module IN ('expense', 'expenses')
    AND fe.expense_category IN ('pib_import', 'import_broker')
    AND fe.approval_status = 'approved'

  UNION ALL

  -- Landed-cost reclass lines whose description carries an exact expense voucher.
  SELECT
    pl.line_id,
    rs.received_date AS effective_date,
    ABS(COALESCE(fe.amount, 0))
      * GREATEST(rs.received_lc_val, 0.01)
      / NULLIF(SUM(GREATEST(rs.received_lc_val, 0.01)) OVER (PARTITION BY pl.line_id, fe.id), 0) AS weight
  FROM post_lines pl
  JOIN LATERAL (
    SELECT (regexp_match(
      COALESCE(pl.line_description, ''),
      '(EXP/[0-9]{2}-[0-9]{2}/[0-9]+|EXP/[0-9]{2}/[0-9]+)'
    ))[1] AS voucher_number
  ) v ON v.voucher_number IS NOT NULL
  JOIN public.finance_expenses fe ON fe.voucher_number = v.voucher_number
  JOIN receipt_splits rs
    ON (rs.batch_id = fe.batch_id OR (fe.batch_id IS NULL AND rs.import_container_id = fe.import_container_id))
  WHERE pl.source_module IN ('landed_cost_inventory_reclass', 'customs_duty_adjustment')
    AND fe.approval_status = 'approved'

  UNION ALL

  -- Landed-cost reclass lines whose description carries an exact petty-cash voucher.
  SELECT
    pl.line_id,
    rs.received_date AS effective_date,
    ABS(COALESCE(pct.amount, 0))
      * GREATEST(rs.received_lc_val, 0.01)
      / NULLIF(SUM(GREATEST(rs.received_lc_val, 0.01)) OVER (PARTITION BY pl.line_id, pct.id), 0) AS weight
  FROM post_lines pl
  JOIN LATERAL (
    SELECT (regexp_match(
      COALESCE(pl.line_description, ''),
      '(PC-[0-9]{6}-[0-9]+)'
    ))[1] AS transaction_number
  ) v ON v.transaction_number IS NOT NULL
  JOIN public.petty_cash_transactions pct
    ON pct.transaction_number = v.transaction_number
  JOIN receipt_splits rs
    ON rs.import_container_id = pct.import_container_id
  WHERE pl.source_module IN ('landed_cost_inventory_reclass', 'customs_duty_adjustment')
    AND pct.transaction_type = 'expense'
    AND pct.approval_status = 'approved'
    AND COALESCE(pct.include_in_landed_cost, false) = true

  UNION ALL

  -- JE2611-0508: its single 1130 line is explicitly described as the five
  -- container-linked BPOM/SKI source pools. Match the actual container_ref,
  -- then split each underlying approved voucher over its real receiving tranches.
  SELECT
    pl.line_id,
    rs.received_date AS effective_date,
    ABS(COALESCE(fe.amount, 0))
      * GREATEST(rs.received_lc_val, 0.01)
      / NULLIF(SUM(GREATEST(rs.received_lc_val, 0.01)) OVER (PARTITION BY pl.line_id, fe.id), 0) AS weight
  FROM post_lines pl
  JOIN public.finance_expenses fe
    ON fe.approval_status = 'approved'
   AND fe.expense_category = 'bpom_ski_fees'
   AND COALESCE(fe.include_in_landed_cost, false) = true
  JOIN public.import_containers ic
    ON ic.id = fe.import_container_id
   AND POSITION(
     LOWER(REGEXP_REPLACE(BTRIM(REGEXP_REPLACE(
       ic.container_ref,
       '[[:space:]]*(shipment|-[[:space:]]*.*|[[:space:]]+(NOV|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)[[:space:]]*[0-9]{2}.*)$',
       '',
       'i'
     )), '[[:space:]]+', ' ', 'g'))
     IN LOWER(COALESCE(pl.journal_description, ''))
   ) > 0
  JOIN receipt_splits rs ON rs.import_container_id = ic.id
  WHERE pl.entry_number = 'JE2611-0508'

  UNION ALL

  -- JE2611-0509: restore the aggregate 1130 true-up across the real FIFO layer
  -- receipt dates in cogs_trueup_allocations.layer_allocations JSON. Signed
  -- layer variance is used as the split weight; the posted 1130 line total is
  -- preserved by the proportional allocation below.
  SELECT
    pl.line_id,
    (layer.elem->>'receipt_date')::date AS effective_date,
    COALESCE((layer.elem->>'layer_variance')::numeric, 0) AS weight
  FROM post_lines pl
  JOIN public.journal_entry_lines cogs_line
    ON cogs_line.journal_entry_id = pl.journal_id
  JOIN public.chart_of_accounts cogs_coa
    ON cogs_coa.id = cogs_line.account_id
   AND cogs_coa.code = '5100'
  JOIN public.cogs_trueup_allocations cta
    ON cta.journal_entry_line_id = cogs_line.id
  JOIN LATERAL jsonb_array_elements(
    CASE
      WHEN jsonb_typeof(cta.layer_allocations) = 'array' THEN cta.layer_allocations
      ELSE '[]'::jsonb
    END
  ) AS layer(elem) ON true
  WHERE pl.source_module = 'cogs_landed_cost_trueup'
    AND NULLIF(layer.elem->>'receipt_date', '') IS NOT NULL

  UNION ALL

  -- JE2611-0524: allocate the aggregate remaining-stock debit using the
  -- four original approved legacy petty-cash import vouchers. Subtract amounts
  -- already represented by invoice COGS and prior-GL offsets, then scale the
  -- positive residuals to the exact posted 1130 line amount.
  SELECT
    pl.line_id,
    rs.received_date AS effective_date,
    GREATEST(
      pct.amount
      - COALESCE(a.already_in_invoice_cogs, 0)
      - COALESCE(a.inventory_gl_prior_offset, 0),
      0
    )
      * GREATEST(rs.received_lc_val, 0.01)
      / NULLIF(SUM(GREATEST(rs.received_lc_val, 0.01)) OVER (PARTITION BY pl.line_id, pct.id), 0) AS weight
  FROM post_lines pl
  JOIN public.journal_entry_lines cogs_line
    ON cogs_line.journal_entry_id = pl.journal_id
  JOIN public.chart_of_accounts cogs_coa
    ON cogs_coa.id = cogs_line.account_id
   AND cogs_coa.code = '5100'
  JOIN (
    SELECT DISTINCT journal_entry_line_id, import_container_id
    FROM public.landed_cost_reclass_allocations
    WHERE import_container_id IS NOT NULL
  ) a0
    ON a0.journal_entry_line_id = cogs_line.id
  JOIN public.petty_cash_transactions pct
    ON pct.import_container_id = a0.import_container_id
   AND pct.transaction_type = 'expense'
   AND pct.approval_status = 'approved'
   AND pct.source = 'legacy_cash_migration'
   AND pct.expense_category = 'loading_import'
   AND COALESCE(pct.include_in_landed_cost, false) = true
  JOIN receipt_splits rs ON rs.import_container_id = pct.import_container_id
  LEFT JOIN LATERAL (
    SELECT
      SUM(a.reconciled_amount) FILTER (
        WHERE a.allocation_type = 'already_in_invoice_cogs'
      ) AS already_in_invoice_cogs,
      SUM(a.reconciled_amount) FILTER (
        WHERE a.allocation_type = 'inventory_gl_prior_offset'
      ) AS inventory_gl_prior_offset
    FROM public.landed_cost_reclass_allocations a
    WHERE a.journal_entry_line_id = cogs_line.id
      AND a.import_container_id = pct.import_container_id
  ) a ON true
  WHERE pl.entry_number = 'JE2611-0524'

  UNION ALL

  -- JE2611-0522: map the remaining BPOM/SKI balance to the batches named in
  -- the journal description, then split only across their actual PIRA tranches.
  SELECT
    pl.line_id,
    rs.received_date AS effective_date,
    ABS(COALESCE(fe.amount, 0))
      * GREATEST(rs.received_lc_val, 0.01)
      / NULLIF(SUM(GREATEST(rs.received_lc_val, 0.01)) OVER (PARTITION BY pl.line_id, fe.id), 0) AS weight
  FROM post_lines pl
  JOIN LATERAL regexp_matches(
    COALESCE(pl.line_description, ''),
    '(B[0-9]+/[0-9]{4})',
    'g'
  ) AS batch_match(batch_parts) ON true
  JOIN public.batches b ON b.batch_number = batch_match.batch_parts[1]
  JOIN public.finance_expenses fe
    ON fe.import_container_id = b.import_container_id
   AND fe.approval_status = 'approved'
   AND fe.expense_category = 'bpom_ski_fees'
   AND COALESCE(fe.include_in_landed_cost, false) = true
  JOIN receipt_splits rs ON rs.batch_id = b.id
  WHERE pl.entry_number = 'JE2611-0522'

  UNION ALL

  -- JE2611-0523: PI-specific shared-pool capitalization. Use receiving
  -- allocations for the named PI, not its invoice date as a substitute for receipt.
  SELECT
    pl.line_id,
    rs.received_date AS effective_date,
    GREATEST(rs.received_qty, 0.01) AS weight
  FROM post_lines pl
  JOIN LATERAL (
    SELECT (regexp_match(
      COALESCE(pl.line_description, ''),
      '(HM[0-9]+/[0-9]{4})'
    ))[1] AS invoice_number
  ) v ON v.invoice_number IS NOT NULL
  JOIN public.purchase_invoices pi ON pi.invoice_number = v.invoice_number
  JOIN receipt_splits rs ON rs.purchase_invoice_id = pi.id
  WHERE pl.entry_number = 'JE2611-0523'

  UNION ALL

  -- Purchase-invoice FX correction: PI reference (already in in_transit from invoice_date).
  SELECT
    pl.line_id,
    pi.invoice_date AS effective_date,
    GREATEST(rs.received_qty, 0.01) AS weight
  FROM post_lines pl
  JOIN public.purchase_invoices pi ON pi.id = pl.reference_id
  JOIN receipt_splits rs ON rs.purchase_invoice_id = pi.id
  WHERE pl.source_module = 'purchase_invoice_fx_correction'

  UNION ALL

  -- Petty-cash landed-cost reclass journals (e.g. JE2611-0649 for PC-202606-013).
  SELECT
    pl.line_id,
    GREATEST(pct.transaction_date::date, rs.received_date) AS effective_date,
    GREATEST(rs.received_qty, 0.01) AS weight
  FROM post_lines pl
  JOIN public.petty_cash_transactions pct
    ON pct.id = pl.reference_id
  JOIN receipt_splits rs
    ON rs.import_container_id = pct.import_container_id
  WHERE pl.source_module = 'petty_cash_landed_cost_reclass'
    AND pct.transaction_type = 'expense'
    AND pct.approval_status = 'approved'
    AND COALESCE(pct.include_in_landed_cost, false) = true

  UNION ALL

  -- Purchase-invoice-linked finance adjustments (FX functional-currency corrections).
  SELECT
    pl.line_id,
    rs.received_date AS effective_date,
    GREATEST(rs.received_base_val, 0.01) AS weight
  FROM post_lines pl
  JOIN public.purchase_invoices pi ON pi.id = pl.reference_id
  JOIN receipt_splits rs ON rs.purchase_invoice_id = pi.id
  WHERE pl.source_module = 'finance_adjustment'

  UNION ALL

  -- Container-referenced inventory reclasses (for example JE2611-0534).
  SELECT
    pl.line_id,
    rs.received_date AS effective_date,
    GREATEST(rs.received_qty, 0.01) AS weight
  FROM post_lines pl
  JOIN public.import_containers ic ON ic.id = pl.reference_id
  JOIN receipt_splits rs ON rs.import_container_id = ic.id
  WHERE pl.source_module IN (
    'landed_cost_inventory_reclass',
    'customs_duty_adjustment',
    'legacy_cash_import_reclass',
    'inventory_rounding_adjustment'
  )
),
source_weight_by_date AS (
  SELECT
    line_id,
    effective_date,
    SUM(weight) AS weight
  FROM source_date_weights
  WHERE effective_date IS NOT NULL
    AND weight <> 0
  GROUP BY line_id, effective_date
),
allocated_post_cost AS (
  SELECT
    sw.line_id,
    sw.effective_date,
    pl.line_amount
      * sw.weight
      / NULLIF(SUM(sw.weight) OVER (PARTITION BY sw.line_id), 0) AS allocated_amount
  FROM source_weight_by_date sw
  JOIN post_lines pl ON pl.line_id = sw.line_id
),
post_cost_adj AS (
  SELECT ROUND(
    COALESCE(SUM(allocated_amount) FILTER (WHERE effective_date <= p_as_of_date), 0),
    2
  ) AS val
  FROM allocated_post_cost
),
in_tr_as_of AS (
  SELECT ROUND(COALESCE(SUM(
    GREATEST(COALESCE(pii.quantity, 0) - COALESCE(rec.received_qty, 0), 0)
    * COALESCE(pii.line_total, 0) / NULLIF(pii.quantity, 0)
    * COALESCE(pi.exchange_rate, 1)
  ), 0), 2) AS val
  FROM public.purchase_invoices pi
  JOIN public.purchase_invoice_items pii
    ON pii.purchase_invoice_id = pi.id
   AND pii.item_type = 'inventory'
  LEFT JOIN LATERAL (
    SELECT COALESCE(SUM(pira.received_quantity), 0) AS received_qty
    FROM public.purchase_invoice_receiving_allocations pira
    LEFT JOIN public.batches b ON b.id = pira.batch_id
    WHERE pira.purchase_invoice_item_id = pii.id
      AND pira.status = 'received'
      AND COALESCE(pira.received_at::date, b.import_date, b.created_at::date) <= p_as_of_date
  ) rec ON true
  WHERE pi.invoice_date <= p_as_of_date
    AND COALESCE(pi.status, '') NOT IN ('cancelled', 'void')
    AND COALESCE(pii.quantity, 0) > COALESCE(rec.received_qty, 0)
),
nap_as_of AS (
  WITH pib_gl AS (
    SELECT
      fe.import_container_id,
      COALESCE(SUM(jel.debit - jel.credit), 0) AS gl_duty
    FROM public.finance_expenses fe
    JOIN public.journal_entries je
      ON je.source_module IN ('expense', 'expenses')
     AND je.reference_id = fe.id
     AND je.is_posted = true
     AND NOT COALESCE(je.is_reversed, false)
     AND NOT COALESCE(je.is_cancelled, false)
     AND je.entry_date <= p_as_of_date
    JOIN public.journal_entry_lines jel ON jel.journal_entry_id = je.id
    JOIN public.chart_of_accounts coa
      ON coa.id = jel.account_id
     AND coa.code = '1130'
    WHERE fe.expense_category = 'pib_import'
      AND fe.approval_status = 'approved'
      AND fe.import_container_id IS NOT NULL
    GROUP BY fe.import_container_id
  ),
  cb AS (
    SELECT
      b.import_container_id,
      COALESCE(SUM(COALESCE(
        NULLIF(b.actual_duty_charges, 0),
        COALESCE(b.duty_charges, 0) * COALESCE(b.import_quantity, 0),
        0
      )), 0) AS batch_duty
    FROM public.batches b
    LEFT JOIN public.purchase_invoice_receiving_allocations pira
      ON pira.batch_id = b.id
     AND pira.status = 'received'
    WHERE b.import_container_id IS NOT NULL
      AND COALESCE(b.is_active, true)
    GROUP BY b.import_container_id
    HAVING MIN(COALESCE(
      pira.received_at::date,
      b.import_date,
      b.created_at::date
    )) <= p_as_of_date
  )
  SELECT ROUND(
    COALESCE(SUM(GREATEST(pg.gl_duty - COALESCE(cb.batch_duty, 0), 0)), 0),
    2
  ) AS val
  FROM pib_gl pg
  LEFT JOIN cb ON cb.import_container_id = pg.import_container_id
)
SELECT
  p_as_of_date AS as_of_date,
  (SELECT val FROM gl_as_of) AS gl_1130_as_of,
  (SELECT val FROM phys_current_cost) AS physical_batch_valuation_current_cost,
  (SELECT val FROM post_cost_adj) AS post_date_cost_adjustments,
  ROUND(
    (SELECT val FROM phys_current_cost) - (SELECT val FROM post_cost_adj),
    2
  ) AS physical_batch_valuation_as_of,
  (SELECT val FROM in_tr_as_of) AS in_transit_valuation_as_of,
  (SELECT val FROM nap_as_of) AS new_arrival_pending_as_of,
  ROUND(
    ((SELECT val FROM phys_current_cost) - (SELECT val FROM post_cost_adj))
    + (SELECT val FROM in_tr_as_of)
    + (SELECT val FROM nap_as_of),
    2
  ) AS total_supported_valuation_as_of,
  ROUND(
    (SELECT val FROM gl_as_of)
    - (
      ((SELECT val FROM phys_current_cost) - (SELECT val FROM post_cost_adj))
      + (SELECT val FROM in_tr_as_of)
      + (SELECT val FROM nap_as_of)
    ),
    2
  ) AS as_of_variance;
$function$;
