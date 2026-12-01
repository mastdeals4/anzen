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
