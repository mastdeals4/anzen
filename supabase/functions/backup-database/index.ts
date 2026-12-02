import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2.57.4";
import JSZip from "npm:jszip@3.10.1";
import postgres from "npm:postgres@3";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Client-Info, Apikey",
};

export const TABLES = [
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

export function serializeCell(val: unknown): string {
  if (val === null || val === undefined) return '';
  if (val instanceof Date) return val.toISOString();
  if (typeof val === 'object') return JSON.stringify(val);
  return String(val);
}

export function convertToCSV(data: Record<string, unknown>[], fallbackColumns: string[] = []): string {
  const headers = data.length > 0 ? Object.keys(data[0]) : fallbackColumns;
  if (headers.length === 0) return '';

  const csvRows = [headers.map((h) => `"${h}"`).join(',')];
  for (const row of data) {
    const values = headers.map((header) => {
      const serialized = serializeCell(row[header]);
      if (serialized === '') return '';
      return `"${serialized.replace(/"/g, '""')}"`;
    });
    csvRows.push(values.join(','));
  }
  return csvRows.join('\n');
}

async function sha256Hex(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function fetchAllPaginatedViaRest(
  supabaseAdmin: any,
  tableName: string,
  selectCols: string
): Promise<Record<string, unknown>[]> {
  const pageSize = 1000;
  let offset = 0;
  const allRows: Record<string, unknown>[] = [];

  while (true) {
    const { data, error } = await supabaseAdmin
      .from(tableName)
      .select(selectCols)
      .range(offset, offset + pageSize - 1);

    if (error) throw new Error(`Export failed for ${tableName}: ${error.message}`);
    const rows = (data || []) as Record<string, unknown>[];
    allRows.push(...rows);
    if (rows.length < pageSize) break;
    offset += pageSize;
  }
  return allRows;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 200, headers: corsHeaders });
  }

  try {
    const authHeader = req.headers.get('Authorization');
    if (!authHeader) {
      return new Response(JSON.stringify({ error: 'Missing authorization header' }), {
        status: 401,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_ANON_KEY') ?? '',
      { global: { headers: { Authorization: authHeader } } }
    );

    const supabaseAdmin = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
      { auth: { autoRefreshToken: false, persistSession: false } }
    );

    const { data: { user }, error: authError } = await supabase.auth.getUser();
    if (authError || !user) {
      return new Response(JSON.stringify({ error: 'Unauthorized' }), {
        status: 401,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    const { data: profile, error: profileError } = await supabaseAdmin
      .from('user_profiles')
      .select('role, is_active')
      .eq('id', user.id)
      .maybeSingle();

    if (profileError || !profile || profile.role !== 'admin' || profile.is_active !== true) {
      return new Response(JSON.stringify({ error: "Active administrator access required" }), {
        status: 403,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const zip = new JSZip();
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const rowCounts: Record<string, number> = {};
    const checksums: Record<string, string> = {};
    const dbUrl = Deno.env.get('SUPABASE_DB_URL') ?? '';

    if (dbUrl) {
      // Preserve exact numeric/bigint/date/timestamp strings via custom OID parsers
      const sql = postgres(dbUrl, {
        max: 1,
        types: {
          numeric: { to: 1700, from: [1700], serialize: (x: string) => x, parse: (x: string) => x },
          int8: { to: 20, from: [20], serialize: (x: string) => x, parse: (x: string) => x },
          date: { to: 1082, from: [1082], serialize: (x: string) => x, parse: (x: string) => x },
          timestamp: { to: 1114, from: [1114], serialize: (x: string) => x, parse: (x: string) => x },
          timestamptz: { to: 1184, from: [1184], serialize: (x: string) => x, parse: (x: string) => x },
        },
      });
      try {
        await sql.begin("READ ONLY ISOLATION LEVEL REPEATABLE READ", async (tx) => {
          const tableList = [...TABLES];
          const colRows = await tx<Array<{ table_name: string; column_name: string }>>`
            SELECT table_name, column_name
            FROM information_schema.columns
            WHERE table_schema = 'public' AND table_name = ANY(${tableList})
            ORDER BY table_name, ordinal_position
          `;
          const colsByTable: Record<string, string[]> = {};
          for (const r of colRows) {
            if (!colsByTable[r.table_name]) colsByTable[r.table_name] = [];
            colsByTable[r.table_name].push(r.column_name);
          }

          for (const tableName of TABLES) {
            const rows = tableName === 'gmail_connections'
              ? await tx.unsafe(
                  `SELECT id, user_id, email_address, false AS is_connected, false AS sync_enabled, last_sync, access_token_expires_at, created_at, updated_at FROM "public"."gmail_connections"`
                )
              : await tx.unsafe(`SELECT * FROM "public"."${tableName}"`);

            const csv = convertToCSV(rows, colsByTable[tableName] || []);
            zip.file(`${tableName}.csv`, csv);
            rowCounts[tableName] = rows.length;
            checksums[tableName] = await sha256Hex(csv);
          }
        });
      } finally {
        await sql.end();
      }
    } else {
      for (const tableName of TABLES) {
        const selectCols =
          tableName === 'gmail_connections'
            ? 'id, user_id, email_address, last_sync, access_token_expires_at, created_at, updated_at'
            : '*';
        let rows = await fetchAllPaginatedViaRest(supabaseAdmin, tableName, selectCols);
        if (tableName === 'gmail_connections') {
          rows = rows.map((r) => ({ ...r, is_connected: false, sync_enabled: false }));
        }
        const csv = convertToCSV(rows);
        zip.file(`${tableName}.csv`, csv);
        rowCounts[tableName] = rows.length;
        checksums[tableName] = await sha256Hex(csv);
      }
    }

    const manifestBase = {
      version: "2.0",
      backup_date: new Date().toISOString(),
      user_id: user.id,
      tables_backed_up: TABLES.length,
      total_tables: TABLES.length,
      row_counts: rowCounts,
      checksums,
    };
    const manifestChecksum = await sha256Hex(JSON.stringify(manifestBase));
    zip.file('backup_manifest.json', JSON.stringify({ ...manifestBase, manifest_checksum: manifestChecksum }, null, 2));

    const zipBlob = await zip.generateAsync({ type: 'uint8array' });
    return new Response(zipBlob, {
      headers: {
        ...corsHeaders,
        'Content-Type': 'application/zip',
        'Content-Disposition': `attachment; filename="pharma_backup_${timestamp}.zip"`,
      },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Backup failed';
    console.error('Backup error:', message);
    return new Response(
      JSON.stringify({ error: message }),
      {
        status: 500,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      }
    );
  }
});
