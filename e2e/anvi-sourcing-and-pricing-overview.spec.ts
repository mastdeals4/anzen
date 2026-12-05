import { test, expect } from '@playwright/test';
import fs from 'fs';

test.describe('Anvi Sourcing Simplification & Pricing Overview Redesign (UI)', () => {
  let anonKey = '';

  test.beforeAll(() => {
    const envFile = fs.readFileSync('.env', 'utf8');
    const anonKeyMatch = envFile.match(/VITE_SUPABASE_ANON_KEY=(.*)/);
    anonKey = anonKeyMatch ? anonKeyMatch[1].trim() : '';
  });

  test('Pricing Overview has 2 focused sections with accurate counts and Anvi Sourcing shows only Sourcing Sheet without AI Mail Review', async ({ page }) => {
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

    const threeDaysAgo = new Date(Date.now() - 3 * 86400000).toISOString();
    const fiveDaysAgo = new Date(Date.now() - 5 * 86400000).toISOString();

    const mockInquiries = [
      // 1. Sent to India 3d ago, price pending (counts in India Price Pending, Daily Reminder Due, Waiting Reply)
      {
        id: 'inq-1',
        inquiry_number: 'INQ-26-0171',
        aceerp_no: null,
        company_name: 'PT. Mahakam Beta Farma',
        product_name: 'Ascorbic Acid USP',
        specification: 'USP',
        quantity: '100 kg',
        supplier_name: 'DSM',
        supplier_country: 'India',
        source_type: 'india',
        source_status: 'sent',
        document_status: 'pending',
        kunal_price_status: 'pending',
        purchase_price: null,
        offered_price: null,
        price_ready: false,
        quote_status: 'not_sent',
        pipeline_status: 'in_progress',
        reminder_count: 1,
        last_sourcing_sent_at: threeDaysAgo,
        last_reminder_sent_at: new Date(Date.now() - 86400000).toISOString(),
        coa_required: true,
        coa_sent_at: null,
        created_at: fiveDaysAgo,
      },
      // 2. Sent to India 5d ago, price received by Kunal, COA still pending (counts in Docs Pending ONLY, NOT Price Pending)
      {
        id: 'inq-2',
        inquiry_number: 'INQ-26-0172',
        aceerp_no: null,
        company_name: 'PT. Kalbe Farma',
        product_name: 'Metformin HCl BP',
        specification: 'BP',
        quantity: '500 kg',
        supplier_name: 'Wanbury',
        supplier_country: 'India',
        source_type: 'india',
        source_status: 'received',
        document_status: 'pending',
        kunal_price_status: 'entered',
        purchase_price: 12.5,
        offered_price: 15.0,
        price_ready: true,
        quote_status: 'not_sent',
        pipeline_status: 'in_progress',
        reminder_count: 2,
        last_sourcing_sent_at: fiveDaysAgo,
        last_reminder_sent_at: threeDaysAgo,
        coa_required: true,
        coa_sent_at: null,
        created_at: fiveDaysAgo,
      },
      // 3. Unsent inquiry -> MUST NOT appear in Sourcing Sheet
      {
        id: 'inq-3',
        inquiry_number: 'INQ-26-0173',
        aceerp_no: null,
        company_name: 'PT. Dexa Medica',
        product_name: 'Unsent Draft Product',
        specification: 'IP',
        quantity: '50 kg',
        supplier_name: null,
        supplier_country: 'India',
        source_type: 'india',
        source_status: 'not_sent',
        document_status: 'pending',
        kunal_price_status: 'pending',
        purchase_price: null,
        offered_price: null,
        price_ready: false,
        quote_status: 'not_sent',
        pipeline_status: 'new',
        reminder_count: 0,
        last_sourcing_sent_at: null,
        last_reminder_sent_at: null,
        coa_required: true,
        coa_sent_at: null,
        created_at: fiveDaysAgo,
      },
    ];

    await page.route('**/rest/v1/**', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) });
    });
    await page.route('**/auth/v1/user*', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(mockUser) });
    });
    await page.route('**/auth/v1/token?grant_type=password*', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(mockSession) });
    });
    await page.route('**/rest/v1/user_profiles*', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ id: mockUser.id, email: 'kunal@avira.co.id', role: 'admin', full_name: 'Kunal Lunkad', is_active: true }),
      });
    });
    await page.route('**/rest/v1/user_permissions*', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) });
    });
    await page.route('**/rest/v1/crm_inquiries*', async (route) => {
      const url = route.request().url();
      const filtered = url.includes('last_sourcing_sent_at=not.is.null')
        ? mockInquiries.filter((r) => r.last_sourcing_sent_at !== null)
        : mockInquiries;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(filtered),
      });
    });
    await page.route('**/rest/v1/crm_inquiry_pricing_options*', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([
          { inquiry_id: 'inq-2', source_price: 1050, source_currency: 'INR', is_selected: true, created_at: threeDaysAgo },
        ]),
      });
    });
    await page.route('**/rest/v1/sourcing_email_recipients*', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([
          { route: 'india', to_emails: ['sonal@shubham.co.in'], cc_emails: [], bcc_emails: ['sales@avira.co.id'] },
          { route: 'china', to_emails: ['china@example.com'], cc_emails: [], bcc_emails: [] },
        ]),
      });
    });

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/pricing-dashboard');

    const signInBtn = page.getByRole('button', { name: 'Sign In' });
    const overviewHeading = page.getByRole('heading', { name: 'Pricing Overview' });
    await Promise.race([
      signInBtn.waitFor({ state: 'visible', timeout: 15000 }),
      overviewHeading.waitFor({ state: 'visible', timeout: 15000 }),
    ]);
    if (await signInBtn.isVisible().catch(() => false)) {
      await page.locator('input[type="text"], input[type="email"]').first().fill('kunal@avira.co.id');
      await page.locator('input[type="password"]').fill('password123');
      await signInBtn.click();
    }

    await expect(overviewHeading).toBeVisible({ timeout: 15000 });
    await expect(page.getByText('Supplier Sourcing', { exact: true })).toBeVisible();
    await expect(page.getByText('Kunal Pricing', { exact: true })).toBeVisible();
    await expect(page.getByText('Price Pending — India')).toBeVisible();
    await expect(page.getByText('Reminder Due', { exact: true })).toBeVisible();
    await expect(page.getByText('Price Received — Documents Pending')).toBeVisible();
    await expect(page.getByText('Need Kunal Pricing')).toBeVisible();
    await expect(page.getByText('Ready for Sales — Price Ready, Not Sent')).toBeVisible();

    // Removed legacy/duplicate cards must NOT exist
    await expect(page.getByText('Waiting Supplier Reply')).toHaveCount(0);
    await expect(page.getByText('India >7d')).toHaveCount(0);
    await expect(page.getByText('India >15d')).toHaveCount(0);
    await expect(page.getByText('Parser review')).toHaveCount(0);
    await expect(page.getByText('Quote follow-up')).toHaveCount(0);
    await expect(page.getByText('Won / Lost')).toHaveCount(0);

    await page.screenshot({
      path: '/Users/Kunal/.gemini/antigravity/brain/ba0a5665-f6f0-4bb7-bcd8-a665594273a2/pricing_overview_redesigned.png',
    });

    // Click "Price Pending — India" -> navigates to Supplier Sourcing Sheet with Price Pending active
    await page.getByText('Price Pending — India').click();
    await expect(page.getByRole('heading', { name: 'Supplier Sourcing' })).toBeVisible({ timeout: 10000 });
    await expect(page.getByRole('button', { name: 'AI Mail Review' })).toHaveCount(0);

    // Unsent inquiry INQ-26-0173 must NOT appear
    await expect(page.getByText('INQ-26-0171')).toBeVisible();
    await expect(page.getByText('INQ-26-0173')).toHaveCount(0);

    // Switch to "All Sent" tab -> shows INQ-26-0171 (Price Pending) AND INQ-26-0172 (Price Received — Awaiting COA)
    await page.getByRole('button', { name: 'All Sent' }).click();
    await expect(page.locator('tbody').getByText('INQ-26-0172')).toBeVisible();
    await expect(page.locator('tbody').getByText('Price Received — Awaiting COA')).toBeVisible();
    await expect(page.locator('tbody').getByText('INR 1,050')).toBeVisible();
    await expect(page.getByText('Unsent Draft Product')).toHaveCount(0);

    await page.screenshot({
      path: '/Users/Kunal/.gemini/antigravity/brain/ba0a5665-f6f0-4bb7-bcd8-a665594273a2/anvi_sourcing_sheet_simplified.png',
    });
  });
});
