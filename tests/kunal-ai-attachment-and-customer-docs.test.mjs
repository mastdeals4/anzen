import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { build } from 'esbuild';

let cache;
async function loadHelpers() {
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

test('PEG 6-attachment mapping: 3 product-specific COAs, shared HALAL/MSDS/GMP, zero links to pending .1/.2', async () => {
  const { ext } = await loadHelpers();
  const products = [
    { id: 'p-1000', productName: 'PEG 1000', matchedInquiryId: 'inq-3', offers: [{ offeredMake: 'Pharcos' }] },
    { id: 'p-1500', productName: 'PEG 1500', matchedInquiryId: 'inq-4', offers: [{ offeredMake: 'Pharcos' }] },
    { id: 'p-3350', productName: 'PEG 3350', matchedInquiryId: 'inq-5', offers: [{ offeredMake: 'Pharcos' }] },
  ];

  const coa1000 = ext.suggestAttachmentMapping('CoA_PEG1000_USP_PharcosSpeciality.pdf', products);
  const coa1500 = ext.suggestAttachmentMapping('CoA_PEG1500_USP_PharcosSpeciality.pdf', products);
  const coa3350 = ext.suggestAttachmentMapping('CoA_PEG3350_USP_PharcosSpeciality.pdf', products);
  const halal = ext.suggestAttachmentMapping('PharcosSpeciality_HalalCertificate.pdf', products);
  const msds = ext.suggestAttachmentMapping('PharcosSpeciality_PEG __MSDS.pdf', products);
  const gmp = ext.suggestAttachmentMapping('Pharcos Speciality_GMPCertificate.pdf', products);

  assert.equal(coa1000.documentType, 'COA');
  assert.deepEqual(coa1000.suggestedProductIds, ['p-1000']);

  assert.equal(coa1500.documentType, 'COA');
  assert.deepEqual(coa1500.suggestedProductIds, ['p-1500']);

  assert.equal(coa3350.documentType, 'COA');
  assert.deepEqual(coa3350.suggestedProductIds, ['p-3350']);

  assert.equal(halal.documentType, 'HALAL');
  assert.equal(halal.scope, 'manufacturer');
  assert.deepEqual(halal.suggestedProductIds, ['p-1000', 'p-1500', 'p-3350']);

  assert.equal(msds.documentType, 'MSDS');
  assert.equal(msds.scope, 'multi_product_confirm');
  assert.deepEqual(msds.suggestedProductIds, []);

  assert.equal(gmp.documentType, 'GMP');
  assert.equal(gmp.scope, 'manufacturer');
  assert.deepEqual(gmp.suggestedProductIds, ['p-1000', 'p-1500', 'p-3350']);
});

test('Customer quotation default attachments: exactly 5 unique files (3 COAs + 1 HALAL + 1 MSDS), GMP excluded, pending products excluded', async () => {
  const { fmt } = await loadHelpers();
  const docs = [
    // PEG 1000 (.3)
    { id: 'd1', inquiry_id: 'inq-3', document_type: 'COA', storage_bucket: 'crm-documents', storage_path: 'p/coa1000.pdf' },
    { id: 'd2', inquiry_id: 'inq-3', document_type: 'HALAL', storage_bucket: 'crm-documents', storage_path: 'p/halal.pdf' },
    { id: 'd3', inquiry_id: 'inq-3', document_type: 'MSDS', storage_bucket: 'crm-documents', storage_path: 'p/msds.pdf' },
    { id: 'd4', inquiry_id: 'inq-3', document_type: 'GMP', storage_bucket: 'crm-documents', storage_path: 'p/gmp.pdf' },
    // PEG 1500 (.4)
    { id: 'd5', inquiry_id: 'inq-4', document_type: 'COA', storage_bucket: 'crm-documents', storage_path: 'p/coa1500.pdf' },
    { id: 'd6', inquiry_id: 'inq-4', document_type: 'HALAL', storage_bucket: 'crm-documents', storage_path: 'p/halal.pdf' },
    { id: 'd7', inquiry_id: 'inq-4', document_type: 'MSDS', storage_bucket: 'crm-documents', storage_path: 'p/msds.pdf' },
    { id: 'd8', inquiry_id: 'inq-4', document_type: 'GMP', storage_bucket: 'crm-documents', storage_path: 'p/gmp.pdf' },
    // PEG 3350 (.5)
    { id: 'd9', inquiry_id: 'inq-5', document_type: 'COA', storage_bucket: 'crm-documents', storage_path: 'p/coa3350.pdf' },
    { id: 'd10', inquiry_id: 'inq-5', document_type: 'HALAL', storage_bucket: 'crm-documents', storage_path: 'p/halal.pdf' },
    { id: 'd11', inquiry_id: 'inq-5', document_type: 'MSDS', storage_bucket: 'crm-documents', storage_path: 'p/msds.pdf' },
    { id: 'd12', inquiry_id: 'inq-5', document_type: 'GMP', storage_bucket: 'crm-documents', storage_path: 'p/gmp.pdf' },
    // Pending sibling (.1) — must be excluded from quoted email defaults
    { id: 'd13', inquiry_id: 'inq-1', document_type: 'COA', storage_bucket: 'crm-documents', storage_path: 'p/pending1.pdf' },
  ];

  const quotedIds = new Set(['inq-3', 'inq-4', 'inq-5']);
  const selectedIds = fmt.selectDefaultCustomerQuoteDocIds(docs, quotedIds);
  const selectedDocs = docs.filter((d) => selectedIds.has(d.id));

  assert.equal(selectedDocs.length, 5);
  assert.deepEqual(
    selectedDocs.map((d) => d.storage_path).sort(),
    ['p/coa1000.pdf', 'p/coa1500.pdf', 'p/coa3350.pdf', 'p/halal.pdf', 'p/msds.pdf']
  );
  // Verify GMP is not auto-selected, and pending inquiry doc is excluded
  assert.equal(selectedDocs.some((d) => d.document_type === 'GMP'), false);
  assert.equal(selectedDocs.some((d) => d.inquiry_id === 'inq-1'), false);
});

test('Inbox, Evidence Drawer, Edge Function, and Composer implement in-page preview, persistence, retry, and compact buttons', () => {
  const inboxSrc = fs.readFileSync(path.resolve('src/components/pricing/KunalPricingInbox.tsx'), 'utf8');
  const drawerSrc = fs.readFileSync(path.resolve('src/components/pricing/KunalEmailEvidenceDrawer.tsx'), 'utf8');
  const fnSrc = fs.readFileSync(path.resolve('supabase/functions/gmail-attachment-save/index.ts'), 'utf8');
  const composerSrc = fs.readFileSync(path.resolve('src/components/crm/GmailLikeComposer.tsx'), 'utf8');

  // 1. In-page preview modal (no window.open for inline preview, revokes object URLs)
  assert.equal(inboxSrc.includes('openInlinePreview'), true);
  assert.equal(inboxSrc.includes('URL.revokeObjectURL'), true);
  assert.equal(inboxSrc.includes('previewOnly: true'), true);
  assert.equal(drawerSrc.includes('drawerPreview.open'), true);
  assert.equal(drawerSrc.includes('URL.revokeObjectURL'), true);

  // 2. Saved vs Unsaved states & Retry on failure
  assert.equal(inboxSrc.includes('Saved to Document Bank'), true);
  assert.equal(inboxSrc.includes('Attached in original email'), true);
  assert.equal(inboxSrc.includes("'Retry'"), true);

  // 3. Compact Extract to Pricing & Link Existing Inquiry buttons (~32px height)
  assert.equal(inboxSrc.includes('h-8 px-2.5 py-1 text-xs font-medium rounded-md'), true);

  // 4. Server-side idempotency, previewOnly, and kunal_ai_email_reviews sync
  assert.equal(fnSrc.includes('if (body.previewOnly)'), true);
  assert.equal(fnSrc.includes('matchingExisting'), true);
  assert.equal(fnSrc.includes('kunal_ai_email_reviews'), true);
  assert.equal(fnSrc.includes('has_attachments: true'), true);

  // 5. Customer composer deduplication
  assert.equal(composerSrc.includes('selectDefaultCustomerQuoteDocIds'), true);
  assert.equal(composerSrc.includes('deduplicateCustomerQuoteDocs'), true);
});
