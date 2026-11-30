import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import pg from 'pg';

const { Client } = pg;
const MIGRATION_CLOSURE = 'supabase/migrations/20261130040000_final_production_accounting_closure.sql';
const MIGRATION_FX_DUTY = 'supabase/migrations/20261130050000_fx_posting_and_duty_adjustment_reconciliation.sql';

test('FX PI posting without BCA_SELL & deterministic BM duty adjustment edge cases (ROLLBACK-safe)', async () => {
  assert.ok(process.env.SUPABASE_DB_URL, 'SUPABASE_DB_URL must be set');
  const sqlClosure = fs.readFileSync(MIGRATION_CLOSURE, 'utf8');
  const sqlFxDuty = fs.readFileSync(MIGRATION_FX_DUTY, 'utf8');

  const c = new Client({ connectionString: process.env.SUPABASE_DB_URL });
  await c.connect();

  try {
    await c.query('BEGIN');
    await c.query(sqlClosure);
    await c.query(sqlFxDuty);

    const { rows: [admin] } = await c.query("SELECT id FROM user_profiles WHERE role = 'admin' LIMIT 1");
    const { rows: [supplier] } = await c.query('SELECT id FROM suppliers LIMIT 1');
    const { rows: [dutyAcc] } = await c.query("SELECT public.get_expense_account_id('duty_customs') AS id");
    const { rows: [apAcc] } = await c.query("SELECT id FROM chart_of_accounts WHERE code = '2110' LIMIT 1");

    await c.query(`SELECT set_config('request.jwt.claim.role', 'authenticated', true)`);
    await c.query(`SELECT set_config('request.jwt.claim.sub', $1, true)`, [admin.id]);

    // -------------------------------------------------------------------------
    // 1. USD Purchase Invoice with user-confirmed manual rate (NO BCA_SELL)
    // -------------------------------------------------------------------------
    const { rows: [piManual] } = await c.query(`
      INSERT INTO purchase_invoices (
        invoice_number, supplier_id, invoice_date, due_date, currency, exchange_rate,
        fx_rate_source, subtotal, tax_amount, total_amount, status, created_by
      ) VALUES (
        'PI-TEST-MANUAL-USD', $1, '2026-11-28', '2026-12-28', 'USD', 18250,
        'Negotiated Forward Rate', 1000, 0, 1000, 'unpaid', $2
      ) RETURNING id, journal_entry_id, exchange_rate, fx_rate_source, fx_rate_date
    `, [supplier.id, admin.id]);
    assert.ok(piManual.journal_entry_id, 'Manual USD PI must post a journal without BCA_SELL');
    assert.equal(Number(piManual.exchange_rate), 18250);
    assert.equal(piManual.fx_rate_source, 'Negotiated Forward Rate');

    const { rows: [jeManual] } = await c.query(
      'SELECT transaction_currency, exchange_rate, total_debit, total_credit FROM journal_entries WHERE id = $1',
      [piManual.journal_entry_id]
    );
    assert.equal(jeManual.transaction_currency, 'USD');
    assert.equal(Number(jeManual.exchange_rate), 18250);
    assert.equal(Number(jeManual.total_credit), 18250000);

    // -------------------------------------------------------------------------
    // 2. USD Purchase Invoice using approved non-BCA registry rate
    // -------------------------------------------------------------------------
    const { rows: [nonBcaRate] } = await c.query(`
      INSERT INTO fx_exchange_rates (
        from_currency, to_currency, effective_date, rate_type, rate_source, rate, approval_status, approved_at, approved_by
      ) VALUES (
        'USD', 'IDR', '2026-11-28', 'BI_MID', 'Bank Indonesia', 18210, 'approved', now(), $1
      ) RETURNING id
    `, [admin.id]);
    const { rows: [piNonBca] } = await c.query(`
      INSERT INTO purchase_invoices (
        invoice_number, supplier_id, invoice_date, due_date, currency, exchange_rate, fx_rate_id,
        subtotal, tax_amount, total_amount, status, created_by
      ) VALUES (
        'PI-TEST-NONBCA-USD', $1, '2026-11-28', '2026-12-28', 'USD', 18210, $3,
        500, 0, 500, 'unpaid', $2
      ) RETURNING id, journal_entry_id, fx_rate_id, fx_rate_source, fx_rate_date::text AS fx_rate_date_str
    `, [supplier.id, admin.id, nonBcaRate.id]);
    assert.equal(piNonBca.fx_rate_id, nonBcaRate.id);
    assert.equal(piNonBca.fx_rate_source, 'Bank Indonesia (BI_MID)');
    assert.equal(piNonBca.fx_rate_date_str, '2026-11-28');
    assert.ok(piNonBca.journal_entry_id);

    // -------------------------------------------------------------------------
    // 2b. USD Purchase Invoice using 'confirmed' FX workspace rate + IDR/USD carrying check
    // -------------------------------------------------------------------------
    const { rows: [confirmedRate] } = await c.query(`
      INSERT INTO fx_exchange_rates (
        from_currency, to_currency, effective_date, rate_type, rate_source, rate, approval_status, approved_at, approved_by, created_by
      ) VALUES (
        'USD', 'IDR', '2026-11-28', 'MID', 'FX Workspace Confirmed', 18225, 'confirmed', now(), $1, $1
      ) RETURNING id
    `, [admin.id]);
    const { rows: [piConfirmed] } = await c.query(`
      INSERT INTO purchase_invoices (
        invoice_number, supplier_id, invoice_date, due_date, currency, exchange_rate, fx_rate_id,
        subtotal, tax_amount, total_amount, status, created_by
      ) VALUES (
        'PI-TEST-CONFIRMED-USD', $1, '2026-11-28', '2026-12-28', 'USD', 18225, $3,
        400, 0, 400, 'unpaid', $2
      ) RETURNING id, journal_entry_id, fx_rate_id, fx_rate_source, fx_rate_date
    `, [supplier.id, admin.id, confirmedRate.id]);
    assert.equal(piConfirmed.fx_rate_id, confirmedRate.id);
    assert.equal(piConfirmed.fx_rate_source, 'FX Workspace Confirmed (MID)');
    const { rows: [apLineConf] } = await c.query(`
      SELECT transaction_currency, transaction_credit, credit
        FROM journal_entry_lines
       WHERE journal_entry_id = $1 AND account_id = $2
    `, [piConfirmed.journal_entry_id, apAcc.id]);
    assert.equal(apLineConf.transaction_currency, 'USD');
    assert.equal(Number(apLineConf.transaction_credit), 400);
    assert.equal(Number(apLineConf.credit), 7290000);

    // -------------------------------------------------------------------------
    // 2c. Reject future-dated registry rate & maker-checker self-approved 'approved' rate
    // -------------------------------------------------------------------------
    const { rows: [futureRate] } = await c.query(`
      INSERT INTO fx_exchange_rates (
        from_currency, to_currency, effective_date, rate_type, rate_source, rate, approval_status, approved_at, approved_by
      ) VALUES (
        'USD', 'IDR', '2026-12-15', 'MID', 'Future Rate', 18500, 'confirmed', now(), $1
      ) RETURNING id
    `, [admin.id]);
    await c.query('SAVEPOINT sp_future_rate');
    await assert.rejects(
      () =>
        c.query(`
          INSERT INTO purchase_invoices (
            invoice_number, supplier_id, invoice_date, due_date, currency, exchange_rate, fx_rate_id,
            subtotal, tax_amount, total_amount, status, created_by
          ) VALUES (
            'PI-TEST-FUTURE-USD', $1, '2026-11-28', '2026-12-28', 'USD', 18500, $3,
            100, 0, 100, 'unpaid', $2
          )
        `, [supplier.id, admin.id, futureRate.id]),
      /future-dated relative to invoice date/
    );
    await c.query('ROLLBACK TO SAVEPOINT sp_future_rate');

    await c.query('SAVEPOINT sp_maker_checker');
    await assert.rejects(
      () =>
        c.query(`
          INSERT INTO fx_exchange_rates (
            from_currency, to_currency, effective_date, rate_type, rate_source, rate, approval_status, approved_at, approved_by, created_by
          ) VALUES (
            'USD', 'IDR', '2026-11-28', 'MID', 'Self Approved', 18240, 'approved', now(), $1, $1
          )
        `, [admin.id]),
      /Maker-checker violation/
    );
    await c.query('ROLLBACK TO SAVEPOINT sp_maker_checker');

    // -------------------------------------------------------------------------
    // 3. Reject missing / invalid transaction rate
    // -------------------------------------------------------------------------
    await c.query('SAVEPOINT sp_bad_rate');
    await assert.rejects(
      () =>
        c.query(`
          INSERT INTO purchase_invoices (
            invoice_number, supplier_id, invoice_date, due_date, currency, exchange_rate,
            subtotal, tax_amount, total_amount, status, created_by
          ) VALUES (
            'PI-TEST-ZERO-USD', $1, '2026-11-28', '2026-12-28', 'USD', 0,
            100, 0, 100, 'unpaid', $2
          )
        `, [supplier.id, admin.id]),
      /requires a valid positive transaction-date exchange rate/
    );
    await c.query('ROLLBACK TO SAVEPOINT sp_bad_rate');

    // -------------------------------------------------------------------------
    // 4. Verify BCA_SELL remains usable for genuine BCA conversions
    // -------------------------------------------------------------------------
    const { rows: [bcaRate] } = await c.query(`
      INSERT INTO fx_exchange_rates (
        from_currency, to_currency, effective_date, rate_type, rate_source, rate, approval_status, approved_at, approved_by
      ) VALUES (
        'USD', 'IDR', '2026-11-28', 'BCA_SELL', 'BCA e-Rate', 18300, 'approved', now(), $1
      ) RETURNING id
    `, [admin.id]);
    const { rows: [piBca] } = await c.query(`
      INSERT INTO purchase_invoices (
        invoice_number, supplier_id, invoice_date, due_date, currency, exchange_rate, fx_rate_id,
        subtotal, tax_amount, total_amount, status, created_by
      ) VALUES (
        'PI-TEST-BCA-USD', $1, '2026-11-28', '2026-12-28', 'USD', 18300, $3,
        200, 0, 200, 'unpaid', $2
      ) RETURNING id, journal_entry_id
    `, [supplier.id, admin.id, bcaRate.id]);
    assert.ok(piBca.journal_entry_id);

    // -------------------------------------------------------------------------
    // 5. BM duty adjustment edge cases: partial increase, full increase, decrease, multiple adjs
    // -------------------------------------------------------------------------
    const { rows: [cnt] } = await c.query("INSERT INTO import_containers (container_ref, import_date, status) VALUES ('TEST-FX-DUTY-CNT', '2026-11-15', 'draft') RETURNING id");
    const { rows: [pib] } = await c.query(`
      INSERT INTO finance_expenses (
        expense_category, import_container_id, amount, pib_bm_amount, pib_ppn_amount, pib_pph_amount,
        expense_date, description, approval_status, payment_method
      ) VALUES (
        'pib_import', $1, 141563613, 36446575, 85650988, 19466050,
        '2026-11-15', 'TEST PIB DUTY EDGES', 'approved', 'bank_transfer'
      ) RETURNING id
    `, [cnt.id]);

    // Insert 2 active customs_duty_adjustment JEs summing to 632,425 (400,000 + 232,425)
    for (const [idx, amt] of [[1, 400000], [2, 232425]]) {
      const { rows: [adj] } = await c.query(`
        INSERT INTO journal_entries (
          entry_number, entry_date, source_module, reference_id, reference_number,
          description, total_debit, total_credit, is_posted, is_reversed, is_cancelled
        ) VALUES (
          $2, '2026-11-15', 'customs_duty_adjustment', $1, $3,
          'Test duty adj', $4, $4, true, false, false
        ) RETURNING id
      `, [pib.id, `JE-EDGE-ADJ-${idx}`, `EDGE-ADJ-${idx}`, amt]);
      await c.query(
        "INSERT INTO journal_entry_lines (journal_entry_id, line_number, account_id, debit, credit, description) VALUES ($1,1,$2,$4,0,'Duty'),($1,2,$3,0,$4,'AP')",
        [adj.id, dutyAcc.id, apAcc.id, amt]
      );
    }

    // 5a. Partial increase: 36,446,575 -> 36,700,000 (delta +253,425 < 632,425) -> residual = 379,000
    await c.query('UPDATE finance_expenses SET amount = 141817038, pib_bm_amount = 36700000 WHERE id = $1', [pib.id]);
    const activeAfterPartial = (await c.query(`
      SELECT COALESCE(SUM(total_debit), 0)::numeric AS s, COUNT(*)::int AS cnt
        FROM journal_entries
       WHERE source_module = 'customs_duty_adjustment' AND reference_id = $1
         AND is_posted AND NOT COALESCE(is_reversed, false) AND NOT COALESCE(is_cancelled, false)
    `, [pib.id])).rows[0];
    assert.equal(activeAfterPartial.cnt, 1);
    assert.equal(Number(activeAfterPartial.s), 379000);

    // 5b. Repeated edit without BM change -> no duplicate journals
    await c.query("UPDATE finance_expenses SET description = 'TEST PIB DUTY EDGES v2' WHERE id = $1", [pib.id]);
    const activeAfterNoop = (await c.query(`
      SELECT COALESCE(SUM(total_debit), 0)::numeric AS s, COUNT(*)::int AS cnt
        FROM journal_entries
       WHERE source_module = 'customs_duty_adjustment' AND reference_id = $1
         AND is_posted AND NOT COALESCE(is_reversed, false) AND NOT COALESCE(is_cancelled, false)
    `, [pib.id])).rows[0];
    assert.equal(activeAfterNoop.cnt, 1);
    assert.equal(Number(activeAfterNoop.s), 379000);

    // 5c. Full absorption / decrease: 36,700,000 -> 36,000,000 (BM decrease) -> reverses residual 379,000
    await c.query('UPDATE finance_expenses SET amount = 141117038, pib_bm_amount = 36000000 WHERE id = $1', [pib.id]);
    const activeAfterDecrease = (await c.query(`
      SELECT COUNT(*)::int AS cnt
        FROM journal_entries
       WHERE source_module = 'customs_duty_adjustment' AND reference_id = $1
         AND is_posted AND NOT COALESCE(is_reversed, false) AND NOT COALESCE(is_cancelled, false)
    `, [pib.id])).rows[0];
    assert.equal(activeAfterDecrease.cnt, 0);

    // 6. EXP/26/221 historical state intact
    const { rows: [exp221] } = await c.query(
      "SELECT amount, pib_bm_amount, paid_amount FROM finance_expenses WHERE id = 'c0682356-2f3c-478b-be86-0c07e07c9c5b'"
    );
    assert.equal(Number(exp221.amount), 142196038);
    assert.equal(Number(exp221.pib_bm_amount), 37079000);
    assert.equal(Number(exp221.paid_amount), 142196038);

    await c.query('ROLLBACK');
  } catch (err) {
    await c.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    await c.end();
  }
});
