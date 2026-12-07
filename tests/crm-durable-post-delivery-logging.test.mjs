import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { build } from 'esbuild';

let svcPromise;
async function loadService() {
  if (!svcPromise) {
    svcPromise = (async () => {
      // Polyfill browser globals for Node test environment
      const store = new Map();
      globalThis.localStorage = {
        getItem: (k) => (store.has(k) ? store.get(k) : null),
        setItem: (k, v) => store.set(k, String(v)),
        removeItem: (k) => store.delete(k),
      };
      if (!globalThis.window) {
        globalThis.window = {
          dispatchEvent: () => true,
          addEventListener: () => {},
          removeEventListener: () => {},
        };
      }
      if (!globalThis.CustomEvent) {
        globalThis.CustomEvent = class CustomEvent {
          constructor(type, init) {
            this.type = type;
            this.detail = init?.detail;
          }
        };
      }
      const res = await build({
        entryPoints: ['src/services/crm/postDeliveryLoggingService.ts'],
        bundle: true,
        write: false,
        format: 'esm',
        platform: 'node',
      });
      return import(`data:text/javascript;base64,${Buffer.from(res.outputFiles[0].text).toString('base64')}`);
    })();
  }
  return svcPromise;
}

function createMockSupabase(options = {}) {
  const inserted = {
    links: [],
    campaigns: [],
    recipients: [],
    activities: [],
    timeline: [],
    logs: [],
    updates: [],
    outboxUpserts: [],
    rpcCalls: [],
  };
  let failNextActivity = options.failFirstActivity ?? false;
  let rpcStatuses = Array.isArray(options.rpcStatuses) ? [...options.rpcStatuses] : ['completed'];

  const client = {
    inserted,
    async rpc(fnName, params) {
      inserted.rpcCalls.push({ fnName, params });
      if (fnName === 'process_crm_email_delivery_outbox') {
        const nextStatus = rpcStatuses.length > 0 ? rpcStatuses.shift() : 'completed';
        return {
          data: [
            {
              outbox_id: params?.p_outbox_id || 'outbox-recovered-1',
              status: nextStatus,
              error_message: nextStatus === 'completed' ? null : 'Transient DB lock',
            },
          ],
          error: null,
        };
      }
      return { data: null, error: null };
    },
    from(table) {
      return {
        upsert(payload, opts) {
          if (table === 'crm_email_delivery_outbox') {
            inserted.outboxUpserts.push({ payload, opts });
            return {
              select: () => ({
                maybeSingle: async () => ({
                  data: { id: `outbox-migrated-${inserted.outboxUpserts.length}` },
                  error: null,
                }),
              }),
            };
          }
          return {
            select: () => ({
              maybeSingle: async () => ({ data: null, error: null }),
            }),
          };
        },
        select() {
          return {
            eq() {
              return {
                eq() {
                  return { limit: async () => ({ data: [] }) };
                },
                limit: async () => ({ data: [] }),
              };
            },
          };
        },
        insert(payload) {
          const rows = Array.isArray(payload) ? payload : [payload];
          if (table === 'email_inquiry_links') {
            inserted.links.push(...rows);
            return Promise.resolve({ error: null });
          }
          if (table === 'bulk_email_campaigns') {
            inserted.campaigns.push(...rows);
            return {
              select: () => ({
                single: async () => ({ data: { id: 'camp-1' }, error: null }),
              }),
            };
          }
          if (table === 'bulk_email_recipients') {
            inserted.recipients.push(...rows);
            return Promise.resolve({ error: null });
          }
          if (table === 'crm_email_activities') {
            if (failNextActivity) {
              failNextActivity = false;
              return {
                select: () => ({
                  maybeSingle: async () => ({ data: null, error: { message: 'Transient DB timeout' } }),
                }),
              };
            }
            // Enforce composite unique key (gmail_message_id, inquiry_id)
            for (const r of rows) {
              const dup = inserted.activities.some(
                (a) => a.gmail_message_id && a.gmail_message_id === r.gmail_message_id && a.inquiry_id === r.inquiry_id
              );
              if (dup) {
                return {
                  select: () => ({
                    maybeSingle: async () => ({ data: null, error: { code: '23505', message: 'duplicate key' } }),
                  }),
                };
              }
            }
            inserted.activities.push(...rows);
            return {
              select: () => ({
                maybeSingle: async () => ({ data: { id: `act-${inserted.activities.length}` }, error: null }),
              }),
            };
          }
          if (table === 'crm_inquiry_timeline') {
            inserted.timeline.push(...rows);
            return Promise.resolve({ error: null });
          }
          if (table === 'crm_activity_logs') {
            inserted.logs.push(...rows);
            return Promise.resolve({ error: null });
          }
          return Promise.resolve({ error: null });
        },
        update(patch) {
          return {
            eq: async (_col, id) => {
              inserted.updates.push({ table, id, patch });
              return { error: null };
            },
          };
        },
      };
    },
  };
  return client;
}

test('Cases E, F, G: Internal-only emails never mark quote sent; consolidated partial updates quoted only', async () => {
  const svc = await loadService();

  // Case E: Authoritative customer email matching (never infer from domain alone)
  assert.equal(
    svc.isCustomerDirectedQuotation(
      ['aanvi@anzen.co.in', 'kunal@sapharmajaya.co.id'],
      [{ contact_email: 'adam.setiono@mbf.co.id' }]
    ),
    false,
    'Internal-only recipients must NOT be treated as customer quotation'
  );
  assert.equal(
    svc.isCustomerDirectedQuotation(
      ['random@mbf.co.id'],
      [{ contact_email: 'adam.setiono@mbf.co.id' }]
    ),
    false,
    'Same-domain non-matching email must NOT be inferred as customer'
  );
  assert.equal(
    svc.isCustomerDirectedQuotation(
      ['supplier@external-pharma.com'],
      [{ contact_email: 'adam.setiono@mbf.co.id' }]
    ),
    false,
    'Unrelated external/supplier email must NOT be treated as customer'
  );
  assert.equal(
    svc.isCustomerDirectedQuotation(
      ['adam.setiono@mbf.co.id', 'kunal@sapharmajaya.co.id'],
      [{ contact_email: 'adam.setiono@mbf.co.id, shely.pransischa@mbf.co.id' }]
    ),
    true,
    'Authoritative customer To + internal CC is customer-directed'
  );
  assert.equal(
    svc.isCustomerDirectedQuotation(
      ['alt@novell.co.id'],
      [{ contact_email: null, additional_contact_emails: ['alt@novell.co.id'] }]
    ),
    true,
    'Additional contact email match is customer-directed'
  );

  // Case E execution: internal-only email keeps quote_status untouched
  const sbInternal = createMockSupabase();
  const jobInternal = {
    jobId: 'job-internal-1',
    delivery: {
      sendAttemptId: 'att-int-1',
      delivered: true,
      sentAt: '2026-12-07T17:02:14.447Z',
      messageId: 'msg-int-1',
      threadId: 'thr-int-1',
      activityId: null,
      to: ['aanvi@anzen.co.in'],
      cc: ['kunal@sapharmajaya.co.id'],
      bcc: [],
      subject: 'Re: ZINC OXIDE',
      inquiryNumbers: ['INQ-26-0148'],
      failedLoggingSteps: [],
    },
    context: {
      mode: 'price',
      primaryInquiry: { id: 'inq-148', inquiry_number: 'INQ-26-0148', product_name: 'ZINC OXIDE' },
      allInquiries: [{ id: 'inq-148', inquiry_number: 'INQ-26-0148', product_name: 'ZINC OXIDE' }],
      userId: 'u-1',
      senderMailbox: 'sales@avira.co.id',
      toList: ['aanvi@anzen.co.in'],
      ccList: ['kunal@sapharmajaya.co.id'],
      bccList: [],
      finalRecipientList: ['aanvi@anzen.co.in', 'kunal@sapharmajaya.co.id'],
      subject: 'Re: ZINC OXIDE',
      body: '<p>Internal test</p>',
      allAttachmentPaths: [],
      attachmentUrlsCount: 0,
      uploadedFiles: [],
      beforeWorkflowRows: [{ id: 'inq-148', quote_status: 'not_sent' }],
      shouldMarkCoaSent: false,
      quotedInquiryIds: ['inq-148'],
      pendingInquiryIds: [],
    },
    completedSteps: [],
    retryCount: 0,
    status: 'pending',
    createdAt: new Date().toISOString(),
  };

  localStorage.setItem(svc.DURABLE_LOGGING_OUTBOX_KEY, JSON.stringify([jobInternal]));
  const resInt = await svc.processDurableJob('job-internal-1', sbInternal);
  assert.equal(resInt.status, 'completed');
  assert.equal(sbInternal.inserted.activities.length, 1);
  assert.equal(sbInternal.inserted.updates.length, 1);
  assert.equal(sbInternal.inserted.updates[0].patch.quote_status, undefined, 'Internal email must NOT set quote_status');
  assert.equal(sbInternal.inserted.updates[0].patch.price_quoted, undefined, 'Internal email must NOT set price_quoted');

  // Case F & G: Consolidated customer quotation (INQ-26-0154.2 quoted + INQ-26-0154.1 pending)
  const sbCust = createMockSupabase();
  const jobPartial = {
    jobId: 'job-partial-1',
    delivery: {
      sendAttemptId: 'att-cust-1',
      delivered: true,
      sentAt: '2026-12-07T17:10:00.000Z',
      messageId: 'msg-cust-1',
      threadId: 'thr-154',
      activityId: null,
      to: ['adam.setiono@mbf.co.id'],
      cc: [],
      bcc: [],
      subject: 'Re: Thiamine Inquiry',
      inquiryNumbers: ['INQ-26-0154.2', 'INQ-26-0154.1'],
      failedLoggingSteps: [],
    },
    context: {
      mode: 'price',
      primaryInquiry: { id: 'inq-154-2', inquiry_number: 'INQ-26-0154.2', product_name: 'THIAMINE MONONITRATE', contact_email: 'adam.setiono@mbf.co.id' },
      allInquiries: [
        { id: 'inq-154-2', inquiry_number: 'INQ-26-0154.2', product_name: 'THIAMINE MONONITRATE', contact_email: 'adam.setiono@mbf.co.id' },
        { id: 'inq-154-1', inquiry_number: 'INQ-26-0154.1', product_name: 'THIAMINE DISULFIDE', contact_email: 'adam.setiono@mbf.co.id' },
      ],
      userId: 'u-1',
      senderMailbox: 'sales@avira.co.id',
      toList: ['adam.setiono@mbf.co.id'],
      ccList: [],
      bccList: [],
      finalRecipientList: ['adam.setiono@mbf.co.id'],
      subject: 'Re: Thiamine Inquiry',
      body: '<p>Two tables</p>',
      allAttachmentPaths: [],
      attachmentUrlsCount: 0,
      uploadedFiles: [],
      beforeWorkflowRows: [
        { id: 'inq-154-2', quote_status: 'not_sent' },
        { id: 'inq-154-1', quote_status: 'not_sent' },
      ],
      shouldMarkCoaSent: false,
      quotedInquiryIds: ['inq-154-2'],
      pendingInquiryIds: ['inq-154-1'],
    },
    completedSteps: [],
    retryCount: 0,
    status: 'pending',
    createdAt: new Date().toISOString(),
  };

  localStorage.setItem(svc.DURABLE_LOGGING_OUTBOX_KEY, JSON.stringify([jobPartial]));
  const resCust = await svc.processDurableJob('job-partial-1', sbCust);
  assert.equal(resCust.status, 'completed');
  // One Gmail message associates cleanly with BOTH distinct inquiries!
  assert.equal(sbCust.inserted.activities.length, 2);
  const upd2 = sbCust.inserted.updates.find((u) => u.id === 'inq-154-2');
  const upd1 = sbCust.inserted.updates.find((u) => u.id === 'inq-154-1');
  assert.equal(upd2.patch.quote_status, 'sent');
  assert.equal(upd2.patch.price_quoted, true);
  assert.equal(upd1.patch.quote_status, undefined, 'Pending product must NOT become quote_status=sent');
  assert.equal(upd1.patch.price_ready, undefined, 'Pending product price_ready must remain untouched');
});

test('Cases B, C, D, I: Transient CRM logging failure persists in outbox and recovers without duplicates', async () => {
  const svc = await loadService();
  const sbRetry = createMockSupabase({ failFirstActivity: true });

  const job = {
    jobId: 'job-retry-1',
    delivery: {
      sendAttemptId: 'att-retry-1',
      delivered: true,
      sentAt: '2026-12-07T17:15:00.000Z',
      messageId: 'msg-retry-1',
      threadId: 'thr-retry-1',
      activityId: null,
      to: ['customer@example.com'],
      cc: [],
      bcc: [],
      subject: 'Quotation',
      inquiryNumbers: ['INQ-26-0200'],
      failedLoggingSteps: [],
    },
    context: {
      mode: 'price',
      primaryInquiry: { id: 'inq-200', inquiry_number: 'INQ-26-0200', product_name: 'API X' },
      allInquiries: [{ id: 'inq-200', inquiry_number: 'INQ-26-0200', product_name: 'API X' }],
      userId: 'u-1',
      senderMailbox: 'sales@avira.co.id',
      toList: ['customer@example.com'],
      ccList: [],
      bccList: [],
      finalRecipientList: ['customer@example.com'],
      subject: 'Quotation',
      body: '<p>Quote</p>',
      allAttachmentPaths: [],
      attachmentUrlsCount: 0,
      uploadedFiles: [],
      beforeWorkflowRows: [{ id: 'inq-200', quote_status: 'not_sent' }],
      shouldMarkCoaSent: false,
      quotedInquiryIds: ['inq-200'],
      pendingInquiryIds: [],
    },
    completedSteps: [],
    retryCount: 0,
    status: 'pending',
    createdAt: new Date().toISOString(),
  };

  localStorage.setItem(svc.DURABLE_LOGGING_OUTBOX_KEY, JSON.stringify([job]));
  const firstRun = await svc.processDurableJob('job-retry-1', sbRetry);
  assert.equal(firstRun.status, 'retrying');
  assert.deepEqual(firstRun.failedSteps, ['crm_email_activities']);
  assert.equal(sbRetry.inserted.campaigns.length, 1);

  // Simulate recovery after browser reload (second run completes crm_email_activities without duplicating campaigns)
  const secondRun = await svc.processDurableJob('job-retry-1', sbRetry);
  assert.equal(secondRun.status, 'completed');
  assert.equal(sbRetry.inserted.campaigns.length, 1, 'Completed steps must not repeat on retry');
  assert.equal(sbRetry.inserted.activities.length, 1);
  assert.equal(localStorage.getItem(svc.DURABLE_LOGGING_OUTBOX_KEY), null, 'Outbox cleared on completion');
});

test('Cases A & H: GmailLikeComposer closes immediately on Gmail success and stays open on failure', () => {
  const composerSrc = readFileSync(new URL('../src/components/crm/GmailLikeComposer.tsx', import.meta.url), 'utf8');
  assert.ok(composerSrc.includes('enqueuePostDeliveryLogging('), 'Composer enqueues durable background logging');
  assert.ok(composerSrc.includes("title: 'Email sent successfully'"), 'Composer shows brief success toast');
  assert.ok(composerSrc.includes('onClose();'), 'Composer closes immediately after delivery confirmation');
  const throwIdx = composerSrc.indexOf('throw new Error(composedError)');
  const enqueueIdx = composerSrc.indexOf('enqueuePostDeliveryLogging(');
  assert.ok(throwIdx > 0 && enqueueIdx > throwIdx, 'Gmail failure throws before enqueue/onClose');
});

test('Server-side durable outbox: send-bulk-email persists before response, RPC retries safely, and legacy localStorage migrates', async () => {
  const edgeFnSrc = readFileSync(new URL('../supabase/functions/send-bulk-email/index.ts', import.meta.url), 'utf8');
  const outboxUpsertIdx = edgeFnSrc.indexOf('.from("crm_email_delivery_outbox")');
  const successRespIdx = edgeFnSrc.indexOf('outboxId,', outboxUpsertIdx);
  assert.ok(outboxUpsertIdx > 0 && successRespIdx > outboxUpsertIdx, 'send-bulk-email persists crm_email_delivery_outbox BEFORE returning success');
  assert.ok(edgeFnSrc.includes('onConflict: "send_attempt_id"'), 'Outbox upsert deduplicates on send_attempt_id');
  assert.ok(edgeFnSrc.includes('resolveCustomerDirectedDelivery'), 'send-bulk-email verifies To recipients against authoritative customer records');
  assert.ok(edgeFnSrc.includes('deliveredButSyncPending: !outboxId'), 'send-bulk-email explicitly flags deliveredButSyncPending if outbox record is missing');

  const svc = await loadService();
  const sbServer = createMockSupabase({ rpcStatuses: ['retrying', 'completed'] });

  const serverJob = {
    jobId: 'job-server-1',
    delivery: {
      sendAttemptId: 'att-server-1',
      delivered: true,
      sentAt: '2026-12-07T18:00:00.000Z',
      messageId: 'msg-server-1',
      threadId: 'thr-server-1',
      activityId: null,
      outboxId: 'outbox-uuid-1',
      to: ['customer@example.com'],
      cc: [],
      bcc: [],
      subject: 'Server Outbox Quote',
      inquiryNumbers: ['INQ-26-0300'],
      failedLoggingSteps: [],
    },
    context: {
      mode: 'price',
      primaryInquiry: { id: 'inq-300', inquiry_number: 'INQ-26-0300', product_name: 'API Y' },
      allInquiries: [{ id: 'inq-300', inquiry_number: 'INQ-26-0300', product_name: 'API Y' }],
      userId: 'u-1',
      senderMailbox: 'sales@avira.co.id',
      toList: ['customer@example.com'],
      ccList: [],
      bccList: [],
      finalRecipientList: ['customer@example.com'],
      subject: 'Server Outbox Quote',
      body: '<p>Quote</p>',
      allAttachmentPaths: [],
      attachmentUrlsCount: 0,
      uploadedFiles: [],
      beforeWorkflowRows: [{ id: 'inq-300', quote_status: 'not_sent' }],
      shouldMarkCoaSent: false,
      quotedInquiryIds: ['inq-300'],
      pendingInquiryIds: [],
    },
    completedSteps: [],
    retryCount: 0,
    status: 'pending',
    createdAt: new Date().toISOString(),
  };

  localStorage.setItem(svc.DURABLE_LOGGING_OUTBOX_KEY, JSON.stringify([serverJob]));
  const r1 = await svc.processDurableJob('job-server-1', sbServer);
  assert.equal(r1.status, 'retrying');
  const r2 = await svc.processDurableJob('job-server-1', sbServer);
  assert.equal(r2.status, 'completed');
  assert.equal(localStorage.getItem(svc.DURABLE_LOGGING_OUTBOX_KEY), null);
  assert.equal(sbServer.inserted.rpcCalls.length, 2);

  // Legacy localStorage job without outboxId migrates into crm_email_delivery_outbox and runs server recovery
  const sbMigrate = createMockSupabase({ rpcStatuses: ['completed', 'completed'] });
  const legacyJob = {
    ...serverJob,
    jobId: 'job-legacy-1',
    delivery: { ...serverJob.delivery, sendAttemptId: 'att-legacy-1', outboxId: null },
  };
  localStorage.setItem(svc.DURABLE_LOGGING_OUTBOX_KEY, JSON.stringify([legacyJob]));
  await svc.recoverPendingDeliveryLogging(sbMigrate);
  assert.equal(sbMigrate.inserted.outboxUpserts.length, 1);
  assert.equal(sbMigrate.inserted.outboxUpserts[0].payload.send_attempt_id, 'att-legacy-1');
  assert.ok(sbMigrate.inserted.rpcCalls.some((c) => c.params?.p_outbox_id === 'outbox-migrated-1'));
  assert.ok(sbMigrate.inserted.rpcCalls.some((c) => c.params?.p_outbox_id === null));
  assert.equal(localStorage.getItem(svc.DURABLE_LOGGING_OUTBOX_KEY), null);
});
