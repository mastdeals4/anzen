-- Correct bank subledger reconciliation so native account balances are compared
-- only with native-currency transaction activity. Functional GL balances remain
-- separately disclosed in IDR. No bank records or journals are modified.

DO $migration$
DECLARE
  v_definition text;
  v_old text;
  v_new text;
BEGIN
  SELECT pg_get_functiondef(
    'public.get_accounting_subledger_reconciliation(date)'::regprocedure
  ) INTO v_definition;

  v_old := $old$banks AS (
  SELECT jsonb_agg(
    jsonb_build_object(
      'bank_name', ba.bank_name,
      'account_number', ba.account_number,
      'gl_code', coa.code,
      'subledger_balance', ROUND(COALESCE(ba.current_balance, 0), 2),
      'gl_balance', ROUND(COALESCE((
        SELECT SUM(jel.debit - jel.credit)
        FROM public.journal_entry_lines jel
        JOIN public.journal_entries je ON je.id = jel.journal_entry_id
        WHERE jel.account_id = ba.coa_id
          AND je.is_posted = true
          AND NOT COALESCE(je.is_reversed, false)
          AND NOT COALESCE(je.is_cancelled, false)
          AND je.entry_date <= p_as_of_date
      ), 0), 2)
    ) ORDER BY coa.code
  ) AS accounts,
  (
    SELECT jsonb_object_agg(COALESCE(matching_status, 'unknown'), cnt)
    FROM (
      SELECT matching_status, COUNT(*)::int AS cnt
      FROM public.bank_statement_lines
      GROUP BY matching_status
    ) s
  ) AS statement_line_counts
  FROM public.bank_accounts ba
  JOIN public.chart_of_accounts coa ON coa.id = ba.coa_id
)$old$;

  v_new := $new$bank_account_values AS (
  SELECT
    ba.id AS bank_account_id,
    ba.bank_name,
    ba.account_number,
    ba.currency,
    ba.opening_balance,
    ba.opening_balance_date,
    ba.current_balance,
    coa.code AS gl_code,
    ROUND(COALESCE((
      SELECT SUM(
        CASE
          WHEN jel.transaction_currency = ba.currency
            THEN COALESCE(jel.transaction_debit, 0) - COALESCE(jel.transaction_credit, 0)
          WHEN ba.currency = 'IDR'
            AND jel.transaction_currency IS NULL
            AND COALESCE(jel.functional_currency, 'IDR') = 'IDR'
            THEN jel.debit - jel.credit
          ELSE 0
        END
      )
      FROM public.journal_entry_lines jel
      JOIN public.journal_entries je ON je.id = jel.journal_entry_id
      WHERE jel.account_id = ba.coa_id
        AND je.is_posted = true
        AND NOT COALESCE(je.is_reversed, false)
        AND NOT COALESCE(je.is_cancelled, false)
        AND je.entry_date > COALESCE(ba.opening_balance_date, DATE '1900-01-01')
        AND je.entry_date <= p_as_of_date
    ), 0), 2) AS native_journal_activity_as_of,
    ROUND(COALESCE((
      SELECT SUM(jel.debit - jel.credit)
      FROM public.journal_entry_lines jel
      JOIN public.journal_entries je ON je.id = jel.journal_entry_id
      WHERE jel.account_id = ba.coa_id
        AND je.is_posted = true
        AND NOT COALESCE(je.is_reversed, false)
        AND NOT COALESCE(je.is_cancelled, false)
        AND je.entry_date <= p_as_of_date
    ), 0), 2) AS functional_gl_balance_idr,
    (
      SELECT bsl.transaction_date
      FROM public.bank_statement_lines bsl
      WHERE bsl.bank_account_id = ba.id
        AND bsl.transaction_date <= p_as_of_date
      ORDER BY bsl.transaction_date DESC, bsl.created_at DESC, bsl.id DESC
      LIMIT 1
    ) AS latest_statement_date,
    (
      SELECT bsl.running_balance
      FROM public.bank_statement_lines bsl
      WHERE bsl.bank_account_id = ba.id
        AND bsl.transaction_date <= p_as_of_date
      ORDER BY bsl.transaction_date DESC, bsl.created_at DESC, bsl.id DESC
      LIMIT 1
    ) AS latest_statement_running_balance,
    (
      SELECT bsl.statement_balance
      FROM public.bank_statement_lines bsl
      WHERE bsl.bank_account_id = ba.id
        AND bsl.transaction_date <= p_as_of_date
        AND bsl.statement_balance IS NOT NULL
      ORDER BY bsl.transaction_date DESC, bsl.created_at DESC, bsl.id DESC
      LIMIT 1
    ) AS latest_statement_period_balance
  FROM public.bank_accounts ba
  JOIN public.chart_of_accounts coa ON coa.id = ba.coa_id
  WHERE ba.is_active = true
),
banks AS (
  SELECT jsonb_agg(
    jsonb_build_object(
      'bank_name', b.bank_name,
      'account_number', b.account_number,
      'gl_code', b.gl_code,
      'currency', b.currency,
      'functional_currency', 'IDR',
      'opening_balance_native', ROUND(COALESCE(b.opening_balance, 0), 2),
      'opening_balance_date', b.opening_balance_date,
      'subledger_balance', ROUND(COALESCE(b.current_balance, 0), 2),
      'subledger_balance_native', ROUND(COALESCE(b.current_balance, 0), 2),
      'native_journal_activity_as_of', b.native_journal_activity_as_of,
      'gl_balance', ROUND(COALESCE(b.opening_balance, 0) + b.native_journal_activity_as_of, 2),
      'gl_balance_native', ROUND(COALESCE(b.opening_balance, 0) + b.native_journal_activity_as_of, 2),
      'native_balance_difference', CASE
        WHEN p_as_of_date >= CURRENT_DATE
          THEN ROUND(COALESCE(b.current_balance, 0) - (COALESCE(b.opening_balance, 0) + b.native_journal_activity_as_of), 2)
        ELSE NULL
      END,
      'native_balance_reconciled', CASE
        WHEN p_as_of_date >= CURRENT_DATE
          THEN ABS(COALESCE(b.current_balance, 0) - (COALESCE(b.opening_balance, 0) + b.native_journal_activity_as_of)) <= 0.01
        ELSE NULL
      END,
      'functional_gl_balance_idr', b.functional_gl_balance_idr,
      'latest_statement_date', b.latest_statement_date,
      'latest_statement_running_balance_native', b.latest_statement_running_balance,
      'latest_statement_period_balance_native', b.latest_statement_period_balance,
      'statement_current_through_as_of', COALESCE(b.latest_statement_date >= p_as_of_date, false)
    ) ORDER BY b.gl_code
  ) AS accounts,
  (
    SELECT jsonb_object_agg(COALESCE(matching_status, 'unknown'), cnt)
    FROM (
      SELECT matching_status, COUNT(*)::int AS cnt
      FROM public.bank_statement_lines
      WHERE transaction_date <= p_as_of_date
      GROUP BY matching_status
    ) s
  ) AS statement_line_counts
  FROM bank_account_values b
)$new$;

  IF position(v_old IN v_definition) = 0 THEN
    RAISE EXCEPTION 'Bank reconciliation CTE did not match expected live definition; no change made';
  END IF;

  v_definition := replace(v_definition, v_old, v_new);
  EXECUTE v_definition;
END;
$migration$;

-- Expected verification on the production snapshot used to prepare this patch:
-- IDR BCA: native subledger/current balance Rp590,665,544.61 and reconstructed
-- native book balance Rp590,665,544.61 (difference Rp0.00).
-- USD BCA: native subledger/current balance USD5,439.00 and reconstructed
-- native book balance USD5,439.00 (difference USD0.00).
-- Functional GL balances remain separately reported in IDR; never compare the
-- USD native balance directly to the IDR functional GL figure.
