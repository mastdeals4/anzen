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

const pricingWorksheetCode = fs.readFileSync('src/pages/PricingWorksheet.tsx', 'utf8');

test('1. Source Guard: Completed status requires committed parent crm_inquiries price', () => {
  assert.match(
    pricingWorksheetCode,
    /const isParentQuoteCommitted = Boolean\(/,
    'tracks parent inquiry commitment explicitly'
  );
  assert.match(
    pricingWorksheetCode,
    /const hasCommittedQuote = isParentQuoteCommitted;/,
    'uses committed parent quote for Completed status'
  );
  assert.match(
    pricingWorksheetCode,
    /if \(hasDraftQuoteOnly\)\s*\{\s*status = 'Needs Review';/,
    'marks uncommitted option selling_price as Needs Review instead of Completed'
  );
});

test('2. Source Guard: handleSaveRow relies on save_crm_inquiry_pricing_options RPC without secondary price overwrite', () => {
  assert.match(
    pricingWorksheetCode,
    /if \(rpcErr \|\| !Array\.isArray\(rpcData\)\)\s*\{\s*throw rpcErr \|\| new Error\('Failed to save pricing options via RPC'\);/,
    'throws on RPC error instead of falling back to partial direct writes'
  );

  const secondaryUpdateMatch = pricingWorksheetCode.match(
    /\/\/ 2\. Update non-price CRM Inquiry metadata only[\s\S]*?\.from\('crm_inquiries'\)\s*\.update\(\{([\s\S]*?)\}\)\s*\.eq\('id', targetInquiryId\)/
  );
  assert.ok(secondaryUpdateMatch, 'secondary crm_inquiries metadata update block exists');
  const updateBody = secondaryUpdateMatch[1];
  for (const forbiddenField of [
    'offered_price',
    'purchase_price',
    'kunal_price_status',
    'price_ready',
    'supplier_name',
  ]) {
    assert.ok(
      !updateBody.includes(`${forbiddenField}:`),
      `secondary crm_inquiries.update must not overwrite ${forbiddenField}`
    );
  }
});

test('3. Live RPC Integration: save_crm_inquiry_pricing_options atomic behavior (rolled back)', { skip: !dbUrl }, async () => {
  const client = connectPg(dbUrl);
  await client.connect();
  try {
    await client.query('BEGIN');

    // Create a disposable inquiry inside the rolled-back transaction
    const { rows: [inq] } = await client.query(
      `INSERT INTO crm_inquiries (
        inquiry_number, product_name, company_name, quantity,
        kunal_price_status, price_ready
      ) VALUES (
        'INQ-TEST-PEG-REGRESSION', 'PEG Test Product', 'PT Test Customer', '500 kg',
        'pending', false
      ) RETURNING id`
    );

    // Case A: Suggested quote only (selling_price = NULL) -> NOT Price Ready / NOT Completed
    await client.query(
      `SELECT * FROM save_crm_inquiry_pricing_options($1::uuid, $2::jsonb, NULL)`,
      [
        inq.id,
        JSON.stringify([
          {
            inquiry_id: inq.id,
            source_type: 'india',
            offered_make: 'Pharcos',
            source_price: 355,
            source_currency: 'INR',
            landed_cost_usd: 4.38,
            suggested_quote_usd: 4.55,
            selling_price: null,
            selling_currency: 'USD',
            is_selected: true,
            include_in_customer_quote: true,
          },
        ]),
      ]
    );

    const { rows: [afterSuggested] } = await client.query(
      `SELECT offered_price, kunal_price_status, price_ready FROM crm_inquiries WHERE id = $1`,
      [inq.id]
    );
    assert.equal(afterSuggested.offered_price, null);
    assert.equal(afterSuggested.kunal_price_status, 'pending');
    assert.equal(afterSuggested.price_ready, false);

    // Case B: Multi-option save where Option B is selected with selling_price = 4.80 -> parent matches Option B
    const { rows: [savedMultiRow] } = await client.query(
      `SELECT save_crm_inquiry_pricing_options($1::uuid, $2::jsonb, NULL) AS options`,
      [
        inq.id,
        JSON.stringify([
          {
            inquiry_id: inq.id,
            source_type: 'india',
            offered_make: 'Make A',
            source_price: 340,
            source_currency: 'INR',
            landed_cost_usd: 4.2,
            suggested_quote_usd: 4.4,
            selling_price: 4.4,
            selling_currency: 'USD',
            is_selected: false,
            include_in_customer_quote: true,
          },
          {
            inquiry_id: inq.id,
            source_type: 'india',
            offered_make: 'Pharcos',
            source_price: 375,
            source_currency: 'INR',
            landed_cost_usd: 4.62,
            suggested_quote_usd: 4.8,
            selling_price: 4.8,
            selling_currency: 'USD',
            is_selected: true,
            include_in_customer_quote: true,
          },
        ]),
      ]
    );

    const savedMulti = savedMultiRow.options;
    assert.equal(savedMulti.length, 2);
    assert.equal(savedMulti.filter((o) => o.is_selected).length, 1);

    const { rows: [afterMulti] } = await client.query(
      `SELECT purchase_price, offered_price, kunal_price_status, price_ready, supplier_name FROM crm_inquiries WHERE id = $1`,
      [inq.id]
    );
    assert.equal(Number(afterMulti.purchase_price), 4.62);
    assert.equal(Number(afterMulti.offered_price), 4.8);
    assert.equal(afterMulti.kunal_price_status, 'entered');
    assert.equal(afterMulti.price_ready, true);
    assert.equal(afterMulti.supplier_name, 'Pharcos');

    await client.query('ROLLBACK');
  } finally {
    await client.end();
  }
});

test('4. Live Production State: INQ-26-0155.3, .4, .5 are all Price Ready with selected options and documents', { skip: !dbUrl }, async () => {
  const client = connectPg(dbUrl);
  await client.connect();
  try {
    const { rows: inqs } = await client.query(
      `SELECT i.inquiry_number, i.product_name, i.purchase_price, i.offered_price,
              i.kunal_price_status, i.price_ready, i.supplier_name,
              (SELECT count(*)::int FROM crm_inquiry_pricing_options o WHERE o.inquiry_id = i.id AND o.is_selected = true) AS selected_opt_count,
              (SELECT max(o.selling_price) FROM crm_inquiry_pricing_options o WHERE o.inquiry_id = i.id AND o.is_selected = true) AS selected_selling_price,
              (SELECT count(*)::int FROM crm_product_documents d WHERE d.inquiry_id = i.id) AS doc_count
       FROM crm_inquiries i
       WHERE i.inquiry_number IN ('INQ-26-0155.3', 'INQ-26-0155.4', 'INQ-26-0155.5')
       ORDER BY i.inquiry_number`
    );

    assert.equal(inqs.length, 3);
    const expected = [
      { num: 'INQ-26-0155.3', product: 'PEG 1000', offered: 4.55 },
      { num: 'INQ-26-0155.4', product: 'PEG 1500', offered: 2.95 },
      { num: 'INQ-26-0155.5', product: 'PEG 3350', offered: 4.8 },
    ];
    for (let idx = 0; idx < expected.length; idx++) {
      const row = inqs[idx];
      const exp = expected[idx];
      assert.equal(row.inquiry_number, exp.num);
      assert.equal(row.product_name, exp.product);
      assert.equal(Number(row.offered_price), exp.offered);
      assert.equal(Number(row.selected_selling_price), exp.offered);
      assert.equal(row.kunal_price_status, 'entered');
      assert.equal(row.price_ready, true);
      assert.equal(row.selected_opt_count, 1);
      assert.equal(row.doc_count, 4);
    }
  } finally {
    await client.end();
  }
});
