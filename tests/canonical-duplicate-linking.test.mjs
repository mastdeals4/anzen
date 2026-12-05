import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { build } from 'esbuild';

let modPromise;
async function loadEngine() {
  if (!modPromise) {
    modPromise = (async () => {
      const result = await build({
        entryPoints: ['src/utils/inquiryDuplicateEngine.ts'],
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

let followupPromise;
async function loadFollowups() {
  if (!followupPromise) {
    followupPromise = (async () => {
      const result = await build({
        entryPoints: ['src/utils/crmFollowupEngine.ts'],
        bundle: true,
        write: false,
        format: 'esm',
        platform: 'node',
      });
      return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`);
    })();
  }
  return followupPromise;
}

const SANBE_CANON = {
  id: '008d77b7-794d-4939-a1a7-21dd87f8da8e',
  inquiry_number: 'INQ-26-0142',
  company_name: 'PT. SANBE FARMA',
  product_name: 'Choline Bitartate',
  quantity: '325 KG',
  requested_make: 'Bajaj Helathcare',
  supplier_name: 'Bajaj Helathcare',
  inquiry_date: '2026-12-01',
  created_at: '2026-12-01T10:20:06Z',
  mail_subject: 'Re: Permintaan Penawaran Harga Choline Bitartate',
  quote_status: 'not_sent',
  price_ready: true,
  pipeline_status: 'new',
};

test('1-4. Duplicate detection: same req = high, diff qty = null, old (>30d) = null, diff customer = null', async () => {
  const { findBestDuplicateInquiryMatch } = await loadEngine();

  // 1. Same customer, same product, same quantity, active window -> high confidence match to INQ-26-0142
  const dupMatch = findBestDuplicateInquiryMatch(
    {
      company_name: 'PT Sanbe Farma',
      product_name: 'Choline Bitartate',
      quantity: '325 kg',
      requested_make: 'Bajaj Helathcare, India',
      inquiry_date: '2026-12-03',
      mail_subject: 'Re: Permintaan Penawaran Harga Choline Bitartate',
    },
    [SANBE_CANON]
  );
  assert.ok(dupMatch);
  assert.equal(dupMatch.canonicalInquiryId, SANBE_CANON.id);
  assert.equal(dupMatch.tier, 'high');

  // 2. Same customer, same product, DIFFERENT quantity -> NEVER combined
  const diffQty = findBestDuplicateInquiryMatch(
    {
      company_name: 'PT. SANBE FARMA',
      product_name: 'Choline Bitartate',
      quantity: '500 KG',
      inquiry_date: '2026-12-03',
    },
    [SANBE_CANON]
  );
  assert.equal(diffQty, null);

  // 3. Same customer, same product, genuinely new requirement (> 30 days later) -> null
  const newReq = findBestDuplicateInquiryMatch(
    {
      company_name: 'PT. SANBE FARMA',
      product_name: 'Choline Bitartate',
      quantity: '325 KG',
      inquiry_date: '2027-01-20',
    },
    [SANBE_CANON]
  );
  assert.equal(newReq, null);

  // 4. Different customers, same product -> null
  const diffCustomer = findBestDuplicateInquiryMatch(
    {
      company_name: 'PT. Mahakam Beta Farma',
      product_name: 'Choline Bitartate',
      quantity: '325 KG',
      inquiry_date: '2026-12-03',
    },
    [SANBE_CANON]
  );
  assert.equal(diffCustomer, null);
});

test('5-9. Revised quote, internal-only email vs external customer quote, and root resolution', async () => {
  const { findBestDuplicateInquiryMatch, classifyCustomerQuoteDelivery, getCanonicalInquiryId, isLinkedDuplicateInquiry } = await loadEngine();

  // Revised quotation requested by customer -> never auto-linked as duplicate
  const revised = findBestDuplicateInquiryMatch(
    {
      company_name: 'PT. SANBE FARMA',
      product_name: 'Choline Bitartate',
      quantity: '325 KG',
      inquiry_date: '2026-12-03',
      is_revised_quotation: true,
    },
    [SANBE_CANON]
  );
  assert.equal(revised, null);

  // Chained duplicate resolves to root canonical inquiry
  const chained = {
    ...SANBE_CANON,
    id: 'child-dup-id',
    inquiry_number: 'INQ-26-0149',
    canonical_inquiry_id: SANBE_CANON.id,
  };
  assert.equal(isLinkedDuplicateInquiry(chained), true);
  assert.equal(getCanonicalInquiryId(chained), SANBE_CANON.id);

  // Internal-only email is NOT confirmed customer delivery
  assert.equal(
    classifyCustomerQuoteDelivery([
      {
        inquiry_id: SANBE_CANON.id,
        email_type: 'sent',
        to_email: ['aanvi@anzen.co.in'],
        cc_email: ['rajesh@shubham.co.in', 'kunal@sapharmajaya.co.id'],
        subject: 'Re: Permintaan Penawaran Harga Choline Bitartate',
      },
    ]),
    'internal_only'
  );

  // Actual customer-directed email IS confirmed
  assert.equal(
    classifyCustomerQuoteDelivery([
      {
        inquiry_id: SANBE_CANON.id,
        email_type: 'sent',
        to_email: ['rmp2@sanbe-farma.com'],
        cc_email: ['aanvi@anzen.co.in'],
        subject: 'Quotation - Choline Bitartate',
      },
    ]),
    'confirmed'
  );
});

test('10-12. Linked duplicates are excluded from Follow-ups, Dashboards, Pricing Overview, and guarded in Composer/DB', async () => {
  const { buildProductOpportunities } = await loadFollowups();

  const opportunities = buildProductOpportunities({
    inquiries: [
      {
        id: SANBE_CANON.id,
        inquiry_number: 'INQ-26-0142',
        company_name: 'PT. SANBE FARMA',
        product_name: 'Choline Bitartate',
        quote_status: 'sent',
        quote_sent_at: '2026-12-04T11:22:14Z',
        canonical_inquiry_id: null,
      },
      {
        id: '9628fc67-23c3-4b82-bbc7-a88800c3f238',
        inquiry_number: 'INQ-26-0149',
        company_name: 'PT. SANBE FARMA',
        product_name: 'Choline Bitartate',
        quote_status: 'sent',
        quote_sent_at: '2026-12-04T11:22:14Z',
        canonical_inquiry_id: SANBE_CANON.id,
      },
    ],
    referenceNow: '2026-12-10T10:00:00Z',
  });
  assert.equal(opportunities.length, 1);
  assert.equal(opportunities[0].inquiryNumber, 'INQ-26-0142');

  const dashSrc = readFileSync(new URL('../src/pages/PricingDashboard.tsx', import.meta.url), 'utf8');
  const salesDashSrc = readFileSync(new URL('../src/components/dashboard/SalesDashboard.tsx', import.meta.url), 'utf8');
  const composerSrc = readFileSync(new URL('../src/components/crm/GmailLikeComposer.tsx', import.meta.url), 'utf8');
  const crmSrc = readFileSync(new URL('../src/pages/CRM.tsx', import.meta.url), 'utf8');
  const migSrc = readFileSync(new URL('../supabase/migrations/20261205150000_canonical_inquiry_duplicate_linking.sql', import.meta.url), 'utf8');

  assert.ok(dashSrc.includes('if (raw.canonical_inquiry_id) continue;'));
  assert.ok(salesDashSrc.includes(".is('canonical_inquiry_id', null)"));
  assert.ok(composerSrc.includes('hasExternalCustomerRecipient'));
  assert.ok(composerSrc.includes('is_revised_quotation'));
  assert.ok(crmSrc.includes('findBestDuplicateInquiryMatch'));
  assert.ok(migSrc.includes('validate_crm_inquiry_canonical_link'));
  assert.ok(migSrc.includes('link_duplicate_inquiry'));
  assert.ok(migSrc.includes('unlink_duplicate_inquiry'));
});
