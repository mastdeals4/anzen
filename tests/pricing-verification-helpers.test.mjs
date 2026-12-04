import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { build } from 'esbuild';

async function loadHelpers() {
  const abs = path.resolve('src/utils/pricingVerificationHelpers.ts');
  const result = await build({
    entryPoints: [abs],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
  });
  return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`);
}

const helpers = await loadHelpers();

test('Ibuprofen example: Ibuprofen Sodium Dihydrate Injeksi Grade vs IBUPROFEN is flagged Possible Match — Needs Review', () => {
  const res = helpers.evaluateProductMatchVerification({
    crmProductName: 'Ibuprofen Sodium Dihydrate Injeksi Grade',
    crmSpecification: '',
    offerProductName: 'IBUPROFEN',
    offerProductCode: 'BBBA5000I001',
    offerSpecification: '',
    isLinkedInquiry: true,
  });

  assert.equal(res.tier, 'possible_needs_review');
  assert.equal(res.label, 'Possible Match — Needs Review');
  assert.match(res.reason, /sodium/i);
  assert.match(res.reason, /dihydrate/i);
  assert.match(res.reason, /injeksi/i);
});

test('Exact product + spec match is Confirmed Match, while unrelated product is Unmatched Offer', () => {
  const confirmed = helpers.evaluateProductMatchVerification({
    crmProductName: 'Paracetamol',
    crmSpecification: 'BP',
    offerProductName: 'Paracetamol',
    offerSpecification: 'BP',
    isLinkedInquiry: true,
  });
  assert.equal(confirmed.tier, 'confirmed');
  assert.equal(confirmed.label, 'Confirmed Match');

  const unmatched = helpers.evaluateProductMatchVerification({
    crmProductName: 'Ibuprofen Sodium Dihydrate Injeksi Grade',
    offerProductName: 'Aspirin',
    isLinkedInquiry: true,
  });
  assert.equal(unmatched.tier, 'unmatched');
  assert.equal(unmatched.label, 'Unmatched Offer');
});

test('Supplier quotation freshness flags quotes predating CRM inquiry received date without altering prices', () => {
  const stale = helpers.evaluateQuotationFreshness({
    inquiryDate: '2026-12-04',
    supplierEmailDate: '2026-11-10T09:00:00Z',
  });
  assert.equal(stale.isStale, true);
  assert.equal(stale.daysBeforeInquiry, 24);
  assert.equal(stale.inquiryDateFormatted, '04 Dec 2026');
  assert.equal(stale.supplierDateFormatted, '10 Nov 2026');
  assert.match(stale.warningText, /needs reconfirmation/i);

  const fresh = helpers.evaluateQuotationFreshness({
    inquiryDate: '2026-12-04',
    supplierEmailDate: '2026-12-04T10:00:00+07:00',
  });
  assert.equal(fresh.isStale, false);
  assert.equal(fresh.daysBeforeInquiry, 0);
});
