BEGIN;
CREATE OR REPLACE FUNCTION public.get_customer_ar_open_items(p_as_of_date date DEFAULT CURRENT_DATE)
 RETURNS TABLE(id uuid, customer_id uuid, customer_name text, customer_email text, customer_phone text, invoice_number text, invoice_date date, due_date date, total_amount numeric, paid_amount numeric, credit_note_amount numeric, balance_amount numeric, days_overdue integer)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
#variable_conflict use_column
BEGIN
  PERFORM public._sec_check_finance_read_role();
  RETURN QUERY
  WITH invoices AS (
    SELECT si.id, si.customer_id, si.invoice_number, si.invoice_date, si.due_date, si.total_amount,
      c.company_name, c.email, c.phone
    FROM public.sales_invoices si
    JOIN public.customers c ON c.id = si.customer_id
    JOIN public.journal_entries je ON je.id = si.journal_entry_id
    WHERE je.is_posted = true AND COALESCE(je.is_reversed, false) = false
      AND si.invoice_date <= p_as_of_date
  ), paid AS (
    SELECT va.sales_invoice_id, COALESCE(SUM(va.allocated_amount), 0) AS paid_amount
    FROM public.voucher_allocations va
    JOIN public.receipt_vouchers rv ON rv.id = va.receipt_voucher_id
    JOIN public.journal_entries je ON je.id = rv.journal_entry_id
    WHERE va.voucher_type = 'receipt' AND je.is_posted = true
      AND COALESCE(je.is_reversed, false) = false AND rv.voucher_date <= p_as_of_date
    GROUP BY va.sales_invoice_id
  ), direct_credit AS (
    SELECT cn.original_invoice_id AS invoice_id, COALESCE(SUM(cn.total_amount), 0) AS amount
    FROM public.credit_notes cn
    JOIN public.journal_entries je ON je.id = cn.journal_entry_id
    WHERE cn.status = 'approved' AND cn.original_invoice_id IS NOT NULL
      AND cn.credit_note_date <= p_as_of_date AND je.is_posted = true
      AND COALESCE(je.is_reversed, false) = false
    GROUP BY cn.original_invoice_id
  ), unallocated_credit AS (
    SELECT cn.customer_id, COALESCE(SUM(cn.total_amount), 0) AS amount
    FROM public.credit_notes cn
    JOIN public.journal_entries je ON je.id = cn.journal_entry_id
    WHERE cn.status = 'approved' AND cn.original_invoice_id IS NULL
      AND cn.credit_note_date <= p_as_of_date AND je.is_posted = true
      AND COALESCE(je.is_reversed, false) = false
    GROUP BY cn.customer_id
  ), base AS (
    SELECT i.*, COALESCE(p.paid_amount, 0) AS paid_amount,
      LEAST(GREATEST(i.total_amount - COALESCE(p.paid_amount, 0), 0), COALESCE(dc.amount, 0)) AS direct_credit_amount,
      GREATEST(i.total_amount - COALESCE(p.paid_amount, 0) - COALESCE(dc.amount, 0), 0) AS open_after_direct,
      COALESCE(uc.amount, 0) AS unallocated_credit_amount
    FROM invoices i
    LEFT JOIN paid p ON p.sales_invoice_id = i.id
    LEFT JOIN direct_credit dc ON dc.invoice_id = i.id
    LEFT JOIN unallocated_credit uc ON uc.customer_id = i.customer_id
  ), apportioned AS (
    SELECT base.*,
      COALESCE(SUM(open_after_direct) OVER (
        PARTITION BY customer_id ORDER BY invoice_date, id
        ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
      ), 0) AS prior_open
    FROM base
  )
  SELECT id, customer_id, company_name, email, phone, invoice_number, invoice_date, due_date,
    total_amount, paid_amount,
    (direct_credit_amount + LEAST(open_after_direct, GREATEST(unallocated_credit_amount - prior_open, 0)))::numeric,
    GREATEST(open_after_direct - LEAST(open_after_direct, GREATEST(unallocated_credit_amount - prior_open, 0)), 0)::numeric,
    GREATEST((p_as_of_date - due_date), 0)::integer
  FROM apportioned
  WHERE GREATEST(open_after_direct - LEAST(open_after_direct, GREATEST(unallocated_credit_amount - prior_open, 0)), 0) > 0.005
  ORDER BY due_date NULLS LAST, invoice_date, invoice_number;
END;
$function$;

CREATE OR REPLACE FUNCTION public.get_pnl_summary_detailed(p_start_date date, p_end_date date, p_usd_rate numeric DEFAULT 1)
 RETURNS TABLE(gross_commercial_sales numeric, sales_discounts numeric, sales_returns numeric, net_commercial_sales numeric, other_income numeric, fx_gain numeric, cogs numeric, operating_expenses numeric, other_expenses numeric, bank_charges numeric, fx_loss numeric, total_expenses numeric, total_income numeric, net_income numeric)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
#variable_conflict use_column
BEGIN
  PERFORM public._sec_check_finance_read_role();
  RETURN QUERY
  WITH ledger AS (
    SELECT
      public.get_pnl_classification(coa.code, coa.name, coa.account_type, coa.account_group) AS pnl_class,
      coa.account_type,
      (jel.credit - jel.debit)
        * public.get_journal_reporting_multiplier(je.id, p_usd_rate) AS revenue_amount,
      (jel.debit - jel.credit)
        * public.get_journal_reporting_multiplier(je.id, p_usd_rate) AS expense_amount
    FROM public.journal_entry_lines jel
    JOIN public.journal_entries je ON je.id = jel.journal_entry_id
    JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
    WHERE je.is_posted = true
      AND NOT COALESCE(je.is_reversed, false)
      AND NOT COALESCE(je.is_cancelled, false)
      AND je.entry_date BETWEEN p_start_date AND p_end_date
      AND COALESCE(coa.is_header, false) = false
  ),
  totals AS (
    SELECT
      COALESCE(SUM(revenue_amount) FILTER (WHERE pnl_class = 'gross_sales'), 0)::numeric AS gross_commercial_sales,
      COALESCE(SUM(expense_amount) FILTER (WHERE pnl_class = 'sales_discounts'), 0)::numeric AS sales_discounts,
      COALESCE(SUM(expense_amount) FILTER (WHERE pnl_class = 'sales_returns'), 0)::numeric AS sales_returns,
      COALESCE(SUM(revenue_amount) FILTER (WHERE pnl_class = 'other_income'), 0)::numeric AS other_income,
      COALESCE(SUM(revenue_amount) FILTER (WHERE pnl_class = 'fx_gain'), 0)::numeric AS fx_gain,
      COALESCE(SUM(expense_amount) FILTER (WHERE pnl_class = 'cogs'), 0)::numeric AS cogs,
      COALESCE(SUM(expense_amount) FILTER (WHERE pnl_class = 'operating_expenses'), 0)::numeric AS operating_expenses,
      COALESCE(SUM(expense_amount) FILTER (WHERE pnl_class = 'other_expenses'), 0)::numeric AS other_expenses,
      COALESCE(SUM(expense_amount) FILTER (WHERE pnl_class = 'bank_charges'), 0)::numeric AS bank_charges,
      COALESCE(SUM(expense_amount) FILTER (WHERE pnl_class = 'fx_loss'), 0)::numeric AS fx_loss,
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
    (gross_commercial_sales - sales_discounts - sales_returns + other_income + fx_gain)::numeric AS total_income,
    (gross_commercial_sales - sales_discounts - sales_returns + other_income + fx_gain - total_expenses)::numeric AS net_income
  FROM totals;
END;
$function$;
COMMIT;;
