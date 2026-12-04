import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  DEFAULT_SENDER_DISPLAY_NAMES,
  normalizeSenderDisplayName,
  resolveMailboxDisplayName,
  buildSenderDisplayNameMapFromRows,
} from '../supabase/functions/_shared/senderIdentity.ts';

test('CRM Sender Display Names — Resolution, Isolation, Persistence & Caller Audit', async (t) => {
  await t.test('1. Default display names match sales@avira.co.id and kunal@avira.co.id', () => {
    assert.equal(DEFAULT_SENDER_DISPLAY_NAMES.sales, 'SAPJ Sales Team');
    assert.equal(DEFAULT_SENDER_DISPLAY_NAMES.kunal, 'Kunal Lunkad');

    const clientSrc = readFileSync(
      new URL('../src/services/sourcingRecipients.ts', import.meta.url),
      'utf8'
    );
    assert.ok(clientSrc.includes("sales: 'SAPJ Sales Team'"));
    assert.ok(clientSrc.includes("kunal: 'Kunal Lunkad'"));

    assert.equal(resolveMailboxDisplayName('sales@avira.co.id'), 'SAPJ Sales Team');
    assert.equal(resolveMailboxDisplayName('SALES@AVIRA.CO.ID'), 'SAPJ Sales Team');
    assert.equal(resolveMailboxDisplayName('sales@sapharmajaya.co.id'), 'SAPJ Sales Team');
    assert.equal(resolveMailboxDisplayName('kunal@avira.co.id'), 'Kunal Lunkad');
    assert.equal(resolveMailboxDisplayName('KUNAL@AVIRA.CO.ID'), 'Kunal Lunkad');
  });

  await t.test('2. Updating configured display names changes subsequent resolution independently', () => {
    const updatedMap = buildSenderDisplayNameMapFromRows([
      { route: 'sender_sales', sender_display_name: 'PT Anzen Commercial Sales' },
      { route: 'sender_kunal', sender_display_name: 'Kunal L. (Pricing)' },
    ]);

    assert.equal(resolveMailboxDisplayName('sales@avira.co.id', updatedMap), 'PT Anzen Commercial Sales');
    assert.equal(resolveMailboxDisplayName('kunal@avira.co.id', updatedMap), 'Kunal L. (Pricing)');

    const onlySalesUpdated = buildSenderDisplayNameMapFromRows([
      { route: 'sender_sales', sender_display_name: 'SAPJ Commercial Desk' },
    ]);
    assert.equal(resolveMailboxDisplayName('sales@avira.co.id', onlySalesUpdated), 'SAPJ Commercial Desk');
    assert.equal(resolveMailboxDisplayName('kunal@avira.co.id', onlySalesUpdated), 'Kunal Lunkad');
  });

  await t.test('3. Whitespace/newline sanitization and blank fallback prevent header injection', () => {
    assert.equal(
      normalizeSenderDisplayName("SAPJ\r\nBcc: evil@attacker.com", 'SAPJ Sales Team'),
      'SAPJ Bcc: evil@attacker.com'
    );
    assert.equal(
      normalizeSenderDisplayName("  Kunal   Lunkad \n ", 'Kunal Lunkad'),
      'Kunal Lunkad'
    );
    assert.equal(normalizeSenderDisplayName('   ', 'SAPJ Sales Team'), 'SAPJ Sales Team');
    assert.equal(normalizeSenderDisplayName(null, 'Kunal Lunkad'), 'Kunal Lunkad');
  });

  await t.test('4. Server gateway (send-bulk-email) always resolves From display name from DB settings and ignores employee personal names', () => {
    const edgeSrc = readFileSync(
      new URL('../supabase/functions/send-bulk-email/index.ts', import.meta.url),
      'utf8'
    );
    assert.ok(
      edgeSrc.includes("in(\"route\", [\"sender_sales\", \"sender_kunal\"])"),
      'send-bulk-email must load sender_sales and sender_kunal from sourcing_email_recipients'
    );
    assert.ok(
      edgeSrc.includes('resolveMailboxDisplayName('),
      'send-bulk-email must resolve display name via resolveMailboxDisplayName'
    );
    assert.ok(
      edgeSrc.includes('fromName: resolvedFromName'),
      'buildEmailMime must receive resolvedFromName rather than client senderName'
    );
    assert.ok(
      !edgeSrc.includes('fromName: senderName'),
      'send-bulk-email must never pass raw client senderName into buildEmailMime'
    );
  });

  await t.test('5. No CRM/Pricing outgoing email caller passes logged-in employee personal name as senderName', () => {
    const filesToAudit = [
      '../src/components/crm/GmailLikeComposer.tsx',
      '../src/components/crm/KunalCustomerQuoteModal.tsx',
      '../src/components/crm/KunalInternalReplyModal.tsx',
      '../src/pages/SourcingOutbox.tsx',
      '../src/pages/PriceRequestDetail.tsx',
    ];
    for (const relPath of filesToAudit) {
      const src = readFileSync(new URL(relPath, import.meta.url), 'utf8');
      assert.ok(!src.includes('senderName: currentUserName'), `${relPath} must not pass currentUserName`);
      assert.ok(!src.includes('senderName: userName'), `${relPath} must not pass userName`);
      assert.ok(!src.includes('senderName: profile?.full_name'), `${relPath} must not pass profile?.full_name`);
    }
  });

  await t.test('6. CRM Settings Email Configuration exposes both editable display name fields', () => {
    const settingsSrc = readFileSync(
      new URL('../src/components/crm/settings/CrmEmailRecipientSettings.tsx', import.meta.url),
      'utf8'
    );
    assert.ok(settingsSrc.includes('Sales Mailbox Display Name'));
    assert.ok(settingsSrc.includes('Kunal Mailbox Display Name'));
    assert.ok(settingsSrc.includes('sales@avira.co.id'));
    assert.ok(settingsSrc.includes('kunal@avira.co.id'));
    assert.ok(settingsSrc.includes('saveSenderDisplayNames('));
  });
});
