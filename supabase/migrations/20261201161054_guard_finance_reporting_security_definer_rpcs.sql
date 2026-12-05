BEGIN;

CREATE OR REPLACE FUNCTION public._sec_check_finance_read_role()
RETURNS void
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
BEGIN
  IF auth.role() = 'service_role' THEN
    RETURN;
  END IF;

  IF auth.uid() IS NULL OR NOT EXISTS (
    SELECT 1
    FROM public.user_profiles up
    WHERE up.id = auth.uid()
      AND up.is_active = true
      AND (
        up.role IN ('admin', 'accounts', 'auditor_ca')
        OR EXISTS (
          SELECT 1
          FROM public.user_permissions permission
          WHERE permission.user_id = up.id
            AND permission.module = 'finance'
            AND permission.can_access = true
        )
      )
  ) THEN
    RAISE EXCEPTION 'Permission denied: Finance reporting access is required';
  END IF;
END;
$function$;

REVOKE ALL ON FUNCTION public._sec_check_finance_read_role() FROM PUBLIC, anon, authenticated;


CREATE OR REPLACE FUNCTION public.calculate_bank_account_book_balance(p_bank_account_id uuid, p_as_of_date date DEFAULT CURRENT_DATE)
 RETURNS numeric
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_opening numeric := 0;
  v_opening_date date;
  v_effective_movements numeric := 0;
BEGIN
  PERFORM public._sec_check_finance_read_role();  SELECT COALESCE(opening_balance, 0),
         COALESCE(opening_balance_date, DATE '1900-01-01')
    INTO v_opening, v_opening_date
    FROM public.bank_accounts
   WHERE id = p_bank_account_id;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  IF p_as_of_date < v_opening_date THEN
    RETURN 0;
  END IF;

  SELECT COALESCE(SUM(v.net_amount), 0)
    INTO v_effective_movements
    FROM public.vw_bank_ledger_effective v
   WHERE v.bank_account_id = p_bank_account_id
     AND v.effective_bank_date >= v_opening_date
     AND v.effective_bank_date <= p_as_of_date;

  RETURN ROUND(v_opening + v_effective_movements, 2);
END;
$function$;

CREATE OR REPLACE FUNCTION public.get_balance_sheet(p_as_of_date date, p_usd_rate numeric DEFAULT 1)
 RETURNS TABLE(code character varying, name character varying, name_id character varying, account_type character varying, account_group character varying, normal_balance character varying, total_debit numeric, total_credit numeric, balance numeric)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_year_start date := date_trunc('year', p_as_of_date)::date;
  v_prior_net_income numeric := 0;
  v_ytd_net_income numeric := 0;
  v_has_3300 boolean := false;
BEGIN
  PERFORM public._sec_check_finance_read_role();  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Not authenticated';
  END IF;

  -- Prior-year unclosed earnings (< Jan 1 of p_as_of_date's year)
  SELECT COALESCE(SUM(
    CASE
      WHEN coa.account_type = 'revenue' THEN jel.credit - jel.debit
      WHEN coa.account_type = 'contra' AND coa.account_group = 'Revenue' THEN jel.credit - jel.debit
      WHEN coa.account_type = 'expense' THEN jel.credit - jel.debit
      ELSE 0
    END
  ), 0)
  INTO v_prior_net_income
  FROM public.journal_entry_lines jel
  JOIN public.journal_entries je ON je.id = jel.journal_entry_id
  JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
  WHERE je.is_posted = true
    AND NOT COALESCE(je.is_reversed, false)
    AND NOT COALESCE(je.is_cancelled, false)
    AND je.entry_date < v_year_start
    AND coa.is_header = false;

  -- Current-year YTD earnings (Jan 1 .. p_as_of_date)
  SELECT COALESCE(SUM(
    CASE
      WHEN coa.account_type = 'revenue' THEN jel.credit - jel.debit
      WHEN coa.account_type = 'contra' AND coa.account_group = 'Revenue' THEN jel.credit - jel.debit
      WHEN coa.account_type = 'expense' THEN jel.credit - jel.debit
      ELSE 0
    END
  ), 0)
  INTO v_ytd_net_income
  FROM public.journal_entry_lines jel
  JOIN public.journal_entries je ON je.id = jel.journal_entry_id
  JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
  WHERE je.is_posted = true
    AND NOT COALESCE(je.is_reversed, false)
    AND NOT COALESCE(je.is_cancelled, false)
    AND je.entry_date >= v_year_start
    AND je.entry_date <= p_as_of_date
    AND coa.is_header = false;

  SELECT EXISTS (
    SELECT 1
    FROM public.journal_entry_lines jel
    JOIN public.journal_entries je ON je.id = jel.journal_entry_id
    JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
    WHERE coa.code = '3300'
      AND je.is_posted = true
      AND NOT COALESCE(je.is_reversed, false)
      AND NOT COALESCE(je.is_cancelled, false)
      AND je.entry_date <= p_as_of_date
  )
  INTO v_has_3300;

  RETURN QUERY
  WITH active_lines AS (
    SELECT jel.account_id, jel.debit, jel.credit
    FROM public.journal_entry_lines jel
    JOIN public.journal_entries je ON je.id = jel.journal_entry_id
    WHERE je.is_posted = true
      AND NOT COALESCE(je.is_reversed, false)
      AND NOT COALESCE(je.is_cancelled, false)
      AND je.entry_date <= p_as_of_date
  ),
  base_rows AS (
    SELECT
      coa.code,
      coa.name,
      coa.name_id,
      coa.account_type,
      coa.account_group,
      COALESCE(
        coa.normal_balance,
        CASE WHEN coa.account_type IN ('asset', 'expense') THEN 'debit' ELSE 'credit' END
      )::varchar AS normal_balance,
      (COALESCE(SUM(al.debit), 0) + CASE WHEN coa.code = '3200' AND NOT v_has_3300 AND v_prior_net_income < 0 THEN ABS(v_prior_net_income) ELSE 0 END)::numeric AS total_debit,
      (COALESCE(SUM(al.credit), 0) + CASE WHEN coa.code = '3200' AND NOT v_has_3300 AND v_prior_net_income > 0 THEN v_prior_net_income ELSE 0 END)::numeric AS total_credit,
      (
        COALESCE(SUM(al.debit), 0) - COALESCE(SUM(al.credit), 0)
        + CASE WHEN coa.code = '3200' AND NOT v_has_3300 THEN -v_prior_net_income ELSE 0 END
      )::numeric AS balance
    FROM public.chart_of_accounts coa
    LEFT JOIN active_lines al ON al.account_id = coa.id
    WHERE coa.is_header = false
      AND coa.is_active = true
      AND (
        coa.account_type IN ('asset', 'liability', 'equity')
        OR (coa.account_type = 'contra' AND COALESCE(coa.account_group, '') <> 'Revenue')
      )
    GROUP BY coa.id, coa.code, coa.name, coa.name_id, coa.account_type,
      coa.account_group, coa.normal_balance
  )
  SELECT b.*
  FROM base_rows b
  WHERE ABS(b.total_debit) > 0.0001
     OR ABS(b.total_credit) > 0.0001
     OR ABS(b.balance) > 0.0001

  UNION ALL

  SELECT
    '3300'::varchar,
    'Current Year Earnings'::varchar,
    'Laba/Rugi Tahun Berjalan'::varchar,
    'equity'::varchar,
    'Equity'::varchar,
    'credit'::varchar,
    CASE WHEN v_ytd_net_income < 0 THEN ABS(v_ytd_net_income) ELSE 0 END,
    CASE WHEN v_ytd_net_income > 0 THEN v_ytd_net_income ELSE 0 END,
    (-v_ytd_net_income)::numeric
  WHERE NOT v_has_3300
    AND ABS(v_ytd_net_income) > 0.005
  ORDER BY 1;
END;
$function$;

CREATE OR REPLACE FUNCTION public.get_bank_account_balances(p_as_of_date date DEFAULT CURRENT_DATE)
 RETURNS TABLE(bank_account_id uuid, account_name text, bank_name text, account_number text, currency text, coa_id uuid, coa_code text, opening_balance numeric, opening_balance_date date, total_debits numeric, total_credits numeric, book_balance numeric, statement_balance numeric, as_of_date date)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
BEGIN
  PERFORM public._sec_check_finance_read_role();  RETURN QUERY
  WITH stmt_aggregates AS (
    SELECT bsl.bank_account_id,
           COALESCE(SUM(bsl.debit_amount), 0) AS stmt_debits,
           COALESCE(SUM(bsl.credit_amount), 0) AS stmt_credits
      FROM public.bank_statement_lines bsl
      JOIN public.bank_accounts ba ON ba.id = bsl.bank_account_id
     WHERE bsl.transaction_date <= p_as_of_date
       AND bsl.transaction_date >= COALESCE(ba.opening_balance_date, DATE '1900-01-01')
     GROUP BY bsl.bank_account_id
  ),
  latest_stmt AS (
    SELECT DISTINCT ON (bsl.bank_account_id)
           bsl.bank_account_id,
           COALESCE(NULLIF(bsl.statement_balance, 0), NULLIF(bsl.running_balance, 0)) AS last_stmt_bal
      FROM public.bank_statement_lines bsl
      JOIN public.bank_accounts ba ON ba.id = bsl.bank_account_id
     WHERE bsl.transaction_date <= p_as_of_date
       AND bsl.transaction_date >= COALESCE(ba.opening_balance_date, DATE '1900-01-01')
       AND (COALESCE(bsl.statement_balance, 0) <> 0 OR COALESCE(bsl.running_balance, 0) <> 0)
     ORDER BY bsl.bank_account_id, bsl.transaction_date DESC, bsl.id DESC
  ),
  effective_ledger AS (
    SELECT v.bank_account_id,
           COALESCE(SUM(v.debit_amount), 0) AS total_dr,
           COALESCE(SUM(v.credit_amount), 0) AS total_cr,
           COALESCE(SUM(v.net_amount), 0) AS total_net
      FROM public.vw_bank_ledger_effective v
      JOIN public.bank_accounts ba ON ba.id = v.bank_account_id
     WHERE v.effective_bank_date <= p_as_of_date
       AND v.effective_bank_date >= COALESCE(ba.opening_balance_date, DATE '1900-01-01')
     GROUP BY v.bank_account_id
  )
  SELECT ba.id AS bank_account_id,
         ba.account_name::text,
         ba.bank_name::text,
         ba.account_number::text,
         ba.currency::text,
         ba.coa_id,
         coa.code::text AS coa_code,
         COALESCE(ba.opening_balance, 0) AS opening_balance,
         ba.opening_balance_date,
         COALESCE(el.total_dr, 0) AS total_debits,
         COALESCE(el.total_cr, 0) AS total_credits,
         ROUND(COALESCE(ba.opening_balance, 0) + COALESCE(el.total_net, 0), 2) AS book_balance,
         COALESCE(
           ls.last_stmt_bal,
           ROUND(COALESCE(ba.opening_balance, 0) + COALESCE(sa.stmt_credits, 0) - COALESCE(sa.stmt_debits, 0), 2)
         ) AS statement_balance,
         p_as_of_date AS as_of_date
    FROM public.bank_accounts ba
    LEFT JOIN public.chart_of_accounts coa ON coa.id = ba.coa_id
    LEFT JOIN stmt_aggregates sa ON sa.bank_account_id = ba.id
    LEFT JOIN latest_stmt ls ON ls.bank_account_id = ba.id
    LEFT JOIN effective_ledger el ON el.bank_account_id = ba.id
   WHERE ba.is_active = true;
END;
$function$;

CREATE OR REPLACE FUNCTION public.get_customer_ar_open_items(p_as_of_date date DEFAULT CURRENT_DATE)
 RETURNS TABLE(id uuid, customer_id uuid, customer_name text, customer_email text, customer_phone text, invoice_number text, invoice_date date, due_date date, total_amount numeric, paid_amount numeric, credit_note_amount numeric, balance_amount numeric, days_overdue integer)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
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

CREATE OR REPLACE FUNCTION public.get_trial_balance(p_start_date date, p_end_date date, p_usd_rate numeric)
 RETURNS TABLE(code character varying, name character varying, name_id character varying, account_type character varying, account_group character varying, normal_balance character varying, total_debit numeric, total_credit numeric, balance numeric)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
BEGIN
  PERFORM public._sec_check_finance_read_role();  RETURN QUERY
  WITH active_lines AS (
    SELECT jel.account_id, jel.debit, jel.credit
    FROM public.journal_entry_lines jel
    JOIN public.journal_entries je ON je.id = jel.journal_entry_id
    WHERE je.is_posted = true
      AND NOT COALESCE(je.is_reversed, false)
      AND NOT COALESCE(je.is_cancelled, false)
      AND je.entry_date BETWEEN p_start_date AND p_end_date
  )
  SELECT coa.code, coa.name, coa.name_id, coa.account_type, coa.account_group,
    COALESCE(coa.normal_balance,
      CASE WHEN coa.account_type IN ('asset', 'expense') THEN 'debit' ELSE 'credit' END),
    COALESCE(SUM(al.debit), 0)::numeric,
    COALESCE(SUM(al.credit), 0)::numeric,
    (COALESCE(SUM(al.debit), 0) - COALESCE(SUM(al.credit), 0))::numeric
  FROM public.chart_of_accounts coa
  LEFT JOIN active_lines al ON al.account_id = coa.id
  WHERE coa.is_header = false AND coa.is_active = true
  GROUP BY coa.id, coa.code, coa.name, coa.name_id, coa.account_type,
    coa.account_group, coa.normal_balance
  HAVING COALESCE(SUM(al.debit), 0) <> 0 OR COALESCE(SUM(al.credit), 0) <> 0
  ORDER BY coa.code;
END;
$function$;
COMMIT;;
