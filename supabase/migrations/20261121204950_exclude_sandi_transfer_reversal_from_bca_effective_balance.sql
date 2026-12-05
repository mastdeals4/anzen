
create or replace view public.vw_bank_ledger_effective as
 SELECT ba.id AS bank_account_id,
    ba.account_number,
    ba.account_name,
    upper(ba.currency) AS bank_currency,
    je.id AS journal_entry_id,
    je.entry_number,
    je.entry_date,
    COALESCE(( SELECT min(bsl.transaction_date) AS min
           FROM bank_statement_lines bsl
          WHERE bsl.bank_account_id = ba.id AND bsl.matched_entry_id = je.id), ( SELECT min(bsl2.transaction_date) AS min
           FROM bank_statement_allocations a
             JOIN bank_statement_lines bsl2 ON bsl2.id = a.bank_statement_line_id
          WHERE a.journal_entry_id = je.id AND bsl2.bank_account_id = ba.id), je.entry_date) AS effective_bank_date,
    je.source_module,
    je.reference_id,
    je.reference_number,
    je.description,
    jel.id AS journal_line_id,
    jel.line_number,
    jel.account_id,
        CASE
            WHEN upper(ba.currency) = 'USD'::text THEN COALESCE(jel.transaction_debit, jel.debit)
            ELSE jel.debit
        END AS debit_amount,
        CASE
            WHEN upper(ba.currency) = 'USD'::text THEN COALESCE(jel.transaction_credit, jel.credit)
            ELSE jel.credit
        END AS credit_amount,
        CASE
            WHEN upper(ba.currency) = 'USD'::text THEN COALESCE(jel.transaction_debit, jel.debit) - COALESCE(jel.transaction_credit, jel.credit)
            ELSE jel.debit - jel.credit
        END AS net_amount,
        CASE
            WHEN je.entry_number = 'REV-FT2611-0002'::text THEN 'excluded_sandi_cash_reclassification_reversal'::text
            WHEN je.source_module::text = 'historical_repair'::text AND je.reference_number::text ~~ 'HR-REV-FT%'::text THEN 'excluded_stale_fx_reversal'::text
            WHEN je.source_module::text = 'historical_repair'::text AND je.reference_number::text ~~ 'HR-REV-%'::text AND (EXISTS ( SELECT 1
               FROM journal_entries src
              WHERE (src.source_module::text = ANY (ARRAY['expense'::character varying, 'expenses'::character varying]::text[])) AND src.reference_id = je.reference_id AND src.is_reversed = true AND src.reversed_by_id = je.id)) THEN 'excluded_cash_reclassification_reversal'::text
            ELSE 'effective'::text
        END AS ledger_treatment
   FROM bank_accounts ba
     JOIN journal_entry_lines jel ON jel.account_id = ba.coa_id
     JOIN journal_entries je ON je.id = jel.journal_entry_id
  WHERE je.is_posted = true
    AND NOT COALESCE(je.is_reversed, false)
    AND je.entry_number <> 'REV-FT2611-0002'::text
    AND NOT (je.source_module::text = 'historical_repair'::text AND (je.reference_number::text ~~ 'HR-REV-FT%'::text OR je.reference_number::text ~~ 'HR-REV-%'::text AND (EXISTS ( SELECT 1
           FROM journal_entries src
          WHERE (src.source_module::text = ANY (ARRAY['expense'::character varying, 'expenses'::character varying]::text[])) AND src.reference_id = je.reference_id AND src.is_reversed = true AND src.reversed_by_id = je.id))));
;
