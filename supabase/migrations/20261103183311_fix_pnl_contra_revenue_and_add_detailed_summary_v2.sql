
CREATE OR REPLACE FUNCTION public.get_pnl_summary(
  p_start_date date,
  p_end_date date,
  p_usd_rate numeric
)
RETURNS TABLE(total_revenue numeric, total_expenses numeric, net_income numeric)
LANGUAGE sql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
  SELECT
    COALESCE(SUM(
      CASE
        WHEN coa.account_type = 'revenue'
          THEN (jel.credit - jel.debit) * public.get_journal_reporting_multiplier(je.id, p_usd_rate)
        WHEN coa.account_type = 'contra' AND coa.account_group = 'Revenue'
          THEN (jel.credit - jel.debit) * public.get_journal_reporting_multiplier(je.id, p_usd_rate)
        ELSE 0
      END
    ), 0)::numeric AS total_revenue,
    COALESCE(SUM(
      CASE WHEN coa.account_type = 'expense'
        THEN (jel.debit - jel.credit) * public.get_journal_reporting_multiplier(je.id, p_usd_rate)
        ELSE 0
      END
    ), 0)::numeric AS total_expenses,
    (
      COALESCE(SUM(
        CASE
          WHEN coa.account_type = 'revenue'
            THEN (jel.credit - jel.debit) * public.get_journal_reporting_multiplier(je.id, p_usd_rate)
          WHEN coa.account_type = 'contra' AND coa.account_group = 'Revenue'
            THEN (jel.credit - jel.debit) * public.get_journal_reporting_multiplier(je.id, p_usd_rate)
          ELSE 0
        END
      ), 0)
      -
      COALESCE(SUM(
        CASE WHEN coa.account_type = 'expense'
          THEN (jel.debit - jel.credit) * public.get_journal_reporting_multiplier(je.id, p_usd_rate)
          ELSE 0
        END
      ), 0)
    )::numeric AS net_income
  FROM public.journal_entry_lines jel
  JOIN public.journal_entries je ON je.id = jel.journal_entry_id
  JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
  WHERE je.is_posted = true
    AND NOT COALESCE(je.is_reversed, false)
    AND je.entry_date BETWEEN p_start_date AND p_end_date;
$function$;

CREATE OR REPLACE FUNCTION public.get_pnl_summary_detailed(
  p_start_date date,
  p_end_date date,
  p_usd_rate numeric
)
RETURNS TABLE(
  gross_commercial_sales numeric,
  sales_discounts numeric,
  sales_returns numeric,
  net_commercial_sales numeric,
  other_income numeric,
  fx_gain numeric,
  cogs numeric,
  operating_expenses numeric,
  other_expenses numeric,
  bank_charges numeric,
  fx_loss numeric,
  total_expenses numeric,
  total_income numeric,
  net_income numeric
)
LANGUAGE sql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
  WITH ledger AS (
    SELECT
      coa.code,
      coa.account_type,
      coa.account_group,
      (jel.credit - jel.debit)
        * public.get_journal_reporting_multiplier(je.id, p_usd_rate) AS revenue_amount,
      (jel.debit - jel.credit)
        * public.get_journal_reporting_multiplier(je.id, p_usd_rate) AS expense_amount
    FROM public.journal_entry_lines jel
    JOIN public.journal_entries je ON je.id = jel.journal_entry_id
    JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
    WHERE je.is_posted = true
      AND NOT COALESCE(je.is_reversed, false)
      AND je.entry_date BETWEEN p_start_date AND p_end_date
      AND COALESCE(coa.is_header, false) = false
  ),
  totals AS (
    SELECT
      COALESCE(SUM(revenue_amount) FILTER (
        WHERE account_type = 'revenue' AND code IN ('4100','4110','4120')
      ), 0)::numeric AS gross_commercial_sales,
      COALESCE(SUM(expense_amount) FILTER (WHERE code = '4200'), 0)::numeric AS sales_discounts,
      COALESCE(SUM(expense_amount) FILTER (WHERE code = '4300'), 0)::numeric AS sales_returns,
      COALESCE(SUM(revenue_amount) FILTER (
        WHERE account_type = 'revenue'
          AND code NOT IN ('4100','4110','4120')
      ), 0)::numeric AS other_income,
      COALESCE(SUM(revenue_amount) FILTER (WHERE code = '4930'), 0)::numeric AS fx_gain,
      COALESCE(SUM(expense_amount) FILTER (
        WHERE account_type = 'expense' AND account_group = 'COGS'
      ), 0)::numeric AS cogs,
      COALESCE(SUM(expense_amount) FILTER (
        WHERE account_type = 'expense'
          AND COALESCE(account_group, '') NOT IN ('COGS','Other Expenses')
      ), 0)::numeric AS operating_expenses,
      COALESCE(SUM(expense_amount) FILTER (
        WHERE account_type = 'expense'
          AND account_group = 'Other Expenses'
          AND code NOT IN ('7100','7300')
      ), 0)::numeric AS other_expenses,
      COALESCE(SUM(expense_amount) FILTER (WHERE code = '7100'), 0)::numeric AS bank_charges,
      COALESCE(SUM(expense_amount) FILTER (WHERE code = '7300'), 0)::numeric AS fx_loss,
      COALESCE(SUM(expense_amount) FILTER (WHERE account_type = 'expense'), 0)::numeric AS total_expenses
    FROM ledger
  )
  SELECT
    gross_commercial_sales,
    sales_discounts,
    sales_returns,
    (gross_commercial_sales - sales_discounts - sales_returns)::numeric AS net_commercial_sales,
    other_income,
    fx_gain,
    cogs,
    operating_expenses,
    other_expenses,
    bank_charges,
    fx_loss,
    total_expenses,
    (gross_commercial_sales - sales_discounts - sales_returns + other_income)::numeric AS total_income,
    (gross_commercial_sales - sales_discounts - sales_returns + other_income - total_expenses)::numeric AS net_income
  FROM totals;
$function$;

REVOKE ALL ON FUNCTION public.get_pnl_summary_detailed(date, date, numeric) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.get_pnl_summary_detailed(date, date, numeric) FROM anon;
GRANT EXECUTE ON FUNCTION public.get_pnl_summary_detailed(date, date, numeric) TO authenticated;
GRANT EXECUTE ON FUNCTION public.get_pnl_summary_detailed(date, date, numeric) TO service_role;
;
