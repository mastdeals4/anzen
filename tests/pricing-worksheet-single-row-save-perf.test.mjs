import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

test('useCrmInquiries supports optional invalidation source without breaking existing callers', () => {
  const src = fs.readFileSync(path.resolve('src/components/crm/inquiries/useCrmInquiries.ts'), 'utf8');
  assert.match(src, /export function invalidateCrmInquiriesCache\(source\?: string\)/);
  assert.equal(src.includes("new CustomEvent('crm-inquiries-invalidated', { detail: { source } })"), true);
  assert.equal(src.includes('queryCache.clear();'), true);
});

test('PricingWorksheet single-row Save never calls loadData(), suppresses self Realtime/invalidation, and coalesces external updates', () => {
  const src = fs.readFileSync(path.resolve('src/pages/PricingWorksheet.tsx'), 'utf8');

  // 1. handleSaveRow never calls loadData()
  const saveStart = src.indexOf('const handleSaveRow = async');
  const saveEnd = src.indexOf('showToast({ type: \'error\', title: \'Save Failed\'', saveStart);
  assert.ok(saveStart > 0 && saveEnd > saveStart, 'handleSaveRow bounds found');
  const saveBody = src.slice(saveStart, saveEnd);
  assert.equal(saveBody.includes('loadData('), false, 'handleSaveRow must NEVER call loadData()');
  assert.equal(saveBody.includes("invalidateCrmInquiriesCache('pricing-worksheet')"), true);
  assert.equal(saveBody.includes('markInquiryLocallyMutated(targetInquiryId, row.aiReviewId)'), true);
  assert.equal(saveBody.includes('Promise.all(secondaryWrites)'), true);
  assert.equal(saveBody.includes('updateRow(row.id,'), true);

  // 2. Own invalidation is ignored, external invalidations schedule background refresh
  assert.equal(src.includes("if (detail?.source === 'pricing-worksheet') return;"), true);

  // 3. All 3 Realtime subscriptions check isLocallyMutatedEvent and coalesce via scheduleBackgroundRefresh
  assert.equal(src.includes("if (isLocallyMutatedEvent('crm_inquiries', payload)) return;"), true);
  assert.equal(src.includes("if (isLocallyMutatedEvent('crm_inquiry_pricing_options', payload)) return;"), true);
  assert.equal(src.includes("if (isLocallyMutatedEvent('kunal_ai_email_reviews', payload)) return;"), true);
  assert.equal(src.includes('scheduleBackgroundRefresh()'), true);

  // 4. Initial loading vs background refresh separation + stale sequence guard
  assert.equal(src.includes('hasLoadedInitialRef'), true);
  assert.equal(src.includes('loadSeqRef'), true);
  assert.equal(src.includes('isRefreshing'), true);
  assert.equal(src.includes('void loadData({ background: true })'), true);
});
