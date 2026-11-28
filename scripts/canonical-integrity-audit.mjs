/**
 * Read-only Project-Wide Source-of-Truth & Accounting Integrity Audit
 * Runs exclusively via READONLY_AUDIT_DB_URL with SET default_transaction_read_only = on.
 * Never mutates historical records, journals, invoices, or inventory.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { Client } from 'pg';

const READONLY_DB_URL = process.env.READONLY_AUDIT_DB_URL || '';
if (!READONLY_DB_URL) {
  console.error('READONLY_AUDIT_DB_URL is required to run the live read-only integrity audit.');
  process.exit(1);
}

async function loadCanonicalIntegrity() {
  const src = readFileSync(resolve(process.cwd(), 'src/utils/canonicalIntegrity.ts'), 'utf8');
  const { outputText } = ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  });
  return import(`data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`);
}

async function main() {
  const integrity = await loadCanonicalIntegrity();
  const client = new Client({ connectionString: READONLY_DB_URL });
  await client.connect();
  await client.query('SET default_transaction_read_only = on');

  try {
    const siRes = await client.query(`
      SELECT id, invoice_number, subtotal::numeric, tax_amount::numeric,
             COALESCE(discount_amount, 0)::numeric AS discount_amount,
             COALESCE(stamp_duty_amount, 0)::numeric AS stamp_duty_amount,
             total_amount::numeric, COALESCE(is_draft, false) AS is_draft, document_status
      FROM sales_invoices
    `);
    const siiRes = await client.query(`
      SELECT sii.id, sii.invoice_id, si.invoice_number, sii.quantity::numeric, sii.unit_price::numeric,
             sii.cogs_total_cost::numeric, sii.cogs_layer_allocations
      FROM sales_invoice_items sii
      JOIN sales_invoices si ON si.id = sii.invoice_id
      WHERE COALESCE(si.is_draft, false) = false AND COALESCE(si.document_status, '') <> 'cancelled'
    `);
    const piRes = await client.query(`SELECT id, invoice_number, total_amount::numeric FROM purchase_invoices`);
    const piiRes = await client.query(`SELECT purchase_invoice_id, line_total::numeric FROM purchase_invoice_items`);
    const pvRes = await client.query(`SELECT id, voucher_number, amount::numeric, COALESCE(is_posted, true) AS is_posted FROM payment_vouchers`);
    const vaRes = await client.query(`SELECT payment_voucher_id, allocated_amount::numeric FROM voucher_allocations`);
    const jeRes = await client.query(`
      SELECT jel.journal_entry_id, je.entry_number, jel.debit::numeric, jel.credit::numeric
      FROM journal_entry_lines jel
      JOIN journal_entries je ON je.id = jel.journal_entry_id
      WHERE je.is_posted = true AND COALESCE(je.is_reversed, false) = false AND COALESCE(je.is_cancelled, false) = false
    `);
    const batchRes = await client.query(`SELECT id, batch_number, current_stock::numeric FROM batches`);
    const movRes = await client.query(`
      SELECT batch_id,
             CASE
               WHEN LOWER(transaction_type) IN ('sale', 'delivery', 'out', 'return_out', 'transfer_out', 'issue', 'deduction')
                 THEN -ABS(quantity::numeric)
               ELSE quantity::numeric
             END AS quantity_delta
      FROM inventory_transactions
    `);
    const fxRes = await client.query(`
      SELECT coa.code AS account_code, jel.debit::numeric, jel.credit::numeric
      FROM journal_entry_lines jel
      JOIN journal_entries je ON je.id = jel.journal_entry_id
      JOIN chart_of_accounts coa ON coa.id = jel.account_id
      WHERE coa.code IN ('4930', '7300')
        AND je.is_posted = true AND COALESCE(je.is_reversed, false) = false AND COALESCE(je.is_cancelled, false) = false
    `);

    const exceptions = [
      ...integrity.reconcileSalesInvoiceSubtotals(siRes.rows, siiRes.rows),
      ...integrity.reconcilePurchaseInvoiceTotals(piRes.rows, piiRes.rows),
      ...integrity.reconcileCogsLayerAllocations(siiRes.rows),
      ...integrity.reconcilePaymentVoucherAllocations(pvRes.rows, vaRes.rows),
      ...integrity.reconcileJournalDebitsCredits(jeRes.rows),
      ...integrity.reconcileInventoryQtyVsMovements(batchRes.rows, movRes.rows),
    ];

    console.log(JSON.stringify({
      checked_at: new Date().toISOString(),
      counts: {
        sales_invoices: siRes.rows.length,
        sales_invoice_items: siiRes.rows.length,
        purchase_invoices: piRes.rows.length,
        payment_vouchers: pvRes.rows.length,
        posted_journal_lines: jeRes.rows.length,
        batches: batchRes.rows.length,
        fx_gl_lines: fxRes.rows.length,
      },
      exception_count: exceptions.length,
      exceptions,
    }, null, 2));
  } finally {
    await client.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
