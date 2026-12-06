import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { build } from 'esbuild';

let senderIdentityPromise;
async function loadSenderIdentity() {
  if (!senderIdentityPromise) {
    senderIdentityPromise = (async () => {
      const result = await build({
        entryPoints: ['supabase/functions/_shared/senderIdentity.ts'],
        bundle: true,
        write: false,
        format: 'esm',
        platform: 'node',
      });
      return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`);
    })();
  }
  return senderIdentityPromise;
}

let emailFormattingPromise;
async function loadEmailFormatting() {
  if (!emailFormattingPromise) {
    emailFormattingPromise = (async () => {
      const result = await build({
        entryPoints: ['src/utils/emailFormatting.ts'],
        bundle: true,
        write: false,
        format: 'esm',
        platform: 'node',
      });
      return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`);
    })();
  }
  return emailFormattingPromise;
}

test('senderIdentity resolves Sales and Kunal mailbox display names from CRM settings', async () => {
  const { buildSenderDisplayNameMapFromRows, resolveMailboxDisplayName } = await loadSenderIdentity();

  const configured = buildSenderDisplayNameMapFromRows([
    { route: 'sender_sales', sender_display_name: 'Sales (PT. Avira Parama Farma)' },
    { route: 'sender_kunal', sender_display_name: 'Kunal (PT. Avira Parama Farma)' },
  ]);

  // A, C, D: Sales mailbox (quotation, reply, reply-all)
  assert.equal(resolveMailboxDisplayName('sales@avira.co.id', configured), 'Sales (PT. Avira Parama Farma)');
  assert.equal(resolveMailboxDisplayName('sales@sapharmajaya.co.id', configured), 'Sales (PT. Avira Parama Farma)');

  // B, E, F: Kunal mailbox (internal/Kunal emails, India RFQ, China RFQ)
  assert.equal(resolveMailboxDisplayName('kunal@avira.co.id', configured), 'Kunal (PT. Avira Parama Farma)');

  // Sanitization against CR/LF header injection
  const sanitized = buildSenderDisplayNameMapFromRows([
    { route: 'sender_sales', sender_display_name: 'Sales\r\nBcc: evil@example.com' },
  ]);
  assert.equal(resolveMailboxDisplayName('sales@avira.co.id', sanitized), 'Sales Bcc: evil@example.com');
});

test('send-bulk-email constructs RFC 5322 quoted From header for configured ASCII display names', () => {
  const edgeSrc = readFileSync(new URL('../supabase/functions/send-bulk-email/index.ts', import.meta.url), 'utf8');
  assert.match(edgeSrc, /function formatFromHeader\(fromName: string, fromEmail: string\)/);
  assert.match(edgeSrc, /return `"\$\{escaped\}" <\$\{fromEmail\}>`;/);
  assert.match(edgeSrc, /const fromField = formatFromHeader\(fromName, fromEmail\);/);
  assert.match(edgeSrc, /\.in\("route",\s*\["sender_sales",\s*"sender_kunal"\]\)/);
});

test('Email signatures and RFQ templates use configured mailbox display names while keeping company footer intact', async () => {
  const { buildCompanySignature, buildIndiaRfqEmail, buildChinaRfqEmail } = await loadEmailFormatting();

  const company = {
    company_name: 'PT. Avira Parama Farma',
    company_address: 'Jakarta, Indonesia',
    company_email: 'sales@avira.co.id',
    company_phone: '+62 21 555 0100',
  };

  // A. Sales quotation signature
  const salesSig = buildCompanySignature('Sales (PT. Avira Parama Farma)', company);
  assert.match(salesSig, /Sales \(PT\. Avira Parama Farma\)/);
  assert.match(salesSig, /PT\. Avira Parama Farma/);
  assert.match(salesSig, /Jakarta, Indonesia/);
  assert.match(salesSig, /\+62 21 555 0100/);
  assert.match(salesSig, /APIs \| Excipients \| Formulations \| Nutraceuticals \| Herbal Extracts \| Pharma Packaging Solutions \| Technology Transfers/);

  // E. India RFQ uses configured Kunal display name
  const indiaHtml = buildIndiaRfqEmail(
    [{ product_name: 'Zinc Oxide', quantity: '500 kg' }],
    company,
    'Kunal (PT. Avira Parama Farma)'
  );
  assert.match(indiaHtml, /Kunal \(PT\. Avira Parama Farma\)/);
  assert.doesNotMatch(indiaHtml, /Kunal Lunkad/);
  assert.match(indiaHtml, /APIs \| Excipients \| Formulations/);

  // F. China RFQ uses configured Kunal display name
  const chinaHtml = buildChinaRfqEmail(
    [{ product_name: 'Choline Bitartrate', quantity: '325 kg' }],
    company,
    'Kunal (PT. Avira Parama Farma)'
  );
  assert.match(chinaHtml, /Kunal \(PT\. Avira Parama Farma\)/);
  assert.doesNotMatch(chinaHtml, /Kunal Lunkad/);
  assert.match(chinaHtml, /APIs \| Excipients \| Formulations/);
});

test('CRM composers use loadSenderDisplayNames instead of logged-in employee personal name or hardcoded SAPJ Sales Team', () => {
  const composerSrc = readFileSync(new URL('../src/components/crm/GmailLikeComposer.tsx', import.meta.url), 'utf8');
  const quoteModalSrc = readFileSync(new URL('../src/components/crm/KunalCustomerQuoteModal.tsx', import.meta.url), 'utf8');
  const replyModalSrc = readFileSync(new URL('../src/components/crm/KunalInternalReplyModal.tsx', import.meta.url), 'utf8');
  const followUpSrc = readFileSync(new URL('../src/components/crm/CustomerFollowUpModal.tsx', import.meta.url), 'utf8');

  assert.match(composerSrc, /loadSenderDisplayNames/);
  assert.doesNotMatch(composerSrc, /<strong>SAPJ Sales Team<\/strong>/);
  assert.match(composerSrc, /Sending from: \{displaySenderName\} &lt;\{displaySender\}&gt;/);

  assert.match(quoteModalSrc, /loadSenderDisplayNames/);
  assert.match(quoteModalSrc, /const name = displayNames\.sales;/);

  assert.match(replyModalSrc, /loadSenderDisplayNames/);
  assert.match(replyModalSrc, /const name = displayNames\.kunal;/);

  assert.match(followUpSrc, /loadSenderDisplayNames/);
});
