import { test, expect } from '@playwright/test';

const anonKey =
  process.env.VITE_SUPABASE_ANON_KEY ||
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImRrcnRzcWllbmxocG91b2htZmtpIiwicm9sZSI6ImFub24iLCJpYXQiOjE3NjE2NzAwODcsImV4cCI6MjA3NzI0NjA4N30.8J0g1i91y8726537';

test.use({ channel: 'chrome', video: 'off' });

test.describe('Forwarded Inquiries & Authorised Intermediary Quotation Flow', () => {
  test('GmailLikeComposer shows Aanvi intermediary context, marks 3 quoted PEG products sent and keeps 2 pending', async ({ page }) => {
    const mockUser = {
      id: '1075a773-bb55-4296-bc71-af2eab9a0780',
      aud: 'authenticated',
      role: 'authenticated',
      email: 'sales@avira.co.id',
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

    const sourceEmailId = '1ffa1747-f231-4aef-b319-81cd8608f390';
    const inq1 = '14ff9590-082e-4a23-b3d9-d65eace1210b';
    const inq2 = '129846ab-bc18-4c30-84b9-caf6a7b9f7e5';
    const inq3 = '4c739015-bf11-4b1f-90e1-3b6b3faafc63';
    const inq4 = '8552651c-a661-4a00-863c-723b6d005a3a';
    const inq5 = 'eabc7dbf-05c5-463c-8b51-31fb6f3ac939';

    const makeInq = (id: string, num: string, prod: string, offered: number | null) => ({
      id,
      inquiry_number: num,
      inquiry_date: '2026-12-04',
      product_name: prod,
      specification: 'USP',
      quantity: '500 kg',
      company_name: 'PT. Mahakam Beta Farma',
      customer_id: null,
      contact_person: null,
      contact_email: null,
      contact_phone: null,
      supplier_name: 'Pharcos',
      requested_make: 'Pharcos',
      status: offered ? 'price_ready' : 'new',
      pipeline_status: 'new',
      priority: 'medium',
      purchase_price: offered ? offered - 0.15 : null,
      purchase_price_currency: 'USD',
      offered_price: offered,
      offered_price_currency: 'USD',
      price_ready: Boolean(offered),
      kunal_price_status: offered ? 'entered' : 'pending',
      quote_status: 'not_sent',
      price_quoted: false,
      source_email_id: sourceEmailId,
      mail_subject: 'Re: Sourcing - Alternatif',
      email_subject: 'Re: Sourcing - Alternatif',
      is_multi_product: true,
      created_at: '2026-12-04T05:22:24.000Z',
      updated_at: '2026-12-08T04:00:00.000Z',
    });

    const inquiries = [
      makeInq(inq1, 'INQ-26-0155.1', 'AMMONIUM NONOXYNOL-4 SULFATE', null),
      makeInq(inq2, 'INQ-26-0155.2', 'AURIC ACID DIETHANOLAMIDE', null),
      makeInq(inq3, 'INQ-26-0155.3', 'PEG 1000', 4.55),
      makeInq(inq4, 'INQ-26-0155.4', 'PEG 1500', 2.95),
      makeInq(inq5, 'INQ-26-0155.5', 'PEG 3350', 4.80),
    ];

    const bulkEmailPayloads: any[] = [];
    const updatedInquiriesById: Record<string, any> = {};

    await page.route('**/rest/v1/**', async (route) => {
      await route.fulfill({ json: [] });
    });
    await page.route('**/storage/v1/**', async (route) => {
      await route.fulfill({ json: [] });
    });
    await page.route('**/auth/v1/token*', async (route) => {
      await route.fulfill({ json: mockSession });
    });
    await page.route('**/auth/v1/user*', async (route) => {
      await route.fulfill({ json: mockUser });
    });
    await page.route('**/rest/v1/user_permissions*', async (route) => {
      await route.fulfill({ json: [{ module: 'crm', can_access: true }, { module: 'pricing', can_access: true }] });
    });
    await page.route('**/rest/v1/user_profiles*', async (route) => {
      await route.fulfill({
        json: { id: mockUser.id, email: mockUser.email, full_name: 'Kunal Lunkad', role: 'admin', is_active: true },
      });
    });
    await page.route('**/rest/v1/crm_email_inbox*', async (route) => {
      await route.fulfill({
        json: [{
          id: sourceEmailId,
          message_id: '1a23f811e11ce114',
          thread_id: '1a23f811e11ce114',
          from_email: 'aanvi@anzen.co.in',
          from_name: 'Aanvi Pasari',
          to_email: 'sales@avira.co.id',
          subject: 'Re: Sourcing - Alternatif',
        }],
      });
    });
    await page.route('**/rest/v1/crm_inquiries*', async (route) => {
      const method = route.request().method();
      if (method === 'GET') {
        await route.fulfill({ json: inquiries });
      } else {
        const url = route.request().url();
        const match = url.match(/id=eq\.([0-9a-f-]+)/i);
        const body = route.request().postDataJSON();
        if (match?.[1]) {
          updatedInquiriesById[match[1]] = body;
        }
        await route.fulfill({ json: [inquiries[2]] });
      }
    });
    await page.route('**/rest/v1/crm_inquiry_pricing_options*', async (route) => {
      await route.fulfill({
        json: [
          { id: 'opt-3', inquiry_id: inq3, offered_make: 'Pharcos', selling_price: 4.55, selling_currency: 'USD', is_selected: true, include_in_customer_quote: true },
          { id: 'opt-4', inquiry_id: inq4, offered_make: 'Pharcos', selling_price: 2.95, selling_currency: 'USD', is_selected: true, include_in_customer_quote: true },
          { id: 'opt-5', inquiry_id: inq5, offered_make: 'Pharcos', selling_price: 4.80, selling_currency: 'USD', is_selected: true, include_in_customer_quote: true },
        ],
      });
    });
    await page.route('**/functions/v1/gmail-inbox-message*', async (route) => {
      await route.fulfill({
        json: {
          success: true,
          message: {
            messageId: '1a23f811e11ce114',
            threadId: '1a23f811e11ce114',
            from: 'Aanvi Pasari <aanvi@anzen.co.in>',
            to: 'sales@avira.co.id',
            subject: 'Re: Sourcing - Alternatif',
            rfcMessageId: '<aanvi-001@mail.gmail.com>',
          },
          thread_messages: [
            {
              messageId: '1a23f811e11ce114',
              threadId: '1a23f811e11ce114',
              from: 'Aanvi Pasari <aanvi@anzen.co.in>',
              to: 'sales@avira.co.id',
              subject: 'Re: Sourcing - Alternatif',
              rfcMessageId: '<aanvi-001@mail.gmail.com>',
            },
          ],
        },
      });
    });
    await page.route('**/functions/v1/send-bulk-email*', async (route) => {
      const body = route.request().postDataJSON();
      if (body?.checkConnectionOnly) {
        await route.fulfill({ json: { success: true, connected: true, email: 'sales@avira.co.id' } });
        return;
      }
      bulkEmailPayloads.push(body);
      await route.fulfill({
        json: {
          success: true,
          messageId: 'sent-msg-001',
          threadId: '1a23f811e11ce114',
          outboxId: 'outbox-001',
        },
      });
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
    await page.goto('/crm?tab=inquiries', { waitUntil: 'domcontentloaded' });
    await expect(page.locator('table').getByText('PT. Mahakam Beta Farma').first()).toBeVisible({ timeout: 15000 });

    // Select all 5 rows via header checkbox and click Send Price
    const selectAllCheckbox = page.locator('thead input[type="checkbox"]').first();
    await selectAllCheckbox.check();
    await page.getByRole('button', { name: /Send Price/i }).first().click();

    // Verify intermediary context banner appears
    await expect(
      page.getByText(/Replying to Aanvi Pasari \(aanvi@anzen\.co\.in\) — handling contact for PT\. Mahakam Beta Farma/i)
    ).toBeVisible({ timeout: 10000 });
    await expect(page.getByText('3 Quoted')).toBeVisible();
    await expect(page.getByText('2 Pending')).toBeVisible();

    // Click Send
    await page.getByRole('button', { name: /^Send$/i }).click();
    await expect.poll(() => bulkEmailPayloads.length, { timeout: 10000 }).toBe(1);

    expect(bulkEmailPayloads.length).toBe(1);
    expect(bulkEmailPayloads[0].toEmails).toEqual(['aanvi@anzen.co.in']);
    expect(bulkEmailPayloads[0].quotedInquiryIds).toEqual([inq3, inq4, inq5]);
    expect(bulkEmailPayloads[0].pendingInquiryIds).toEqual([inq1, inq2]);
  });
});
