import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  RESTORE_ORDER,
  parseCSV,
  buildRestorePlan,
  validateBackupDataset,
} from '../supabase/functions/restore-database/restoreValidator.ts';

const ROOT = process.cwd();

function makeSchema(columns) {
  return columns.map(([column_name, data_type, is_nullable = 'YES', udt_name = data_type]) => ({
    column_name,
    data_type,
    udt_name,
    is_nullable,
    column_default: null,
  }));
}

test('parseCSV returns headers and rows, including empty-table CSV with headers only', () => {
  const emptyCsv = 'id,name,amount\n';
  const parsedEmpty = parseCSV(emptyCsv);
  assert.deepEqual(parsedEmpty.headers, ['id', 'name', 'amount']);
  assert.deepEqual(parsedEmpty.rows, []);

  const csv = [
    'id,name,amount,big_id,meta,tags',
    '1,"Alice, ""Admin""",12345678901234567890.123456,9007199254740993,"{""role"":""admin""}","{""a"",""b""}"',
  ].join('\n');
  const parsed = parseCSV(csv);
  assert.deepEqual(parsed.headers, ['id', 'name', 'amount', 'big_id', 'meta', 'tags']);
  assert.equal(parsed.rows.length, 1);
  assert.equal(parsed.rows[0].name, 'Alice, "Admin"');
  assert.equal(parsed.rows[0].amount, '12345678901234567890.123456');
  assert.equal(parsed.rows[0].big_id, '9007199254740993');
});

test('buildRestorePlan orders parents before children, deletes children first, and resolves nullable cycles', () => {
  const tables = [
    'sales_invoices',
    'journal_entries',
    'bank_statement_lines',
    'petty_cash_transactions',
    'finance_expenses',
    'crm_inquiries',
    'crm_inquiry_pricing_options',
    'chart_of_accounts',
    'tax_codes',
    'batches',
    'purchase_invoices',
    'import_containers',
    'crm_email_inbox',
    'gmail_connections',
    'app_settings',
  ];

  const schemaByTable = {
    app_settings: makeSchema([['id', 'uuid', 'NO']]),
    chart_of_accounts: makeSchema([['id', 'uuid', 'NO'], ['parent_id', 'uuid', 'YES']]),
    tax_codes: makeSchema([['id', 'uuid', 'NO']]),
    import_containers: makeSchema([['id', 'uuid', 'NO']]),
    purchase_invoices: makeSchema([['id', 'uuid', 'NO'], ['import_container_id', 'uuid', 'YES']]),
    batches: makeSchema([['id', 'uuid', 'NO'], ['purchase_invoice_id', 'uuid', 'YES']]),
    gmail_connections: makeSchema([['id', 'uuid', 'NO']]),
    crm_email_inbox: makeSchema([['id', 'uuid', 'NO'], ['gmail_connection_id', 'uuid', 'YES']]),
    sales_invoices: makeSchema([['id', 'uuid', 'NO'], ['tax_code_id', 'uuid', 'YES']]),
    journal_entries: makeSchema([
      ['id', 'uuid', 'NO'],
      ['account_id', 'uuid', 'NO'],
      ['sales_invoice_id', 'uuid', 'YES'],
      ['replacement_journal_id', 'uuid', 'YES'],
      ['reversed_by_id', 'uuid', 'YES'],
    ]),
    bank_statement_lines: makeSchema([
      ['id', 'uuid', 'NO'],
      ['petty_cash_tx_id', 'uuid', 'YES'],
      ['finance_expense_id', 'uuid', 'YES'],
    ]),
    petty_cash_transactions: makeSchema([['id', 'uuid', 'NO'], ['bank_line_id', 'uuid', 'YES']]),
    finance_expenses: makeSchema([['id', 'uuid', 'NO'], ['bank_line_id', 'uuid', 'YES']]),
    crm_inquiries: makeSchema([['id', 'uuid', 'NO'], ['selected_option_id', 'uuid', 'YES']]),
    crm_inquiry_pricing_options: makeSchema([['id', 'uuid', 'NO'], ['inquiry_id', 'uuid', 'NO']]),
  };

  const foreignKeys = [
    { table_name: 'chart_of_accounts', column_name: 'parent_id', foreign_table_name: 'chart_of_accounts', foreign_column_name: 'id' },
    { table_name: 'purchase_invoices', column_name: 'import_container_id', foreign_table_name: 'import_containers', foreign_column_name: 'id' },
    { table_name: 'batches', column_name: 'purchase_invoice_id', foreign_table_name: 'purchase_invoices', foreign_column_name: 'id' },
    { table_name: 'crm_email_inbox', column_name: 'gmail_connection_id', foreign_table_name: 'gmail_connections', foreign_column_name: 'id' },
    { table_name: 'sales_invoices', column_name: 'tax_code_id', foreign_table_name: 'tax_codes', foreign_column_name: 'id' },
    { table_name: 'journal_entries', column_name: 'account_id', foreign_table_name: 'chart_of_accounts', foreign_column_name: 'id' },
    { table_name: 'journal_entries', column_name: 'sales_invoice_id', foreign_table_name: 'sales_invoices', foreign_column_name: 'id' },
    { table_name: 'journal_entries', column_name: 'replacement_journal_id', foreign_table_name: 'journal_entries', foreign_column_name: 'id' },
    { table_name: 'journal_entries', column_name: 'reversed_by_id', foreign_table_name: 'journal_entries', foreign_column_name: 'id' },
    { table_name: 'bank_statement_lines', column_name: 'petty_cash_tx_id', foreign_table_name: 'petty_cash_transactions', foreign_column_name: 'id' },
    { table_name: 'bank_statement_lines', column_name: 'finance_expense_id', foreign_table_name: 'finance_expenses', foreign_column_name: 'id' },
    { table_name: 'petty_cash_transactions', column_name: 'bank_line_id', foreign_table_name: 'bank_statement_lines', foreign_column_name: 'id' },
    { table_name: 'finance_expenses', column_name: 'bank_line_id', foreign_table_name: 'bank_statement_lines', foreign_column_name: 'id' },
    { table_name: 'crm_inquiries', column_name: 'selected_option_id', foreign_table_name: 'crm_inquiry_pricing_options', foreign_column_name: 'id' },
    { table_name: 'crm_inquiry_pricing_options', column_name: 'inquiry_id', foreign_table_name: 'crm_inquiries', foreign_column_name: 'id' },
  ];

  const plan = buildRestorePlan(tables, foreignKeys, schemaByTable);
  assert.deepEqual(plan.unresolvedNonNullableCycles, []);
  assert.equal(plan.insertOrder.length, tables.length);
  assert.deepEqual(plan.deleteOrder, [...plan.insertOrder].reverse());

  const idx = (t) => plan.insertOrder.indexOf(t);
  assert.ok(idx('import_containers') < idx('purchase_invoices'));
  assert.ok(idx('purchase_invoices') < idx('batches'));
  assert.ok(idx('gmail_connections') < idx('crm_email_inbox'));
  assert.ok(idx('tax_codes') < idx('sales_invoices'));
  assert.ok(idx('chart_of_accounts') < idx('journal_entries'));
  assert.ok(idx('sales_invoices') < idx('journal_entries'));
  assert.ok(plan.nullableCycleEdges.some((e) => e.table === 'crm_inquiries' && e.column === 'selected_option_id'));

  // Non-nullable cycle must be flagged
  const badPlan = buildRestorePlan(
    ['a', 'b'],
    [
      { table_name: 'a', column_name: 'b_id', foreign_table_name: 'b', foreign_column_name: 'id' },
      { table_name: 'b', column_name: 'a_id', foreign_table_name: 'a', foreign_column_name: 'id' },
    ],
    {
      a: makeSchema([['id', 'uuid', 'NO'], ['b_id', 'uuid', 'NO']]),
      b: makeSchema([['id', 'uuid', 'NO'], ['a_id', 'uuid', 'NO']]),
    },
  );
  assert.equal(badPlan.unresolvedNonNullableCycles.length, 2);
});

test('validateBackupDataset accepts empty tables, 1001+ rows, lossless numeric/bigint, JSONB/arrays, and rejects partial/inconsistent/manifest-mismatch backups', () => {
  const schemaByTable = {
    app_settings: makeSchema([
      ['id', 'uuid', 'NO'],
      ['amount', 'numeric', 'NO'],
      ['big_seq', 'bigint', 'NO', 'int8'],
      ['meta', 'jsonb', 'YES'],
      ['tags', 'ARRAY', 'YES', '_text'],
    ]),
    audit_logs: makeSchema([['id', 'uuid', 'NO'], ['note', 'text', 'YES']]),
  };

  const rows1005 = Array.from({ length: 1005 }, (_, i) => {
    const id = `${String(i + 1).padStart(8, '0')}-1111-4111-8111-111111111111`;
    const big = `900719925474${String(1000 + i)}`;
    const amt = `12345678901234567890.${String(i).padStart(6, '0')}`;
    return `${id},${amt},${big},"{""idx"":${i}}","{""t1"",""t2""}"`;
  });
  const parsed1005 = parseCSV(['id,amount,big_seq,meta,tags', ...rows1005].join('\n'));
  const parsedEmpty = parseCSV('id,note\n');

  const ok = validateBackupDataset({
    dataset: { app_settings: parsed1005.rows, audit_logs: parsedEmpty.rows },
    schemaByTable,
    foreignKeys: [],
    manifest: {
      version: '2.0',
      row_counts: { app_settings: 1005, audit_logs: 0 },
    },
    requireCompleteBackup: false,
  });
  assert.equal(ok.valid, true, JSON.stringify(ok.issues));
  assert.equal(ok.totalRows, 1005);

  // Verify lossless numeric/bigint/JSONB/array strings remain intact and invalid numeric/bigint are rejected
  assert.equal(parsed1005.rows[0].amount, '12345678901234567890.000000');
  assert.equal(parsed1005.rows[0].big_seq, '9007199254741000');
  assert.equal(parsed1005.rows[0].meta, '{"idx":0}');
  assert.equal(parsed1005.rows[0].tags, '{"t1","t2"}');

  const invalidType = validateBackupDataset({
    dataset: {
      app_settings: [
        {
          id: '11111111-1111-4111-8111-111111111111',
          amount: 'not-a-number',
          big_seq: '9007199254741000',
          meta: '{}',
          tags: '{"t1"}',
        },
      ],
    },
    schemaByTable,
    foreignKeys: [],
    manifest: { version: '2.0', row_counts: { app_settings: 1 } },
    requireCompleteBackup: false,
  });
  assert.equal(invalidType.valid, false);
  assert.ok(invalidType.issues.some((i) => i.code === 'INVALID_VALUE'));

  // Partial backup rejection when requireCompleteBackup: true
  const partial = validateBackupDataset({
    dataset: { app_settings: parsed1005.rows },
    schemaByTable,
    foreignKeys: [],
    manifest: { version: '2.0', row_counts: { app_settings: 1005 } },
    requireCompleteBackup: true,
  });
  assert.equal(partial.valid, false);
  assert.ok(partial.issues.some((i) => i.code === 'PARTIAL_BACKUP_REJECTED'));
  assert.equal(
    partial.issues.filter((i) => i.code === 'PARTIAL_BACKUP_REJECTED').length,
    RESTORE_ORDER.length - 1,
  );

  // Inconsistent row columns
  const parentId = '11111111-1111-4111-8111-111111111111';
  const badRows = validateBackupDataset({
    dataset: {
      audit_logs: [
        { id: parentId, note: 'ok' },
        { id: parentId, note: 'bad', extra: '1' },
      ],
    },
    schemaByTable,
    foreignKeys: [],
    manifest: { version: '2.0', row_counts: { audit_logs: 2 } },
    requireCompleteBackup: false,
  });
  assert.equal(badRows.valid, false);
  assert.ok(badRows.issues.some((i) => i.code === 'INCONSISTENT_ROW_COLUMNS'));

  // Manifest row count mismatch
  const countMismatch = validateBackupDataset({
    dataset: { app_settings: parsed1005.rows, audit_logs: parsedEmpty.rows },
    schemaByTable,
    foreignKeys: [],
    manifest: { version: '2.0', row_counts: { app_settings: 999, audit_logs: 0 } },
    requireCompleteBackup: false,
  });
  assert.equal(countMismatch.valid, false);
  assert.ok(countMismatch.issues.some((i) => i.code === 'MANIFEST_ROW_COUNT_MISMATCH'));
});

test('security hardening contracts in migration and Edge Functions', () => {
  const migration = fs.readFileSync(
    path.join(ROOT, 'supabase/migrations/20261202000000_final_security_and_rls_hardening.sql'),
    'utf8',
  );
  assert.match(migration, /Admin and accounts manage petty_cash_vouchers/);
  assert.match(migration, /Finance and audit can view petty_cash_vouchers/);
  assert.match(migration, /CREATE TABLE IF NOT EXISTS public\.login_rate_limits/);
  assert.match(migration, /CREATE OR REPLACE FUNCTION public\.check_username_login_rate_limit/);
  assert.match(migration, /'database-backups'/);
  assert.doesNotMatch(migration, /REVOKE ALL ON FUNCTION public\.lookup_login_email/);

  const backupFn = fs.readFileSync(
    path.join(ROOT, 'supabase/functions/backup-database/index.ts'),
    'utf8',
  );
  assert.match(backupFn, /REPEATABLE READ/);
  assert.match(backupFn, /version:\s*["']2\.0["']/);
  assert.match(backupFn, /is_connected:\s*false/);
  assert.match(backupFn, /sync_enabled:\s*false/);
  assert.match(backupFn, /checksums/);

  const restoreFn = fs.readFileSync(
    path.join(ROOT, 'supabase/functions/restore-database/index.ts'),
    'utf8',
  );
  assert.match(restoreFn, /CONFIRM_RESTORE:\$\{user\.id\}:\$\{backupSha256\}/);
  assert.match(restoreFn, /database-backups/);
  assert.match(restoreFn, /IN SHARE ROW EXCLUSIVE MODE/);
  assert.match(restoreFn, /database_restore%/);
  assert.match(restoreFn, /MAX_ZIP_BYTES/);

  const loginFn = fs.readFileSync(
    path.join(ROOT, 'supabase/functions/username-login/index.ts'),
    'utf8',
  );
  assert.match(loginFn, /profile\.is_active !== true/);
  assert.match(loginFn, /check_username_login_rate_limit/);
  assert.match(loginFn, /exactMatches\.length !== 1/);
  assert.doesNotMatch(loginFn, /'Access-Control-Allow-Origin': '\*'/);
});
