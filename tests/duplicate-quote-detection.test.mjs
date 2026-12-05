import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';

let modPromise;
async function loadModule() {
  if (!modPromise) {
    modPromise = (async () => {
      const result = await build({
        entryPoints: ['src/utils/duplicateQuoteDetection.ts'],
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

test('INQ-26-0142 & INQ-26-0149: internal-only quote delivery moves INQ-26-0149 to Needs Review instead of falsely marking quoted', async () => {
  const { applyDuplicateQuotedDetection, classifyCustomerQuoteDelivery } = await loadModule();

  const activitiesByInq = {
    '008d77b7-794d-4939-a1a7-21dd87f8da8e': [
      {
        inquiry_id: '008d77b7-794d-4939-a1a7-21dd87f8da8e',
        email_type: 'sent',
        from_email: 'sales@avira.co.id',
        to_email: ['aanvi@anzen.co.in'],
        cc_email: ['rajesh@shubham.co.in', 'kunal@sapharmajaya.co.id'],
        bcc_email: [],
        subject: 'Re: Permintaan Penawaran Harga Choline Bitartate',
      },
      {
        inquiry_id: '008d77b7-794d-4939-a1a7-21dd87f8da8e',
        email_type: 'sent',
        from_email: 'kunal@avira.co.id',
        to_email: ['aanvi@anzen.co.in', 'devansh@shubham.co.in'],
        cc_email: [],
        bcc_email: [],
        subject: 'Pricing Request – PT. SANBE FARMA – Choline Bitartate – INQ-26-0142',
      },
    ],
  };

  assert.equal(
    classifyCustomerQuoteDelivery(activitiesByInq['008d77b7-794d-4939-a1a7-21dd87f8da8e']),
    'internal_only'
  );

  const rows = [
    {
      id: '008d77b7-794d-4939-a1a7-21dd87f8da8e',
      inquiryId: '008d77b7-794d-4939-a1a7-21dd87f8da8e',
      inquiryNumber: 'INQ-26-0142',
      customerName: 'PT. SANBE FARMA',
      productName: 'Choline Bitartate',
      quantity: '325 KG',
      status: 'Completed',
      actionReason: null,
      quotePrice: 10.9,
      quoteCurrency: 'USD',
      emailDate: '2026-12-01T10:20:06.069775+00:00',
      inquiryReceivedDate: '2026-12-01T10:20:06.069775+00:00',
    },
    {
      id: '9628fc67-23c3-4b82-bbc7-a88800c3f238',
      inquiryId: '9628fc67-23c3-4b82-bbc7-a88800c3f238',
      inquiryNumber: 'INQ-26-0149',
      customerName: 'PT. SANBE FARMA',
      productName: 'Choline Bitartate',
      quantity: '325 KG',
      status: 'Ready to Quote',
      actionReason: 'Ready to quote',
      quotePrice: null,
      quoteCurrency: 'USD',
      emailDate: '2026-12-03T07:45:22.788672+00:00',
      inquiryReceivedDate: '2026-12-03T07:45:22.788672+00:00',
    },
  ];

  const result = applyDuplicateQuotedDetection(rows, activitiesByInq);
  assert.equal(result[0].status, 'Completed');
  assert.equal(result[1].status, 'Needs Review');
  assert.ok(result[1].actionReason.includes('INQ-26-0142'));
  assert.ok(result[1].actionReason.includes('internal/group email'));
});

test('Confirmed external customer email delivery marks duplicate with customer-sent reason and leaves non-duplicates Ready to Quote', async () => {
  const { applyDuplicateQuotedDetection, classifyCustomerQuoteDelivery } = await loadModule();

  const activitiesByInq = {
    'inq-canon': [
      {
        inquiry_id: 'inq-canon',
        email_type: 'sent',
        from_email: 'sales@avira.co.id',
        to_email: ['rmp2@sanbe-farma.com'],
        cc_email: ['aanvi@anzen.co.in'],
        bcc_email: [],
        subject: 'Quotation - Choline Bitartate',
      },
    ],
  };

  assert.equal(classifyCustomerQuoteDelivery(activitiesByInq['inq-canon']), 'confirmed');

  const rows = [
    {
      id: 'inq-canon',
      inquiryId: 'inq-canon',
      inquiryNumber: 'INQ-26-0142',
      customerName: 'PT. SANBE FARMA',
      productName: 'Choline Bitartate',
      quantity: '325 KG',
      status: 'Completed',
      actionReason: null,
      quotePrice: 10.9,
      quoteCurrency: 'USD',
      emailDate: '2026-12-01T10:00:00Z',
      inquiryReceivedDate: '2026-12-01T10:00:00Z',
    },
    {
      id: 'inq-dup',
      inquiryId: 'inq-dup',
      inquiryNumber: 'INQ-26-0149',
      customerName: 'PT Sanbe Farma',
      productName: 'Choline Bitartate',
      quantity: '325 kg',
      status: 'Ready to Quote',
      actionReason: 'Ready to quote',
      quotePrice: null,
      quoteCurrency: 'USD',
      emailDate: '2026-12-03T10:00:00Z',
      inquiryReceivedDate: '2026-12-03T10:00:00Z',
    },
    {
      id: 'inq-different-qty',
      inquiryId: 'inq-different-qty',
      inquiryNumber: 'INQ-26-0150',
      customerName: 'PT. SANBE FARMA',
      productName: 'Choline Bitartate',
      quantity: '500 KG',
      status: 'Ready to Quote',
      actionReason: 'Ready to quote',
      quotePrice: null,
      quoteCurrency: 'USD',
      emailDate: '2026-12-03T10:00:00Z',
      inquiryReceivedDate: '2026-12-03T10:00:00Z',
    },
  ];

  const result = applyDuplicateQuotedDetection(rows, activitiesByInq);
  assert.equal(result[1].status, 'Needs Review');
  assert.ok(result[1].actionReason.includes('sent to customer'));
  assert.equal(result[2].status, 'Ready to Quote');
});
