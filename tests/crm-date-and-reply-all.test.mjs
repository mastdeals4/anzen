import test from 'node:test';
import assert from 'node:assert/strict';
import ts from 'typescript';
import fs from 'node:fs';
import path from 'node:path';

async function loadTsModule(relPath) {
  const abs = path.resolve(relPath);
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
