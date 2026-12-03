import test from 'node:test';
import assert from 'node:assert/strict';
import ts from 'typescript';
import fs from 'node:fs';
import path from 'node:path';
import { build } from 'esbuild';

async function loadTsModule(relPath) {
  const abs = path.resolve(relPath);
  if (relPath === 'src/utils/permissions.ts') {
    const result = await build({
      entryPoints: [abs],
      bundle: true,
      write: false,
      format: 'esm',
      platform: 'node',
    });
    return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`);
  }
  const src = fs.readFileSync(abs, 'utf8');
  const transpiled = ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  return import(`data:text/javascript;base64,${Buffer.from(transpiled).toString('base64')}`);
}

test('Asia/Jakarta date bounds handle midnight UTC+7 boundaries and presets', async () => {
  const { getJakartaDateBounds } = await loadTsModule('src/components/crm/inquiries/inquiryDateRange.ts');

  // 2026-12-01T16:59:59Z = 2026-12-01 23:59:59 Asia/Jakarta
  const beforeMidnight = new Date('2026-12-01T16:59:59.000Z');
  assert.deepEqual(getJakartaDateBounds('last_7_days', beforeMidnight), {
    startDate: '2026-11-25',
    endDate: '2026-12-01',
  });
  assert.deepEqual(getJakartaDateBounds('this_month', beforeMidnight), {
    startDate: '2026-12-01',
    endDate: '2026-12-01',
  });

  // 2026-12-01T17:00:00Z = 2026-12-02 00:00:00 Asia/Jakarta
  const atMidnight = new Date('2026-12-01T17:00:00.000Z');
  assert.deepEqual(getJakartaDateBounds('last_7_days', atMidnight), {
    startDate: '2026-11-26',
    endDate: '2026-12-02',
  });
  assert.deepEqual(getJakartaDateBounds('this_month', atMidnight), {
    startDate: '2026-12-01',
    endDate: '2026-12-02',
  });
  assert.deepEqual(getJakartaDateBounds('all_history', atMidnight), {
    startDate: null,
    endDate: null,
  });
});

test('computeGmailReplyAllRecipients handles Reply-To, multiple To/CC, self aliases, duplicates, and excludes BCC', async () => {
  const { computeGmailReplyAllRecipients, buildReplySubject, buildReplyHeaders } = await loadTsModule('src/utils/gmailReplyAll.ts');

  const res = computeGmailReplyAllRecipients({
    from: 'Ms Wulan <wulan@kalbe.co.id>',
    replyTo: 'procurement@kalbe.co.id',
    to: 'Sales Avira <sales@avira.co.id>, buyer2@kalbe.co.id',
    cc: 'WULAN@kalbe.co.id, finance@kalbe.co.id, crm@sapharmajaya.co.id, finance@kalbe.co.id',
    selfEmails: ['sales@avira.co.id', 'crm@sapharmajaya.co.id', 'kunal@avira.co.id'],
  });

  assert.deepEqual(res.to, ['procurement@kalbe.co.id']);
  assert.deepEqual(res.cc, ['buyer2@kalbe.co.id', 'WULAN@kalbe.co.id', 'finance@kalbe.co.id']);

  assert.equal(buildReplySubject('RFQ Oxomemazine 50 kg', 'Fallback'), 'Re: RFQ Oxomemazine 50 kg');
  assert.equal(buildReplySubject('Re: RFQ Oxomemazine 50 kg', 'Fallback'), 'Re: RFQ Oxomemazine 50 kg');

  const headers = buildReplyHeaders('<msg-2@mail.gmail.com>', '<msg-1@mail.gmail.com>');
  assert.equal(headers.inReplyTo, '<msg-2@mail.gmail.com>');
  assert.equal(headers.references, '<msg-1@mail.gmail.com> <msg-2@mail.gmail.com>');
});

test('mergeCustomerDefaultCc skips duplicates in To/CC and self aliases (case-insensitive)', async () => {
  const { mergeCustomerDefaultCc } = await loadTsModule('src/utils/gmailReplyAll.ts');

  const mergedReply = mergeCustomerDefaultCc(
    ['buyer@kalbe.co.id'],
    ['ops@kalbe.co.id'],
    ['BUYER@kalbe.co.id', 'ops@kalbe.co.id', 'sales@avira.co.id', 'manager@avira.co.id', 'Manager@Avira.co.id'],
    ['sales@avira.co.id', 'crm@sapharmajaya.co.id']
  );
  assert.deepEqual(mergedReply, ['ops@kalbe.co.id', 'manager@avira.co.id']);

  const mergedManual = mergeCustomerDefaultCc(
    ['manual@kalbe.co.id'],
    [],
    ['manager@avira.co.id', 'director@avira.co.id', 'manual@kalbe.co.id'],
    ['sales@avira.co.id']
  );
  assert.deepEqual(mergedManual, ['manager@avira.co.id', 'director@avira.co.id']);
});

test('INQ-26-0143 exact regression: Reply-All excludes all company aliases, keeps Erela CC, and sets threading headers', async () => {
  const {
    DEFAULT_COMPANY_SELF_EMAILS,
    computeGmailReplyAllRecipients,
    buildReplyHeaders,
    buildReplySubject,
    mergeCustomerDefaultCc,
  } = await loadTsModule('src/utils/gmailReplyAll.ts');

  const res = computeGmailReplyAllRecipients({
    from: 'Maria Monica <purchasing.bahanaktif@erela.id>',
    replyTo: '',
    to: '"Operations Shubham Anzen Pharma Jaya) <ops@sapharmajaya.co.id>" <ops@sapharmajaya.co.id>, "Accounts Avira Parama Farma) <accounts@avira.co.id>" <accounts@avira.co.id>, "Sales (PT. Avira Parama Farma)" <sales@avira.co.id>',
    cc: 'Otniel Agus Kristanto <otniel@erela.id>, Dessy Yovita Siswanto <dessy.ys@erela.id>',
    selfEmails: [...DEFAULT_COMPANY_SELF_EMAILS],
  });

  assert.deepEqual(res.to, ['purchasing.bahanaktif@erela.id']);
  assert.deepEqual(res.cc, ['otniel@erela.id', 'dessy.ys@erela.id']);

  const mergedCc = mergeCustomerDefaultCc(
    res.to,
    res.cc,
    ['OTNIEL@erela.id', 'sales@avira.co.id', 'cc.support@avira.co.id'],
    [...DEFAULT_COMPANY_SELF_EMAILS]
  );
  assert.deepEqual(mergedCc, ['otniel@erela.id', 'dessy.ys@erela.id', 'cc.support@avira.co.id']);

  const headers = buildReplyHeaders(
    '<TYZPR06MB507351E4FB0D39CDE4D15C8893412@TYZPR06MB5073.apcprd06.prod.outlook.com>',
    undefined
  );
  assert.equal(
    headers.inReplyTo,
    '<TYZPR06MB507351E4FB0D39CDE4D15C8893412@TYZPR06MB5073.apcprd06.prod.outlook.com>'
  );
  assert.equal(
    headers.references,
    '<TYZPR06MB507351E4FB0D39CDE4D15C8893412@TYZPR06MB5073.apcprd06.prod.outlook.com>'
  );
  assert.equal(buildReplySubject('Oxomemazine', 'Fallback'), 'Re: Oxomemazine');
});

test('selectVerifiedGmailCandidate handles single match, ambiguous threads, and missing matches', async () => {
  const { selectVerifiedGmailCandidate } = await loadTsModule('src/utils/gmailReplyAll.ts');

  const single = selectVerifiedGmailCandidate(
    [
      {
        messageId: '1a21c558bf008ad4',
        threadId: '1a21c558bf008ad4',
        from: 'Maria Monica <purchasing.bahanaktif@erela.id>',
        subject: 'Oxomemazine',
        internalDateMs: 1795771692000,
      },
      {
        messageId: 'other-msg',
        threadId: 'other-thread',
        from: 'other@erela.id',
        subject: 'Oxomemazine',
        internalDateMs: 1795771700000,
      },
    ],
    'purchasing.bahanaktif@erela.id',
    'Oxomemazine'
  );
  assert.equal(single.status, 'found');
  if (single.status === 'found') {
    assert.equal(single.candidate.threadId, '1a21c558bf008ad4');
  }

  const ambiguous = selectVerifiedGmailCandidate(
    [
      {
        messageId: 'm1',
        threadId: 't1',
        from: 'Maria Monica <purchasing.bahanaktif@erela.id>',
        subject: 'Oxomemazine',
        internalDateMs: 1000,
      },
      {
        messageId: 'm2',
        threadId: 't2',
        from: 'purchasing.bahanaktif@erela.id',
        subject: 'Re: Oxomemazine',
        internalDateMs: 2000,
      },
    ],
    'purchasing.bahanaktif@erela.id',
    'Oxomemazine'
  );
  assert.deepEqual(ambiguous, { status: 'ambiguous', count: 2 });

  const missing = selectVerifiedGmailCandidate(
    [
      {
        messageId: 'm3',
        threadId: 't3',
        from: 'purchasing.bahanaktif@erela.id',
        subject: 'Different Product',
        internalDateMs: 1000,
      },
    ],
    'purchasing.bahanaktif@erela.id',
    'Oxomemazine'
  );
  assert.deepEqual(missing, { status: 'not_found' });
});

test('gmailInboxFormatting formats Asia/Jakarta timestamps, builds archived-aware search queries, and deduplicates paginated pages', async () => {
  const {
    parseEmailParticipant,
    parseEmailParticipantList,
    formatJakartaDateTime,
    buildGmailSearchQuery,
    mergePaginatedConversations,
  } = await loadTsModule('src/utils/gmailInboxFormatting.ts');

  const p = parseEmailParticipant('Maria Monica <purchasing.bahanaktif@erela.id>');
  assert.deepEqual(p, {
    name: 'Maria Monica',
    email: 'purchasing.bahanaktif@erela.id',
    display: 'Maria Monica <purchasing.bahanaktif@erela.id>',
  });

  const list = parseEmailParticipantList(
    '"Operations, PT SAPJ" <ops@sapharmajaya.co.id>, accounts@avira.co.id, accounts@avira.co.id'
  );
  assert.equal(list.length, 2);
  assert.equal(list[0].email, 'ops@sapharmajaya.co.id');
  assert.equal(list[1].email, 'accounts@avira.co.id');

  // 2026-11-27T09:28:12Z -> 27 Nov 2026, 16:28 WIB
  assert.equal(formatJakartaDateTime('2026-11-27T09:28:12.000Z'), '27 Nov 2026, 16:28 WIB');

  assert.equal(buildGmailSearchQuery('', 'inbox', false), 'in:inbox');
  assert.equal(buildGmailSearchQuery('', 'sent', false), 'in:sent');
  assert.equal(buildGmailSearchQuery('Oxomemazine', 'inbox', true), 'Oxomemazine');
  assert.equal(buildGmailSearchQuery('Oxomemazine', 'sent', true), 'in:sent (Oxomemazine)');

  const page1 = [
    { id: 'email-m1', gmailMessageId: 'm1', timestamp: '2026-12-01T10:00:00Z' },
    { id: 'email-m2', gmailMessageId: 'm2', timestamp: '2026-11-29T10:00:00Z' },
  ];
  const page2 = [
    { id: 'email-m2', gmailMessageId: 'm2', timestamp: '2026-11-29T10:00:00Z' },
    { id: 'email-m3', gmailMessageId: 'm3', timestamp: '2026-11-20T10:00:00Z' },
  ];
  const page3 = [
    { id: 'email-m4', gmailMessageId: 'm4', timestamp: '2026-11-05T10:00:00Z' },
  ];
  const merged = mergePaginatedConversations(mergePaginatedConversations(page1, page2), page3);
  assert.deepEqual(
    merged.map((m) => m.gmailMessageId),
    ['m1', 'm2', 'm3', 'm4']
  );
});

test('sent quotation hides Price Ready badge and styles Price Submitted in subtle green', async () => {
  const { getOperationalStatus, isQuotationSent } = await loadTsModule('src/utils/sourcingWorkflowStatus.ts');

  const unsentReady = {
    id: 'inq-1',
    created_at: '2026-12-01T10:00:00Z',
    inquiry_date: '2026-12-01',
    price_ready: true,
    quote_status: 'not_sent',
    quote_sent_at: null,
    pipeline_status: 'price_received',
  };
  assert.equal(isQuotationSent(unsentReady), false);
  assert.equal(Boolean(unsentReady.price_ready && !isQuotationSent(unsentReady)), true);
  assert.equal(getOperationalStatus(unsentReady).key, 'price_coa_complete');

  const sentByTimestamp = {
    id: 'inq-2',
    created_at: '2026-12-01T10:00:00Z',
    inquiry_date: '2026-12-01',
    price_ready: true,
    quote_status: 'sent',
    quote_sent_at: '2026-12-01T12:00:00Z',
    pipeline_status: 'quoted',
  };
  assert.equal(isQuotationSent(sentByTimestamp), true);
  assert.equal(Boolean(sentByTimestamp.price_ready && !isQuotationSent(sentByTimestamp)), false);

  const opSent = getOperationalStatus(sentByTimestamp);
  assert.equal(opSent.key, 'price_submitted');
  assert.equal(opSent.label, 'Price Submitted');
  assert.equal(opSent.badgeClass, 'bg-emerald-50 text-emerald-800 border-emerald-300');
});

test('buildIndiaRfqSubject and buildChinaRfqSubject generate meaningful subjects and ignore blank/NA/- ACE Refs', async () => {
  const src = fs.readFileSync(path.resolve('src/utils/emailFormatting.ts'), 'utf8')
    .replace(/import\s*\{[^}]*\}\s*from\s*['"]\.\.\/types\/company['"];/, 'const FALLBACK_COMPANY: any = {};');
  const transpiled = ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const { buildIndiaRfqSubject, buildChinaRfqSubject } = await import(
    `data:text/javascript;base64,${Buffer.from(transpiled).toString('base64')}`
  );

  for (const blankRef of [null, undefined, '', 'NA', 'N/A', 'n/a', '-', '--']) {
    const single = [{
      inquiry_number: 'INQ-26-0143',
      aceerp_no: blankRef,
      company_name: 'PT Erela',
      product_name: 'Oxomemazine',
      quantity: '25 kg',
    }];
    assert.equal(
      buildIndiaRfqSubject(single),
      'Pricing Request – PT Erela – Oxomemazine – INQ-26-0143',
    );
    assert.equal(
      buildChinaRfqSubject(single),
      'Pricing Request – PT Erela – Oxomemazine – INQ-26-0143',
    );
  }

  // One inquiry, one product with valid ACE Ref
  assert.equal(
    buildIndiaRfqSubject([{
      inquiry_number: 'INQ-26-0143',
      aceerp_no: 'ACE-2026-88',
      company_name: 'PT Erela',
      product_name: 'Oxomemazine',
      quantity: '25 kg',
    }]),
    'Pricing Request – PT Erela – Oxomemazine – INQ-26-0143 – ACE Ref ACE-2026-88',
  );

  // One customer, multiple products (without ACE Ref and with ACE Ref)
  assert.equal(
    buildIndiaRfqSubject([
      { inquiry_number: 'INQ-26-0143', aceerp_no: 'N/A', company_name: 'PT Kalbe', product_name: 'Paracetamol', quantity: '100 kg' },
      { inquiry_number: 'INQ-26-0144', aceerp_no: '-', company_name: 'PT Kalbe', product_name: 'Ibuprofen', quantity: '50 kg' },
    ]),
    'Pricing Request – PT Kalbe – 2 Products – INQ-26-0143, INQ-26-0144',
  );
  assert.equal(
    buildChinaRfqSubject([
      { inquiry_number: 'INQ-26-0143', aceerp_no: 'ACE-10', company_name: 'PT Kalbe', product_name: 'Paracetamol', quantity: '100 kg' },
      { inquiry_number: 'INQ-26-0144', aceerp_no: 'ACE-11', company_name: 'PT Kalbe', product_name: 'Ibuprofen', quantity: '50 kg' },
    ]),
    'Pricing Request – PT Kalbe – 2 Products – INQ-26-0143, INQ-26-0144 – ACE Ref ACE-10, ACE-11',
  );

  // Multiple customers (without ACE Ref and with ACE Ref)
  assert.equal(
    buildIndiaRfqSubject([
      { inquiry_number: 'INQ-26-0143', aceerp_no: 'NA', company_name: 'PT Erela', product_name: 'Oxomemazine', quantity: '25 kg' },
      { inquiry_number: 'INQ-26-0145', aceerp_no: '', company_name: 'PT Kalbe', product_name: 'Ibuprofen', quantity: '50 kg' },
    ]),
    'Pricing Request – Multiple Customers – 2 Inquiries',
  );
  assert.equal(
    buildChinaRfqSubject([
      { inquiry_number: 'INQ-26-0143', aceerp_no: 'ACE-10', company_name: 'PT Erela', product_name: 'Oxomemazine', quantity: '25 kg' },
      { inquiry_number: 'INQ-26-0145', aceerp_no: 'ACE-12', company_name: 'PT Kalbe', product_name: 'Ibuprofen', quantity: '50 kg' },
    ]),
    'Pricing Request – Multiple Customers – 2 Inquiries – ACE Ref ACE-10, ACE-12',
  );
});

test('extractInquiryFromEmail extracts PT Novell multi-product HTML table, item codes, ETD PO dates, and separates quotation deadline', async () => {
  const { extractInquiryFromEmail, isLikelySubjectOrCompanyHeading } = await loadTsModule('src/utils/emailInquiryExtractor.ts');

  const html = `
    <p>Dear Team,</p>
    <p>Please submit your quotation by 4 December 2026 for the following items:</p>
    <table>
      <tr>
        <th>Material Description</th>
        <th>Item Code</th>
        <th>Qty</th>
        <th>Unit</th>
        <th>ETD PO</th>
      </tr>
      <tr>
        <td>Monobasic Sodium PO4·H2O</td>
        <td>IG8073</td>
        <td>190</td>
        <td>KG</td>
        <td>02/01/2027</td>
      </tr>
      <tr>
        <td>Dibasic Sodium PO4·7H2O</td>
        <td>IG8074</td>
        <td>75</td>
        <td>KG</td>
        <td>02/01/2027</td>
      </tr>
      <tr>
        <td>IPRATROPIUM BROMIDE</td>
        <td>159544</td>
        <td>300</td>
        <td>G</td>
        <td>09/03/2027</td>
      </tr>
    </table>
    <p>Best regards,<br/>Purchasing<br/>PT Novell Pharmaceutical Laboratories</p>
  `;

  const result = extractInquiryFromEmail({
    emailSubject: 'RE: PT NOVELL - INQUIRY DECEMBER 1',
    emailBody: '',
    emailBodyHtml: html,
    fromEmail: 'buyer@novellpharm.com',
    fromName: 'Buyer Novell',
    receivedDate: '2026-12-01T08:00:00Z',
  });

  assert.equal(result.products.length, 3);
  assert.equal(isLikelySubjectOrCompanyHeading('RE: PT NOVELL - INQUIRY DECEMBER 1', 'RE: PT NOVELL - INQUIRY DECEMBER 1', result.companyName), true);
  assert.equal(result.productName, 'Monobasic Sodium PO4·H2O');

  assert.equal(result.products[0].productName, 'Monobasic Sodium PO4·H2O');
  assert.equal(result.products[0].itemNumber, 'IG8073');
  assert.equal(result.products[0].quantity, '190 KG');
  assert.equal(result.products[0].deliveryDate, '2027-01-02');
  assert.equal(result.products[0].rawDeliveryDate, '02/01/2027');
  assert.equal(result.products[0].dateAmbiguous, true);

  assert.equal(result.products[1].productName, 'Dibasic Sodium PO4·7H2O');
  assert.equal(result.products[1].itemNumber, 'IG8074');
  assert.equal(result.products[1].quantity, '75 KG');
  assert.equal(result.products[1].deliveryDate, '2027-01-02');

  assert.equal(result.products[2].productName, 'IPRATROPIUM BROMIDE');
  assert.equal(result.products[2].itemNumber, '159544');
  assert.equal(result.products[2].quantity, '300 G');
  assert.equal(result.products[2].deliveryDate, '2027-03-09');
  assert.equal(result.products[2].rawDeliveryDate, '09/03/2027');
  assert.equal(result.products[2].dateAmbiguous, true);

  assert.equal(result.quotationDeadline, '2026-12-04');
  assert.equal(result.deliveryDateExpected, '2027-01-02');
  assert.equal(result.specification, null);
  assert.equal(result.purchasePrice, null);
  assert.equal(result.offeredPrice, null);
  assert.ok(result.missingFields.includes('Specification'));
  assert.ok(result.missingFields.includes('Purchase Price'));
  assert.ok(result.missingFields.includes('Offered Price'));
  assert.ok(result.uncertainFields.some((u) => u.includes('02/01/2027')));
  assert.ok(result.uncertainFields.some((u) => u.includes('09/03/2027')));

  // Also verify exact | ETD PO | Item Code | Product | Quantity | column order even inside a quoted reply
  const quotedHtml = `
    <p>Please quote before 4 December 2026.</p>
    <div>On 01/12/2026 buyer@novellpharm.com wrote:</div>
    <blockquote>
      <table>
        <tr><th>ETD PO</th><th>Item Code</th><th>Product</th><th>Quantity</th></tr>
        <tr><td>02/01/2027</td><td>IG8073</td><td>Monobasic Sodium PO4·H2O</td><td>190 KG</td></tr>
        <tr><td>02/01/2027</td><td>IG8074</td><td>Dibasic Sodium PO4·7H2O</td><td>75 KG</td></tr>
        <tr><td>09/03/2027</td><td>159544</td><td>IPRATROPIUM BROMIDE</td><td>300 G</td></tr>
      </table>
    </blockquote>
  `;
  const quotedRes = extractInquiryFromEmail({
    emailSubject: 'RE: PT NOVELL - INQUIRY DECEMBER 1',
    emailBody: '',
    emailBodyHtml: quotedHtml,
    fromEmail: 'buyer@novellpharm.com',
  });
  assert.equal(quotedRes.products.length, 3);
  assert.equal(quotedRes.products[0].itemNumber, 'IG8073');
  assert.equal(quotedRes.products[0].deliveryDate, '2027-01-02');
  assert.equal(quotedRes.products[2].productName, 'IPRATROPIUM BROMIDE');
  assert.equal(quotedRes.products[2].quantity, '300 G');
  assert.equal(quotedRes.products[2].deliveryDate, '2027-03-09');
  assert.equal(quotedRes.quotationDeadline, '2026-12-04');
});

test('original customer subject priority, generated fallback, manual override, and separate Gmail thread isolation', async () => {
  const { readFileSync } = await import('node:fs');
  const fmtSrc = fs.readFileSync(path.resolve('src/utils/emailFormatting.ts'), 'utf8')
    .replace(/import\s*\{[^}]*\}\s*from\s*['"]\.\.\/types\/company['"];/, 'const FALLBACK_COMPANY: any = {};');
  const fmtTranspiled = ts.transpileModule(fmtSrc, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const {
    buildIndiaRfqSubject,
    resolveOriginalInquirySubject,
    selectInquiryEmailSubject,
  } = await import(`data:text/javascript;base64,${Buffer.from(fmtTranspiled).toString('base64')}`);
  const { buildReplyHeaders } = await loadTsModule('src/utils/gmailReplyAll.ts');

  // 1. Original customer subject available -> takes precedence over generated subject
  assert.equal(
    buildIndiaRfqSubject([
      {
        inquiry_number: 'INQ-26-0201',
        company_name: 'PT Novell Pharmaceutical',
        product_name: 'Monobasic Sodium PO4',
        quantity: '190 KG',
        mail_subject: 'PT NOVELL - INQUIRY DECEMBER 1',
      },
    ]),
    'PT NOVELL - INQUIRY DECEMBER 1'
  );

  // Multi-product inquiry with original subject -> preserves original subject without forcing Re:
  assert.equal(
    buildIndiaRfqSubject([
      {
        inquiry_number: 'INQ-26-0201',
        company_name: 'PT Novell Pharmaceutical',
        product_name: 'Monobasic Sodium PO4',
        quantity: '190 KG',
        email_subject: 'PT NOVELL - INQUIRY DECEMBER 1',
      },
      {
        inquiry_number: 'INQ-26-0202',
        company_name: 'PT Novell Pharmaceutical',
        product_name: 'IPRATROPIUM BROMIDE',
        quantity: '300 G',
        email_subject: 'PT NOVELL - INQUIRY DECEMBER 1',
      },
    ]),
    'PT NOVELL - INQUIRY DECEMBER 1'
  );

  // 2. Original customer subject missing -> generated fallback subject
  assert.equal(
    buildIndiaRfqSubject([
      {
        inquiry_number: 'INQ-26-0203',
        company_name: 'PT Erela',
        product_name: 'Oxomemazine',
        quantity: '50 KG',
        mail_subject: '   ',
        email_subject: null,
      },
    ]),
    'Pricing Request – PT Erela – Oxomemazine – INQ-26-0203'
  );

  // Multi-product inquiry without original subject -> multi-product generated fallback
  assert.equal(
    buildIndiaRfqSubject([
      {
        inquiry_number: 'INQ-26-0203',
        company_name: 'PT Erela',
        product_name: 'Oxomemazine',
        quantity: '50 KG',
      },
      {
        inquiry_number: 'INQ-26-0204',
        company_name: 'PT Erela',
        product_name: 'Paracetamol',
        quantity: '100 KG',
      },
    ]),
    'Pricing Request – PT Erela – 2 Products – INQ-26-0203, INQ-26-0204'
  );

  // 3. Manual subject override > original > generated fallback (never empty)
  assert.equal(
    selectInquiryEmailSubject({
      manualSubject: 'Custom Urgent RFQ - PT Erela',
      originalSubject: 'Original Customer Subject',
      generatedFallback: 'Pricing Request – PT Erela – Oxomemazine – INQ-26-0203',
    }),
    'Custom Urgent RFQ - PT Erela'
  );
  assert.equal(
    selectInquiryEmailSubject({
      manualSubject: '  ',
      originalSubject: '',
      generatedFallback: '',
    }),
    'Pricing Request'
  );
  assert.equal(
    resolveOriginalInquirySubject([
      { mail_subject: '', email_subject: null },
      { mail_subject: 'Original Thread Subject', email_subject: 'Fallback' },
    ]),
    'Original Thread Subject'
  );

  // 4. Proper Gmail reply headers (In-Reply-To + References)
  assert.deepEqual(
    buildReplyHeaders('<msg-2@mail.gmail.com>', '<msg-1@mail.gmail.com>'),
    {
      inReplyTo: '<msg-2@mail.gmail.com>',
      references: '<msg-1@mail.gmail.com> <msg-2@mail.gmail.com>',
    }
  );

  // 5. Structural checks: customer thread resolution excludes India supplier links, composer tags india_rfq without duplicates, and sapj-gmail-agent matches original subjects
  const resolveSrc = readFileSync('src/utils/resolveInquiryReplyContext.ts', 'utf8');
  assert.ok(
    resolveSrc.includes("['customer_inquiry', 'customer_quote', 'generic']"),
    'resolveInquiryReplyContext must isolate customer links from india_rfq / source_reply links'
  );

  const composerSrc = readFileSync('src/components/crm/GmailLikeComposer.tsx', 'utf8');
  assert.ok(
    composerSrc.includes("mode === 'india' ? 'india_rfq'") || composerSrc.includes("link_type: 'india_rfq'"),
    'GmailLikeComposer must tag India RFQ links as india_rfq'
  );
  assert.ok(
    composerSrc.includes(".eq('gmail_message_id', delivery.messageId)"),
    'GmailLikeComposer must deduplicate email_inquiry_links by inquiry_id + gmail_message_id'
  );

  const agentSrc = readFileSync('supabase/functions/sapj-gmail-agent/index.ts', 'utf8');
  assert.ok(
    agentSrc.includes('Original inquiry subject match'),
    'sapj-gmail-agent must match incoming supplier replies against original inquiry subjects (stripping Re:/Fwd:)'
  );
});

test('supplierQuotationExtractor groups Magnesium Stearate multi-make offers under one product and calculates each via calculateFCL', async () => {
  const pricingSrc = fs.readFileSync(path.resolve('src/services/pricingService.ts'), 'utf8')
    .replace(/import\s*\{[^}]*\}\s*from\s*['"]\.\.\/lib\/supabase['"];/, 'const supabase: any = {};');
  const pricingTranspiled = ts.transpileModule(pricingSrc, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const pricingUrl = `data:text/javascript;base64,${Buffer.from(pricingTranspiled).toString('base64')}`;

  const extSrc = fs.readFileSync(path.resolve('src/utils/supplierQuotationExtractor.ts'), 'utf8')
    .replace(/from\s*['"]\.\.\/services\/pricingService['"];/, `from '${pricingUrl}';`)
    .replace(/import\s+type\s*\{[^}]*\}\s*from\s*['"]\.\.\/services\/sourceReplyParser['"];/, '');
  const extTranspiled = ts.transpileModule(extSrc, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const {
    isPriceLikeText,
    buildSupplierQuotationDrafts,
    calculateSupplierOfferPricing,
  } = await import(`data:text/javascript;base64,${Buffer.from(extTranspiled).toString('base64')}`);
  const { DEFAULT_CONFIG } = await import(pricingUrl);

  assert.equal(isPriceLikeText('INR 160/-'), true);
  assert.equal(isPriceLikeText('INR 175/-'), true);
  assert.equal(isPriceLikeText('Magnesium Stearate'), false);

  // Even if AI returned one row with product_name "Magnesium Stearate" and another mistakenly named "INR 160/-",
  // buildSupplierQuotationDrafts must group them into 1 product with 2 offers.
  const draft = buildSupplierQuotationDrafts({
    parsedRows: [
      {
        product_name: 'Magnesium Stearate',
        inquiry_number: null,
        aceerp_no: null,
        offered_make: 'S Kant',
        source_price: 175,
        source_currency: 'INR',
        quantity: '26T',
        specification: 'USP',
        availability: 'available',
        document_status: 'pending',
        lead_time: null,
        remark: null,
        confidence: 0.9,
        raw_excerpt: 'S Kant - INR 175/-',
      },
      {
        product_name: 'INR 160/-',
        inquiry_number: null,
        aceerp_no: null,
        offered_make: 'Prachin Pharmachem',
        source_price: 160,
        source_currency: 'INR',
        quantity: '26T',
        specification: 'USP',
        availability: 'available',
        document_status: 'pending',
        lead_time: null,
        remark: null,
        confidence: 0.9,
        raw_excerpt: 'Prachin Pharmachem - INR 160/-',
      },
    ],
    emailSubject: 'Re: Magnesium Stearate USP - 26T',
    emailBody: 'Product: Magnesium Stearate\nSpec: USP\nQuantity: 26T\nS Kant - INR 175/-\nPrachin Pharmachem - INR 160/-',
    fromEmail: 'supplier@india.example',
    fromName: 'India Supplier',
  });

  assert.equal(draft.products.length, 1);
  assert.equal(draft.products[0].productName, 'Magnesium Stearate');
  assert.equal(draft.products[0].specification, 'USP');
  assert.equal(draft.products[0].quantity, '26T');
  assert.equal(draft.products[0].offers.length, 2);
  assert.equal(draft.products[0].offers[0].offeredMake, 'S Kant');
  assert.equal(draft.products[0].offers[0].sourcePrice, 175);
  assert.equal(draft.products[0].offers[1].offeredMake, 'Prachin Pharmachem');
  assert.equal(draft.products[0].offers[1].sourcePrice, 160);

  // Calculate both offers independently via canonical calculateFCL
  const calc1 = calculateSupplierOfferPricing(draft.products[0].offers[0], '26T', DEFAULT_CONFIG);
  const calc2 = calculateSupplierOfferPricing(draft.products[0].offers[1], '26T', DEFAULT_CONFIG);
  assert.ok(calc1.landedCostUsd !== null && calc1.suggestedQuoteUsd !== null);
  assert.ok(calc2.landedCostUsd !== null && calc2.suggestedQuoteUsd !== null);
  assert.ok(calc1.landedCostUsd > calc2.landedCostUsd);
  assert.ok(calc1.suggestedQuoteUsd > calc2.suggestedQuoteUsd);
});

test('end-to-end multi-inquiry same-customer quotation table preserves each make price and excludes internal remarks', async () => {
  const fmtSrc = fs.readFileSync(path.resolve('src/utils/emailFormatting.ts'), 'utf8')
    .replace(/import\s*\{[^}]*\}\s*from\s*['"]\.\.\/types\/company['"];/, 'const FALLBACK_COMPANY: any = {};');
  const fmtTranspiled = ts.transpileModule(fmtSrc, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const { buildCustomerQuotationTableHtml } = await import(
    `data:text/javascript;base64,${Buffer.from(fmtTranspiled).toString('base64')}`
  );

  const inquiries = [
    {
      id: 'inq-mag',
      inquiry_number: 'INQ-26-0144',
      product_name: 'Magnesium Stearate',
      specification: 'USP',
      quantity: '26T',
      offered_price: 2.35,
      offered_price_currency: 'USD',
      price_ready: true,
      remarks: 'INTERNAL SUPPLIER NOTE: S Kant INR 175, landed $2.10, margin 12%',
    },
    {
      id: 'inq-dib',
      inquiry_number: 'INQ-26-0145',
      product_name: 'Dibasic Sodium PO4',
      specification: 'USP',
      quantity: '75 KG',
      offered_price: 4.5,
      offered_price_currency: 'USD',
      price_ready: true,
      remarks: 'INTERNAL COST: DO NOT SHARE',
    },
    {
      id: 'inq-unapproved',
      inquiry_number: 'INQ-26-0146',
      product_name: 'Unapproved Draft Item',
      specification: 'BP',
      quantity: '10 KG',
      offered_price: null,
      price_ready: false,
      remarks: 'Draft supplier price INR 500',
    },
  ];

  const optionsByInquiryId = {
    'inq-mag': [
      {
        id: 'opt-a',
        inquiry_id: 'inq-mag',
        offered_make: 'S Kant',
        selling_price: 2.35,
        selling_currency: 'USD',
        include_in_customer_quote: true,
      },
      {
        id: 'opt-b',
        inquiry_id: 'inq-mag',
        offered_make: 'Prachin Pharmachem',
        selling_price: 2.15,
        selling_currency: 'USD',
        include_in_customer_quote: true,
      },
      {
        id: 'opt-c-excluded',
        inquiry_id: 'inq-mag',
        offered_make: 'Excluded Make',
        selling_price: 2.99,
        selling_currency: 'USD',
        include_in_customer_quote: false,
      },
    ],
    'inq-dib': [
      {
        id: 'opt-d',
        inquiry_id: 'inq-dib',
        offered_make: 'Manufacturer C',
        selling_price: 4.5,
        selling_currency: 'USD',
        include_in_customer_quote: true,
      },
    ],
  };

  const html = buildCustomerQuotationTableHtml(inquiries, optionsByInquiryId);

  // Exact required headers
  assert.ok(html.includes('Inquiry No.'));
  assert.ok(html.includes('Product Name'));
  assert.ok(html.includes('Specification'));
  assert.ok(html.includes('Quantity'));
  assert.ok(html.includes('Make'));
  assert.ok(html.includes('Price'));

  // Multi-inquiry & multi-make rows with independent prices
  assert.ok(html.includes('INQ-26-0144'));
  assert.ok(html.includes('Magnesium Stearate'));
  assert.ok(html.includes('26T'));
  assert.ok(html.includes('S Kant'));
  assert.ok(html.includes('USD 2.35/kg'));
  assert.ok(html.includes('Prachin Pharmachem'));
  assert.ok(html.includes('USD 2.15/kg'));
  assert.ok(html.includes('INQ-26-0145'));
  assert.ok(html.includes('Dibasic Sodium PO4'));
  assert.ok(html.includes('Manufacturer C'));
  assert.ok(html.includes('USD 4.5/kg'));

  // Excluded option & unapproved draft must NOT appear
  assert.equal(html.includes('Excluded Make'), false);
  assert.equal(html.includes('Unapproved Draft Item'), false);

  // Internal remarks, landed costs, margins must NEVER appear
  assert.equal(html.includes('INTERNAL SUPPLIER NOTE'), false);
  assert.equal(html.includes('DO NOT SHARE'), false);
  assert.equal(html.includes('margin 12%'), false);
});

test('smart Gmail thread matching scores manually created inquiry (INQ-26-0144 Magnesium Stearate PT Sree Indonesia) even when subject differs', async () => {
  const replyAllSrc = fs.readFileSync(path.resolve('src/utils/gmailReplyAll.ts'), 'utf8');
  const replyAllTranspiled = ts.transpileModule(replyAllSrc, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const replyAllUrl = `data:text/javascript;base64,${Buffer.from(replyAllTranspiled).toString('base64')}`;

  const resolveSrc = fs.readFileSync(path.resolve('src/utils/resolveInquiryReplyContext.ts'), 'utf8')
    .replace(/import\s*\{[^}]*\}\s*from\s*['"]\.\.\/lib\/supabase['"];/, 'const supabase: any = {};')
    .replace(/from\s*['"]\.\/gmailReplyAll['"];/, `from '${replyAllUrl}';`);
  const resolveTranspiled = ts.transpileModule(resolveSrc, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const { scoreCustomerConversationCandidate } = await import(
    `data:text/javascript;base64,${Buffer.from(resolveTranspiled).toString('base64')}`
  );

  const criteria = {
    contactEmail: 'procurement@sreeindonesia.co.id',
    productName: 'Magnesium Stearate',
    companyName: 'PT Sree Indonesia',
    subjectHint: 'Magnesium Stearate USP 26T',
    inquiryNumber: 'INQ-26-0144',
  };

  // Customer email with slightly different subject
  const customerMatch = scoreCustomerConversationCandidate(
    {
      subject: 'Quotation Request - Mag Stearate 26 MT',
      snippet: 'Hi Sales, please quote Magnesium Stearate USP 26T for PT Sree Indonesia.',
      from: 'Buyer <procurement@sreeindonesia.co.id>',
      to: 'sales@avira.co.id',
      date: new Date().toISOString(),
    },
    criteria
  );
  assert.ok(customerMatch.score >= 80, `Expected strong match score >= 80, got ${customerMatch.score}`);

  // Unrelated email scores low
  const unrelated = scoreCustomerConversationCandidate(
    {
      subject: 'Invoice for office supplies',
      snippet: 'Please find attached monthly stationery invoice.',
      from: 'billing@othervendor.com',
      to: 'accounts@avira.co.id',
      date: new Date().toISOString(),
    },
    criteria
  );
  assert.ok(unrelated.score < 30, `Expected unrelated score < 30, got ${unrelated.score}`);

  // Structural checks for smart 7-day search, internal staff exclusion, and link learning
  assert.ok(resolveSrc.includes('newer_than:7d'));
  assert.ok(resolveSrc.includes('pickCustomerMessageFromThread'));
  const composerSrc = fs.readFileSync(path.resolve('src/components/crm/GmailLikeComposer.tsx'), 'utf8');
  assert.ok(composerSrc.includes('Use This Conversation'));
  assert.ok(composerSrc.includes("link_type: 'customer_inquiry'"));
});

test('single Supplier field per option and Original Requested Make (Aarti vs S Kant / Prachin Pharmachem) preservation', async () => {
  const {
    resolveCanonicalOfferedSupplier,
    classifyOfferVsRequestedMake,
    extractRequestedMakeFromInquiry,
    preserveRequestedMakeInRemarks,
  } = await loadTsModule('src/utils/supplierMakeHelpers.ts');

  const fmtSrc = fs.readFileSync(path.resolve('src/utils/emailFormatting.ts'), 'utf8')
    .replace(/import\s*\{[^}]*\}\s*from\s*['"]\.\.\/types\/company['"];/, 'const FALLBACK_COMPANY: any = {};');
  const fmtTranspiled = ts.transpileModule(fmtSrc, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const { buildCustomerQuotationTableHtml } = await import(
    `data:text/javascript;base64,${Buffer.from(fmtTranspiled).toString('base64')}`
  );

  // 1. Inquiry originally created with Requested Make: Aarti
  const initialInq = {
    id: 'inq-mag-aarti',
    inquiry_number: 'INQ-26-0144',
    product_name: 'Magnesium Stearate',
    specification: 'USP',
    quantity: '26T',
    supplier_name: 'Aarti',
    remarks: null,
    offered_price: 2.35,
    offered_price_currency: 'USD',
    price_ready: true,
  };

  const offeredList = ['S Kant', 'Prachin Pharmachem'];
  const reqMake = extractRequestedMakeFromInquiry(initialInq, offeredList);
  assert.equal(reqMake, 'Aarti');

  // 2. Structured requested_make column preserves Aarti even when active supplier_name changes and remarks remain untouched
  const afterSaveInq = {
    ...initialInq,
    requested_make: 'Aarti',
    supplier_name: 'S Kant',
    remarks: 'Customer requested COA + MSDS',
  };
  assert.equal(extractRequestedMakeFromInquiry(afterSaveInq, offeredList), 'Aarti');
  assert.equal(afterSaveInq.remarks, 'Customer requested COA + MSDS');

  // Changing active offered supplier to Prachin Pharmachem still preserves requested_make = Aarti
  const afterSwitchInq = {
    ...afterSaveInq,
    supplier_name: 'Prachin Pharmachem',
  };
  assert.equal(extractRequestedMakeFromInquiry(afterSwitchInq, offeredList), 'Aarti');

  // Verify idempotent migration & compact "makes · View options" link in InquiryTableExcel
  const migSrc = fs.readFileSync(
    path.resolve('supabase/migrations/20261202223000_add_requested_make_to_crm_inquiries.sql'),
    'utf8'
  );
  assert.ok(migSrc.includes('ADD COLUMN IF NOT EXISTS requested_make text'));
  assert.ok(migSrc.includes('WHERE ci.requested_make IS NULL'));
  assert.ok(migSrc.includes("requested\\s*make\\s*:"));
  assert.equal(migSrc.includes('FROM public.pricing_ledger'), false);
  assert.equal(migSrc.includes('THEN BTRIM(ci.supplier_name)'), false);

  const tableSrc = fs.readFileSync(path.resolve('src/components/crm/InquiryTableExcel.tsx'), 'utf8');
  assert.ok(tableSrc.includes('Alternative source'));
  assert.ok(tableSrc.includes('setOptionsManagerInquiry(inquiry)'));

  // 3. Classify offered options against original requested make without mutating either
  assert.equal(classifyOfferVsRequestedMake(reqMake, 'S Kant'), 'alternative');
  assert.equal(classifyOfferVsRequestedMake(reqMake, 'Prachin Pharmachem'), 'alternative');
  assert.equal(classifyOfferVsRequestedMake(reqMake, 'Aarti Drugs Ltd'), 'requested');

  // 4. Legacy supplier fallback & conflict detection
  assert.deepEqual(
    resolveCanonicalOfferedSupplier({ offered_make: '', supplier: 'Prachin Pharmachem' }),
    {
      value: 'Prachin Pharmachem',
      hasConflict: false,
      legacyOfferedMake: '',
      legacySupplier: 'Prachin Pharmachem',
    }
  );
  const conflict = resolveCanonicalOfferedSupplier({ offered_make: 'S Kant', supplier: 'Prachin Pharmachem' });
  assert.equal(conflict.hasConflict, true);
  assert.equal(conflict.value, 'S Kant');

  // 5. Customer quotation shows S Kant and Prachin Pharmachem — NEVER Aarti
  const quoteHtml = buildCustomerQuotationTableHtml([afterSaveInq], {
    'inq-mag-aarti': [
      {
        id: 'opt-1',
        inquiry_id: 'inq-mag-aarti',
        offered_make: 'S Kant',
        selling_price: 2.35,
        selling_currency: 'USD',
        include_in_customer_quote: true,
      },
      {
        id: 'opt-2',
        inquiry_id: 'inq-mag-aarti',
        offered_make: 'Prachin Pharmachem',
        selling_price: 2.15,
        selling_currency: 'USD',
        include_in_customer_quote: true,
      },
    ],
  });
  assert.ok(quoteHtml.includes('S Kant'));
  assert.ok(quoteHtml.includes('Prachin Pharmachem'));
  assert.equal(quoteHtml.includes('Aarti'), false);
});

test('internal pricing permissions restrict pricing to Owner and Admin only', async () => {
  const {
    OWNER_USER_ID,
    canSeeInternalPricing,
    canSeeFinalQuote,
    canViewAlternativeSources,
    getDefaultModulesForRole,
  } = await loadTsModule('src/utils/permissions.ts');

  // Alternative source visibility is separate from internal pricing
  assert.equal(canViewAlternativeSources('admin'), true);
  assert.equal(canViewAlternativeSources('sales'), true);
  assert.equal(canViewAlternativeSources('manager'), true);
  assert.equal(canViewAlternativeSources('warehouse'), false);
  assert.equal(canViewAlternativeSources('auditor_ca'), false);

  // Owner & Admin
  assert.equal(canSeeInternalPricing('admin'), true);
  assert.equal(canSeeInternalPricing('sales', OWNER_USER_ID), true);
  assert.equal(canSeeFinalQuote('admin', false), true);
  assert.equal(canSeeFinalQuote('admin', true), true);

  // Manager & Sales & other roles must NOT see internal pricing
  assert.equal(canSeeInternalPricing('manager'), false);
  assert.equal(canSeeInternalPricing('sales'), false);
  assert.equal(canSeeInternalPricing('accounts'), false);
  assert.equal(canSeeInternalPricing('warehouse'), false);
  assert.equal(canSeeInternalPricing('auditor_ca'), false);

  // Sales sees final quote ONLY when price_ready = true
  assert.equal(canSeeFinalQuote('sales', false), false);
  assert.equal(canSeeFinalQuote('sales', null), false);
  assert.equal(canSeeFinalQuote('sales', true), true);
  assert.equal(canSeeFinalQuote('manager', true), false);

  // Manager & Sales default modules exclude internal pricing modules
  for (const r of ['manager', 'sales']) {
    const mods = getDefaultModulesForRole(r);
    assert.equal(mods.includes('sourcing-outbox'), false);
    assert.equal(mods.includes('pricing-worksheet'), false);
    assert.equal(mods.includes('pricing-ledger'), false);
  }
});

test('CRM pipeline_status_enum values and status filter normalization exclude invalid closed/sourcing/quoted values', async () => {
  const { PIPELINE_STAGE_VALUES, groupInquiriesByCustomer } = await loadTsModule(
    'src/components/crm/inquiries/inquiryGridUtils.ts'
  );
  assert.deepEqual([...PIPELINE_STAGE_VALUES], ['new', 'in_progress', 'follow_up', 'won', 'lost', 'on_hold']);
  assert.equal(PIPELINE_STAGE_VALUES.includes('closed'), false);
  assert.equal(PIPELINE_STAGE_VALUES.includes('sourcing'), false);
  assert.equal(PIPELINE_STAGE_VALUES.includes('quoted'), false);

  // Verify useCrmInquiries source has no invalid enum literals in applyStatusFilter
  const hookSrc = fs.readFileSync(path.resolve('src/components/crm/inquiries/useCrmInquiries.ts'), 'utf8');
  assert.equal(hookSrc.includes("pipeline_status.eq.sourcing"), false);
  assert.equal(hookSrc.includes("pipeline_status.eq.quoted"), false);
  assert.equal(hookSrc.includes("'(won,lost,closed)'"), false);

  // Customer grouping keeps same-customer inquiries together and isolates unlinked rows
  const grouped = groupInquiriesByCustomer([
    { id: '1', crm_contact_id: 'c-novell', company_name: 'PT Novell' },
    { id: '2', crm_contact_id: 'c-erela', company_name: 'PT Erela' },
    { id: '3', crm_contact_id: 'c-novell', company_name: 'PT Novell' },
    { id: '4', crm_contact_id: null, customer_id: null, company_name: '' },
  ]);
  assert.equal(grouped.length, 3);
  assert.equal(grouped[0].items.length, 2);
  assert.equal(grouped[1].items.length, 1);
  assert.equal(grouped[2].isUnlinked, true);
});

test('Price Ready badges and KPI use red styling consistently without altering Quote Sent', async () => {
  const { getOperationalStatus } = await loadTsModule('src/utils/sourcingWorkflowStatus.ts');
  const readyOp = getOperationalStatus({
    id: 'inq-ready',
    created_at: '2026-12-01T10:00:00Z',
    price_ready: true,
    quote_status: 'not_sent',
    coa_required: false,
  });
  assert.equal(readyOp.badgeClass, 'bg-red-50 text-red-700 border-red-300');
  assert.equal(readyOp.priceBadge?.className, 'bg-red-50 text-red-700 border-red-300');

  const wsSrc = fs.readFileSync(path.resolve('src/components/crm/inquiries/CrmInquiriesWorkspace.tsx'), 'utf8');
  assert.ok(wsSrc.includes("['price_ready', 'Price Ready', kpis.priceReady, 'text-red-700', 'text-red-600'"));
  assert.ok(wsSrc.includes("['quote_sent', 'Quote Sent', kpis.quoteSent, 'text-teal-700', 'text-teal-600'"));
});

test('selectPreferredCustomerLink excludes India supplier generic links and prefers customer_inquiry > customer_quote > generic', async () => {
  const replyAllUrl = `data:text/javascript;base64,${Buffer.from(
    ts.transpileModule(fs.readFileSync(path.resolve('src/utils/gmailReplyAll.ts'), 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    }).outputText
  ).toString('base64')}`;
  const resolveSrc = fs.readFileSync(path.resolve('src/utils/resolveInquiryReplyContext.ts'), 'utf8')
    .replace(/import\s*\{[^}]*\}\s*from\s*['"]\.\.\/lib\/supabase['"];/, 'const supabase: any = {};')
    .replace(/from\s*['"]\.\/gmailReplyAll['"];/, `from '${replyAllUrl}';`);
  const resolveTranspiled = ts.transpileModule(resolveSrc, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const { selectPreferredCustomerLink } = await import(
    `data:text/javascript;base64,${Buffer.from(resolveTranspiled).toString('base64')}`
  );

  // INQ-26-0144 regression: 1a236334c62eafde is in kunal_ai_email_reviews (India supplier thread)
  const supplierIds = new Set(['1a236334c62eafde', '1a23635d9be3b565']);
  const links = [
    { gmail_message_id: '1a236334c62eafde', gmail_thread_id: '1a236334c62eafde', link_type: 'generic' },
    { gmail_message_id: '1a237f8a9fc3fdf1', gmail_thread_id: '1a237f8a9fc3fdf1', link_type: 'customer_quote' },
  ];
  const picked = selectPreferredCustomerLink(links, supplierIds);
  assert.equal(picked?.gmail_thread_id, '1a237f8a9fc3fdf1');

  // When only a supplier generic link exists, return null so Smart Search runs on sales@avira.co.id
  const onlySupplier = selectPreferredCustomerLink([links[0]], supplierIds);
  assert.equal(onlySupplier, null);

  // customer_inquiry beats customer_quote
  const withInquiry = selectPreferredCustomerLink(
    [
      { gmail_message_id: 'q1', gmail_thread_id: 'tq1', link_type: 'customer_quote' },
      { gmail_message_id: 'c1', gmail_thread_id: 'tc1', link_type: 'customer_inquiry' },
    ],
    new Set()
  );
  assert.equal(withInquiry?.gmail_thread_id, 'tc1');
});

test('sendAttemptId idempotency allows intentional resends/recipient edits while protecting retries and separating CRM logging', async () => {
  const {
    createSendAttemptId,
    resolveSendAttemptId,
    isAttemptBlockedByUncertainty,
    executePostDeliveryCrmLogging,
  } = await loadTsModule('src/utils/emailSendAttempt.ts');

  // Uncertainty blocks new send until reconciled or confirmed not delivered
  assert.equal(isAttemptBlockedByUncertainty({ delivered: false, uncertain: true }), true);
  assert.equal(isAttemptBlockedByUncertainty({ delivered: true, uncertain: false }), false);

  // 1. Initial send to Customer A gets a fresh sendAttemptId
  const attempt1 = resolveSendAttemptId(null);
  assert.ok(attempt1 && attempt1.length >= 10);

  // 2. Network retry before delivery completes reuses the exact same sendAttemptId
  const retryId = resolveSendAttemptId({ sendAttemptId: attempt1, delivered: false });
  assert.equal(retryId, attempt1);

  // 3. Deliberate resend after delivery (e.g., adding Customer B or resending to Customer A with same subject)
  // MUST generate a brand-new sendAttemptId
  const attempt2 = resolveSendAttemptId({ sendAttemptId: attempt1, delivered: true });
  assert.notEqual(attempt2, attempt1);
  const attempt3 = resolveSendAttemptId({ sendAttemptId: attempt2, delivered: true });
  assert.notEqual(attempt3, attempt2);
  assert.notEqual(createSendAttemptId(), createSendAttemptId());

  // 4. Post-delivery CRM logging failure does NOT throw or mark email unsent
  const executed = [];
  const { failedSteps, errors } = await executePostDeliveryCrmLogging([
    { name: 'email_inquiry_links', run: async () => { executed.push('email_inquiry_links'); } },
    { name: 'crm_activity_logs', run: async () => { throw new Error('Simulated DB timeout'); } },
    { name: 'crm_inquiries_status', run: async () => { executed.push('crm_inquiries_status'); } },
  ]);
  assert.deepEqual(executed, ['email_inquiry_links', 'crm_inquiries_status']);
  assert.deepEqual(failedSteps, ['crm_activity_logs']);
  assert.equal(errors.crm_activity_logs, 'Simulated DB timeout');

  // 5. Verify 15-min sessionStorage skip and 5-min subject-only dedup are removed
  const composerSrc = fs.readFileSync(path.resolve('src/components/crm/GmailLikeComposer.tsx'), 'utf8');
  assert.equal(composerSrc.includes('15 * 60 * 1000'), false);
  assert.ok(composerSrc.includes('sendAttemptId: attemptId'));
  assert.ok(composerSrc.includes('Retry CRM Logging'));
  assert.ok(composerSrc.includes('Send Again'));
  assert.ok(composerSrc.includes('Delivery status uncertain'));
  assert.ok(composerSrc.includes('Inspect Gmail Sent Mail'));

  const edgeSrc = fs.readFileSync(path.resolve('supabase/functions/send-bulk-email/index.ts'), 'utf8');
  assert.equal(edgeSrc.includes('fiveMinutesAgo'), false);
  assert.ok(edgeSrc.includes('Atomic pre-dispatch claim via sendAttemptId'));
  assert.ok(edgeSrc.includes('SEND_ATTEMPT_IN_PROGRESS_OR_UNCERTAIN'));
  assert.ok(edgeSrc.includes('reconcile_attempt'));
  assert.ok(edgeSrc.includes('confirm_not_delivered'));
  assert.ok(edgeSrc.includes('.eq("send_attempt_id", cleanAttemptId)'));
  assert.ok(edgeSrc.includes('sendResponse.status >= 400 && sendResponse.status < 500'));
  assert.ok(edgeSrc.includes('Gmail fetch uncertain failure (retaining claim)'));

  const { classifyGmailDispatchOutcome } = await loadTsModule('src/utils/emailSendAttempt.ts');
  assert.deepEqual(
    classifyGmailDispatchOutcome({ ok: false, status: 400 }),
    { action: 'release_claim', status: 400 }
  );
  assert.deepEqual(
    classifyGmailDispatchOutcome({ ok: false, status: 429 }),
    { action: 'release_claim', status: 429 }
  );
  assert.deepEqual(
    classifyGmailDispatchOutcome({ ok: false, status: 500 }),
    { action: 'retain_claim_409', reason: '5xx', status: 500 }
  );
  assert.deepEqual(
    classifyGmailDispatchOutcome({ ok: false, status: 503 }),
    { action: 'retain_claim_409', reason: '5xx', status: 503 }
  );
  assert.deepEqual(
    classifyGmailDispatchOutcome({ networkError: true }),
    { action: 'retain_claim_409', reason: 'network_timeout' }
  );
  assert.deepEqual(
    classifyGmailDispatchOutcome({ ok: true, parseError: true, status: 200 }),
    { action: 'retain_claim_409', reason: 'ambiguous_response', status: 200 }
  );
  assert.deepEqual(
    classifyGmailDispatchOutcome({ ok: true, status: 200 }),
    { action: 'accepted' }
  );

  const migSrc = fs.readFileSync(
    path.resolve('supabase/migrations/20261203013000_add_send_attempt_id_to_crm_email_activities.sql'),
    'utf8'
  );
  assert.ok(migSrc.includes('CREATE UNIQUE INDEX IF NOT EXISTS uq_crm_email_activities_send_attempt_id'));
  assert.ok(migSrc.includes('NEW.send_attempt_id IS NOT NULL'));
});
