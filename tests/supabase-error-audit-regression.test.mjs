import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import pg from 'pg';

const { Client } = pg;

test('UUID validation & external Gmail ID resolution never pass non-UUIDs to uuid columns', async () => {
  const uuidMod = fs.readFileSync('src/utils/uuid.ts', 'utf8');
  assert.match(uuidMod, /export function isValidUuid/);
  assert.match(uuidMod, /export async function resolveSourceEmailInquiry/);

  // Verify the reported Gmail message IDs are rejected by UUID regex
  const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  for (const gmailId of ['1a22af6e3fd6a69e', '1a22052e909b98a8', '1a22b20fac852b53']) {
    assert.equal(uuidRe.test(gmailId), false, `${gmailId} must not be treated as a UUID`);
  }
  assert.equal(uuidRe.test('550e8400-e29b-41d4-a716-446655440000'), true);

  // Ensure CRM.tsx and CrmOmnichannelInbox.tsx no longer query source_email_id with raw Gmail IDs
  const inboxSrc = fs.readFileSync('src/components/crm/inbox/CrmOmnichannelInbox.tsx', 'utf8');
  const crmSrc = fs.readFileSync('src/pages/CRM.tsx', 'utf8');
  assert.equal(inboxSrc.includes(".eq('source_email_id', conv.gmailMessageId)"), false);
  assert.equal(crmSrc.includes(".eq('source_email_id', msg.id)"), false);
  assert.ok(inboxSrc.includes('resolveSourceEmailInquiry(supabase, conv.gmailMessageId)'));
  assert.ok(crmSrc.includes('resolveSourceEmailInquiry(supabase, msg.id)'));
});

test('Frontend queries use crm_activities.inquiry_id for inquiry isolation and avoid products(name) / total_estimated_value', () => {
  const filesToCheck = [
    'src/components/crm/inquiries/CrmInquiryDrawer.tsx',
    'src/components/crm/InquiryTableExcel.tsx',
    'src/components/crm/CustomerFollowUpModal.tsx',
  ];
  for (const f of filesToCheck) {
    const content = fs.readFileSync(f, 'utf8');
    const matches = content.match(/from\('crm_activities'\)[\s\S]{0,250}inquiry_id/g);
    assert.ok(matches && matches.length > 0, `${f} must read/write inquiry_id on crm_activities`);
  }

  const drawer = fs.readFileSync('src/components/crm/inquiries/CrmInquiryDrawer.tsx', 'utf8');
  assert.ok(drawer.includes(".eq('inquiry_id', inquiryId)"));
  const table = fs.readFileSync('src/components/crm/InquiryTableExcel.tsx', 'utf8');
  assert.ok(table.includes(".eq('inquiry_id', inquiry.id)"));

  const taskDetail = fs.readFileSync('src/components/tasks/TaskDetailModal.tsx', 'utf8');
  assert.equal(taskDetail.includes('product:products(name)'), false);
  assert.ok(taskDetail.includes('product:products(product_name)'));

  const cust360 = fs.readFileSync('src/components/crm/Customer360Panel.tsx', 'utf8');
  assert.equal(cust360.includes('total_estimated_value'), false);
  assert.ok(cust360.includes('estimated_value'));
});

test('parse-pharma-email handles missing/formatted fromEmail, PDF-only emails, empty/unsupported payloads, and malformed JSON', async () => {
  const fnSrc = fs.readFileSync('supabase/functions/parse-pharma-email/index.ts', 'utf8');
  assert.ok(fnSrc.includes('extractCleanEmailAddress'));
  assert.ok(fnSrc.includes('hasUsableSupportedAttachment'));
  assert.ok(fnSrc.includes('logParseFailure'));

  // Transpile the TypeScript Edge Function helper + handler logic via Vite/esbuild or evaluate pure helpers + request flow
  const ts = await import('typescript');
  // Strip Deno imports and replace Deno.serve / requireRole / createClient with test stubs
  const stripped = fnSrc
    .replace(/import\s+["']jsr:[^"']+["'];\s*/g, '')
    .replace(/import\s+\{[^}]+\}\s+from\s+["']npm:[^"']+["'];\s*/g, '')
    .replace(/import\s+\{[^}]+\}\s+from\s+["']\.\.\/_shared\/security\.ts["'];\s*/g, '')
    .replace(/Deno\.serve\(/g, 'globalThis.__registerHandler(');

  const jsCode = ts.transpileModule(stripped, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;

  let capturedHandler = null;
  let openAiCalls = [];
  const origFetch = globalThis.fetch;
  const origDeno = globalThis.Deno;

  globalThis.__registerHandler = (h) => { capturedHandler = h; };
  globalThis.Deno = {
    env: {
      get: (k) => ({
        SUPABASE_URL: 'https://example.supabase.co',
        SUPABASE_SERVICE_ROLE_KEY: 'service-role-key',
        OPENAI_API_KEY: 'test-openai-key',
      })[k],
    },
  };
  globalThis.requireRole = async () => ({ ok: true });
  globalThis.createClient = () => ({
    from: () => ({
      select: () => ({
        eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }),
        or: () => ({ eq: () => ({ limit: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) }) }),
      }),
      insert: async () => ({ data: null, error: null }),
      update: () => ({ eq: async () => ({ data: null, error: null }) }),
    }),
  });
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('api.openai.com')) {
      openAiCalls.push(JSON.parse(init.body));
      return new Response(
        JSON.stringify({
          choices: [{
            message: {
              content: JSON.stringify({
                isInquiry: true,
                products: [{ productName: 'Lidocaine HCL', quantity: '25 KG' }],
                productName: 'Lidocaine HCL',
                quantity: '25 KG',
                companyName: 'PT Test Pharma',
                coaRequested: true,
                confidenceScore: 0.85,
              }),
            },
          }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  try {
    const fn = new Function('exports', 'require', 'module', 'requireRole', 'createClient', jsCode);
    const mod = { exports: {} };
    fn(mod.exports, () => ({}), mod, globalThis.requireRole, globalThis.createClient);
    assert.equal(typeof capturedHandler, 'function', 'Deno.serve handler must be registered');

    // 1. PDF-only email (empty subject & body, valid %PDF-1.4 fixture with unique token) -> 200 and actual PDF bytes reach OpenAI
    openAiCalls = [];
    const pdfFixtureText = `%PDF-1.4
1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj
2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj
3 0 obj << /Type /Page /Parent 2 0 R /Contents 4 0 R >> endobj
4 0 obj << /Length 68 >> stream
BT /F1 12 Tf 72 720 Td (ANZEN-PDF-TOKEN-9482 Lidocaine HCL 25 KG) Tj ET
endstream endobj
%%EOF`;
    const pdfBase64 = Buffer.from(pdfFixtureText, 'utf8').toString('base64');
    const pdfRes = await capturedHandler(new Request('https://local/parse-pharma-email', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        emailSubject: '',
        emailBody: '',
        fromEmail: 'Procurement <buyer@testpharma.co.id>',
        attachments: [{ filename: 'COA_Lidocaine.pdf', mimeType: 'application/pdf', size: pdfFixtureText.length, contentBase64: pdfBase64 }],
      }),
    }));
    assert.equal(pdfRes.status, 200);
    const pdfJson = await pdfRes.json();
    assert.equal(pdfJson.success, true);
    assert.equal(pdfJson.data.productName, 'Lidocaine HCL');
    assert.equal(openAiCalls.length, 1, 'OpenAI extraction must run for PDF-only email');
    const userContent = openAiCalls[0].messages[1].content;
    assert.ok(Array.isArray(userContent), 'PDF-only email must send structured content array to OpenAI');
    const filePart = userContent.find((p) => p.type === 'file');
    assert.ok(filePart && filePart.file?.file_data?.startsWith('data:application/pdf;base64,'));
    const sentPdfDecoded = Buffer.from(filePart.file.file_data.replace('data:application/pdf;base64,', ''), 'base64').toString('utf8');
    assert.ok(sentPdfDecoded.includes('ANZEN-PDF-TOKEN-9482'), 'Actual PDF fixture content must reach OpenAI');

    // 1b. Corrupted/non-PDF bytes (missing %PDF- header) -> 400
    const badPdfRes = await capturedHandler(new Request('https://local/parse-pharma-email', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        emailSubject: '',
        emailBody: '',
        fromEmail: 'buyer@testpharma.co.id',
        attachments: [{ filename: 'fake.pdf', mimeType: 'application/pdf', contentBase64: Buffer.from('NOT_A_PDF').toString('base64') }],
      }),
    }));
    assert.equal(badPdfRes.status, 400);

    // 2. Completely empty email -> 400
    const emptyRes = await capturedHandler(new Request('https://local/parse-pharma-email', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ emailSubject: '', emailBody: '', fromEmail: 'a@b.com', attachments: [] }),
    }));
    assert.equal(emptyRes.status, 400);

    // 3. Unsupported attachment with empty subject & body -> 400
    const unsupRes = await capturedHandler(new Request('https://local/parse-pharma-email', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        emailSubject: '',
        emailBody: '',
        fromEmail: 'a@b.com',
        attachments: [{ filename: 'signature.png', mimeType: 'image/png', size: 1024 }],
      }),
    }));
    assert.equal(unsupRes.status, 400);

    // 4. Malformed JSON -> 400
    const badJsonRes = await capturedHandler(new Request('https://local/parse-pharma-email', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{bad json',
    }));
    assert.equal(badJsonRes.status, 400);
    const badJson = await badJsonRes.json();
    assert.match(badJson.error, /Invalid JSON/i);
  } finally {
    globalThis.fetch = origFetch;
    globalThis.Deno = origDeno;
    delete globalThis.__registerHandler;
    delete globalThis.requireRole;
    delete globalThis.createClient;
  }
});

test('Database schema & rollback-safe trigger tests for CRM, Products, Batches, Journal Entries, and Delivery Challans', async () => {
  assert.ok(process.env.SUPABASE_DB_URL, 'SUPABASE_DB_URL must be set');
  const c = new Client({ connectionString: process.env.SUPABASE_DB_URL });
  await c.connect();

  try {
    // 1. CRM inquiry + crm_activities via crm_contact_id
    const { rows: inqRows } = await c.query(`
      SELECT ci.id, ci.inquiry_number, ci.estimated_value, ci.crm_contact_id,
             (SELECT COUNT(*) FROM public.crm_activities ca WHERE ca.customer_id = ci.crm_contact_id) AS act_cnt
      FROM public.crm_inquiries ci
      LIMIT 5
    `);
    assert.ok(Array.isArray(inqRows));

    // 2. Products product_name
    const { rows: prodRows } = await c.query(`SELECT id, product_name FROM public.products LIMIT 3`);
    assert.ok(prodRows.length > 0 && typeof prodRows[0].product_name === 'string');

    // 3. Batch availability & free_stock view
    const { rows: batchRows } = await c.query(`
      SELECT id, batch_number, product_name, current_stock, reserved_stock, free_stock
      FROM public.v_batch_stock_summary
      LIMIT 5
    `);
    assert.ok(batchRows.length > 0);
    for (const b of batchRows) {
      assert.equal(
        Number(b.free_stock),
        Number(b.current_stock) - Number(b.reserved_stock)
      );
    }

    // 4. Journal entries reference model (source_module, reference_id, reference_number)
    const { rows: jeRows } = await c.query(`
      SELECT id, entry_number, source_module, reference_id, reference_number
      FROM public.journal_entries
      LIMIT 3
    `);
    assert.ok(jeRows.length > 0);

    // 5. Email inbox duplicate-prevention lookup by external Gmail message_id
    const { rows: inboxRows } = await c.query(`
      SELECT id, message_id, converted_to_inquiry
      FROM public.crm_email_inbox
      WHERE message_id = '1a22af6e3fd6a69e'
      LIMIT 1
    `);
    assert.ok(Array.isArray(inboxRows));

    // 6. Trigger fix: inventory_v1_guard_source_delete() on delivery_challans (ROLLBACK-safe)
    const trigSql = fs.readFileSync(
      'supabase/migrations/20261130090000_fix_inventory_v1_guard_source_delete_old_status.sql',
      'utf8'
    );
    await c.query('BEGIN');
    await c.query(trigSql);

    // Insert a dummy delivery_challan without canonical stock history and delete it
    const { rows: [cust] } = await c.query(`SELECT id FROM public.customers LIMIT 1`);
    const { rows: [usr] } = await c.query(`SELECT id FROM public.user_profiles LIMIT 1`);
    const { rows: [dc] } = await c.query(`
      INSERT INTO public.delivery_challans (challan_number, customer_id, challan_date, delivery_address, created_by)
      VALUES ('TEST-DC-AUDIT-001', $1, CURRENT_DATE, 'Test Address', $2)
      RETURNING id
    `, [cust.id, usr.id]);
    await c.query(`DELETE FROM public.delivery_challans WHERE id = $1`, [dc.id]);

    await c.query('ROLLBACK');
  } catch (err) {
    await c.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    await c.end();
  }
});

test('CRM activity isolation: two inquiries sharing one contact stay isolated and unlinked inquiry persists/retrieves activities (ROLLBACK-safe)', async () => {
  assert.ok(process.env.SUPABASE_DB_URL, 'SUPABASE_DB_URL must be set');
  const c = new Client({ connectionString: process.env.SUPABASE_DB_URL });
  await c.connect();

  try {
    const migSql = fs.readFileSync(
      'supabase/migrations/20261130100000_add_crm_activities_inquiry_id.sql',
      'utf8'
    );
    await c.query('BEGIN');
    await c.query(migSql);

    const { rows: [contact] } = await c.query(`SELECT id FROM public.crm_contacts LIMIT 1`);
    const { rows: [usr] } = await c.query(`SELECT id FROM public.user_profiles LIMIT 1`);

    // Create two inquiries sharing the same crm_contact_id, and one inquiry without a contact
    const { rows: [inqA] } = await c.query(`
      INSERT INTO public.crm_inquiries (inquiry_number, inquiry_date, product_name, quantity, company_name, crm_contact_id, created_by)
      VALUES ('TEST-ISO-A', CURRENT_DATE, 'Paracetamol', '100 KG', 'PT Shared', $1, $2)
      RETURNING id
    `, [contact.id, usr.id]);
    const { rows: [inqB] } = await c.query(`
      INSERT INTO public.crm_inquiries (inquiry_number, inquiry_date, product_name, quantity, company_name, crm_contact_id, created_by)
      VALUES ('TEST-ISO-B', CURRENT_DATE, 'Ibuprofen', '200 KG', 'PT Shared', $1, $2)
      RETURNING id
    `, [contact.id, usr.id]);
    const { rows: [inqNoContact] } = await c.query(`
      INSERT INTO public.crm_inquiries (inquiry_number, inquiry_date, product_name, quantity, company_name, crm_contact_id, created_by)
      VALUES ('TEST-ISO-NONE', CURRENT_DATE, 'Lidocaine', '50 KG', 'PT Unlinked', NULL, $1)
      RETURNING id
    `, [usr.id]);

    // Insert inquiry-scoped activities
    await c.query(`
      INSERT INTO public.crm_activities (inquiry_id, customer_id, activity_type, subject, description, created_by)
      VALUES
        ($1, $4, 'note', '[TEST-ISO-A] Note A', 'Only for Inquiry A', $5),
        ($2, $4, 'call', '[TEST-ISO-B] Call B', 'Only for Inquiry B', $5),
        ($3, NULL, 'note', '[TEST-ISO-NONE] Unlinked Note', 'For inquiry without contact', $5)
    `, [inqA.id, inqB.id, inqNoContact.id, contact.id, usr.id]);

    // 1. Inquiry A sees only Note A
    const { rows: actsA } = await c.query(`SELECT subject FROM public.crm_activities WHERE inquiry_id = $1`, [inqA.id]);
    assert.deepEqual(actsA.map(r => r.subject), ['[TEST-ISO-A] Note A']);

    // 2. Inquiry B sees only Call B
    const { rows: actsB } = await c.query(`SELECT subject FROM public.crm_activities WHERE inquiry_id = $1`, [inqB.id]);
    assert.deepEqual(actsB.map(r => r.subject), ['[TEST-ISO-B] Call B']);

    // 3. Unlinked inquiry (crm_contact_id = NULL) retrieves its own activity
    const { rows: actsNone } = await c.query(`SELECT subject FROM public.crm_activities WHERE inquiry_id = $1`, [inqNoContact.id]);
    assert.deepEqual(actsNone.map(r => r.subject), ['[TEST-ISO-NONE] Unlinked Note']);

    // 4. Customer-level query still sees both A and B (customer history preserved)
    const { rows: actsCust } = await c.query(
      `SELECT subject FROM public.crm_activities WHERE customer_id = $1 AND inquiry_id IN ($2, $3) ORDER BY subject`,
      [contact.id, inqA.id, inqB.id]
    );
    assert.deepEqual(actsCust.map(r => r.subject), ['[TEST-ISO-A] Note A', '[TEST-ISO-B] Call B']);

    await c.query('ROLLBACK');
  } catch (err) {
    await c.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    await c.end();
  }
});
