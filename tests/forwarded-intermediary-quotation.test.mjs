import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import pg from 'pg';

const { Client } = pg;

function loadEnv() {
  if (!fs.existsSync('.env')) return {};
  return Object.fromEntries(
    fs
      .readFileSync('.env', 'utf8')
      .split('\n')
      .filter((l) => l && !l.startsWith('#') && l.includes('='))
      .map((l) => {
        const i = l.indexOf('=');
        return [l.slice(0, i).trim(), l.slice(i + 1).trim().replace(/^["']|["']$/g, '')];
      })
  );
}

const env = loadEnv();
const dbUrl = process.env.SUPABASE_DB_URL || env.SUPABASE_DB_URL;

function connectPg(rawUrl) {
  const schemeEnd = rawUrl.indexOf('://') + 3;
  const lastAt = rawUrl.lastIndexOf('@');
  const creds = rawUrl.slice(schemeEnd, lastAt);
  const colon = creds.indexOf(':');
  const user = decodeURIComponent(creds.slice(0, colon));
  const password = decodeURIComponent(creds.slice(colon + 1));
  const hostPortDb = rawUrl.slice(lastAt + 1);
  const slash = hostPortDb.indexOf('/');
  const [host, portStr] = hostPortDb.slice(0, slash).split(':');
  const database = hostPortDb.slice(slash + 1);
  return new Client({
    host,
    port: Number(portStr || 5432),
    user,
    password,
    database,
    ssl: { rejectUnauthorized: false },
  });
}

// Pure TS module helpers verified via source + runtime compilation/execution
const validationSrc = fs.readFileSync('src/utils/quotationRecipientValidation.ts', 'utf8');
const extractorSrc = fs.readFileSync('src/utils/emailInquiryExtractor.ts', 'utf8');
const crmPageSrc = fs.readFileSync('src/pages/CRM.tsx', 'utf8');
const postDeliverySrc = fs.readFileSync('src/services/crm/postDeliveryLoggingService.ts', 'utf8');
const composerSrc = fs.readFileSync('src/components/crm/GmailLikeComposer.tsx', 'utf8');
const quoteModalSrc = fs.readFileSync('src/components/crm/KunalCustomerQuoteModal.tsx', 'utf8');

// Helper: load TypeScript modules via Vite's esbuild (already in node_modules)
import { transformSync } from 'esbuild';

function loadTsModule(filePath, mocks = {}) {
  const abs = fs.realpathSync(filePath);
  const raw = fs.readFileSync(abs, 'utf8');
  // Strip local relative imports that we mock or inline
  let code = raw;
  for (const [spec, replacement] of Object.entries(mocks)) {
    code = code.replace(
      new RegExp(`import\\s+\\{([^}]+)\\}\\s+from\\s+['"]${spec}['"];?`, 'g'),
      `const {$1} = globalThis.__tsMocks['${spec}'];`
    );
  }
  const out = transformSync(code, { loader: 'ts', format: 'cjs' });
  const mod = { exports: {} };
  const fn = new Function('exports', 'module', 'require', out.code);
  fn(mod.exports, mod, () => ({}));
  return mod.exports;
}

const dupDetectionMod = loadTsModule('src/utils/duplicateQuoteDetection.ts');
globalThis.__tsMocks = {
  './duplicateQuoteDetection': dupDetectionMod,
};
const recipientValMod = loadTsModule('src/utils/quotationRecipientValidation.ts', {
  './duplicateQuoteDetection': dupDetectionMod,
});
const extractorMod = loadTsModule('src/utils/emailInquiryExtractor.ts', {
  './duplicateQuoteDetection': dupDetectionMod,
});

test('1. Forwarded email WITH original customer trail extracts end-customer contact and preserves intermediary separately', () => {
  const extracted = extractorMod.extractInquiryFromEmail({
    emailSubject: 'Fwd: Inquiry PEG 1000 - PT. Mahakam Beta Farma',
    fromEmail: 'aanvi@anzen.co.in',
    fromName: 'Aanvi Pasari',
    emailBody: [
      'Hi Kunal, please quote for Mahakam.',
      '',
      '---------- Forwarded message ---------',
      'From: Adam Setiono <adam.setiono@mbf.co.id>',
      'Date: Thu, Dec 4, 2026 at 10:00 AM',
      'Subject: Inquiry PEG 1000',
      '',
      'Dear Aanvi,',
      'Company: PT. Mahakam Beta Farma',
      'Product: PEG 1000',
      'Quantity: 500 kg',
      'Specification: USP',
    ].join('\n'),
  });

  assert.equal(extracted.hasForwardedTrail, true);
  assert.equal(extracted.contactEmail, 'adam.setiono@mbf.co.id');
  assert.equal(extracted.contactPerson, 'Adam Setiono');
  assert.equal(extracted.intermediaryEmail, 'aanvi@anzen.co.in');
  assert.equal(extracted.intermediaryName, 'Aanvi Pasari');
  assert.match(extracted.companyName, /Mahakam Beta Farma/i);
  assert.equal(extracted.productName, 'PEG 1000');
});

test('2. Forwarded email WITHOUT original trail keeps end-customer company, does not invent customer email, and preserves Aanvi as intermediary', () => {
  const extracted = extractorMod.extractInquiryFromEmail({
    emailSubject: 'Re: Sourcing - Alternatif',
    fromEmail: 'aanvi@anzen.co.in',
    fromName: 'Aanvi Pasari',
    emailBody: [
      'Hi Kunal,',
      'Please quote for PT. Mahakam Beta Farma:',
      'Product: PEG 3350',
      'Quantity: 500 kg',
      'Specification: USP',
    ].join('\n'),
  });

  assert.equal(extracted.contactEmail, '');
  assert.equal(extracted.intermediaryEmail, 'aanvi@anzen.co.in');
  assert.equal(extracted.intermediaryName, 'Aanvi Pasari');
  assert.match(extracted.companyName, /Mahakam Beta Farma/i);
  assert.notEqual(extracted.companyName, 'Aanvi Pasari');
});

test('3. Recipient validation: customer contact, linked intermediary, and unlinked internal rejection', () => {
  const mahakamInquiry = {
    id: 'inq-peg-1000',
    company_name: 'PT. Mahakam Beta Farma',
    contact_email: '',
    source_email_from: 'aanvi@anzen.co.in',
    source_email_from_name: 'Aanvi Pasari',
  };

  // Linked authorised intermediary on internal domain -> AUTHORISED
  const linkedIntermediaryAuth = recipientValMod.evaluateInquiryQuotationAuthorization(
    ['aanvi@anzen.co.in'],
    mahakamInquiry
  );
  assert.equal(linkedIntermediaryAuth.authorized, true);
  assert.equal(linkedIntermediaryAuth.reason, 'linked_intermediary');

  // Arbitrary unlinked Anzen or Shubham internal recipient -> NOT AUTHORISED
  const arbitraryAnzen = recipientValMod.evaluateInquiryQuotationAuthorization(
    ['other.person@anzen.co.in'],
    mahakamInquiry
  );
  assert.equal(arbitraryAnzen.authorized, false);
  assert.equal(arbitraryAnzen.reason, 'unauthorised');

  const arbitraryShubham = recipientValMod.evaluateInquiryQuotationAuthorization(
    ['sonal@shubham.co.in'],
    mahakamInquiry
  );
  assert.equal(arbitraryShubham.authorized, false);

  // Direct end-customer contact -> AUTHORISED
  const directCustomerAuth = recipientValMod.evaluateInquiryQuotationAuthorization(
    ['adam.setiono@mbf.co.id'],
    {
      ...mahakamInquiry,
      contact_email: 'adam.setiono@mbf.co.id',
    }
  );
  assert.equal(directCustomerAuth.authorized, true);
  assert.equal(directCustomerAuth.reason, 'customer_contact');

  // classifyCustomerQuoteDelivery recognises linked intermediary as confirmed when passed
  const deliveryConfirmed = dupDetectionMod.classifyCustomerQuoteDelivery(
    [
      {
        inquiry_id: 'inq-peg-1000',
        email_type: 'sent',
        to_email: ['aanvi@anzen.co.in'],
        subject: 'Re: Sourcing - Alternatif',
      },
    ],
    new Set(['aanvi@anzen.co.in'])
  );
  assert.equal(deliveryConfirmed, 'confirmed');

  // Unlinked internal recipient remains internal_only
  const deliveryInternalOnly = dupDetectionMod.classifyCustomerQuoteDelivery(
    [
      {
        inquiry_id: 'inq-peg-1000',
        email_type: 'sent',
        to_email: ['sonal@shubham.co.in'],
        subject: 'Re: Sourcing - Alternatif',
      },
    ],
    new Set(['aanvi@anzen.co.in'])
  );
  assert.equal(deliveryInternalOnly, 'internal_only');
});

test('4. Source & UI guards: per-inquiry authorization, link_type, no contradictory modal behavior, and CRM source_email_id persistence', () => {
  // CRM.tsx ensures crm_email_inbox fallback + email_inquiry_links for all multi-product rows
  assert.match(crmPageSrc, /allCreatedInquiryIds\.map\(/);
  assert.match(crmPageSrc, /Ensure a crm_email_inbox provenance row exists/);

  // postDeliveryLoggingService evaluates authorization per inquiry (not one global boolean)
  assert.match(postDeliverySrc, /const isInquiryAuthorized = \(inq: DurableInquiryTarget\): boolean =>/);
  assert.match(postDeliverySrc, /evaluateInquiryQuotationAuthorization\(ctx\.toList, inq\)\.authorized/);

  // Both GmailLikeComposer and KunalCustomerQuoteModal use evaluateInquiryQuotationAuthorization & link_type customer_quote
  assert.match(composerSrc, /evaluateInquiryQuotationAuthorization\(ctx\.toList/);
  assert.match(composerSrc, /Replying to \{handlerLabel\} — handling contact for/);
  assert.match(quoteModalSrc, /evaluateInquiryQuotationAuthorization\(toList/);
  assert.match(quoteModalSrc, /link_type: recipientAuth\.authorized \? 'customer_quote' : 'customer_inquiry'/);
  assert.match(quoteModalSrc, /Replying to \{handlerLabel\} — handling contact for/);
  assert.doesNotMatch(quoteModalSrc, /link_type: 'generic'/);
  assert.ok(validationSrc.includes('evaluateInquiryQuotationAuthorization'));
});

test('5. Live Outbox RPC Integration (rolled back): 5-product PEG send to aanvi@anzen.co.in marks 3 quoted and keeps 2 pending; retries are idempotent', { skip: !dbUrl }, async () => {
  const client = connectPg(dbUrl);
  await client.connect();
  try {
    await client.query('BEGIN');

    // Create 5 disposable inquiries + 1 outbox row inside a rolled-back transaction
    const inqIds = [];
    for (const [idx, prod] of [
      'PEG 1000',
      'PEG 1500',
      'PEG 3350',
      'AMMONIUM NONOXYNOL-4 SULFATE',
      'AURIC ACID DIETHANOLAMIDE',
    ].entries()) {
      const { rows: [row] } = await client.query(
        `INSERT INTO crm_inquiries (
          inquiry_number, product_name, company_name, quantity,
          quote_status, price_quoted, status
        ) VALUES ($1, $2, 'PT. Mahakam Beta Farma', '500 kg', 'not_sent', false, 'new')
        RETURNING id`,
        [`INQ-TEST-MBF-${idx + 1}`, prod]
      );
      inqIds.push(row.id);
    }

    const quotedIds = inqIds.slice(0, 3);
    const pendingIds = inqIds.slice(3, 5);
    const { rows: [actor] } = await client.query(`SELECT id FROM user_profiles LIMIT 1`);
    const { rows: [outbox] } = await client.query(
      `INSERT INTO crm_email_delivery_outbox (
        send_attempt_id, gmail_message_id, gmail_thread_id, sender_mailbox,
        to_emails, subject, body, mode, is_customer_directed,
        inquiry_ids, quoted_inquiry_ids, pending_inquiry_ids,
        delivered_at, crm_logging_status, created_by
      ) VALUES (
        'test-peg-attempt-001', 'gmail-msg-peg-001', 'gmail-thr-peg-001', 'sales@avira.co.id',
        ARRAY['aanvi@anzen.co.in'], 'Re: Sourcing - Alternatif', '<p>Quotation</p>', 'price', true,
        $1::uuid[], $2::uuid[], $3::uuid[],
        now(), 'pending', $4::uuid
      ) RETURNING id`,
      [inqIds, quotedIds, pendingIds, actor?.id || null]
    );

    // Run outbox processor once
    const { rows: [run1] } = await client.query(
      `SELECT * FROM process_crm_email_delivery_outbox($1::uuid)`,
      [outbox.id]
    );
    assert.equal(run1.status, 'completed', run1.error_message || 'outbox run 1 should complete');

    // Run outbox processor a second time (retry idempotency)
    const { rows: [run2] } = await client.query(
      `SELECT * FROM process_crm_email_delivery_outbox($1::uuid)`,
      [outbox.id]
    );
    assert.equal(run2.status, 'completed', run2.error_message || 'outbox run 2 should remain completed');

    const { rows: afterInqs } = await client.query(
      `SELECT id, product_name, quote_status, price_quoted, price_sent_at, quote_sent_at, status
       FROM crm_inquiries WHERE id = ANY($1::uuid[])`,
      [inqIds]
    );
    for (const qId of quotedIds) {
      const r = afterInqs.find((x) => x.id === qId);
      assert.equal(r.quote_status, 'sent');
      assert.equal(r.price_quoted, true);
      assert.ok(r.price_sent_at);
      assert.ok(r.quote_sent_at);
      assert.equal(r.status, 'price_quoted');
    }
    for (const pId of pendingIds) {
      const r = afterInqs.find((x) => x.id === pId);
      assert.equal(r.quote_status, 'not_sent');
      assert.equal(r.price_quoted, false);
      assert.equal(r.price_sent_at, null);
      assert.equal(r.status, 'new');
    }

    // Verify link_type and no duplicate timeline entries after retry
    const { rows: links } = await client.query(
      `SELECT inquiry_id, link_type FROM email_inquiry_links WHERE inquiry_id = ANY($1::uuid[])`,
      [inqIds]
    );
    assert.equal(links.length, 5);
    for (const qId of quotedIds) {
      assert.equal(links.find((l) => l.inquiry_id === qId)?.link_type, 'customer_quote');
    }
    for (const pId of pendingIds) {
      assert.equal(links.find((l) => l.inquiry_id === pId)?.link_type, 'customer_inquiry');
    }

    const { rows: timeline } = await client.query(
      `SELECT inquiry_id FROM crm_inquiry_timeline WHERE inquiry_id = ANY($1::uuid[])`,
      [inqIds]
    );
    assert.equal(timeline.length, 5, 'exactly 1 timeline entry per inquiry even after retry');

    await client.query('ROLLBACK');
  } finally {
    await client.end();
  }
});

test('6. Live DB State: INQ-26-0155.1-5 preserve source_email_id and accurate 3-quoted / 2-pending statuses', { skip: !dbUrl }, async () => {
  const client = connectPg(dbUrl);
  await client.connect();
  try {
    const { rows } = await client.query(
      `SELECT inquiry_number, source_email_id, quote_status, price_quoted, status
       FROM crm_inquiries
       WHERE inquiry_number LIKE 'INQ-26-0155.%'
       ORDER BY inquiry_number`
    );
    assert.equal(rows.length, 5);
    for (const r of rows) {
      assert.equal(r.source_email_id, '1ffa1747-f231-4aef-b319-81cd8608f390');
    }
    assert.equal(rows[0].quote_status, 'not_sent');
    assert.equal(rows[1].quote_status, 'not_sent');
    assert.equal(rows[2].quote_status, 'sent');
    assert.equal(rows[3].quote_status, 'sent');
    assert.equal(rows[4].quote_status, 'sent');
  } finally {
    await client.end();
  }
});
