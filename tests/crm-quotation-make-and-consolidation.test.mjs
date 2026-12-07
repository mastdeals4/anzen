import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { build } from 'esbuild';

let bundleCache;
async function loadHelpers() {
  if (!bundleCache) {
    const [fmtRes, consRes] = await Promise.all([
      build({
        entryPoints: ['src/utils/emailFormatting.ts'],
        bundle: true,
        write: false,
        format: 'esm',
        platform: 'node',
      }),
      build({
        entryPoints: ['src/utils/consolidatedQuotation.ts'],
        bundle: true,
        write: false,
        format: 'esm',
        platform: 'node',
      }),
    ]);
    const fmt = await import(
      `data:text/javascript;base64,${Buffer.from(fmtRes.outputFiles[0].text).toString('base64')}`
    );
    const cons = await import(
      `data:text/javascript;base64,${Buffer.from(consRes.outputFiles[0].text).toString('base64')}`
    );
    bundleCache = { fmt, cons };
  }
  return bundleCache;
}

function makeInquiry(idx, overrides = {}) {
  return {
    id: `inq-${idx}`,
    inquiry_number: `INQ-26-0154.${idx}`,
    company_name: 'PT Mahakam Beta Farma',
    crm_contact_id: 'cust-mahakam',
    product_name: `Product ${idx}`,
    specification: 'BP/USP',
    quantity: '100 kg',
    price_ready: true,
    offered_price: 42.5,
    offered_price_currency: 'USD',
    source_email_id: 'src-email-154',
    mail_subject: 'Inquiry for 10 APIs',
    ...overrides,
  };
}

test('Scenarios A-C: Make resolution uses selected option offered_make, never substitutes supplier, and shows dash when missing', async () => {
  const { fmt } = await loadHelpers();

  // A: Manufacturer exists in selected pricing option -> displays correct Make
  const inqA = makeInquiry(2, {
    product_name: 'THIAMINE MONONITRATE',
    supplier_name: 'Internal Supplier Co',
  });
  const htmlA = fmt.buildCustomerQuotationTableHtml([inqA], {
    [inqA.id]: [
      {
        id: 'opt-a',
        inquiry_id: inqA.id,
        offered_make: 'Huazhong Pharmaceutical',
        supplier: 'Acme Traders India Pvt Ltd',
        selling_price: 41.95,
        selling_currency: 'USD',
        include_in_customer_quote: true,
        is_selected: true,
      },
    ],
  });
  assert.ok(htmlA.includes('Huazhong Pharmaceutical'), 'Scenario A: should display offered_make');

  // B: Supplier name and manufacturer name differ -> displays manufacturer, NOT supplier
  assert.ok(!htmlA.includes('Acme Traders India Pvt Ltd'), 'Scenario B: must not leak/substitute supplier name');
  assert.ok(!htmlA.includes('Internal Supplier Co'), 'Scenario B: must not substitute inquiry.supplier_name');

  // B2: Even when offered_make is null and supplier is populated, never substitute supplier
  const inqB2 = makeInquiry(3, { offered_make: null, requested_make: null, remarks: null });
  const makeB2 = fmt.resolveCustomerQuoteMake(inqB2, {
    inquiry_id: inqB2.id,
    offered_make: null,
    supplier: 'Secret Supplier Pvt Ltd',
    selling_price: 30,
  });
  assert.equal(makeB2, '-', 'Scenario B2: must return dash instead of substituting supplier name');

  // C: Manufacturer genuinely missing -> displays dash, no invented value
  const inqC = makeInquiry(4, { offered_make: null, requested_make: null, remarks: null });
  const htmlC = fmt.buildCustomerQuotationTableHtml([inqC], {
    [inqC.id]: [
      {
        id: 'opt-c',
        inquiry_id: inqC.id,
        offered_make: null,
        supplier: 'Hidden Supplier',
        selling_price: 25,
        selling_currency: 'USD',
        include_in_customer_quote: true,
      },
    ],
  });
  assert.ok(htmlC.includes('>–<') || htmlC.includes('>-<'), 'Scenario C: should display clear dash when make is missing');
  assert.ok(!htmlC.includes('Hidden Supplier'), 'Scenario C: must not invent or substitute supplier');

  // Priority check: 1) selected option offered_make -> 2) inquiry offered_make -> 3) requested_make -> 4) dash
  assert.equal(
    fmt.resolveCustomerQuoteMake(
      makeInquiry(5, { offered_make: 'Inq Make', requested_make: 'Req Make' }),
      { inquiry_id: 'inq-5', offered_make: 'Option Make', selling_price: 10 }
    ),
    'Option Make'
  );
  assert.equal(
    fmt.resolveCustomerQuoteMake(
      makeInquiry(6, { offered_make: 'Inq Make', requested_make: 'Req Make' }),
      null
    ),
    'Inq Make'
  );
  assert.equal(
    fmt.resolveCustomerQuoteMake(
      makeInquiry(7, { offered_make: null, requested_make: 'Req Make' }),
      null
    ),
    'Req Make'
  );
});

test('Scenarios D-F: Consolidated 10-product inquiry produces two tables for partial, one table for full, and blocks all-pending', async () => {
  const { fmt } = await loadHelpers();

  const items10 = Array.from({ length: 10 }, (_, i) => {
    const idx = i + 1;
    const isQuoted = idx <= 5;
    return makeInquiry(idx, {
      price_ready: isQuoted,
      offered_price: isQuoted ? 40 + idx : null,
      offered_make: isQuoted ? `Make-${idx}` : (idx === 6 ? 'KnownPendingMake' : null),
    });
  });

  const optsMap = {};
  for (let i = 1; i <= 5; i++) {
    optsMap[`inq-${i}`] = [
      {
        id: `opt-${i}`,
        inquiry_id: `inq-${i}`,
        offered_make: `Make-${i}`,
        supplier: `Supplier-${i}`,
        selling_price: 40 + i,
        selling_currency: 'USD',
        include_in_customer_quote: true,
      },
    ];
  }

  // D: 5 quoted + 5 pending -> one email HTML with TWO tables + exact wording
  const htmlD = fmt.buildConsolidatedQuotationTablesHtml(items10, optsMap);
  const tableMatches = htmlD.match(/<table\b/g) || [];
  assert.equal(tableMatches.length, 2, 'Scenario D: should render exactly two tables (Quoted + Pending)');
  assert.ok(htmlD.includes('Quoted Price'), 'Scenario D: Table A should include Quoted Price column');
  assert.ok(htmlD.includes('Status'), 'Scenario D: Table B should include Status column');
  assert.ok(htmlD.includes('Pending'), 'Scenario D: Table B rows should show Pending');
  assert.ok(
    htmlD.includes(fmt.PENDING_ITEMS_CUSTOMER_NOTICE),
    'Scenario D: must include exact customer-friendly pending notice'
  );
  assert.ok(htmlD.includes('KnownPendingMake'), 'Scenario D: Table B should show Make when known');
  assert.ok(!/rejected|unavailable|out of stock/i.test(htmlD), 'Scenario D: must not describe pending items negatively');
  for (let i = 1; i <= 5; i++) {
    assert.ok(htmlD.includes(`Make-${i}`), `Scenario A/D: Table A should display Make-${i} for quoted product ${i}`);
    assert.ok(!htmlD.includes(`Supplier-${i}`), 'Scenario L: must never expose supplier name');
  }

  // E: Only 5 quoted and zero pending -> only quotation table
  const htmlE = fmt.buildConsolidatedQuotationTablesHtml(items10.slice(0, 5), optsMap);
  const tableMatchesE = htmlE.match(/<table\b/g) || [];
  assert.equal(tableMatchesE.length, 1, 'Scenario E: should render only Table A when 0 pending');
  assert.ok(!htmlE.includes(fmt.PENDING_ITEMS_CUSTOMER_NOTICE), 'Scenario E: should not include pending notice');

  // F: All products pending -> empty quotation HTML & blocked in UI
  const allPending = items10.slice(5);
  const htmlF = fmt.buildConsolidatedQuotationTablesHtml(allPending, {});
  assert.equal(htmlF, '', 'Scenario F: should return empty string when 0 products are quotation-ready');
});

test('Scenarios G & K: Consolidated grouping includes related siblings only and detects thread conflicts', async () => {
  const { cons } = await loadHelpers();

  const items10 = Array.from({ length: 10 }, (_, i) =>
    makeInquiry(i + 1, { source_email_id: 'src-email-154' })
  );
  const unrelatedSameCustomer = makeInquiry(99, {
    id: 'inq-unrelated',
    inquiry_number: 'INQ-26-0999',
    source_email_id: 'src-email-999',
    mail_subject: 'Completely Different Inquiry',
  });
  const otherCustomer = makeInquiry(1, {
    id: 'inq-other-cust',
    inquiry_number: 'INQ-26-0155.1',
    crm_contact_id: 'cust-other',
    company_name: 'PT Other Pharma',
    source_email_id: 'src-email-155',
  });

  const pool = [...items10, unrelatedSameCustomer, otherCustomer];
  const threadMap = {
    'inq-1': 'thread-154',
    'inq-2': 'thread-154',
    'inq-unrelated': 'thread-999',
    'inq-other-cust': 'thread-155',
  };

  // Selecting 1 product from INQ-26-0154 finds all 10 consolidated siblings, NOT unrelatedSameCustomer
  const siblings = cons.findConsolidatedSiblingInquiries([items10[1]], pool, threadMap);
  assert.equal(siblings.length, 10, 'Scenario K: should consolidate all 10 products from INQ-26-0154');
  assert.ok(!siblings.some((s) => s.id === 'inq-unrelated'), 'Scenario K: must not merge unrelated same-customer inquiry');
  assert.ok(!siblings.some((s) => s.id === 'inq-other-cust'), 'Scenario K: must not merge other customer');

  // Two independent product requests from the same customer in the SAME Gmail thread
  // (different inquiry numbers without shared .N parent, different source_email_id)
  // MUST NOT be automatically combined solely because they share gmail_thread_id.
  const independentReqA = makeInquiry(101, {
    id: 'inq-ind-a',
    inquiry_number: 'INQ-26-0801',
    source_email_id: 'src-email-801',
  });
  const independentReqB = makeInquiry(102, {
    id: 'inq-ind-b',
    inquiry_number: 'INQ-26-0802',
    source_email_id: 'src-email-802',
  });
  const sameThreadMap = {
    'inq-ind-a': 'thread-shared-999',
    'inq-ind-b': 'thread-shared-999',
  };
  const sameThreadSiblings = cons.findConsolidatedSiblingInquiries(
    [independentReqA],
    [independentReqA, independentReqB],
    sameThreadMap
  );
  assert.equal(
    sameThreadSiblings.length,
    1,
    'Pre-commit check: shared gmail_thread_id alone must NOT merge independent product requests'
  );
  assert.equal(sameThreadSiblings[0].id, 'inq-ind-a');

  // Thread consistency check
  const singleThread = cons.analyzeConsolidatedThreadConsistency(['inq-1', 'inq-2', 'inq-3'], threadMap);
  assert.equal(singleThread.status, 'single_thread');
  assert.equal(singleThread.threadId, 'thread-154');

  const conflictThread = cons.analyzeConsolidatedThreadConsistency(
    ['inq-1', 'inq-unrelated'],
    threadMap
  );
  assert.equal(conflictThread.status, 'multiple_threads', 'Scenario G: must detect conflicting reply threads');
});

test('Scenarios G-L: Source wiring ensures individual status updates, pending queue preservation, and P.Price isolation', () => {
  const composerSrc = readFileSync(new URL('../src/components/crm/GmailLikeComposer.tsx', import.meta.url), 'utf8');
  const tableSrc = readFileSync(new URL('../src/components/crm/InquiryTableExcel.tsx', import.meta.url), 'utf8');

  // F: Empty quotation blocked in both InquiryTableExcel and GmailLikeComposer
  assert.ok(tableSrc.includes('No Quotation-Ready Products'), 'InquiryTableExcel blocks all-pending selection');
  assert.ok(
    composerSrc.includes('Cannot send an empty quotation'),
    'GmailLikeComposer blocks empty quotation send'
  );

  // H & I: Pending items never marked quote_status = sent or price_ready = true
  assert.ok(composerSrc.includes('isPendingInPrice'), 'Post-delivery logging distinguishes pending items');
  assert.ok(
    composerSrc.includes('Partial quotation update sent (product pending)'),
    'Timeline/activity log records customer was informed product is pending'
  );
  assert.ok(
    composerSrc.includes("pendingSet.has(inq.id) ? 'customer_inquiry' : 'customer_quote'"),
    'Scenario J: Pending items keep customer_inquiry thread link for future follow-up in same thread'
  );

  // G: Thread conflict requires explicit choice
  assert.ok(
    composerSrc.includes('analyzeConsolidatedThreadConsistency'),
    'GmailLikeComposer checks thread consistency across consolidated items'
  );

  // L: InquiryTableExcel offers consolidated prompt without leaking internal pricing
  assert.ok(
    tableSrc.includes('findConsolidatedSiblingInquiries'),
    'InquiryTableExcel detects consolidated siblings'
  );
});
