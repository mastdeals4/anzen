export const RESTORE_ORDER = [
  'accounting_periods', 'app_settings', 'approval_thresholds', 'approval_workflows',
  'audit_logs', 'bank_accounts', 'bank_match_memory', 'bank_reconciliation_items',
  'bank_reconciliations', 'bank_statement_lines', 'bank_statement_uploads',
  'batch_documents', 'batches', 'chart_of_accounts', 'credit_note_items', 'credit_notes',
  'crm_activities', 'crm_activity_logs', 'crm_automation_rules', 'crm_company_domain_mapping',
  'crm_contacts', 'crm_email_activities', 'crm_email_inbox', 'crm_email_templates',
  'crm_emails', 'crm_inquiries', 'crm_inquiry_items', 'crm_inquiry_timeline',
  'crm_leads', 'crm_pipeline_stages', 'crm_quick_actions_log', 'crm_quotation_items',
  'crm_quotations', 'crm_reminders', 'customer_documents', 'customer_payments',
  'customers', 'delivery_challan_items', 'delivery_challans', 'finance_expenses',
  'gmail_connections', 'gmail_processed_messages', 'import_containers',
  'import_cost_headers', 'import_cost_items', 'import_cost_types', 'import_requirements',
  'inventory_transactions', 'invoice_payment_allocations', 'journal_entries',
  'journal_entry_lines', 'material_return_items', 'material_returns', 'notifications',
  'organization_tax_settings', 'payment_vouchers', 'petty_cash_books',
  'petty_cash_documents', 'petty_cash_files', 'petty_cash_transactions',
  'petty_cash_vouchers', 'product_documents', 'product_files', 'products', 'profiles',
  'purchase_invoice_items', 'purchase_invoices', 'purchase_order_items', 'purchase_orders',
  'receipt_vouchers', 'sales_invoice_items', 'sales_invoices', 'sales_order_items',
  'sales_orders', 'stock_rejections', 'stock_reservations', 'suppliers',
  'task_assignments', 'task_comments', 'task_status_history', 'tasks', 'tax_codes',
  'user_profiles', 'vendor_bills', 'vendor_payments', 'voucher_allocations',
] as const;

export const ALLOWED_RESTORE_TABLES = new Set<string>(RESTORE_ORDER);
export const IDENTIFIER_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const MAX_ZIP_BYTES = 50 * 1024 * 1024;
export const MAX_UNCOMPRESSED_BYTES = 200 * 1024 * 1024;

export interface ColumnSchemaInfo {
  column_name: string;
  data_type: string;
  udt_name: string;
  is_nullable: 'YES' | 'NO';
  column_default: string | null;
}

export interface ForeignKeyInfo {
  table_name: string;
  column_name: string;
  foreign_table_name: string;
  foreign_column_name: string;
  is_nullable?: boolean;
}

export interface BackupManifest {
  backup_date?: string;
  version?: string;
  tables_backed_up?: number;
  total_tables?: number;
  row_counts?: Record<string, number>;
  checksums?: Record<string, string>;
  manifest_checksum?: string;
}

export interface ValidationIssue {
  table: string;
  severity: 'error' | 'warning';
  code: string;
  message: string;
}

export interface TablePreviewSummary {
  table: string;
  backupRows: number;
  columns: string[];
}

export interface ValidationResult {
  valid: boolean;
  issues: ValidationIssue[];
  tables: TablePreviewSummary[];
  totalRows: number;
}

export interface RestorePlan {
  insertOrder: string[];
  deleteOrder: string[];
  cycleTables: string[];
  nullableCycleEdges: Array<{ table: string; column: string }>;
  unresolvedNonNullableCycles: Array<{ table: string; column: string; foreignTable: string }>;
}

/**
 * Computes a topological insertOrder (parents before children) and deleteOrder
 * (children before parents) from the live FK graph, identifying cycle edges.
 */
export function buildRestorePlan(
  tables: string[],
  foreignKeys: ForeignKeyInfo[],
  schemaByTable: Record<string, ColumnSchemaInfo[]> = {}
): RestorePlan {
  const tableSet = new Set(tables);

  const isFkNullable = (fk: ForeignKeyInfo) => {
    const colInfo = (schemaByTable[fk.table_name] || []).find((c) => c.column_name === fk.column_name);
    return fk.is_nullable ?? (colInfo ? colInfo.is_nullable === 'YES' : true);
  };

  const topoSort = (edges: ForeignKeyInfo[]) => {
    const inDegree = new Map<string, number>();
    const childrenOf = new Map<string, Set<string>>();
    for (const t of tables) {
      inDegree.set(t, 0);
      childrenOf.set(t, new Set());
    }
    for (const fk of edges) {
      if (!tableSet.has(fk.table_name) || !tableSet.has(fk.foreign_table_name)) continue;
      if (fk.table_name === fk.foreign_table_name) continue;
      const children = childrenOf.get(fk.foreign_table_name)!;
      if (!children.has(fk.table_name)) {
        children.add(fk.table_name);
        inDegree.set(fk.table_name, (inDegree.get(fk.table_name) || 0) + 1);
      }
    }
    const queue = Array.from(inDegree.entries())
      .filter(([, deg]) => deg === 0)
      .map(([t]) => t)
      .sort();
    const order: string[] = [];
    while (queue.length > 0) {
      const curr = queue.shift()!;
      order.push(curr);
      for (const child of Array.from(childrenOf.get(curr) || []).sort()) {
        const nextDeg = (inDegree.get(child) || 0) - 1;
        inDegree.set(child, nextDeg);
        if (nextDeg === 0) queue.push(child);
      }
    }
    return {
      order,
      remaining: tables.filter((t) => !order.includes(t)).sort(),
    };
  };

  // Pass 1: full FK graph identifies tables involved in any cycle
  const pass1 = topoSort(foreignKeys);
  const initialCycleSet = new Set(pass1.remaining);

  // Pass 2: break cycles by deferring nullable FKs on cycle tables (insert NULL first, update after)
  const nullableCycleEdges: Array<{ table: string; column: string }> = [];
  const activeEdgesPass2: ForeignKeyInfo[] = [];

  for (const fk of foreignKeys) {
    if (!tableSet.has(fk.table_name) || !tableSet.has(fk.foreign_table_name)) continue;
    const isSelfRef = fk.table_name === fk.foreign_table_name;
    const isInCycle = initialCycleSet.has(fk.table_name) && initialCycleSet.has(fk.foreign_table_name);

    if ((isSelfRef || isInCycle) && isFkNullable(fk)) {
      if (!nullableCycleEdges.some((e) => e.table === fk.table_name && e.column === fk.column_name)) {
        nullableCycleEdges.push({ table: fk.table_name, column: fk.column_name });
      }
      continue;
    }
    activeEdgesPass2.push(fk);
  }

  const pass2 = topoSort(activeEdgesPass2);
  const unresolvedSet = new Set(pass2.remaining);
  const insertOrder = [...pass2.order, ...pass2.remaining];

  const unresolvedNonNullableCycles: Array<{ table: string; column: string; foreignTable: string }> = [];
  for (const fk of activeEdgesPass2) {
    if (!tableSet.has(fk.table_name) || !tableSet.has(fk.foreign_table_name)) continue;
    const isSelfRef = fk.table_name === fk.foreign_table_name;
    const isStillInCycle = unresolvedSet.has(fk.table_name) && unresolvedSet.has(fk.foreign_table_name);
    if ((isSelfRef || isStillInCycle) && !isFkNullable(fk)) {
      unresolvedNonNullableCycles.push({
        table: fk.table_name,
        column: fk.column_name,
        foreignTable: fk.foreign_table_name,
      });
    }
  }

  return {
    insertOrder,
    deleteOrder: [...insertOrder].reverse(),
    cycleTables: pass1.remaining,
    nullableCycleEdges,
    unresolvedNonNullableCycles,
  };
}

/**
 * RFC 4180-compatible CSV parser supporting quoted newlines and escaped quotes.
 */
export function parseCSV(csv: string): { headers: string[]; rows: Record<string, unknown>[] } {
  if (!csv || !csv.trim()) return { headers: [], rows: [] };

  const records: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < csv.length; i++) {
    const ch = csv[i];
    const next = csv[i + 1];

    if (inQuotes) {
      if (ch === '"' && next === '"') {
        field += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        field += ch;
      }
    } else {
      if (ch === '"') {
        inQuotes = true;
      } else if (ch === ',') {
        row.push(field.trim());
        field = '';
      } else if (ch === '\r' && next === '\n') {
        row.push(field.trim());
        if (row.some((v) => v !== '')) records.push(row);
        row = [];
        field = '';
        i++;
      } else if (ch === '\n' || ch === '\r') {
        row.push(field.trim());
        if (row.some((v) => v !== '')) records.push(row);
        row = [];
        field = '';
      } else {
        field += ch;
      }
    }
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field.trim());
    if (row.some((v) => v !== '')) records.push(row);
  }

  if (records.length === 0) return { headers: [], rows: [] };
  const headers = records[0].map((h) => h.replace(/^"|"$/g, '').trim()).filter(Boolean);
  const out: Record<string, unknown>[] = [];

  for (let i = 1; i < records.length; i++) {
    const vals = records[i];
    const obj: Record<string, unknown> = {};
    headers.forEach((h, idx) => {
      const v = vals[idx] ?? '';
      obj[h] = v === '' ? null : v;
    });
    out.push(obj);
  }

  return { headers, rows: out };
}

/**
 * Validates and normalizes values while preserving numeric and bigint as lossless strings.
 */
export function coerceAndValidateValue(
  value: unknown,
  col: ColumnSchemaInfo
): { ok: true; value: unknown } | { ok: false; error: string } {
  if (value === null || value === undefined || value === '') {
    if (col.is_nullable === 'NO' && col.column_default === null) {
      return { ok: false, error: `Column "${col.column_name}" is required (NOT NULL)` };
    }
    return { ok: true, value: null };
  }

  const dt = col.data_type.toLowerCase();
  const udt = col.udt_name.toLowerCase();

  if (dt === 'uuid' || udt === 'uuid') {
    const s = String(value).trim();
    if (!UUID_RE.test(s)) {
      return { ok: false, error: `Invalid UUID "${s}" for column "${col.column_name}"` };
    }
    return { ok: true, value: s };
  }

  if (dt === 'boolean' || udt === 'bool') {
    if (typeof value === 'boolean') return { ok: true, value };
    const s = String(value).trim().toLowerCase();
    if (s === 'true' || s === 't' || s === '1') return { ok: true, value: true };
    if (s === 'false' || s === 'f' || s === '0') return { ok: true, value: false };
    return { ok: false, error: `Invalid boolean "${s}" for column "${col.column_name}"` };
  }

  if (dt === 'bigint' || udt === 'int8') {
    const s = String(value).trim();
    if (!/^-?\d+$/.test(s)) {
      return { ok: false, error: `Invalid bigint "${value}" for column "${col.column_name}"` };
    }
    return { ok: true, value: s };
  }

  if (['integer', 'smallint'].includes(dt) || ['int2', 'int4'].includes(udt)) {
    const n = Number(value);
    if (!Number.isInteger(n)) {
      return { ok: false, error: `Invalid integer "${value}" for column "${col.column_name}"` };
    }
    return { ok: true, value: n };
  }

  if (['numeric', 'decimal'].includes(dt) || udt === 'numeric') {
    const s = String(value).trim();
    if (!/^-?(?:\d+\.?\d*|\.\d+)$/.test(s)) {
      return { ok: false, error: `Invalid numeric "${value}" for column "${col.column_name}"` };
    }
    return { ok: true, value: s };
  }

  if (['real', 'double precision'].includes(dt) || ['float4', 'float8'].includes(udt)) {
    const n = Number(value);
    if (!Number.isFinite(n)) {
      return { ok: false, error: `Invalid float "${value}" for column "${col.column_name}"` };
    }
    return { ok: true, value: n };
  }

  if (dt === 'jsonb' || dt === 'json' || udt === 'jsonb' || udt === 'json') {
    if (typeof value === 'object') return { ok: true, value: JSON.stringify(value) };
    const s = String(value).trim();
    try {
      JSON.parse(s);
      return { ok: true, value: s };
    } catch {
      return { ok: false, error: `Invalid JSON in column "${col.column_name}"` };
    }
  }

  if (dt === 'array' || udt.startsWith('_')) {
    if (Array.isArray(value)) return { ok: true, value };
    const s = String(value).trim();
    if (s.startsWith('[')) {
      try {
        const parsed = JSON.parse(s);
        if (Array.isArray(parsed)) return { ok: true, value: parsed };
      } catch {
        // fall through
      }
    }
    if (s.startsWith('{') && s.endsWith('}')) {
      return { ok: true, value: s };
    }
    return { ok: true, value: s.split(',').map((x) => x.trim()).filter(Boolean) };
  }

  return { ok: true, value };
}

/**
 * Validates complete backup dataset, rejecting partial backups, missing/unknown columns,
 * invalid types, duplicate PKs, manifest mismatches, and FK violations.
 */
export function validateBackupDataset(params: {
  dataset: Record<string, Record<string, unknown>[]>;
  schemaByTable: Record<string, ColumnSchemaInfo[]>;
  foreignKeys?: ForeignKeyInfo[];
  manifest?: BackupManifest | null;
  requireCompleteBackup?: boolean;
}): ValidationResult {
  const { dataset, schemaByTable, foreignKeys = [], manifest, requireCompleteBackup = false } = params;
  const issues: ValidationIssue[] = [];
  const tables: TablePreviewSummary[] = [];
  let totalRows = 0;

  if (manifest?.version && !['1.0', '2.0'].includes(manifest.version)) {
    issues.push({
      table: '_manifest',
      severity: 'error',
      code: 'UNSUPPORTED_VERSION',
      message: `Unsupported backup manifest version: ${manifest.version}`,
    });
  }

  if (requireCompleteBackup) {
    for (const requiredTbl of RESTORE_ORDER) {
      if (!(requiredTbl in dataset)) {
        issues.push({
          table: requiredTbl,
          severity: 'error',
          code: 'PARTIAL_BACKUP_REJECTED',
          message: `Partial backup rejected: missing required table "${requiredTbl}"`,
        });
      }
    }
  }

  for (const rawTable of Object.keys(dataset)) {
    if (!ALLOWED_RESTORE_TABLES.has(rawTable) || !IDENTIFIER_RE.test(rawTable)) {
      issues.push({
        table: rawTable,
        severity: 'error',
        code: 'DISALLOWED_TABLE',
        message: `Table "${rawTable}" is not in the allowlisted restore schema`,
      });
    }
  }

  const coercedIdsByTable = new Map<string, Set<string>>();

  for (const table of RESTORE_ORDER) {
    const rows = dataset[table];
    if (!rows) continue;

    if (manifest?.row_counts && typeof manifest.row_counts[table] === 'number') {
      if (manifest.row_counts[table] !== rows.length) {
        issues.push({
          table,
          severity: 'error',
          code: 'MANIFEST_ROW_COUNT_MISMATCH',
          message: `Manifest expects ${manifest.row_counts[table]} rows in "${table}", found ${rows.length}`,
        });
      }
    }

    if (rows.length === 0) {
      tables.push({ table, backupRows: 0, columns: [] });
      coercedIdsByTable.set(table, new Set());
      continue;
    }

    const schemaCols = schemaByTable[table] || [];
    const colMap = new Map(schemaCols.map((c) => [c.column_name, c]));
    const expectedKeys = Object.keys(rows[0]);

    for (const k of expectedKeys) {
      if (!IDENTIFIER_RE.test(k) || !colMap.has(k)) {
        issues.push({
          table,
          severity: 'error',
          code: 'UNKNOWN_COLUMN',
          message: `Column "${k}" is not valid on table "${table}"`,
        });
      }
    }

    for (const col of schemaCols) {
      if (col.is_nullable === 'NO' && col.column_default === null && !expectedKeys.includes(col.column_name)) {
        issues.push({
          table,
          severity: 'error',
          code: 'MISSING_REQUIRED_COLUMN',
          message: `Required column "${col.column_name}" is missing from "${table}"`,
        });
      }
    }

    const seenIds = new Set<string>();
    for (let rIdx = 0; rIdx < rows.length; rIdx++) {
      const r = rows[rIdx];
      const rowKeys = Object.keys(r);
      if (rowKeys.length !== expectedKeys.length || expectedKeys.some((ek) => !(ek in r))) {
        issues.push({
          table,
          severity: 'error',
          code: 'INCONSISTENT_ROW_COLUMNS',
          message: `Row ${rIdx + 1} in "${table}" does not match expected columns`,
        });
        break;
      }

      if (r.id !== null && r.id !== undefined && r.id !== '') {
        const idStr = String(r.id).trim();
        if (seenIds.has(idStr)) {
          issues.push({
            table,
            severity: 'error',
            code: 'DUPLICATE_PRIMARY_KEY',
            message: `Duplicate id "${idStr}" in "${table}" at row ${rIdx + 1}`,
          });
          break;
        }
        seenIds.add(idStr);
      }

      for (const k of expectedKeys) {
        const col = colMap.get(k);
        if (!col) continue;
        const checked = coerceAndValidateValue(r[k], col);
        if (!checked.ok) {
          issues.push({
            table,
            severity: 'error',
            code: 'INVALID_VALUE',
            message: `Row ${rIdx + 1}: ${checked.error}`,
          });
          break;
        }
        r[k] = checked.value;
      }
    }

    coercedIdsByTable.set(table, seenIds);
    tables.push({ table, backupRows: rows.length, columns: expectedKeys });
    totalRows += rows.length;
  }

  for (const fk of foreignKeys) {
    const childRows = dataset[fk.table_name];
    const parentRows = dataset[fk.foreign_table_name];
    if (!childRows || !parentRows || fk.foreign_column_name !== 'id') continue;

    const parentIds = coercedIdsByTable.get(fk.foreign_table_name);
    if (!parentIds) continue;

    for (let rIdx = 0; rIdx < childRows.length; rIdx++) {
      const refVal = childRows[rIdx][fk.column_name];
      if (refVal === null || refVal === undefined || refVal === '') continue;
      const refStr = String(refVal).trim();
      if (!parentIds.has(refStr)) {
        issues.push({
          table: fk.table_name,
          severity: 'error',
          code: 'FOREIGN_KEY_VIOLATION',
          message: `Row ${rIdx + 1} in "${fk.table_name}" references missing ${fk.foreign_table_name}.${fk.foreign_column_name} = "${refStr}"`,
        });
        break;
      }
    }
  }

  return {
    valid: !issues.some((i) => i.severity === 'error'),
    issues,
    tables,
    totalRows,
  };
}
