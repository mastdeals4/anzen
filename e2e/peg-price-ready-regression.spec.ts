import { test, expect } from '@playwright/test';

const anonKey =
  process.env.VITE_SUPABASE_ANON_KEY ||
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImRrcnRzcWllbmxocG91b2htZmtpIiwicm9sZSI6ImFub24iLCJpYXQiOjE3NjE2NzAwODcsImV4cCI6MjA3NzI0NjA4N30.8J0g1i91y8726537';

test.use({ channel: 'chrome', video: 'off' });

test.describe('PEG Price Ready & Kunal Pricing Save Regression', () => {
  test('Uncommitted option selling_price and suggested_quote_usd are never Completed; Save commits via RPC without overwriting parent quote', async ({ page }) => {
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

    const inq1000 = '4c739015-bf11-4b1f-90e1-3b6b3faafc63';
    const inq3350 = 'eabc7dbf-05c5-463c-8b51-31fb6f3ac939';
    const opt1000 = '67f08372-2b91-4ae9-b658-803384cd2a91';
    const opt3350 = 'c6bfe249-dce5-42d5-9c79-83e84b289fe9';

    const inquiries = [
      {
        id: inq1000,
        inquiry_number: 'INQ-26-0155.3',
        aceerp_no: 'ACE-155',
        company_name: 'PT Pharma Test',
        product_name: 'PEG 1000',
        specification: 'USP',
        quantity: '500 kg',
        supplier_name: 'Any Make',
        requested_make: 'Pharcos',
        source_status: 'received',
        document_status: 'received',
        kunal_price_status: 'pending',
        price_ready: false,
        quote_status: 'not_sent',
        purchase_price: 4.38,
        offered_price: null,
        purchase_price_currency: 'USD',
        offered_price_currency: 'USD',
        remarks: null,
        kunal_pricing_requested_at: '2026-12-08T04:00:00Z',
        inquiry_date: '2026-12-08',
        created_at: '2026-12-08T04:00:00Z',
      },
      {
        id: inq3350,
        inquiry_number: 'INQ-26-0155.5',
        aceerp_no: 'ACE-155',
        company_name: 'PT Pharma Test',
        product_name: 'PEG 3350',
        specification: 'USP',
        quantity: '500 kg',
        supplier_name: 'Pharcos',
        requested_make: 'Pharcos',
        source_status: 'received',
        document_status: 'received',
        kunal_price_status: 'pending',
        price_ready: false,
        quote_status: 'not_sent',
        purchase_price: 4.62,
        offered_price: null,
        purchase_price_currency: 'USD',
        offered_price_currency: 'USD',
        remarks: null,
        kunal_pricing_requested_at: '2026-12-08T04:00:00Z',
        inquiry_date: '2026-12-08',
        created_at: '2026-12-08T04:00:00Z',
      },
    ];

    const pricingOptions = [
      {
        id: opt1000,
        inquiry_id: inq1000,
        source_type: 'india',
        offered_make: 'Pharcos',
        supplier: 'Devansh - Shubham Pharmachem Pvt Ltd',
        source_price: 355,
        source_currency: 'INR',
        selling_price: 4.55,
        selling_currency: 'USD',
        landed_cost_usd: 4.38,
        suggested_quote_usd: 4.55,
        margin_pct: 4.0,
        packing: '50 kg Open top carboys',
        lead_time: '2–3 months',
        is_selected: true,
        include_in_customer_quote: true,
        is_accepted: false,
        availability: 'available',
      },
      {
        id: opt3350,
        inquiry_id: inq3350,
        source_type: 'india',
        offered_make: 'Pharcos',
        supplier: 'Devansh - Shubham Pharmachem Pvt Ltd',
        source_price: 375,
        source_currency: 'INR',
        selling_price: null,
        selling_currency: 'USD',
        landed_cost_usd: 4.62,
        suggested_quote_usd: 4.8,
        margin_pct: 4.0,
        packing: '25 kg HMHDPE drum',
        lead_time: '2–3 months',
        is_selected: false,
        include_in_customer_quote: true,
        is_accepted: false,
        availability: 'available',
      },
    ];

    const rpcPayloads: any[] = [];
    const inquiryPatchPayloads: any[] = [];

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
        await route.fulfill({ json: inquiries });
      } else {
        const body = route.request().postDataJSON();
        inquiryPatchPayloads.push(body);
        await route.fulfill({ json: [inquiries[0]] });
      }
    });
    await page.route('**/rest/v1/crm_inquiry_pricing_options*', async (route) => {
      await route.fulfill({ json: pricingOptions });
    });
    await page.route('**/rest/v1/rpc/save_crm_inquiry_pricing_options*', async (route) => {
      const body = route.request().postDataJSON();
      rpcPayloads.push(body);
      const savedOpts = (body?.p_options || []).map((o: any, i: number) => ({
        ...o,
        id: o.id || `saved-opt-${i}`,
      }));
      await route.fulfill({ json: savedOpts });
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
    const firstRowText = page.getByText('INQ-26-0155.3');
    await expect(firstRowText).toBeVisible({ timeout: 15000 });
    await expect(page.getByText('INQ-26-0155.5')).toBeVisible();

    // Neither row should be marked Completed while parent offered_price is NULL / price_ready is false
    await expect(page.getByRole('button', { name: /Completed \(0\)/i })).toBeVisible();
    await expect(page.getByRole('button', { name: /NEED ACTION NOW 2/i })).toBeVisible();

    // Save INQ-26-0155.3
    await page.getByRole('button', { name: 'Save' }).first().click();
    await expect(page.getByText('Pricing saved for INQ-26-0155.3.')).toBeVisible({ timeout: 5000 });
    await expect(page.getByRole('button', { name: /Completed \(1\)/i })).toBeVisible();

    // Verify RPC received is_selected: true and selling_price: 4.55
    expect(rpcPayloads.length).toBe(1);
    expect(rpcPayloads[0].p_inquiry_id).toBe(inq1000);
    expect(rpcPayloads[0].p_options[0].is_selected).toBe(true);
    expect(rpcPayloads[0].p_options[0].selling_price).toBe(4.55);

    // Verify secondary PATCH on crm_inquiries did NOT overwrite any price/status fields
    expect(inquiryPatchPayloads.length).toBe(1);
    expect(inquiryPatchPayloads[0]).not.toHaveProperty('offered_price');
    expect(inquiryPatchPayloads[0]).not.toHaveProperty('purchase_price');
    expect(inquiryPatchPayloads[0]).not.toHaveProperty('kunal_price_status');
    expect(inquiryPatchPayloads[0]).not.toHaveProperty('price_ready');
    expect(inquiryPatchPayloads[0]).not.toHaveProperty('supplier_name');
  });
});
