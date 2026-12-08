import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { build } from 'esbuild';

let cache;
async function loadModules() {
  if (!cache) {
    const [fmtRes, extRes] = await Promise.all([
      build({
        entryPoints: ['src/utils/emailFormatting.ts'],
        bundle: true,
        write: false,
        format: 'esm',
        platform: 'node',
      }),
      build({
        entryPoints: ['src/utils/supplierQuotationExtractor.ts'],
        bundle: true,
        write: false,
        format: 'esm',
        platform: 'node',
        define: { 'import.meta.env': '{}' },
      }),
    ]);
    const fmt = await import(
      `data:text/javascript;base64,${Buffer.from(fmtRes.outputFiles[0].text).toString('base64')}`
    );
    const ext = await import(
      `data:text/javascript;base64,${Buffer.from(extRes.outputFiles[0].text).toString('base64')}`
    );
    cache = { fmt, ext };
  }
  return cache;
}

test('Shared Lead Time constants match exact 9 options and 2–3 months default', async () => {
  const { fmt } = await loadModules();
  assert.equal(fmt.DEFAULT_CUSTOMER_LEAD_TIME, '2–3 months');
  assert.deepEqual([...fmt.CUSTOMER_LEAD_TIME_OPTIONS], [
    'Ready Stock',
    '1–2 weeks',
    '2–4 weeks',
    '1 month',
    '1–2 months',
    '2–3 months',
    '3–4 months',
    '4–6 months',
    'To be confirmed',
  ]);
});

test('RFQ to India/China includes delivery_date_expected product-by-product and omits when blank', async () => {
  const { fmt } = await loadModules();

  const noDateHtml = fmt.buildIndiaRfqEmail([
    {
      aceerp_no: 'ACE-100',
      company_name: 'PT Pharma',
      product_name: 'PEG 3350',
      quantity: '500 kg',
      delivery_date_expected: null,
      delivery_date: null,
    },
  ]);
  assert.equal(noDateHtml.includes('Required Delivery Date'), false);

  const partialHtml = fmt.buildIndiaRfqEmail([
    {
      aceerp_no: 'ACE-101',
      company_name: 'PT Pharma',
      product_name: 'PEG 3350',
      quantity: '500 kg',
      delivery_date_expected: '2027-01-15',
    },
    {
      aceerp_no: 'ACE-102',
      company_name: 'PT Pharma',
      product_name: 'PEG 1500',
      quantity: '200 kg',
      delivery_date_expected: null,
    },
  ]);
  assert.equal(partialHtml.includes('Required Delivery Date'), true);
  assert.equal(partialHtml.includes('15 Jan 2027'), true);

  const chinaNoDate = fmt.buildChinaRfqEmail([
    {
      aceerp_no: 'ACE-103',
      company_name: 'PT Pharma',
      product_name: 'Mannitol',
      quantity: '1000 kg',
      delivery_date_expected: null,
    },
  ]);
  assert.equal(chinaNoDate.includes('Required Delivery Date'), false);
});

test('Supplier email AI extraction extracts packing per offer and NEVER copies supplier lead time', async () => {
  const { ext } = await loadModules();
  const { products } = ext.buildSupplierQuotationDrafts({
    parsedRows: [
      {
        product_name: 'PEG 3350',
        inquiry_number: 'INQ-26-0155.5',
        aceerp_no: null,
        offered_make: 'Pharcos',
        source_price: 375,
        source_currency: 'INR',
        quantity: '500 kg',
        pack: '25 kg HMDHPE drum',
        delivery: 'Ready Stock',
        lead_time: 'Immediate / Ready Stock',
        availability: 'available',
        document_status: 'received',
        remark: 'Ex-works Bhiwandi',
        confidence: 0.95,
        raw_excerpt: 'PEG 3350 Pharcos 375 Ready Stock',
      },
      {
        product_name: 'PEG 1500',
        inquiry_number: 'INQ-26-0155.4',
        aceerp_no: null,
        offered_make: 'Pharcos',
        source_price: 225,
        source_currency: 'INR',
        quantity: '200 kg',
        pack: '50 kg Open top carboys',
        delivery: '1 week',
        lead_time: '7 days',
        availability: 'available',
        document_status: 'received',
        remark: 'Supplier private note',
        confidence: 0.95,
        raw_excerpt: 'PEG 1500 Pharcos 225 1 week',
      },
    ],
    supplierName: 'Devansh - Shubham Pharmachem',
    supplierContact: 'devansh@shubham.com',
  });

  assert.equal(products.length, 2);
  assert.equal(products[0].offers[0].packing, '25 kg HMDHPE drum');
  assert.equal(products[1].offers[0].packing, '50 kg Open top carboys');

  // Customer-facing leadTime MUST default to '2–3 months', never supplier timeline
  assert.equal(products[0].offers[0].leadTime, '2–3 months');
  assert.equal(products[1].offers[0].leadTime, '2–3 months');
});

test('Customer quotation hides blank Packing/Lead Time columns, leaves partial cells blank, and never exposes supplier remarks or Origin/MOQ', async () => {
  const { fmt } = await loadModules();

  const inq1 = {
    id: 'inq-1',
    inquiry_number: 'INQ-26-0201.1',
    product_name: 'PEG 3350',
    specification: 'USP',
    quantity: '500 kg',
    price_ready: true,
    offered_price: 6.5,
    offered_price_currency: 'USD',
  };
  const inq2 = {
    id: 'inq-2',
    inquiry_number: 'INQ-26-0201.2',
    product_name: 'PEG 1500',
    specification: 'BP',
    quantity: '200 kg',
    price_ready: true,
    offered_price: 4.8,
    offered_price_currency: 'USD',
  };

  const hiddenColsHtml = fmt.buildCustomerQuotationTableHtml([inq1, inq2], {
    'inq-1': [{ inquiry_id: 'inq-1', offered_make: 'Pharcos', selling_price: 6.5, selling_currency: 'USD', packing: null, lead_time: null }],
    'inq-2': [{ inquiry_id: 'inq-2', offered_make: 'Pharcos', selling_price: 4.8, selling_currency: 'USD', packing: '', lead_time: '' }],
  });
  assert.equal(hiddenColsHtml.includes('>Packing<'), false);
  assert.equal(hiddenColsHtml.includes('>Lead Time<'), false);

  const partialHtml = fmt.buildCustomerQuotationTableHtml([inq1, inq2], {
    'inq-1': [{ inquiry_id: 'inq-1', offered_make: 'Pharcos', selling_price: 6.5, selling_currency: 'USD', packing: '25 kg HMDHPE drum', lead_time: 'Ready Stock' }],
    'inq-2': [{ inquiry_id: 'inq-2', offered_make: 'Pharcos', selling_price: 4.8, selling_currency: 'USD', packing: null, lead_time: '2–3 months' }],
  });
  assert.equal(partialHtml.includes('>Packing<'), true);
  assert.equal(partialHtml.includes('>Lead Time<'), true);
  assert.equal(partialHtml.includes('25 kg HMDHPE drum'), true);
  assert.equal(partialHtml.includes('Ready Stock'), true);
  assert.equal(partialHtml.includes('2–3 months'), true);
  assert.match(partialHtml, /<td[^>]*><\/td>/);
  assert.equal(partialHtml.includes('>Origin<'), false);
  assert.equal(partialHtml.includes('>MOQ<'), false);

  const singleNoOptional = fmt.buildCustomerQuoteTable([
    {
      product: 'PEG 3350',
      make: 'Pharcos',
      origin: 'India',
      specification: 'USP',
      moq: '500 kg',
      packing: null,
      leadTime: null,
      qty: '500 kg',
      quotePrice: 'USD 6.5',
      remarks: 'SECRET SUPPLIER REMARK',
    },
  ]);
  assert.equal(singleNoOptional.includes('>Origin<'), false);
  assert.equal(singleNoOptional.includes('>MOQ<'), false);
  assert.equal(singleNoOptional.includes('>Remarks<'), false);
  assert.equal(singleNoOptional.includes('SECRET SUPPLIER REMARK'), false);
  assert.equal(singleNoOptional.includes('>Packing<'), false);
  assert.equal(singleNoOptional.includes('>Lead Time<'), false);
});

test('All Kunal Pricing & Edge Function entry points share lead-time constants and never copy supplier lead time', () => {
  const worksheetSrc = fs.readFileSync(path.resolve('src/pages/PricingWorksheet.tsx'), 'utf8');
  const inboxSrc = fs.readFileSync(path.resolve('src/components/pricing/KunalPricingInbox.tsx'), 'utf8');
  const parserSrc = fs.readFileSync(path.resolve('src/services/sourceReplyParser.ts'), 'utf8');
  const gmailAgentSrc = fs.readFileSync(path.resolve('supabase/functions/sapj-gmail-agent/index.ts'), 'utf8');
  const rfqApiSrc = fs.readFileSync(path.resolve('supabase/functions/supplier-rfq-api/index.ts'), 'utf8');

  assert.equal(worksheetSrc.includes('CUSTOMER_LEAD_TIME_OPTIONS'), true);
  assert.equal(worksheetSrc.includes('DEFAULT_CUSTOMER_LEAD_TIME'), true);
  assert.equal(inboxSrc.includes('CUSTOMER_LEAD_TIME_OPTIONS'), true);
  assert.equal(inboxSrc.includes('DEFAULT_CUSTOMER_LEAD_TIME'), true);

  assert.equal(worksheetSrc.includes('block.delivery || block.lead_time'), false);
  assert.equal(parserSrc.includes('row.lead_time?.trim() || row.delivery?.trim()'), false);
  assert.equal(gmailAgentSrc.includes('lead_time: pRow.delivery || pRow.lead_time'), false);
  assert.equal(rfqApiSrc.includes('lead_time: leadTime,'), false);
});
