import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { build } from 'esbuild';

async function loadEngine() {
  const abs = path.resolve('src/utils/crmFollowupEngine.ts');
  const result = await build({
    entryPoints: [abs],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
  });
  return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`);
}

const engine = await loadEngine();

test('Scenario 1, 2 & 3: 1 inquiry with 200 products quoted, 10 ordered (Won), 190 stay open for follow-up', () => {
  const refNow = '2026-12-03T10:00:00+07:00';
  const parentInquiry = {
    id: 'inq-200',
    inquiry_number: 'INQ-26-0200',
    company_name: 'PT Mega Farma',
    inquiry_date: '2026-11-20',
    created_at: '2026-11-20T08:00:00Z',
    status: 'new',
    pipeline_status: 'follow_up',
    has_items: true,
    assigned_to: 'sales-1',
  };

  const items = Array.from({ length: 200 }, (_, idx) => {
    const isWon = idx < 10;
    return {
      id: `item-${idx + 1}`,
      parent_inquiry_id: 'inq-200',
      inquiry_number: `INQ-26-0200.${idx + 1}`,
      product_name: `API Product ${idx + 1}`,
      quantity: '100 kg',
      offered_price: 25 + idx,
      offered_price_currency: 'USD',
      quote_status: isWon ? 'won' : 'sent',
      quote_sent_at: '2026-12-01T14:00:00+07:00',
      won_at: isWon ? '2026-12-03T09:00:00+07:00' : null,
      converted_to_order_id: isWon ? `so-${idx + 1}` : null,
    };
  });

  const opps = engine.buildProductOpportunities({
    inquiries: [parentInquiry],
    inquiryItems: items,
    referenceNow: refNow,
  });

  assert.equal(opps.length, 200);
  const won = opps.filter((o) => o.salesStatus === 'won');
  const openFollowups = engine.getPendingQuotationsRegister({ opportunities: opps });
  const metrics = engine.computeOwnerDashboardMetrics({
    inquiries: [parentInquiry],
    opportunities: opps,
  });

  assert.equal(won.length, 10);
  assert.equal(openFollowups.length, 190);
  assert.ok(openFollowups.every((o) => o.daysWaiting === 2));
  assert.equal(metrics.quotedProductsCount, 200);
  assert.equal(metrics.convertedProductsCount, 10);
  assert.equal(metrics.awaitingResponseCount, 190);
});

test('Scenario 4: Draft quotation & internal sourcing never count as submitted', () => {
  const refNow = '2026-12-03T10:00:00+07:00';
  const inquiries = [
    {
      id: 'inq-draft',
      inquiry_number: 'INQ-26-0201',
      company_name: 'PT Draft',
      product_name: 'Draft API',
      quote_status: 'draft',
      price_sent_at: '2026-11-28T10:00:00+07:00',
      created_at: '2026-11-25T10:00:00+07:00',
    },
    {
      id: 'inq-sourcing',
      inquiry_number: 'INQ-26-0202',
      company_name: 'PT Sourcing',
      product_name: 'Sourcing API',
      quote_status: 'not_sent',
      source_status: 'sent',
      last_sourcing_sent_at: '2026-11-25T10:00:00+07:00',
      created_at: '2026-11-25T10:00:00+07:00',
    },
  ];

  const opps = engine.buildProductOpportunities({ inquiries, referenceNow: refNow });
  const register = engine.getPendingQuotationsRegister({ opportunities: opps });

  assert.equal(register.length, 0);
  assert.equal(opps[0].salesStatus, 'new');
  assert.equal(opps[1].salesStatus, 'sourcing');
});

test('Scenario 5: Quotation sent today has daysWaiting = 0 and appears starting tomorrow', () => {
  const inquiry = {
    id: 'inq-today',
    inquiry_number: 'INQ-26-0203',
    company_name: 'PT Today',
    product_name: 'Today API',
    quote_status: 'sent',
    quote_sent_at: '2026-12-03T11:30:00+07:00',
    created_at: '2026-11-20T09:00:00+07:00', // inquiry created 13 days earlier!
  };

  const sameDayOpps = engine.buildProductOpportunities({
    inquiries: [inquiry],
    referenceNow: '2026-12-03T18:00:00+07:00',
  });
  assert.equal(sameDayOpps[0].daysWaiting, 0);
  assert.equal(sameDayOpps[0].salesStatus, 'quoted');
  assert.equal(engine.getPendingQuotationsRegister({ opportunities: sameDayOpps }).length, 0);

  const nextDayOpps = engine.buildProductOpportunities({
    inquiries: [inquiry],
    referenceNow: '2026-12-04T09:00:00+07:00',
  });
  assert.equal(nextDayOpps[0].daysWaiting, 1);
  assert.equal(nextDayOpps[0].salesStatus, 'follow_up_due');
  assert.equal(engine.getPendingQuotationsRegister({ opportunities: nextDayOpps }).length, 1);
});

test('Scenario 6: Revised and resent quotation updates follow-up age from latest submission', () => {
  const inquiry = {
    id: 'inq-revised',
    inquiry_number: 'INQ-26-0204',
    company_name: 'PT Revised',
    product_name: 'Revised API',
    quote_status: 'sent',
    quote_sent_at: '2026-12-02T15:00:00+07:00', // revised & resent Dec 2 (was Nov 23)
    price_sent_at: '2026-11-23T10:00:00+07:00',
  };

  const opps = engine.buildProductOpportunities({
    inquiries: [inquiry],
    referenceNow: '2026-12-03T10:00:00+07:00',
  });
  assert.equal(opps[0].daysWaiting, 1);
});

test('Scenario 7: Explicit Lost leaves pending register while retaining history', () => {
  const inquiry = {
    id: 'inq-lost',
    inquiry_number: 'INQ-26-0205',
    company_name: 'PT Lost',
    product_name: 'Lost API',
    quote_status: 'lost',
    pipeline_status: 'lost',
    quote_sent_at: '2026-11-23T10:00:00+07:00',
    lost_reason: 'Competitor lower price',
    lost_at: '2026-12-02T10:00:00+07:00',
  };

  const opps = engine.buildProductOpportunities({
    inquiries: [inquiry],
    referenceNow: '2026-12-03T10:00:00+07:00',
  });
  assert.equal(opps[0].salesStatus, 'lost');
  assert.equal(opps[0].lostReason, 'Competitor lower price');
  assert.equal(engine.getPendingQuotationsRegister({ opportunities: opps }).length, 0);
});

test('Scenario 8: Multiple salespeople & sibling .1/.2 inquiries filter independently', () => {
  const refNow = '2026-12-03T10:00:00+07:00';
  const inquiries = [
    {
      id: 'sib-1',
      inquiry_number: 'INQ-26-0145.1',
      company_name: 'PT Novell',
      product_name: 'API 1',
      has_items: true, // Note: production has has_items=true on .1 sibling rows with 0 crm_inquiry_items
      quote_status: 'sent',
      quote_sent_at: '2026-12-01T10:00:00+07:00',
      assigned_to: 'sales-a',
    },
    {
      id: 'sib-2',
      inquiry_number: 'INQ-26-0145.2',
      company_name: 'PT Novell',
      product_name: 'API 2',
      has_items: true,
      quote_status: 'sent',
      quote_sent_at: '2026-11-28T10:00:00+07:00',
      assigned_to: 'sales-b',
    },
  ];

  const opps = engine.buildProductOpportunities({
    inquiries,
    inquiryItems: [],
    referenceNow: refNow,
  });

  const regA = engine.getPendingQuotationsRegister({ opportunities: opps, assignedTo: 'sales-a' });
  const regB = engine.getPendingQuotationsRegister({ opportunities: opps, assignedTo: 'sales-b' });

  assert.equal(regA.length, 1);
  assert.equal(regA[0].daysWaiting, 2);
  assert.equal(regB.length, 1);
  assert.equal(regB[0].daysWaiting, 5);
});

test('Scenario 9: Unverified legacy quote_status or supplier-sourcing records are excluded when verifiedCustomerQuoteInquiryIds is enforced', () => {
  const refNow = '2026-12-03T10:00:00+07:00';
  const inquiries = [
    {
      id: 'verified-quote',
      inquiry_number: 'INQ-26-0143',
      company_name: 'PT Erela',
      product_name: 'OXOMEMAZINE HYDROCHLORIDE',
      quote_status: 'sent',
      quote_sent_at: '2026-12-01T16:52:31+00:00',
    },
    {
      id: 'sourcing-only',
      inquiry_number: 'INQ-26-0036',
      company_name: 'PT Mahakam',
      product_name: 'BACLOFEN',
      quote_status: 'sent',
      quote_sent_at: '2026-04-21T06:55:19+00:00',
      last_sourcing_sent_at: '2026-07-27T10:00:00+00:00',
    },
    {
      id: 'legacy-unverified',
      inquiry_number: 'INQ-25-0045.1',
      company_name: 'PT Erela',
      product_name: 'Ranitidine HCl',
      quote_status: 'sent',
      quote_sent_at: '2025-12-31T03:25:00+00:00',
    },
  ];

  const opps = engine.buildProductOpportunities({
    inquiries,
    verifiedCustomerQuoteInquiryIds: new Set(['verified-quote']),
    referenceNow: refNow,
  });

  const register = engine.getPendingQuotationsRegister({ opportunities: opps });
  assert.equal(register.length, 1);
  assert.equal(register[0].inquiryNumber, 'INQ-26-0143');
});

test('Scenario 10: Follow-up thread resolution excludes mailer-daemon / bounce and picks original customer quotation', async () => {
  const res = await build({
    entryPoints: [path.resolve('src/utils/resolveInquiryReplyContext.ts')],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
  });
  const replyMod = await import(`data:text/javascript;base64,${Buffer.from(res.outputFiles[0].text).toString('base64')}`);

  assert.equal(replyMod.isAutomatedSystemAddress('mailer-daemon@googlemail.com'), true);
  assert.equal(replyMod.isAutomatedSystemAddress('purchasing.bahanaktif@erela.id'), false);
  assert.equal(
    replyMod.isBounceOrNotificationMessage({
      from: 'Mail Delivery Subsystem <mailer-daemon@googlemail.com>',
      subject: 'Delivery Status Notification (Delay)',
    }),
    true
  );

  // PT Erela (INQ-26-0143) exact records + an extra supplier/bounce distraction
  const resolved = replyMod.selectOriginalCustomerQuotationEmail({
    sentActivities: [
      {
        id: 'bounce-1',
        from_email: 'mailer-daemon@googlemail.com',
        to_email: ['aanvi@anzen.co.in'],
        subject: 'Delivery Status Notification (Delay)',
        gmail_message_id: 'bounce-msg',
        gmail_thread_id: '1a21c558bf008ad4',
      },
      {
        id: '7d3c7bcf-90f6-4a71-ace5-ca1e6308c107',
        from_email: 'sales@avira.co.id',
        to_email: ['purchasing.bahanaktif@erela.id'],
        cc_email: ['otniel@erela.id', 'dessy.ys@erela.id', 'aanvi@anzen.in', 'kunal@avira.co.id'],
        bcc_email: [],
        subject: 'Re: Oxomemazine',
        gmail_message_id: '1a23285a9430c761',
        gmail_thread_id: '1a21c558bf008ad4',
      },
    ],
    customerQuoteLinks: [{ gmail_message_id: '1a23285a9430c761', gmail_thread_id: '1a21c558bf008ad4' }],
  });

  assert.equal(resolved.found, true);
  assert.deepEqual(resolved.to, ['purchasing.bahanaktif@erela.id']);
  assert.deepEqual(resolved.cc, ['otniel@erela.id', 'dessy.ys@erela.id', 'aanvi@anzen.in']);
  assert.equal(resolved.subject, 'Re: Oxomemazine');
  assert.equal(resolved.threadId, '1a21c558bf008ad4');

  // Missing original quote stops safely
  const missing = replyMod.selectOriginalCustomerQuotationEmail({
    sentActivities: [],
    customerQuoteLinks: [],
  });
  assert.equal(missing.found, false);
  assert.equal(missing.to.length, 0);
});

test('Scenario 11: Follow-up History counts only sent reminders, excludes initial quote/drafts, and deduplicates Gmail messages', () => {
  const historyMap = engine.buildFollowUpHistoryByInquiry({
    timelineRows: [
      {
        id: 't0',
        inquiry_id: 'inq-h1',
        event_title: 'Quotation email sent',
        event_description: 'Subject: Quotation Oxomemazine',
        related_email_id: 'email-quote',
        event_timestamp: '2026-12-01T09:00:00.000Z',
      },
      {
        id: 't1',
        inquiry_id: 'inq-h1',
        event_title: 'Follow-up reminder email sent',
        event_description: 'Subject: Re: Oxomemazine',
        related_email_id: 'email-fu1',
        performed_by: 'u1',
        event_timestamp: '2026-12-03T04:00:00.000Z',
      },
      {
        id: 't1-dup',
        inquiry_id: 'inq-h1',
        event_title: 'Follow-up reminder email sent',
        event_description: 'Subject: Re: Oxomemazine',
        related_email_id: 'email-fu1-dup',
        performed_by: 'u1',
        event_timestamp: '2026-12-03T04:00:05.000Z',
      },
      {
        id: 't2',
        inquiry_id: 'inq-h1',
        event_title: 'Follow-up reminder email sent',
        event_description: 'Subject: Re: Oxomemazine (2nd reminder)',
        related_email_id: 'email-fu2',
        performed_by: 'u1',
        event_timestamp: '2026-12-07T08:15:00.000Z',
      },
      {
        id: 't-draft',
        inquiry_id: 'inq-h1',
        event_title: 'Follow-up reminder email sent',
        event_description: 'Subject: Draft',
        related_email_id: 'email-draft',
        event_timestamp: '2026-12-08T08:00:00.000Z',
      },
    ],
    activityLogRows: [
      {
        id: 'a1',
        inquiry_id: 'inq-h1',
        activity_title: 'Follow-up reminder email sent',
        activity_description: 'Subject: Re: Oxomemazine',
        activity_date: '2026-12-03T04:00:00.000Z',
        created_by: 'u1',
      },
    ],
    emailActivities: [
      {
        id: 'email-quote',
        inquiry_id: 'inq-h1',
        email_type: 'sent',
        subject: 'Quotation Oxomemazine',
        to_email: ['buyer@erela.id'],
        sent_date: '2026-12-01T09:00:00.000Z',
        gmail_message_id: 'msg-quote',
        gmail_thread_id: 'thr-1',
        created_by: 'u1',
      },
      {
        id: 'email-fu1',
        inquiry_id: 'inq-h1',
        email_type: 'sent',
        subject: 'Re: Oxomemazine',
        to_email: ['buyer@erela.id'],
        sent_date: '2026-12-03T04:00:00.000Z',
        gmail_message_id: 'msg-fu1',
        gmail_thread_id: 'thr-1',
        created_by: 'u1',
      },
      {
        id: 'email-fu1-dup',
        inquiry_id: 'inq-h1',
        email_type: 'sent',
        subject: 'Re: Oxomemazine',
        to_email: ['buyer@erela.id'],
        sent_date: '2026-12-03T04:00:05.000Z',
        gmail_message_id: 'msg-fu1',
        gmail_thread_id: 'thr-1',
        created_by: 'u1',
      },
      {
        id: 'email-fu2',
        inquiry_id: 'inq-h1',
        email_type: 'sent',
        subject: 'Re: Oxomemazine (2nd reminder)',
        to_email: ['buyer@erela.id'],
        sent_date: '2026-12-07T08:15:00.000Z',
        gmail_message_id: 'msg-fu2',
        gmail_thread_id: 'thr-1',
        created_by: 'u1',
      },
      {
        id: 'email-draft',
        inquiry_id: 'inq-h1',
        email_type: 'draft',
        subject: 'Draft',
        to_email: ['buyer@erela.id'],
        sent_date: '2026-12-08T08:00:00.000Z',
        gmail_message_id: null,
        gmail_thread_id: 'thr-1',
        created_by: 'u1',
      },
    ],
    senderNameById: new Map([['u1', 'Zara']]),
  });

  const entries = historyMap.get('inq-h1') || [];
  assert.equal(entries.length, 2);
  assert.equal(entries[0].sequenceNumber, 1);
  assert.equal(entries[0].dateFormatted, '03 Dec 2026');
  assert.equal(entries[0].sentByName, 'Zara');
  assert.equal(entries[1].sequenceNumber, 2);
  assert.equal(entries[1].dateFormatted, '07 Dec 2026');
  assert.equal(entries[1].gmailMessageId, 'msg-fu2');
  assert.equal((historyMap.get('inq-none') || []).length, 0);

  // Two genuine distinct Gmail messages sent 20 seconds apart must NOT be merged
  const rapidMap = engine.buildFollowUpHistoryByInquiry({
    timelineRows: [
      {
        id: 'tr1',
        inquiry_id: 'inq-rapid',
        event_title: 'Follow-up reminder email sent',
        related_email_id: 'er1',
        event_timestamp: '2026-12-03T04:00:00.000Z',
      },
      {
        id: 'tr2',
        inquiry_id: 'inq-rapid',
        event_title: 'Follow-up reminder email sent',
        related_email_id: 'er2',
        event_timestamp: '2026-12-03T04:00:20.000Z',
      },
    ],
    emailActivities: [
      {
        id: 'er1',
        inquiry_id: 'inq-rapid',
        email_type: 'sent',
        subject: 'Follow-up A',
        to_email: ['buyer@erela.id'],
        sent_date: '2026-12-03T04:00:00.000Z',
        gmail_message_id: 'msg-rapid-1',
        gmail_thread_id: 'thr-rapid',
        created_by: 'u1',
      },
      {
        id: 'er2',
        inquiry_id: 'inq-rapid',
        email_type: 'sent',
        subject: 'Follow-up B',
        to_email: ['buyer@erela.id'],
        sent_date: '2026-12-03T04:00:20.000Z',
        gmail_message_id: 'msg-rapid-2',
        gmail_thread_id: 'thr-rapid',
        created_by: 'u1',
      },
    ],
  });
  assert.equal((rapidMap.get('inq-rapid') || []).length, 2);
});
