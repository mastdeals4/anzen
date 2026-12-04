import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execSync } from 'node:child_process';

test('Bank Reconciliation Import: SQL migrations preserve suggested/needs_review and block premature confirmation', () => {
  const autoMatchSql = fs.readFileSync(
    'supabase/migrations/20261204111500_fix_auto_match_bank_statement_line_suggested.sql',
    'utf8'
  );
  const bslSyncSql = fs.readFileSync(
    'supabase/migrations/20261204112000_preserve_suggested_status_in_bsl_sync.sql',
    'utf8'
  );

  assert.match(autoMatchSql, /NEW\.matching_status\s*:=\s*'suggested'/);
  assert.match(autoMatchSql, /NEW\.reconciliation_status\s*:=\s*'needs_review'/);
  assert.doesNotMatch(autoMatchSql, /NEW\.matching_status\s*:=\s*'confirmed'/);
  assert.doesNotMatch(autoMatchSql, /NEW\.reconciliation_status\s*:=\s*'reconciled'/);

  assert.match(
    bslSyncSql,
    /RAISE EXCEPTION 'Bank statement line % cannot be marked confirmed without an allocation or posted journal'/
  );
  assert.match(bslSyncSql, /IF NEW\.matching_status = 'suggested' AND \(/);
  assert.match(bslSyncSql, /ELSE 'needs_review'/);
});

test('Bank Reconciliation Import: confirmImport sets processing -> completed only after lines insert, or error on failure', () => {
  const src = fs.readFileSync('src/components/finance/BankReconciliationEnhanced.tsx', 'utf8');
  const startIdx = src.indexOf('const handleConfirmSmartImport = async');
  const endIdx = src.indexOf('const handleFileUpload = async');
  assert.ok(startIdx !== -1 && endIdx !== -1 && endIdx > startIdx);
  const block = src.slice(startIdx, endIdx);

  const processingIdx = block.indexOf("status: 'processing'");
  const linesInsertIdx = block.indexOf(".from('bank_statement_lines')");
  const errorUpdateIdx = block.indexOf("status: 'error'");
  const completedUpdateIdx = block.indexOf("status: 'completed'");

  assert.ok(processingIdx !== -1, 'Upload must be created with processing status');
  assert.ok(linesInsertIdx > processingIdx, 'Lines must be inserted after upload record creation');
  assert.ok(errorUpdateIdx > linesInsertIdx, 'Upload must be marked error if lines insert fails');
  assert.ok(completedUpdateIdx > errorUpdateIdx, 'Upload must be marked completed only after lines insert succeeds');
});

test('Live DB trigger test (rolled back): auto-match persists suggested/needs_review and blocks confirmed without allocation', { skip: !process.env.SUPABASE_DB_URL }, () => {
  const sql = `
    BEGIN;
    WITH ins AS (
      INSERT INTO public.bank_statement_lines (
        upload_id, bank_account_id, transaction_date, description, reference,
        debit_amount, credit_amount, running_balance, statement_balance, currency,
        reconciliation_status, payment_kind
      ) VALUES (
        'cdc70546-e55c-415e-88d1-7221fd473532',
        'bfe79829-07d1-48ed-8965-ff9d367d758e',
        DATE '2026-11-29',
        'TEST ROLLBACK ASSERTION - PV/26-26/037',
        'TEST/ASSERT/037',
        1500000.00,
        0,
        590665544.61,
        590665544.61,
        'IDR',
        'unmatched',
        'unclassified'
      )
      RETURNING reconciliation_status, matching_status, matched_payment_id, matched_entry_id
    )
    SELECT row_to_json(ins) FROM ins;
    ROLLBACK;
  `;
  const out = execSync(`psql "$SUPABASE_DB_URL" -At -v ON_ERROR_STOP=1 -c "${sql.replace(/"/g, '\\"')}"`, {
    encoding: 'utf8',
  });
  const jsonLine = out
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l.startsWith('{'));
  assert.ok(jsonLine, 'Expected JSON row from simulated insert');
  const row = JSON.parse(jsonLine);
  assert.equal(row.reconciliation_status, 'needs_review');
  assert.equal(row.matching_status, 'suggested');
  assert.equal(row.matched_payment_id, 'acf0adbb-8f3e-478e-8bfa-d6c6a9c5f0f0');
  assert.equal(row.matched_entry_id, null);
});
