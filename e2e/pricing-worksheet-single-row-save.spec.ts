import { test, expect } from '@playwright/test';

const anonKey =
  process.env.VITE_SUPABASE_ANON_KEY ||
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImRrcnRzcWllbmxocG91b2htZmtpIiwicm9sZSI6ImFub24iLCJpYXQiOjE3NjE2NzAwODcsImV4cCI6MjA3NzI0NjA4N30.8J0g1i91y8726537';

test.use({ channel: 'chrome', video: 'off' });

test.describe('PricingWorksheet Single-Row Save Performance', () => {
  test('Save updates only the saved inquiry without triggering broad workspace reload or spinner', async ({ page }) => {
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

    const inq1 = '11111111-1111-4111-8111-111111111111';
    const inq2 = '22222222-2222-4222-8222-222222222222';
    const opt1 = 'aaaa1111-1111-4111-8111-111111111111';
    const opt2 = 'aaaa2222-2222-4222-8222-222222222222';

    const inquiries = [
      {
        id: inq1,
        inquiry_number: 'INQ-26-0901.1',
        aceerp_no: 'ACE-901',
        company_name: 'PT Pharma Alpha',
        product_name: 'PEG 3350',
        specification: 'USP',
        quantity: '500 kg',
        supplier_name: 'Pharcos',
        requested_make: 'Pharcos',
        source_status: 'received',
        document_status: 'received',
        kunal_price_status: 'pending',
        quote_status: 'not_sent',
        purchase_price: null,
        offered_price: null,
        purchase_price_currency: 'INR',
        offered_price_currency: 'USD',
        remarks: null,
        kunal_pricing_requested_at: '2026-12-07T08:00:00Z',
        inquiry_date: '2026-12-07',
        created_at: '2026-12-07T08:00:00Z',
      },
      {
        id: inq2,
        inquiry_number: 'INQ-26-0902.1',
        aceerp_no: 'ACE-902',
        company_name: 'PT Pharma Beta',
        product_name: 'Mannitol',
        specification: 'BP',
        quantity: '1000 kg',
        supplier_name: 'Roquette',
        requested_make: 'Roquette',
        source_status: 'received',
        document_status: 'pending',
        kunal_price_status: 'pending',
        quote_status: 'not_sent',
        purchase_price: null,
        offered_price: null,
        purchase_price_currency: 'INR',
        offered_price_currency: 'USD',
        remarks: null,
        kunal_pricing_requested_at: '2026-12-07T08:00:00Z',
        inquiry_date: '2026-12-07',
        created_at: '2026-12-07T08:00:00Z',
      },
    ];

    const pricingOptions = [
      {
        id: opt1,
        inquiry_id: inq1,
        source_type: 'india',
        offered_make: 'Pharcos',
        supplier: 'Devansh',
        source_price: 375,
        source_currency: 'INR',
        selling_price: null,
        selling_currency: 'USD',
        landed_cost_usd: 5.1,
        suggested_quote_usd: 5.4,
        margin_pct: 4.0,
        packing: '25 kg HMDHPE drum',
        lead_time: '2–3 months',
        is_selected: true,
        include_in_customer_quote: true,
        is_accepted: false,
        availability: 'available',
      },
      {
        id: opt2,
        inquiry_id: inq1,
        source_type: 'india',
        offered_make: 'Clariant',
        supplier: 'Alt Supplier',
        source_price: 410,
        source_currency: 'INR',
        selling_price: null,
        selling_currency: 'USD',
        landed_cost_usd: 5.5,
        suggested_quote_usd: 5.8,
        margin_pct: 4.0,
        packing: '25 kg bag',
        lead_time: '1–2 months',
        is_selected: false,
        include_in_customer_quote: true,
        is_accepted: false,
        availability: 'available',
      },
    ];

    let trackingAfterSave = false;
    const postSaveBroadGets = [];

    await page.route('**/rest/v1/**', async (route) => {
      await route.fulfill({ json: [] });
    });
    await page.route('**/functions/v1/username-login', async (route) => {
      await route.fulfill({ json: mockSession });
    });
    await page.route('**/auth/v1/token*', async (route) => {
      await route.fulfill({ json: mockSession });
    });
    await page.route('**/auth/v1/user*', async (route) => {
      await route.fulfill({ json: mockUser });
    });
    await page.route('**/rest/v1/rpc/lookup_login_email*', async (route) => {
      await route.fulfill({ json: { email: 'kunal@avira.co.id', is_active: true } });
    });
    await page.route('**/rest/v1/user_permissions*', async (route) => {
      await route.fulfill({ json: [{ module: 'pricing', can_access: true }, { module: 'crm', can_access: true }] });
    });
    await page.route('**/rest/v1/user_profiles*', async (route) => {
      await route.fulfill({
        json: { id: mockUser.id, email: mockUser.email, full_name: 'Kunal Lunkad', role: 'admin', is_active: true },
      });
    });
    await page.route('**/rest/v1/pricing_settings*', async (route) => {
      await route.fulfill({
        json: [{
          id: 'ps-1',
          inr_usd_mode: 'manual',
          inr_usd_manual_rate: 91.5,
          inr_usd_cached_rate: 91.5,
          inr_usd_buffer: 0,
        }],
      });
    });
    await page.route('**/rest/v1/crm_inquiries*', async (route) => {
      const method = route.request().method();
      if (method === 'GET') {
        if (trackingAfterSave) postSaveBroadGets.push('crm_inquiries');
        await route.fulfill({ json: inquiries });
      } else {
        await route.fulfill({ json: [inquiries[0]] });
      }
    });
    await page.route('**/rest/v1/crm_inquiry_pricing_options*', async (route) => {
      if (route.request().method() === 'GET') {
        if (trackingAfterSave) postSaveBroadGets.push('crm_inquiry_pricing_options');
        await route.fulfill({ json: pricingOptions });
      } else {
        await route.fulfill({ json: pricingOptions });
      }
    });
    await page.route('**/rest/v1/kunal_ai_email_reviews*', async (route) => {
      if (route.request().method() === 'GET') {
        if (trackingAfterSave) postSaveBroadGets.push('kunal_ai_email_reviews');
        await route.fulfill({ json: [] });
      } else {
        await route.fulfill({ json: [] });
      }
    });
    await page.route('**/rest/v1/crm_product_documents*', async (route) => {
      if (route.request().method() === 'GET') {
        if (trackingAfterSave) postSaveBroadGets.push('crm_product_documents');
      }
      await route.fulfill({ json: [] });
    });
    await page.route('**/rest/v1/crm_email_activities*', async (route) => {
      if (route.request().method() === 'GET') {
        if (trackingAfterSave) postSaveBroadGets.push('crm_email_activities');
      }
      await route.fulfill({ json: [] });
    });
    await page.route('**/rest/v1/rpc/save_crm_inquiry_pricing_options*', async (route) => {
      await route.fulfill({ json: pricingOptions });
    });
    await page.route('**/rest/v1/pricing_ledger*', async (route) => {
      await route.fulfill({ json: [] });
    });
    await page.route('**/rest/v1/crm_inquiry_timeline*', async (route) => {
      await route.fulfill({ json: [] });
    });

    await page.addInitScript(
      ({ session, user }) => {
        localStorage.setItem('sb-dkrtsqienlhpouohmfki-auth-token', JSON.stringify(session));
        localStorage.setItem('anzen_user_profile_cache', JSON.stringify({
          id: user.id,
          email: user.email,
          full_name: 'Kunal Lunkad',
          role: 'admin',
          is_active: true,
        }));
      },
      { session: mockSession, user: mockUser }
    );

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/pricing-worksheet', { waitUntil: 'domcontentloaded' });
    const signInBtn = page.getByRole('button', { name: 'Sign In' });
    const firstRowText = page.getByText('INQ-26-0901.1');
    await Promise.race([
      signInBtn.waitFor({ state: 'visible', timeout: 15000 }).catch(() => {}),
      firstRowText.waitFor({ state: 'visible', timeout: 15000 }).catch(() => {}),
    ]);
    if (await signInBtn.isVisible().catch(() => false)) {
      await page.locator('input[type="text"], input[type="email"]').first().fill('kunal@avira.co.id');
      await page.locator('input[type="password"]').fill('password123');
      await signInBtn.click();
    }
    await expect(firstRowText).toBeVisible({ timeout: 15000 });
    await expect(page.getByRole('button', { name: /NEED ACTION NOW 1/i })).toBeVisible();
    await expect(page.getByRole('button', { name: /All \(2\)/i })).toBeVisible();

    // Enter quoted price on INQ-26-0901.1
    const quoteInput = page.locator('input[title="Actual Customer Quoted Price"]').first();
    await quoteInput.fill('6.5');

    // Start tracking broad GET reloads right before clicking Save
    trackingAfterSave = true;
    const t0 = Date.now();
    const saveButtons = page.getByRole('button', { name: 'Save' });
    await saveButtons.first().click();

    // Expect Saved toast and immediate status transition (NEED ACTION NOW -> 0, Completed -> 1)
    await expect(page.getByText('Pricing saved for INQ-26-0901.1.')).toBeVisible({ timeout: 5000 });
    const elapsedMs = Date.now() - t0;
    await expect(page.getByRole('button', { name: /Completed \(1\)/i })).toBeVisible();

    // Wait briefly for any stray debounced invalidation/reload timers
    await page.waitForTimeout(600);

    // Zero broad table GET reloads after Save!
    expect(postSaveBroadGets).toEqual([]);
    await expect(page.getByText('Loading pricing worksheet...')).toHaveCount(0);

    // Switch to All (2) and verify both rows remain visible
    await page.getByRole('button', { name: /All \(2\)/i }).click();
    await expect(page.getByRole('button', { name: 'INQ-26-0901.1' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'INQ-26-0902.1' })).toBeVisible();

    console.log(`[PERF] Single-row Save -> toast & local row update completed in ${elapsedMs}ms with 0 broad reloads.`);
  });
});
