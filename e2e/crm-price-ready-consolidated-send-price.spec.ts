import { test, expect } from '@playwright/test';
import fs from 'fs';

if (fs.existsSync('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome')) {
  test.use({ channel: 'chrome', video: 'off' });
} else {
  test.use({ video: 'off' });
}

test.describe('CRM Price Ready — Consolidated Send Price & Instant Composer (INQ-26-0154)', () => {
  let anonKey = '';

  test.beforeAll(() => {
    const envFile = fs.readFileSync('.env', 'utf8');
    const anonKeyMatch = envFile.match(/VITE_SUPABASE_ANON_KEY=(.*)/);
    anonKey = anonKeyMatch ? anonKeyMatch[1].trim() : '';
  });

  test('Price Ready selection detects pending INQ-26-0154.1, offers Include Related Products, and renders composer draft immediately', async ({
    page,
  }) => {
    page.on('pageerror', (err) => console.log('[PAGEERROR]', err.message));
    page.on('console', (msg) => {
      if (msg.type() === 'error') console.log('[CONSOLE_ERR]', msg.text());
    });
    const mockUser = {
      id: '1075a773-bb55-4296-bc71-af2eab9a0780',
      aud: 'authenticated',
      role: 'authenticated',
      email: 'kunal@avira.co.id',
      app_metadata: { provider: 'email', providers: ['email'] },
      user_metadata: { full_name: 'Kunal Lunkad' },
      created_at: '2025-10-31T12:00:00.000Z',
      updated_at: '2025-10-31T12:00:00.000Z',
    };
    const mockSession = {
      access_token: anonKey,
      token_type: 'bearer',
      expires_in: 3600,
      expires_at: Math.floor(Date.now() / 1000) + 7200,
      refresh_token: 'dummy-refresh-token',
      user: mockUser,
    };

    const todayStr = new Date().toISOString().slice(0, 10);
    const inq1 = {
      id: 'ee362ac2-e452-49a8-84e0-bc5fe1ec7465',
      inquiry_number: 'INQ-26-0154.1',
      inquiry_date: todayStr,
      company_name: 'PT. Mahakam Beta Farma',
      crm_contact_id: 'cust-mbf',
      contact_person: 'Purchasing',
      contact_email: 'purchasing@mahakam.co.id',
      product_name: 'THIAMINE DISULFIDE',
      specification: 'BP',
      quantity: '50 kg',
      supplier_name: null,
      requested_make: null,
      price_ready: false,
      offered_price: null,
      offered_price_currency: 'USD',
      quote_status: 'not_sent',
      kunal_price_status: 'pending',
      pipeline_status: 'new',
      status: 'pending',
      mail_subject: 'Re: Inquiry Thiamine',
      source_email_id: null,
      has_items: true,
      is_multi_product: true,
      created_at: new Date().toISOString(),
    };
    const inq2 = {
      id: 'b605cf39-2341-46b9-af49-3372fc84d16f',
      inquiry_number: 'INQ-26-0154.2',
      inquiry_date: todayStr,
      company_name: 'PT. Mahakam Beta Farma',
      crm_contact_id: 'cust-mbf',
      contact_person: 'Purchasing',
      contact_email: 'purchasing@mahakam.co.id',
      product_name: 'THIAMINE MONONITRATE',
      specification: 'USP',
      quantity: '100 kg',
      supplier_name: 'Prachi Pharmachem',
      requested_make: null,
      price_ready: true,
      offered_price: 41.91,
      offered_price_currency: 'USD',
      quote_status: 'not_sent',
      kunal_price_status: 'entered',
      pipeline_status: 'new',
      status: 'price_ready',
      mail_subject: 'Re: Inquiry Thiamine',
      source_email_id: null,
      has_items: true,
      is_multi_product: true,
      created_at: new Date().toISOString(),
    };

    const opt2 = {
      id: '7cc86f0f-3e64-4764-a499-c20d73624814',
      inquiry_id: inq2.id,
      offered_make: 'Prachi Pharmachem',
      supplier: 'Devansh - Shubham Pharmachem Pvt Ltd',
      selling_price: 41.91,
      selling_currency: 'USD',
      include_in_customer_quote: false,
      is_selected: true,
      specification: 'USP',
    };

    await page.route('**/auth/v1/token?grant_type=password*', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(mockSession) });
    });
    await page.route('**/auth/v1/user*', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(mockUser) });
    });

    await page.route('**/storage/v1/**', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) });
    });
    await page.route('**/rest/v1/**', async (route) => {
      const url = route.request().url();
      if (url.includes('lookup_login_email')) {
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ email: 'kunal@avira.co.id', is_active: true }) });
        return;
      }
      if (url.includes('user_permissions')) {
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([{ module: 'crm', can_access: true }]) });
        return;
      }
      if (url.includes('/rest/v1/user_profiles')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ id: mockUser.id, email: mockUser.email, full_name: 'Kunal Lunkad', role: 'admin', is_active: true }),
        });
        return;
      }
      if (url.includes('get_approved_customer_quote_options')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify([opt2]),
        });
        return;
      }
      if (url.includes('crm_inquiry_pricing_options')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify([opt2]),
        });
        return;
      }
      if (url.includes('crm_inquiries')) {
        // If Price Ready filter is active (price_ready=eq.true) without sibling OR filter, return only inq2
        const isPriceReadyQuery = url.includes('price_ready=eq.true') && !url.includes('or=');
        const rows = isPriceReadyQuery ? [inq2] : [inq1, inq2];
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          headers: { 'content-range': `0-${rows.length - 1}/${rows.length}` },
          body: JSON.stringify(rows),
        });
        return;
      }
      if (url.includes('email_inquiry_links')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify([
            { inquiry_id: inq1.id, gmail_message_id: 'msg-154', gmail_thread_id: 'thread-154', link_type: 'customer_inquiry' },
            { inquiry_id: inq2.id, gmail_message_id: 'msg-154', gmail_thread_id: 'thread-154', link_type: 'customer_inquiry' },
          ]),
        });
        return;
      }
      if (url.includes('company_profiles')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ company_name: 'PT. Avira Parama Farma' }),
        });
        return;
      }
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) });
    });

    await page.route('**/functions/v1/**', async (route) => {
      const url = route.request().url();
      // Simulate slow Gmail thread/connection check (800ms) to verify composer opens & renders draft immediately without waiting
      await new Promise((r) => setTimeout(r, 800));
      if (url.includes('gmail-inbox-message')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            messageId: 'msg-154',
            threadId: 'thread-154',
            subject: 'Re: Inquiry Thiamine',
            from: 'purchasing@mahakam.co.id',
            to: 'sales@avira.co.id',
          }),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ connected: true }),
      });
    });

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/crm/inquiries');
    const signInBtn = page.getByRole('button', { name: 'Sign In' });
    const priceReadyBtn = page.getByRole('button', { name: /Price Ready/i }).first();
    await Promise.race([
      signInBtn.waitFor({ state: 'visible', timeout: 15000 }),
      priceReadyBtn.waitFor({ state: 'visible', timeout: 15000 }),
    ]);
    if (await signInBtn.isVisible().catch(() => false)) {
      await page.locator('input[type="text"], input[type="email"]').first().fill('kunal@avira.co.id');
      await page.locator('input[type="password"]').fill('password123');
      await signInBtn.click();
    }

    // Click Price Ready KPI pill
    await expect(priceReadyBtn).toBeVisible({ timeout: 15000 });
    await priceReadyBtn.click();

    // Only INQ-26-0154.2 should be visible in Price Ready view
    const row2 = page.locator('tr', { hasText: 'INQ-26-0154.2' }).first();
    await expect(row2).toBeVisible({ timeout: 10000 });

    // Select INQ-26-0154.2 and click Send Price
    await row2.locator('input[type="checkbox"]').check();
    await page.getByRole('button', { name: /Send Price/i }).click();

    // Must offer the exact same Consolidated Customer Inquiry Detected modal (1 ready to quote, 1 pending)
    await expect(page.getByText('Consolidated Customer Inquiry Detected')).toBeVisible({ timeout: 5000 });
    await expect(page.getByText(/1 ready to quote/i)).toBeVisible();
    await expect(page.getByText(/1 pending/i)).toBeVisible();

    // Click Include All 2 Related Products and measure instant composer render
    const t0 = Date.now();
    await page.getByRole('button', { name: /Include All 2 Related Products/i }).click();

    await expect(page.getByText('Quotation Summary (2 products)')).toBeVisible({ timeout: 2000 });
    const shellElapsedMs = Date.now() - t0;

    // Draft body with both tables must be visible immediately (before 800ms delayed edge functions!)
    const editor = page.locator('.crm-html-editor');
    await expect(editor).toBeVisible();
    await expect(editor).toContainText('THIAMINE MONONITRATE');
    await expect(editor).toContainText('Prachi Pharmachem');
    await expect(editor).toContainText('THIAMINE DISULFIDE');
    await expect(editor).toContainText('The remaining items are pending. We are working on them and will update you shortly.');
    await expect(editor).not.toContainText('Devansh - Shubham Pharmachem Pvt Ltd');

    const perf = await page.evaluate(() => (window as unknown as { __sendPricePerf?: Record<string, number> }).__sendPricePerf);
    console.log('[E2E Perf]', { shellElapsedMs, perf });
    expect(shellElapsedMs).toBeLessThan(1500);
  });

  test('INQ-26-0145.1/.2/.3 consolidated preview displays exact per-product manufacturers in GmailLikeComposer UI', async ({
    page,
  }) => {
    const mockUser = {
      id: '1075a773-bb55-4296-bc71-af2eab9a0780',
      aud: 'authenticated',
      role: 'authenticated',
      email: 'kunal@avira.co.id',
      app_metadata: { provider: 'email', providers: ['email'] },
      user_metadata: { full_name: 'Kunal Lunkad' },
      created_at: '2025-10-31T12:00:00.000Z',
      updated_at: '2025-10-31T12:00:00.000Z',
    };
    const mockSession = {
      access_token: anonKey,
      token_type: 'bearer',
      expires_in: 3600,
      expires_at: Math.floor(Date.now() / 1000) + 7200,
      refresh_token: 'dummy-refresh-token',
      user: mockUser,
    };

    const todayStr = new Date().toISOString().slice(0, 10);
    const inq1 = {
      id: '2b3ab978-b9e8-431f-92d8-209578524cd4',
      inquiry_number: 'INQ-26-0145.1',
      inquiry_date: todayStr,
      company_name: 'PT. Novell Pharmaceutical Laboratories',
      crm_contact_id: 'cust-novell',
      contact_person: 'Novell Team',
      contact_email: 'purchasing@novellpharm.com',
      product_name: 'Monobasic Sodium PO 4 .H 2 O',
      specification: null,
      quantity: '190 KG',
      supplier_name: 'Hindustan Phosphates Pvt Ltd',
      requested_make: null,
      price_ready: true,
      offered_price: 7.55,
      offered_price_currency: 'USD',
      quote_status: 'not_sent',
      kunal_price_status: 'entered',
      pipeline_status: 'new',
      status: 'price_ready',
      mail_subject: 'RE: PT NOVELL - INQUIRY DECEMBER 1',
      source_email_id: null,
      has_items: true,
      is_multi_product: true,
      created_at: new Date().toISOString(),
    };
    const inq2 = {
      ...inq1,
      id: '85cc7bde-24c7-41a1-b7b1-31e0868b839f',
      inquiry_number: 'INQ-26-0145.2',
      product_name: 'Dibasic Sodium PO 4 .7H 2 O',
      quantity: '75 KG',
      offered_price: 6.93,
    };
    const inq3 = {
      ...inq1,
      id: 'a74ce60f-4e7b-417d-82e7-24b7d5014c7e',
      inquiry_number: 'INQ-26-0145.3',
      product_name: 'IPRATROPIUM BROMIDE',
      quantity: '300 G',
      supplier_name: 'Aarti Industries',
      requested_make: 'Aarti',
      offered_price: 4.85,
    };

    const opts = [
      {
        id: '9b924a93-4ddb-4a2d-b071-387c588da8f6',
        inquiry_id: inq1.id,
        offered_make: 'Hindustan Phosphates Pvt Ltd',
        supplier: 'Devansh - Shubham Pharmachem Pvt Ltd',
        selling_price: 7.55,
        selling_currency: 'USD',
        include_in_customer_quote: false,
        is_selected: true,
        specification: null,
      },
      {
        id: '9ada6155-2eb9-4cef-929a-72245508b632',
        inquiry_id: inq2.id,
        offered_make: 'Hindustan Phosphates Pvt Ltd',
        supplier: 'Devansh - Shubham Pharmachem Pvt Ltd',
        selling_price: 6.93,
        selling_currency: 'USD',
        include_in_customer_quote: false,
        is_selected: true,
        specification: null,
      },
      {
        id: '8e926381-c107-4a96-a7b3-04a85d589588',
        inquiry_id: inq3.id,
        offered_make: 'Aarti Industries',
        supplier: 'Devansh - Shubham Pharmachem Pvt Ltd',
        selling_price: 4.85,
        selling_currency: 'USD',
        include_in_customer_quote: false,
        is_selected: true,
        specification: null,
      },
    ];

    await page.route('**/auth/v1/token?grant_type=password*', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(mockSession) });
    });
    await page.route('**/auth/v1/user*', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(mockUser) });
    });
    await page.route('**/storage/v1/**', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) });
    });
    await page.route('**/rest/v1/**', async (route) => {
      const url = route.request().url();
      if (url.includes('lookup_login_email')) {
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ email: 'kunal@avira.co.id', is_active: true }) });
        return;
      }
      if (url.includes('user_permissions')) {
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([{ module: 'crm', can_access: true }]) });
        return;
      }
      if (url.includes('/rest/v1/user_profiles')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ id: mockUser.id, email: mockUser.email, full_name: 'Kunal Lunkad', role: 'admin', is_active: true }),
        });
        return;
      }
      if (url.includes('get_approved_customer_quote_options')) {
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(opts) });
        return;
      }
      if (url.includes('crm_inquiry_pricing_options')) {
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(opts) });
        return;
      }
      if (url.includes('crm_inquiries')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          headers: { 'content-range': '0-2/3' },
          body: JSON.stringify([inq1, inq2, inq3]),
        });
        return;
      }
      if (url.includes('email_inquiry_links')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify([
            { inquiry_id: inq1.id, gmail_message_id: 'msg-145', gmail_thread_id: 'thread-145', link_type: 'customer_inquiry' },
          ]),
        });
        return;
      }
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) });
    });
    await page.route('**/functions/v1/**', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ connected: true }) });
    });

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/crm/inquiries');
    const signInBtn = page.getByRole('button', { name: 'Sign In' });
    const groupRow = page.locator('tr[data-parent-inquiry-number="INQ-26-0145"]').first();
    await Promise.race([
      signInBtn.waitFor({ state: 'visible', timeout: 15000 }),
      groupRow.waitFor({ state: 'visible', timeout: 15000 }),
    ]);
    if (await signInBtn.isVisible().catch(() => false)) {
      await page.locator('input[type="text"], input[type="email"]').first().fill('kunal@avira.co.id');
      await page.locator('input[type="password"]').fill('password123');
      await signInBtn.click();
    }

    await expect(groupRow).toBeVisible({ timeout: 15000 });
    await groupRow.locator('input[type="checkbox"]').check();
    await expect(page.getByText('3 selected', { exact: true })).toBeVisible({ timeout: 10000 });
    await page.getByRole('button', { name: /Send Price/i }).click();

    await expect(page.getByText('Quotation Summary (3 products)')).toBeVisible({ timeout: 5000 });
    const editor = page.locator('.crm-html-editor');
    await expect(editor).toBeVisible();
    await expect(editor).toContainText('INQ-26-0145.1');
    await expect(editor).toContainText('INQ-26-0145.2');
    await expect(editor).toContainText('INQ-26-0145.3');
    await expect(editor).toContainText('Hindustan Phosphates Pvt Ltd');
    await expect(editor).toContainText('Aarti Industries');
    await expect(editor).not.toContainText('Devansh - Shubham Pharmachem Pvt Ltd');
  });

  test('Immediate composer closure after mocked Gmail delivery while CRM logging completes in background', async ({
    page,
  }) => {
    const mockUser = {
      id: '1075a773-bb55-4296-bc71-af2eab9a0780',
      aud: 'authenticated',
      role: 'authenticated',
      email: 'kunal@avira.co.id',
      app_metadata: { provider: 'email', providers: ['email'] },
      user_metadata: { full_name: 'Kunal Lunkad' },
      created_at: '2025-10-31T12:00:00.000Z',
      updated_at: '2025-10-31T12:00:00.000Z',
    };
    const mockSession = {
      access_token: anonKey,
      token_type: 'bearer',
      expires_in: 3600,
      expires_at: Math.floor(Date.now() / 1000) + 7200,
      refresh_token: 'dummy-refresh-token',
      user: mockUser,
    };

    const todayStr = new Date().toISOString().slice(0, 10);
    const inq1 = {
      id: 'ee362ac2-e452-49a8-84e0-bc5fe1ec7465',
      inquiry_number: 'INQ-26-0154.1',
      inquiry_date: todayStr,
      company_name: 'PT. Mahakam Beta Farma',
      crm_contact_id: 'cust-mbf',
      contact_person: 'Purchasing',
      contact_email: 'adam.setiono@mbf.co.id',
      product_name: 'THIAMINE DISULFIDE',
      specification: 'BP',
      quantity: '50 kg',
      price_ready: false,
      offered_price: null,
      offered_price_currency: 'USD',
      quote_status: 'not_sent',
      kunal_price_status: 'pending',
      pipeline_status: 'new',
      status: 'pending',
      mail_subject: 'Re: Inquiry Thiamine',
      source_email_id: null,
      has_items: true,
      is_multi_product: true,
      created_at: new Date().toISOString(),
    };
    const inq2 = {
      ...inq1,
      id: 'b605cf39-2341-46b9-af49-3372fc84d16f',
      inquiry_number: 'INQ-26-0154.2',
      product_name: 'THIAMINE MONONITRATE',
      price_ready: true,
      offered_price: 41.91,
      kunal_price_status: 'entered',
      status: 'price_ready',
    };

    const opt2 = {
      id: '7cc86f0f-3e64-4764-a499-c20d73624814',
      inquiry_id: inq2.id,
      offered_make: 'Prachi Pharmachem',
      selling_price: 41.91,
      selling_currency: 'USD',
      include_in_customer_quote: false,
      is_selected: true,
    };

    const patchedIds: string[] = [];
    let sendBulkBody: Record<string, unknown> | null = null;
    let outboxRpcCalled = false;

    await page.route('**/auth/v1/token?grant_type=password*', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(mockSession) });
    });
    await page.route('**/auth/v1/user*', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(mockUser) });
    });
    await page.route('**/storage/v1/**', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) });
    });
    await page.route('**/rest/v1/**', async (route) => {
      const url = route.request().url();
      const method = route.request().method();
      if (url.includes('lookup_login_email')) {
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ email: 'kunal@avira.co.id', is_active: true }) });
        return;
      }
      if (url.includes('user_permissions')) {
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([{ module: 'crm', can_access: true }]) });
        return;
      }
      if (url.includes('/rest/v1/user_profiles')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ id: mockUser.id, email: mockUser.email, full_name: 'Kunal Lunkad', role: 'admin', is_active: true }),
        });
        return;
      }
      if (url.includes('get_approved_customer_quote_options')) {
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([opt2]) });
        return;
      }
      if (url.includes('crm_inquiry_pricing_options')) {
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([opt2]) });
        return;
      }
      if (url.includes('/rest/v1/rpc/process_crm_email_delivery_outbox')) {
        const rpcBody = (route.request().postDataJSON() || {}) as Record<string, unknown>;
        if (rpcBody.p_outbox_id === 'outbox-e2e-154') {
          // Simulate slow 800ms server outbox reconciliation — composer MUST close long before this finishes!
          await new Promise((r) => setTimeout(r, 800));
          outboxRpcCalled = true;
          patchedIds.push(inq2.id);
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify([{ outbox_id: 'outbox-e2e-154', status: 'completed', error_message: null }]),
          });
          return;
        }
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) });
        return;
      }
      if (url.includes('crm_email_activities') && method === 'POST') {
        // Simulate slow 800ms CRM activity insert — composer MUST close long before this finishes!
        await new Promise((r) => setTimeout(r, 800));
        await route.fulfill({ status: 201, contentType: 'application/json', body: JSON.stringify({ id: 'act-e2e-1' }) });
        return;
      }
      if (url.includes('bulk_email_campaigns') && method === 'POST') {
        await route.fulfill({ status: 201, contentType: 'application/json', body: JSON.stringify({ id: 'camp-e2e-1' }) });
        return;
      }
      if (url.includes('crm_inquiries') && method === 'PATCH') {
        const body = route.request().postDataJSON() as Record<string, unknown>;
        if (body?.quote_status === 'sent' && url.includes(inq2.id)) {
          patchedIds.push(inq2.id);
        }
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([inq2]) });
        return;
      }
      if (url.includes('crm_inquiries')) {
        const rows = patchedIds.includes(inq2.id) ? [inq1, { ...inq2, quote_status: 'sent', price_quoted: true }] : [inq1, inq2];
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          headers: { 'content-range': '0-1/2' },
          body: JSON.stringify(rows),
        });
        return;
      }
      if (url.includes('email_inquiry_links')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify([{ inquiry_id: inq2.id, gmail_message_id: 'msg-154', gmail_thread_id: 'thread-154', link_type: 'customer_inquiry' }]),
        });
        return;
      }
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) });
    });
    await page.route('**/functions/v1/**', async (route) => {
      const url = route.request().url();
      if (url.includes('send-bulk-email')) {
        sendBulkBody = route.request().postDataJSON() as Record<string, unknown>;
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            success: true,
            outboxId: 'outbox-e2e-154',
            messageId: 'e2e-msg-154',
            threadId: 'thread-154',
          }),
        });
        return;
      }
      if (url.includes('gmail-inbox-message')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ messageId: 'msg-154', threadId: 'thread-154', subject: 'Re: Inquiry Thiamine', from: 'adam.setiono@mbf.co.id', to: 'sales@avira.co.id' }),
        });
        return;
      }
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ connected: true }) });
    });

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/crm/inquiries');
    const signInBtn = page.getByRole('button', { name: 'Sign In' });
    const groupRow = page.locator('tr[data-parent-inquiry-number="INQ-26-0154"]').first();
    await Promise.race([
      signInBtn.waitFor({ state: 'visible', timeout: 15000 }),
      groupRow.waitFor({ state: 'visible', timeout: 15000 }),
    ]);
    if (await signInBtn.isVisible().catch(() => false)) {
      await page.locator('input[type="text"], input[type="email"]').first().fill('kunal@avira.co.id');
      await page.locator('input[type="password"]').fill('password123');
      await signInBtn.click();
    }

    await expect(groupRow).toBeVisible({ timeout: 15000 });
    await groupRow.locator('input[type="checkbox"]').check();
    await expect(page.getByText('2 selected', { exact: true })).toBeVisible({ timeout: 10000 });
    await page.getByRole('button', { name: /Send Price/i }).click();

    await expect(page.getByText('Quotation Summary (2 products)')).toBeVisible({ timeout: 5000 });
    const unthreadedToggle = page.getByLabel(/send as a new unthreaded email/i);
    await expect(unthreadedToggle).toBeVisible({ timeout: 6000 });
    await unthreadedToggle.check();
    const sendBtn = page.getByRole('button', { name: /^Send$/i });
    await expect(sendBtn).toBeEnabled({ timeout: 8000 });
    await sendBtn.click();

    // Composer MUST close immediately (< 500ms after Gmail delivery, before 800ms delayed server outbox RPC!) and show toast
    await expect(page.getByText('Quotation Summary (2 products)')).toBeHidden({ timeout: 3000 });
    await expect(page.getByText('Email sent successfully')).toBeVisible({ timeout: 3000 });
    const perfImmediate = await page.evaluate(() => (window as unknown as { __sendPricePerf?: Record<string, number> }).__sendPricePerf);
    expect(perfImmediate?.composerClosedAfterDeliveryMs ?? 999).toBeLessThan(500);

    // Background server outbox reconciliation completes and marks INQ-26-0154.2 as quote_status=sent
    await expect.poll(() => outboxRpcCalled && patchedIds.includes(inq2.id), { timeout: 5000 }).toBe(true);
    expect(sendBulkBody?.mode).toBe('price');
    expect(sendBulkBody?.quotedInquiryIds).toEqual([inq2.id]);
    expect(sendBulkBody?.pendingInquiryIds).toEqual([inq1.id]);
    console.log('[E2E Closure Perf]', perfImmediate);
  });
});
