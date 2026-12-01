-- Make the full Accounts Payable 2110 control decomposition visible in the
-- canonical subledger report. The existing pi_unpaid_idr and exp_unpaid_idr
-- fields are retained as document-open indicators; they are not the complete
-- AP control total because statutory/customs, staff and named-payee balances
-- also post to 2110. No posted journal or source document is changed.

DO $migration$
DECLARE
  v_definition text;
  v_old text;
  v_new text;
BEGIN
  SELECT pg_get_functiondef(
    'public.get_accounting_subledger_reconciliation(date)'::regprocedure
  ) INTO v_definition;

  v_old := $old$ap AS (
  SELECT ROUND(COALESCE((SELECT SUM(credit - debit) FROM posted_lines WHERE code = '2110'), 0), 2) AS gl_2110,
         ROUND(COALESCE((
           SELECT SUM(GREATEST((pi.total_amount - COALESCE(pi.paid_amount, 0)) * COALESCE(pi.exchange_rate, 1), 0))
           FROM public.purchase_invoices pi
           WHERE COALESCE(pi.status, '') NOT IN ('cancelled', 'void')
             AND pi.invoice_date <= p_as_of_date
         ), 0), 2) AS pi_unpaid_idr,
         ROUND(COALESCE((
           SELECT SUM(GREATEST(COALESCE(NULLIF(fe.settlement_amount, 0), fe.amount - COALESCE(fe.pph_amount, 0)) - COALESCE(fe.paid_amount, 0), 0))
           FROM public.finance_expenses fe
           WHERE fe.approval_status IN ('approved', 'paid')
             AND fe.expense_date <= p_as_of_date
         ), 0), 2) AS exp_unpaid_idr
)$old$;

  v_new := $new$ap AS (
  SELECT
    ROUND(COALESCE((SELECT SUM(credit - debit) FROM posted_lines WHERE code = '2110'), 0), 2) AS gl_2110,
    ROUND(COALESCE((
      SELECT SUM(GREATEST((pi.total_amount - COALESCE(pi.paid_amount, 0)) * COALESCE(pi.exchange_rate, 1), 0))
      FROM public.purchase_invoices pi
      WHERE COALESCE(pi.status, '') NOT IN ('cancelled', 'void')
        AND pi.invoice_date <= p_as_of_date
    ), 0), 2) AS pi_unpaid_idr,
    ROUND(COALESCE((
      SELECT SUM(GREATEST(COALESCE(NULLIF(fe.settlement_amount, 0), fe.amount - COALESCE(fe.pph_amount, 0)) - COALESCE(fe.paid_amount, 0), 0))
      FROM public.finance_expenses fe
      WHERE fe.approval_status IN ('approved', 'paid')
        AND fe.expense_date <= p_as_of_date
    ), 0), 2) AS exp_unpaid_idr,
    COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'ap_category_code', r.ap_category_code,
          'ap_category_label', r.ap_category_label,
          'is_supplier_subledger', r.is_supplier_subledger,
          'line_count', r.line_count,
          'total_debit', r.total_debit,
          'total_credit', r.total_credit,
          'net_ap_balance', r.net_ap_balance
        ) ORDER BY r.sort_order
      )
      FROM public.get_ap_control_reconciliation_summary(p_as_of_date) r
    ), '[]'::jsonb) AS category_breakdown,
    ROUND(COALESCE((
      SELECT SUM(r.net_ap_balance)
      FROM public.get_ap_control_reconciliation_summary(p_as_of_date) r
    ), 0), 2) AS categorized_gl_2110,
    ROUND(COALESCE((
      SELECT SUM(r.net_ap_balance)
      FROM public.get_ap_control_reconciliation_summary(p_as_of_date) r
      WHERE r.ap_category_code = '7_other_unassigned_ap'
    ), 0), 2) AS unassigned_ap_2110,
    ROUND(
      COALESCE((
        SELECT SUM(r.net_ap_balance)
        FROM public.get_ap_control_reconciliation_summary(p_as_of_date) r
      ), 0)
      - COALESCE((SELECT SUM(credit - debit) FROM posted_lines WHERE code = '2110'), 0),
      2
    ) AS category_vs_gl_difference
)$new$;

  IF position(v_old IN v_definition) = 0 THEN
    RAISE EXCEPTION 'AP CTE did not match expected live definition; no change made';
  END IF;

  v_definition := replace(v_definition, v_old, v_new);
  EXECUTE v_definition;
END;
$migration$;

-- The AP category breakdown is expected to sum to GL 2110. It separately shows
-- trade supplier AP, customs/statutory AP, customs clearing, staff AP, named
-- non-supplier payee AP, and expense AP without supplier linkage. The
-- unassigned AP category must remain visible rather than being forced to zero.
