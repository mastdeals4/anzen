-- Marketing and advertising are company operating expenses, not order-level
-- sales expenses and never product COGS. Preserve COA 6600 and every posted
-- journal/payment amount. This migration changes only category metadata and
-- Sales Profitability inclusion rules.

DO $migration$
DECLARE
  v_definition text;
  v_old text;
  v_new text;
  v_count integer;
  v_category_count integer;
BEGIN
  -- Remove the legacy hard-coded marketing key from line-level sales expense
  -- allocation. The category_type='sales' lookup will no longer include it.
  SELECT pg_get_functiondef(
    'public.get_sales_profitability_line_expenses(date,date)'::regprocedure
  ) INTO v_definition;

  v_old := $old$UNION SELECT 'marketing_advertising'$old$;
  IF position(v_old IN v_definition) = 0 THEN
    RAISE EXCEPTION 'Marketing key not found in get_sales_profitability_line_expenses; no change made';
  END IF;
  v_definition := replace(v_definition, v_old, '');
  EXECUTE v_definition;

  -- Remove the two hard-coded marketing entries from both Finance Expense and
  -- Petty Cash unallocated-sales-expense lists in the canonical summary.
  SELECT pg_get_functiondef(
    'public.get_sales_profitability_summary(date,date)'::regprocedure
  ) INTO v_definition;

  v_old := $old$'delivery_sales', 'loading_sales', 'marketing_advertising', 'other_sales',$old$;
  v_new := $new$'delivery_sales', 'loading_sales', 'other_sales',$new$;
  v_count := (length(v_definition) - length(replace(v_definition, v_old, ''))) / length(v_old);
  IF v_count <> 2 THEN
    RAISE EXCEPTION 'Expected exactly 2 marketing keys in canonical unallocated expense lists; found %; no change made', v_count;
  END IF;
  v_definition := replace(v_definition, v_old, v_new);
  EXECUTE v_definition;

  -- The category master controls dynamic Sales-vs-Admin classification.
  SELECT COUNT(*) INTO v_category_count
  FROM public.expense_categories
  WHERE category_key = 'marketing_advertising';
  IF v_category_count <> 1 THEN
    RAISE EXCEPTION 'Expected exactly one marketing_advertising category row; found %', v_category_count;
  END IF;

  UPDATE public.expense_categories
  SET category_type = 'admin', updated_at = now()
  WHERE category_key = 'marketing_advertising'
    AND category_type IS DISTINCT FROM 'admin';

  -- Do not update existing finance_expenses rows here: some vouchers belong
  -- to filed PPh periods protected by enforce_tax_period_lock(). The category
  -- master and report functions provide the correct admin classification
  -- without touching tax-locked source records or their posted journals.
END;
$migration$;

-- Expected report behavior after application:
-- * Marketing/advertising no longer contributes to Sales Profitability
--   sales_expenses, line allocations, or unallocated_sales_expenses.
-- * The GL account remains 6600 Marketing & Advertising and continues to be
--   included in company operating expenses in the P&L.
-- * PC-202610-018 retains its Rp575,000 delivery allocation to Erela; the
--   Rp320,000 multi-customer courier/fuel remainder remains a period-level
--   sales expense, not product COGS.
-- * No expense amounts, paid amounts, tax amounts, bank balances, petty-cash
--   amounts, journals, invoice COGS, batches, or inventory quantities are edited.
