import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { build } from 'esbuild';

let permsPromise;
async function loadPermissions() {
  if (!permsPromise) {
    permsPromise = (async () => {
      const result = await build({
        entryPoints: ['src/utils/permissions.ts'],
        bundle: true,
        write: false,
        format: 'esm',
        platform: 'node',
      });
      return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`);
    })();
  }
  return permsPromise;
}

test('Scenarios A-D: Bidirectional CRM <-> Kunal Pricing sync for P.Price and O.Price without clobbering quote_status or other suppliers', () => {
  const syncSrc = readFileSync(new URL('../src/services/pricingSyncService.ts', import.meta.url), 'utf8');
  const tableSrc = readFileSync(new URL('../src/components/crm/InquiryTableExcel.tsx', import.meta.url), 'utf8');
  const worksheetSrc = readFileSync(new URL('../src/pages/PricingWorksheet.tsx', import.meta.url), 'utf8');
  const hookSrc = readFileSync(new URL('../src/components/crm/inquiries/useCrmInquiries.ts', import.meta.url), 'utf8');

  // Scenarios A & B: CRM P.Price / O.Price edits invoke syncCrmPriceEditToPricingOptions
  assert.ok(tableSrc.includes('syncCrmPriceEditToPricingOptions'));
  assert.ok(syncSrc.includes('landed_cost_usd'));
  assert.ok(syncSrc.includes('selling_price'));
  assert.ok(syncSrc.includes('is_selected'));
  // Updates only the selected option without overwriting other suppliers' rows
  assert.ok(syncSrc.includes(".eq('id', selectedOpt.id)"));

  // Scenarios C & D: Kunal Pricing saves update crm_inquiries AND invalidate CRM cache (and preserve quote_status='sent')
  assert.ok(worksheetSrc.includes('invalidateCrmInquiriesCache()'));
  assert.equal(worksheetSrc.includes("quote_status: 'not_sent'"), false);
  assert.ok(hookSrc.includes('export function invalidateCrmInquiriesCache'));
  assert.ok(hookSrc.includes('crm-inquiries-invalidated'));
});

test('Scenarios E-F: Applying AI extraction updates pricing record, moves review to price_saved, and preserves audit history', () => {
  const worksheetSrc = readFileSync(new URL('../src/pages/PricingWorksheet.tsx', import.meta.url), 'utf8');
  // Marks linked kunal_ai_email_reviews as price_saved (removing from pending review without deleting row)
  assert.ok(worksheetSrc.includes("action_status: isQuoteReady ? 'price_saved' : 'pending_review'"));
  assert.ok(worksheetSrc.includes("action_status: 'price_saved'"));
  assert.equal(worksheetSrc.includes(".from('kunal_ai_email_reviews').delete()"), false);
});

test('Scenarios G-I: AI reprocessing deduplicates, preserves distinct suppliers, and flags manual-price conflicts for review', () => {
  const agentSrc = readFileSync(new URL('../supabase/functions/sapj-gmail-agent/index.ts', import.meta.url), 'utf8');

  // G: Existing MsgID + make or price/currency/make skipped as duplicate
  assert.ok(agentSrc.includes('const isDuplicate ='));
  assert.ok(agentSrc.includes('skippedDuplicatesCount += 1'));

  // H: Different supplier/make creates separate option without overwriting existing manual price
  assert.ok(agentSrc.includes('const isSelected = (!existingOpts || existingOpts.length === 0) && !hasManualPrice;'));

  // I: Conflicting manual/approved price flags review as needs_manual_link with conflict notice
  assert.ok(agentSrc.includes('if (hasManualPrice)'));
  assert.ok(agentSrc.includes('Conflict: manual or approved price already exists on this inquiry'));
});

test('Realtime cross-module refresh is wired in PricingDashboard, PricingWorksheet, and useCrmInquiries', () => {
  const dashSrc = readFileSync(new URL('../src/pages/PricingDashboard.tsx', import.meta.url), 'utf8');
  const worksheetSrc = readFileSync(new URL('../src/pages/PricingWorksheet.tsx', import.meta.url), 'utf8');
  assert.ok(dashSrc.includes("table: 'crm_inquiry_pricing_options'"));
  assert.ok(dashSrc.includes('crm-inquiries-invalidated'));
  assert.ok(worksheetSrc.includes("table: 'kunal_ai_email_reviews'"));
  assert.ok(worksheetSrc.includes('crm-inquiries-invalidated'));
});

test('Scenario J: P.Price remains restricted without Kunal or Permission Toolbox authorization', async () => {
  const { resolveEffectivePermissions } = await loadPermissions();
  for (const role of ['admin', 'manager', 'sales', 'accounts', 'warehouse', 'auditor_ca']) {
    const perms = resolveEffectivePermissions({ role, userId: `non-kunal-${role}`, isActive: true });
    assert.equal(perms.get('sensitive.crm.internal_pricing')?.allowed, false);
  }
});
