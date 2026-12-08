import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { build } from 'esbuild';

let extractorPromise;
async function loadExtractor() {
  if (!extractorPromise) {
    extractorPromise = (async () => {
      const res = await build({
        entryPoints: ['src/utils/supplierQuotationExtractor.ts'],
        bundle: true,
        write: false,
        format: 'esm',
        platform: 'node',
      });
      return import(`data:text/javascript;base64,${Buffer.from(res.outputFiles[0].text).toString('base64')}`);
    })();
  }
  return extractorPromise;
}

const PEG_CANDIDATES = [
  { id: 'inq-155-1', inquiry_number: 'INQ-26-0155.1', ace_erp_no: 'NA', product_name: 'AMMONIUM NONOXYNOL-4 SULFATE', specification: null, company_name: 'PT. Mahakam Beta Farma' },
  { id: 'inq-155-2', inquiry_number: 'INQ-26-0155.2', ace_erp_no: 'NA', product_name: 'AURIC ACID DIETHANOLAMIDE', specification: null, company_name: 'PT. Mahakam Beta Farma' },
  { id: 'inq-155-3', inquiry_number: 'INQ-26-0155.3', ace_erp_no: 'NA', product_name: 'PEG 1000', specification: 'USP', company_name: 'PT. Mahakam Beta Farma' },
  { id: 'inq-155-4', inquiry_number: 'INQ-26-0155.4', ace_erp_no: 'NA', product_name: 'PEG 1500', specification: 'USP', company_name: 'PT. Mahakam Beta Farma' },
  { id: 'inq-155-5', inquiry_number: 'INQ-26-0155.5', ace_erp_no: 'NA', product_name: 'PEG 3350', specification: 'USP', company_name: 'PT. Mahakam Beta Farma' },
];

test('A-E, H, I: PEG 3350 / 1000 / 1500 supplier reply groups per product, maps each inquiry independently, preserves packing, and blocks artificial zero-price options', async () => {
  const ext = await loadExtractor();

  const parsedRows = [
    {
      product_name: 'PEG 3350',
      inquiry_number: null,
      aceerp_no: null,
      offered_make: 'Pharcos',
      source_price: 375,
      source_currency: 'INR',
      quantity: 'MOQ',
      pack: '25 kg HMDHPE drum',
      delivery: null,
      ex_location: null,
      gst: null,
      availability: 'available',
      document_status: 'received',
      documents_required: 'Both',
      lead_time: null,
      remark: 'Both',
      confidence: 0.95,
      raw_excerpt: 'PEG 3350 | USP | Pharcos | 25 kg HMDHPE drum | Both | INR 375/kg',
      grade: 'USP',
      cas: null,
      unit: 'kg',
      specification: 'USP',
      preferred_manufacturer: null,
      required_origin: null,
    },
    {
      product_name: 'PEG 1000',
      inquiry_number: null,
      aceerp_no: null,
      offered_make: 'Pharcos',
      source_price: 355,
      source_currency: 'INR',
      quantity: 'MOQ',
      pack: '50 kg Open top carboys',
      delivery: null,
      ex_location: null,
      gst: null,
      availability: 'available',
      document_status: 'received',
      documents_required: 'Both',
      lead_time: null,
      remark: 'Both',
      confidence: 0.95,
      raw_excerpt: 'PEG 1000 | USP | Pharcos | 50 kg Open top carboys | Both | INR 355/kg',
      grade: 'USP',
      cas: null,
      unit: 'kg',
      specification: 'USP',
      preferred_manufacturer: null,
      required_origin: null,
    },
    {
      product_name: 'PEG 1500',
      inquiry_number: null,
      aceerp_no: null,
      offered_make: 'Pharcos',
      source_price: 225,
      source_currency: 'INR',
      quantity: 'MOQ',
      pack: '50 kg Open top carboys',
      delivery: null,
      ex_location: null,
      gst: null,
      availability: 'available',
      document_status: 'received',
      documents_required: 'Both',
      lead_time: null,
      remark: 'Both',
      confidence: 0.95,
      raw_excerpt: 'PEG 1500 | USP | Pharcos | 50 kg Open top carboys | Both | INR 225/kg',
      grade: 'USP',
      cas: null,
      unit: 'kg',
      specification: 'USP',
      preferred_manufacturer: null,
      required_origin: null,
    },
    // Unquoted product row -> must NOT generate Any Make / 0 option
    {
      product_name: 'AMMONIUM NONOXYNOL-4 SULFATE',
      inquiry_number: null,
      aceerp_no: null,
      offered_make: null,
      source_price: null,
      source_currency: 'INR',
      quantity: 'MOQ',
      pack: null,
      delivery: null,
      ex_location: null,
      gst: null,
      availability: 'na',
      document_status: 'pending',
      documents_required: null,
      lead_time: null,
      remark: null,
      confidence: 0.8,
      raw_excerpt: 'Awaiting price for Ammonium Nonoxynol-4 Sulfate',
      grade: null,
      cas: null,
      unit: 'kg',
      specification: null,
      preferred_manufacturer: null,
      required_origin: null,
    },
  ];

  const draft = ext.buildSupplierQuotationDrafts({
    parsedRows,
    emailSubject: 'Re: Sourcing - Alternatif',
    emailBody: 'PEG 3350 INR 375/kg\nPEG 1000 INR 355/kg\nPEG 1500 INR 225/kg',
    fromEmail: 'devansh@shubham.co.in',
    fromName: 'Devansh - Shubham Pharmachem Pvt Ltd',
  });

  assert.equal(draft.products.length, 4, '3 quoted PEG products + 1 unquoted product remain distinct');
  assert.equal(draft.unmappedAmounts.length, 0);

  const linked = ext.matchProductsToInquiries(draft.products, PEG_CANDIDATES, PEG_CANDIDATES.map((c) => c.id));
  const peg3350 = linked.find((p) => p.productName === 'PEG 3350');
  const peg1000 = linked.find((p) => p.productName === 'PEG 1000');
  const peg1500 = linked.find((p) => p.productName === 'PEG 1500');
  const unquoted = linked.find((p) => p.productName === 'AMMONIUM NONOXYNOL-4 SULFATE');

  assert.equal(peg3350.matchedInquiryId, 'inq-155-5');
  assert.equal(peg3350.offers.length, 1);
  assert.equal(peg3350.offers[0].sourcePrice, 375);
  assert.equal(peg3350.offers[0].offeredMake, 'Pharcos');
  assert.equal(peg3350.offers[0].packing, '25 kg HMDHPE drum');
  assert.equal(peg3350.offers[0].remark, '', 'Documents Required "Both" must NOT leak into remark');
  assert.equal(peg3350.documentsRequired, 'Both');

  assert.equal(peg1000.matchedInquiryId, 'inq-155-3');
  assert.equal(peg1000.offers.length, 1);
  assert.equal(peg1000.offers[0].sourcePrice, 355);
  assert.equal(peg1000.offers[0].packing, '50 kg Open top carboys');

  assert.equal(peg1500.matchedInquiryId, 'inq-155-4');
  assert.equal(peg1500.offers.length, 1);
  assert.equal(peg1500.offers[0].sourcePrice, 225);
  assert.equal(peg1500.offers[0].packing, '50 kg Open top carboys');

  assert.equal(unquoted.matchedInquiryId, 'inq-155-1');
  assert.equal(unquoted.offers.length, 0, 'Unpriced product must have 0 pricing options (no Any Make USD 0)');
});

test('F & G: Competing manufacturers for same exact product+grade group together; different grades stay separate', async () => {
  const ext = await loadExtractor();

  const draft = ext.buildSupplierQuotationDrafts({
    parsedRows: [
      { product_name: 'PEG 3350', specification: 'USP', offered_make: 'Pharcos', source_price: 375, source_currency: 'INR', pack: '25 kg drum', availability: 'available', document_status: 'received', confidence: 0.9, raw_excerpt: '', inquiry_number: null, aceerp_no: null, quantity: null, lead_time: null, remark: null },
      { product_name: 'PEG 3350', specification: 'USP', offered_make: 'Clariant', source_price: 390, source_currency: 'INR', pack: '25 kg bag', availability: 'available', document_status: 'received', confidence: 0.9, raw_excerpt: '', inquiry_number: null, aceerp_no: null, quantity: null, lead_time: null, remark: null },
      { product_name: 'PEG 3350', specification: 'BP', offered_make: 'Pharcos', source_price: 380, source_currency: 'INR', pack: '25 kg drum', availability: 'available', document_status: 'received', confidence: 0.9, raw_excerpt: '', inquiry_number: null, aceerp_no: null, quantity: null, lead_time: null, remark: null },
    ],
    emailSubject: 'PEG 3350 Quotes',
    emailBody: '',
    fromEmail: 'devansh@shubham.co.in',
    fromName: 'Devansh',
  });

  assert.equal(draft.products.length, 2, 'USP and BP grades must stay separate');
  const usp = draft.products.find((p) => p.specification === 'USP');
  const bp = draft.products.find((p) => p.specification === 'BP');
  assert.equal(usp.offers.length, 2, 'Two genuine manufacturers for PEG 3350 USP become 2 competing options');
  assert.equal(bp.offers.length, 1);
});

test('J, K, L: Attachment classifier suggests product-specific COA, manufacturer-wide HALAL/GMP, and MSDS scope', async () => {
  const ext = await loadExtractor();
  const products = [
    { id: 'p-3350', productName: 'PEG 3350', requestedMake: '', offers: [{ offeredMake: 'Pharcos' }] },
    { id: 'p-1000', productName: 'PEG 1000', requestedMake: '', offers: [{ offeredMake: 'Pharcos' }] },
    { id: 'p-1500', productName: 'PEG 1500', requestedMake: '', offers: [{ offeredMake: 'Pharcos' }] },
  ];

  const coa3350 = ext.suggestAttachmentMapping('CoA_PEG3350_USP_PharcosSpeciality.pdf', products);
  assert.equal(coa3350.documentType, 'COA');
  assert.equal(coa3350.scope, 'product');
  assert.deepEqual(coa3350.suggestedProductIds, ['p-3350']);
  assert.equal(coa3350.suggestedMake, 'Pharcos');

  const coa1000 = ext.suggestAttachmentMapping('CoA_PEG1000_USP_PharcosSpeciality.pdf', products);
  assert.equal(coa1000.documentType, 'COA');
  assert.deepEqual(coa1000.suggestedProductIds, ['p-1000']);

  const coa1500 = ext.suggestAttachmentMapping('CoA_PEG1500_USP_PharcosSpeciality.pdf', products);
  assert.equal(coa1500.documentType, 'COA');
  assert.deepEqual(coa1500.suggestedProductIds, ['p-1500']);

  const halal = ext.suggestAttachmentMapping('PharcosSpeciality_HalalCertificate.pdf', products);
  assert.equal(halal.documentType, 'HALAL');
  assert.equal(halal.scope, 'manufacturer');
  assert.equal(halal.suggestedMake, 'Pharcos');
  assert.deepEqual(halal.suggestedProductIds, ['p-3350', 'p-1000', 'p-1500']);

  const gmp = ext.suggestAttachmentMapping('PharcosSpeciality_GMPCertificate.pdf', products);
  assert.equal(gmp.documentType, 'GMP');
  assert.equal(gmp.scope, 'manufacturer');

  const msds = ext.suggestAttachmentMapping('PharcosSpeciality_PEG__MSDS.pdf', products);
  assert.equal(msds.documentType, 'MSDS');
  assert.equal(msds.scope, 'multi_product_confirm');
});

test('M-S: Source wiring verifies aceerp_no, storage upload gating, no duplicate binary, and draft-only extraction', () => {
  const inboxSrc = readFileSync(new URL('../src/components/pricing/KunalPricingInbox.tsx', import.meta.url), 'utf8');
  assert.ok(!inboxSrc.includes(".select('id, inquiry_number, ace_erp_no"), 'Must query crm_inquiries.aceerp_no, not ace_erp_no');
  assert.ok(!inboxSrc.includes('ace_erp_no.ilike'), 'Must filter on aceerp_no.ilike, not ace_erp_no.ilike');
  assert.ok(inboxSrc.includes('prod.matchedInquiryId'), 'Each product links to its own inquiry ID');

  const saveFnSrc = readFileSync(new URL('../supabase/functions/gmail-attachment-save/index.ts', import.meta.url), 'utf8');
  assert.ok(saveFnSrc.includes('if (uploadError) return json'), 'Must fail before inserting DB row if storage upload fails');
  assert.ok(saveFnSrc.includes('missingTargets.map') || saveFnSrc.includes('rawTargets.map'), 'Supports multi-product association sharing one storage_path');
  assert.ok(saveFnSrc.includes('"HALAL"'), 'Supports HALAL document type');

  const drawerSrc = readFileSync(new URL('../src/components/pricing/KunalEmailEvidenceDrawer.tsx', import.meta.url), 'utf8');
  assert.ok(drawerSrc.includes('disabled={isBusy || (!att.storagePath && !att.attachmentId)}'), 'Disables View/Get when file storage path and attachmentId are missing');

  const parserSrc = readFileSync(new URL('../src/services/sourceReplyParser.ts', import.meta.url), 'utf8');
  assert.ok(parserSrc.includes('packing:'), 'saveSourceReplyRow persists structured packing column');
});
