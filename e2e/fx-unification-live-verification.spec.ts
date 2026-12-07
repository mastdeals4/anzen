import { test, expect } from '@playwright/test';
import fs from 'fs';

if (fs.existsSync('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome')) {
  test.use({ channel: 'chrome', video: 'off' });
} else {
  test.use({ video: 'off' });
}

test.describe('FX Unification Live Browser Verification — Price Calculator vs Kunal Pricing', () => {
  let anonKey = '';

  test.beforeAll(() => {
    const envFile = fs.readFileSync('.env', 'utf8');
    const anonKeyMatch = envFile.match(/VITE_SUPABASE_ANON_KEY=(.*)/);
    anonKey = anonKeyMatch ? anonKeyMatch[1].trim() : '';
  });

  test('Price Calculator and Kunal Pricing resolve the same live INR/USD rate (91.655299) and identical INR 3,400/kg FCL results', async ({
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

    const livePricingSettings = {
      id: 'd39dce71-0b52-44d0-89a3-5a555b2133e8',
      config: {
        fcl: {
          '20ft': {
            clearance: 1100,
            capacity: { mixed: 12000, bags_25kg: 19000, bags_50kg: 19000, drums_25kg: 7500, drums_50kg: 10000 },
          },
          '40ft': {
            clearance: 1600,
            capacity: { mixed: 25000, bags_25kg: 26000, bags_50kg: 26000, drums_25kg: 15000, drums_50kg: 20000 },
          },
        },
        general: {
          fx_mode: 'auto',
          inr_usd_mode: 'auto',
          inr_usd_buffer: 1.5,
          manual_fx_rate: 0,
          fx_buffer_percent: 0,
          inr_usd_cached_at: 1789657015359,
          inr_usd_cached_rate: 96.021592,
          inr_usd_manual_rate: 0,
        },
      },
    };

    const inqId = 'b605cf39-2341-46b9-af49-3372fc84d16f';
    const mockInquiry = {
      id: inqId,
      inquiry_number: 'INQ-26-0154.2',
      company_name: 'PT. Mahakam Beta Farma',
      product_name: 'THIAMINE MONONITRATE',
      specification: 'USP',
      quantity: '12000 kg',
      supplier_name: 'Prachi Pharmachem',
      requested_make: null,
      source_status: 'received',
      document_status: 'received',
      kunal_price_status: 'pending',
      quote_status: 'not_sent',
      purchase_price: null,
      offered_price: null,
      purchase_price_currency: 'INR',
      offered_price_currency: 'USD',
      remarks: '',
      inquiry_date: new Date().toISOString().slice(0, 10),
      created_at: new Date().toISOString(),
    };
    const mockOpt = {
      id: '7cc86f0f-3e64-4764-a499-c20d73624814',
      inquiry_id: inqId,
      source_type: 'india',
      offered_make: 'Prachi Pharmachem',
      supplier: 'Devansh - Shubham Pharmachem Pvt Ltd',
      source_price: 3400,
      source_currency: 'INR',
      selling_price: null,
      selling_currency: 'USD',
      margin_pct: 4.0,
      is_selected: true,
      include_in_customer_quote: false,
      is_accepted: false,
      availability: 'available',
    };

    await page.route('https://open.er-api.com/v6/latest/USD', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ rates: { INR: 93.155299, IDR: 16000 } }) });
    });
    await page.route('**/auth/v1/token?grant_type=password*', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(mockSession) });
    });
    await page.route('**/auth/v1/user*', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(mockUser) });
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
      if (url.includes('pricing_settings')) {
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(livePricingSettings) });
        return;
      }
      if (url.includes('crm_inquiries')) {
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([mockInquiry]) });
        return;
      }
      if (url.includes('crm_inquiry_pricing_options')) {
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([mockOpt]) });
        return;
      }
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) });
    });

    await page.setViewportSize({ width: 1440, height: 900 });

    // 1. Open Price Calculator and verify effective INR rate = 91.655299
    await page.goto('/price-calculator');
    const signInBtn = page.getByRole('button', { name: 'Sign In' });
    const pcHeading = page.getByText(/Price Calculator/i).first();
    await Promise.race([
      signInBtn.waitFor({ state: 'visible', timeout: 15000 }),
      pcHeading.waitFor({ state: 'visible', timeout: 15000 }),
    ]);
    if (await signInBtn.isVisible().catch(() => false)) {
      await page.locator('input[type="text"], input[type="email"]').first().fill('kunal@avira.co.id');
      await page.locator('input[type="password"]').fill('password123');
      await signInBtn.click();
    }

    await expect(page.getByRole('button', { name: 'INR', exact: true })).toBeVisible({ timeout: 15000 });
    await page.getByRole('button', { name: 'INR', exact: true }).click();
    await page.getByPlaceholder('INR/kg').fill('3400');
    await expect(page.getByText(/91\.655299/).first()).toBeVisible({ timeout: 10000 });
    await expect(page.getByText(/37\.0955/).first()).toBeVisible();

    // 2. Navigate to Kunal Pricing in the same session and verify LANDED $40.30, SUGGESTED QUOTE $41.91 (matching Price Calculator's 91.655299 rate)
    await page.goto('/pricing-worksheet');
    await expect(page.getByText('INQ-26-0154.2')).toBeVisible({ timeout: 15000 });
    await expect(page.getByText('$40.30')).toBeVisible();
    await expect(page.getByText('$41.91')).toBeVisible();
    await page.getByText('INQ-26-0154.2').click();
    await page.getByRole('button', { name: /Open Email & Offer Verification/i }).click();
    await expect(page.getByText('$40.30 / kg')).toBeVisible({ timeout: 10000 });
    await expect(page.getByText('$41.91 / kg')).toBeVisible();
  });
});
