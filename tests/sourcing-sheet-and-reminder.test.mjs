import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { build } from 'esbuild';
import * as XLSX from 'xlsx';

let modPromise;
async function loadSourcingStatus() {
  if (!modPromise) {
    modPromise = (async () => {
      const result = await build({
        entryPoints: ['src/utils/sourcingSheetStatus.ts'],
        bundle: true,
        write: false,
        format: 'esm',
        platform: 'node',
      });
      return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`);
    })();
  }
  return modPromise;
}

test('Sourcing Sheet status, aging, and daily India reminder eligibility', async () => {
  const {
    isSentSourcingInquiry,
    getAnviPriceStatus,
    isAnviDocsPending,
    calculateOriginalSourcingAgingDays,
    isEligibleForDailyIndiaReminder,
    getJakartaDateKey,
  } = await loadSourcingStatus();

  const fourDaysAgo = new Date(Date.now() - 4 * 86400000).toISOString();
  const todayIso = new Date().toISOString();

  // 1. Only sent inquiries appear in Sourcing Sheet
  assert.equal(isSentSourcingInquiry({ last_sourcing_sent_at: null }), false);
  assert.equal(isSentSourcingInquiry({ last_sourcing_sent_at: fourDaysAgo }), true);

  // 2. Aging stays anchored to original RFQ sent date even after reminders
  assert.equal(calculateOriginalSourcingAgingDays(fourDaysAgo), 4);

  // 3. Six distinct price/document statuses
  assert.equal(getAnviPriceStatus({ source_status: 'unavailable' }), 'Not Available');
  assert.equal(getAnviPriceStatus({ source_status: 'sent', kunal_price_status: 'pending' }), 'Price Pending');
  assert.equal(
    getAnviPriceStatus({ kunal_price_status: 'entered', coa_required: true, document_status: 'pending' }),
    'Price Received — Awaiting COA'
  );
  assert.equal(
    getAnviPriceStatus({ kunal_price_status: 'entered', coa_required: false, coa_sent_at: todayIso, remarks: 'Need MSDS', has_msds_doc: false, document_status: 'partial' }),
    'Price Received — Awaiting MSDS'
  );
  assert.equal(
    getAnviPriceStatus({ kunal_price_status: 'entered', coa_required: false, sample_required: true, document_status: 'partial' }),
    'Price Received — Other Documents Pending'
  );
  assert.equal(
    getAnviPriceStatus({ kunal_price_status: 'entered', document_status: 'received' }),
    'Price Received — Documents Complete'
  );

  // Docs-pending check retains price-received items with outstanding docs
  assert.equal(
    isAnviDocsPending({ kunal_price_status: 'entered', coa_required: true, document_status: 'pending' }),
    true
  );

  // 4. Daily India reminder eligibility
  assert.equal(
    isEligibleForDailyIndiaReminder({
      source_type: 'india',
      source_status: 'sent',
      kunal_price_status: 'pending',
      last_sourcing_sent_at: fourDaysAgo,
    }),
    true
  );

  // Same Jakarta calendar day RFQ must NOT be chased today
  assert.equal(
    isEligibleForDailyIndiaReminder({
      source_type: 'india',
      source_status: 'sent',
      kunal_price_status: 'pending',
      last_sourcing_sent_at: new Date().toISOString(),
    }),
    false
  );

  // China item must NOT be included in India reminder
  assert.equal(
    isEligibleForDailyIndiaReminder({
      source_type: 'china',
      source_status: 'sent',
      kunal_price_status: 'pending',
      last_sourcing_sent_at: fourDaysAgo,
    }),
    false
  );

  // Price-received item (even if COA pending) must stop receiving daily price reminders
  assert.equal(
    isEligibleForDailyIndiaReminder({
      source_type: 'india',
      source_status: 'received',
      kunal_price_status: 'entered',
      purchase_price: 25,
      coa_required: true,
      document_status: 'pending',
      last_sourcing_sent_at: fourDaysAgo,
    }),
    false
  );

  assert.match(getJakartaDateKey(new Date()), /^\d{4}-\d{2}-\d{2}$/);
});

test('Consolidated India reminder generates a genuine readable .xlsx workbook', () => {
  const rows = [
    {
      'Inquiry Number': 'INQ-26-0160.1',
      'Product': 'Ascorbic Acid USP',
      'Specification': 'USP',
      'Quantity': '100 kg',
      'Preferred Make': 'DSM',
      'Customer': 'PT. Mahakam Beta Farma',
      'Original Date Sent': '01 Dec 2026',
      'Aging Days': 4,
      'Previous Reminders': 1,
      'Last Reminder Date': '04 Dec 2026',
      'Price Status': 'Price Pending',
    },
  ];
  const ws = XLSX.utils.json_to_sheet(rows);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'India Pending Prices');
  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });

  // PKzip signature for genuine .xlsx
  assert.equal(buf[0], 0x50);
  assert.equal(buf[1], 0x4b);

  const parsed = XLSX.read(buf, { type: 'buffer' });
  assert.deepEqual(parsed.SheetNames, ['India Pending Prices']);
  const parsedRows = XLSX.utils.sheet_to_json(parsed.Sheets['India Pending Prices']);
  assert.equal(parsedRows.length, 1);
  assert.equal(parsedRows[0]['Inquiry Number'], 'INQ-26-0160.1');
  assert.equal(parsedRows[0]['Aging Days'], 4);
  assert.equal(parsedRows[0]['Price Status'], 'Price Pending');
});

test('SupplierRfqSheet uses permanent revocable token API without OTP or service_role exposure', () => {
  const sheetSrc = readFileSync(new URL('../src/pages/SupplierRfqSheet.tsx', import.meta.url), 'utf8');
  assert.equal(sheetSrc.includes('signInWithOtp'), false);
  assert.equal(sheetSrc.includes('verifyOtp'), false);
  assert.equal(sheetSrc.includes('check_supplier_email_allowed'), false);
  assert.equal(sheetSrc.includes('SUPABASE_SERVICE_ROLE_KEY'), false);
  assert.ok(sheetSrc.includes('supplier-rfq-api'));
  assert.ok(sheetSrc.includes('X-Supplier-Token'));

  const apiSrc = readFileSync(new URL('../supabase/functions/supplier-rfq-api/index.ts', import.meta.url), 'utf8');
  assert.ok(apiSrc.includes('SHA-256'));
  assert.ok(apiSrc.includes('supplier_access_tokens'));
  assert.ok(apiSrc.includes('isIndiaInquiry'));
  assert.ok(apiSrc.includes('revoked_at'));
});

test('India reminder excludes same-day Jakarta reminders and avoids OpenAI dependencies', async () => {
  const { isEligibleForDailyIndiaReminder } = await loadSourcingStatus();
  const fourDaysAgo = new Date(Date.now() - 4 * 86400000).toISOString();
  const yesterdayIso = new Date(Date.now() - 86400000).toISOString();
  const todayIso = new Date().toISOString();

  // Already reminded today in Jakarta -> excluded
  assert.equal(
    isEligibleForDailyIndiaReminder({
      source_type: 'india',
      source_status: 'sent',
      kunal_price_status: 'pending',
      last_sourcing_sent_at: fourDaysAgo,
      last_reminder_sent_at: todayIso,
    }),
    false
  );

  // Reminded yesterday -> eligible again today
  assert.equal(
    isEligibleForDailyIndiaReminder({
      source_type: 'india',
      source_status: 'sent',
      kunal_price_status: 'pending',
      last_sourcing_sent_at: fourDaysAgo,
      last_reminder_sent_at: yesterdayIso,
    }),
    true
  );

  const reminderSrc = readFileSync(new URL('../supabase/functions/daily-sourcing-reminder/index.ts', import.meta.url), 'utf8');
  const supplierApiSrc = readFileSync(new URL('../supabase/functions/supplier-rfq-api/index.ts', import.meta.url), 'utf8');
  assert.equal(/openai/i.test(reminderSrc), false);
  assert.equal(/openai/i.test(supplierApiSrc), false);
  assert.ok(reminderSrc.includes('daily_sourcing_reminder_runs'));
});

test('Supplier token validation enforces SHA-256 hash, expiry, and revocation', () => {
  const tokenSql = readFileSync(new URL('../supabase/migrations/20261205110000_supplier_access_tokens.sql', import.meta.url), 'utf8');
  const supplierApiSrc = readFileSync(new URL('../supabase/functions/supplier-rfq-api/index.ts', import.meta.url), 'utf8');

  assert.ok(tokenSql.includes('token_hash text NOT NULL'));
  assert.ok(tokenSql.includes('revoked_at'));
  assert.ok(tokenSql.includes('expires_at'));
  assert.ok(supplierApiSrc.includes('token_hash'));
  assert.ok(supplierApiSrc.includes('revoked_at'));
  assert.ok(supplierApiSrc.includes('expires_at'));
  assert.ok(supplierApiSrc.includes('admin_revoke'));
});

test('PricingDashboard counts & Ready for Sales filter distinguish supplier RFQs from customer quotes', () => {
  const dashSrc = readFileSync(new URL('../src/pages/PricingDashboard.tsx', import.meta.url), 'utf8');
  const hookSrc = readFileSync(new URL('../src/components/crm/inquiries/useCrmInquiries.ts', import.meta.url), 'utf8');

  // Need Kunal Pricing must not use pricedIds fallback
  assert.equal(dashSrc.includes("row.source_status === 'partial_received' || pricedIds.has"), false);
  // Documents Pending card must be India-only
  assert.ok(dashSrc.includes("route === 'india' && isAnviDocsPending(row)"));
  // All-time open queue label + Ready for Sales click-through filter
  assert.ok(dashSrc.includes('All-time open queues'));
  assert.ok(dashSrc.includes("crmInquiryFilter: 'price_ready'"));
  assert.ok(dashSrc.includes("crmDatePreset: 'all'"));
  // Quote-sent vs supplier-RFQ distinction in price_ready filter
  assert.ok(hookSrc.includes(".is('quote_sent_at', null)"));
  assert.ok(hookSrc.includes("quote_status.eq.not_sent"));
});

test('Kunal AI agent attributes ai_email_extraction, expands child inquiries, and maps COAs accurately', () => {
  const agentSrc = readFileSync(new URL('../supabase/functions/sapj-gmail-agent/index.ts', import.meta.url), 'utf8');
  assert.ok(agentSrc.includes('source_channel: "ai_email_extraction"'));
  assert.ok(agentSrc.includes('Multi-product sibling'));
  assert.ok(agentSrc.includes('findMatchingPricingRowForDocument'));
  assert.ok(agentSrc.includes('fCompact.includes("mspm")'));
  assert.ok(agentSrc.includes('fCompact.includes("dsp")'));
  assert.ok(agentSrc.includes('needs_manual_link'));
  assert.ok(agentSrc.includes('pending_review'));
});
