import { test, expect } from '@playwright/test';
import fs from 'fs';

test.describe('CRM Inquiry Last-7-Days Pagination & Send Price Reply-All (E2E)', () => {
  let anonKey = '';

  test.beforeAll(() => {
    const envFile = fs.readFileSync('.env', 'utf8');
    const anonKeyMatch = envFile.match(/VITE_SUPABASE_ANON_KEY=(.*)/);
    anonKey = anonKeyMatch ? anonKeyMatch[1].trim() : '';
  });

  const setupMocks = async (page: any, opts: { totalInqCount?: number; manualInquiry?: boolean } = {}) => {
    const mockUser = {
      id: '1075a773-bb55-4296-bc71-af2eab9a0780',
      aud: 'authenticated',
      role: 'authenticated',
      email: 'kunal@sapharmajaya.co.id',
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

    const inquiryRequests: string[] = [];
    const sentEmailPayloads: any[] = [];
    const emailLinks: any[] = [];

    await page.route('**/rest/v1/rpc/lookup_login_email*', async (route: any) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ email: 'kunal@sapharmajaya.co.id', is_active: true }) });
    });
    await page.route('**/auth/v1/token?grant_type=password*', async (route: any) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(mockSession) });
    });
    await page.route('**/auth/v1/user*', async (route: any) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(mockUser) });
    });
    await page.route('**/rest/v1/user_profiles*', async (route: any) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([{ id: mockUser.id, role: 'admin', full_name: 'Kunal Lunkad', is_active: true }]) });
    });
    await page.route('**/rest/v1/user_permissions*', async (route: any) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([{ module: 'crm', can_access: true }]) });
    });
    await page.route('**/rest/v1/company_profiles*', async (route: any) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(null) });
    });
    await page.route('**/rest/v1/gmail_connections*', async (route: any) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([{ email_address: 'sales@avira.co.id', is_connected: true }]) });
    });
    await page.route('**/rest/v1/sourcing_email_recipients*', async (route: any) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ cc_emails: ['default-cc@avira.co.id', 'qa@kalbe.co.id', 'sales@avira.co.id'] }),
      });
    });
    await page.route('**/rest/v1/crm_documents*', async (route: any) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) });
    });
    await page.route('**/rest/v1/email_templates*', async (route: any) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) });
    });
    await page.route('**/rest/v1/crm_email_activities*', async (route: any) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) });
    });
    await page.route('**/rest/v1/bulk_email_campaigns*', async (route: any) => {
      await route.fulfill({ status: 201, contentType: 'application/json', body: JSON.stringify({ id: 'camp-1' }) });
    });
    await page.route('**/rest/v1/bulk_email_recipients*', async (route: any) => {
      await route.fulfill({ status: 201, contentType: 'application/json', body: JSON.stringify([]) });
    });
    await page.route('**/rest/v1/email_inquiry_links*', async (route: any) => {
      if (route.request().method() === 'POST') {
        emailLinks.push(route.request().postDataJSON());
        await route.fulfill({ status: 201, contentType: 'application/json', body: JSON.stringify([]) });
        return;
      }
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) });
    });
    await page.route('**/rest/v1/kunal_ai_email_reviews*', async (route: any) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) });
    });
    await page.route('**/rest/v1/crm_email_inbox*', async (route: any) => {
      if (opts.manualInquiry) {
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(null) });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          id: 'src-email-uuid-1',
          message_id: 'gmail-orig-msg-1',
          thread_id: 'gmail-orig-thread-1',
          in_reply_to: '<orig-ref@kalbe.co.id>',
          from_email: 'buyer@kalbe.co.id',
          to_email: 'sales@avira.co.id, ops@kalbe.co.id',
          subject: 'RFQ Oxomemazine 25 kg',
        }),
      });
    });
    await page.route('**/functions/v1/gmail-inbox-message*', async (route: any) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          thread_messages: [
            {
              messageId: 'gmail-orig-msg-1',
              threadId: 'gmail-orig-thread-1',
              from: 'Buyer <buyer@kalbe.co.id>',
              replyTo: 'reply-buyer@kalbe.co.id',
              to: 'sales@avira.co.id, ops@kalbe.co.id',
              cc: 'qa@kalbe.co.id, crm@sapharmajaya.co.id',
              rfcMessageId: '<rfc-orig-1@mail.gmail.com>',
              references: '<prev-ref@mail.gmail.com>',
              subject: 'RFQ Oxomemazine 25 kg',
            },
          ],
        }),
      });
    });
    await page.route('**/functions/v1/send-bulk-email*', async (route: any) => {
      if (route.request().method() === 'OPTIONS') {
        await route.fulfill({ status: 204 });
        return;
      }
      const body = route.request().postDataJSON();
      if (Array.isArray(body?.toEmails)) {
        sentEmailPayloads.push(body);
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          connected: true,
          email: 'sales@avira.co.id',
          messageId: 'sent-gmail-msg-999',
          threadId: body?.threadId || 'new-gmail-thread-999',
        }),
      });
    });

    const total = opts.totalInqCount ?? 2;
    const sampleRows = Array.from({ length: Math.min(total, 100) }, (_, idx) => ({
      id: `inq-${idx + 1}`,
      inquiry_number: `INQ-26-00${idx + 1}`,
      inquiry_date: '2026-12-01',
      product_name: idx === 0 ? 'Oxomemazine' : `Product ${idx + 1}`,
      quantity: '25 kg',
      company_name: 'PT Kalbe Farma Tbk',
      contact_person: 'Buyer',
      contact_email: 'manual-contact@kalbe.co.id',
      status: 'new',
      pipeline_status: 'new',
      priority: 'medium',
      offered_price: 500,
      offered_price_currency: 'USD',
      coa_sent: false,
      msds_sent: false,
      sample_sent: false,
      price_quoted: false,
      created_at: '2026-12-01T08:00:00.000Z',
      source_email_id: opts.manualInquiry ? null : 'src-email-uuid-1',
    }));

    await page.route('**/rest/v1/crm_inquiries*', async (route: any) => {
      if (route.request().method() === 'GET') {
        inquiryRequests.push(route.request().url());
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          headers: {
            'Content-Range': `0-${Math.max(0, sampleRows.length - 1)}/${total}`,
            'Access-Control-Expose-Headers': 'Content-Range',
          },
          body: JSON.stringify(sampleRows),
        });
        return;
      }
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) });
    });

    return { inquiryRequests, sentEmailPayloads, emailLinks };
  };

  const openInquiriesTab = async (page: any) => {
    await page.goto('/crm/inquiries');
    const signInBtn = page.getByRole('button', { name: 'Sign In' });
    const last7Btn = page.getByRole('button', { name: 'Last 7 Days' });
    await Promise.race([
      signInBtn.waitFor({ state: 'visible', timeout: 15000 }),
      last7Btn.waitFor({ state: 'visible', timeout: 15000 }),
    ]);
    if (await signInBtn.isVisible().catch(() => false)) {
      await page.locator('input[type="text"], input[type="email"]').first().fill('kunal@sapharmajaya.co.id');
      await page.locator('input[type="password"]').fill('password123');
      await signInBtn.click();
    }
    await expect(last7Btn).toBeVisible({ timeout: 15000 });
  };

  test('Default Last 7 Days server filter, >100 pagination, and Reply-All Send Price threading', async ({ page }) => {
    const tracker = await setupMocks(page, { totalInqCount: 150, manualInquiry: false });
    await openInquiriesTab(page);

    // 1. Default Last 7 Days query applied at Supabase level without duplicate requests
    await expect.poll(() => tracker.inquiryRequests.length).toBeGreaterThanOrEqual(1);
    expect(tracker.inquiryRequests[0]).toContain('inquiry_date=gte.');
    expect(tracker.inquiryRequests[0]).toContain('inquiry_date=lte.');
    expect(tracker.inquiryRequests[0]).toContain('offset=0');
    expect(tracker.inquiryRequests[0]).toContain('limit=100');

    // 2. Server-side pagination shown when totalCount > 100
    await expect(page.getByText(/Page 1 of 2/i)).toBeVisible();
    await page.getByRole('button', { name: 'Next' }).click();
    await expect.poll(() => tracker.inquiryRequests.some((u) => u.includes('offset=100'))).toBe(true);

    // 3. All History removes inquiry_date filter
    await page.getByRole('button', { name: 'All History' }).click();
    await expect.poll(() => {
      const lastUrl = tracker.inquiryRequests[tracker.inquiryRequests.length - 1];
      return lastUrl && !lastUrl.includes('inquiry_date=gte.');
    }).toBe(true);

    // 4. Send Price opens Reply-All in original Gmail thread
    await page.locator('tbody tr').first().locator('input[type="checkbox"]').check();
    await page.getByRole('button', { name: 'Send Price' }).click();
    await expect(page.getByText('Send Price Quotation')).toBeVisible({ timeout: 5000 });

    // Recipients prefilled via Reply-All (Reply-To in To, other To/CC in CC, self excluded)
    await expect(page.locator('input[value*="reply-buyer@kalbe.co.id"]')).toBeVisible();
    await expect(page.locator('input[value*="ops@kalbe.co.id"]')).toBeVisible();
    await expect(page.locator('input[value*="qa@kalbe.co.id"]')).toBeVisible();
    await expect(page.locator('input[value*="Re: RFQ Oxomemazine 25 kg"]')).toBeVisible();

    await page.getByRole('button', { name: /^Send$/i }).click();
    await expect.poll(() => tracker.sentEmailPayloads.length).toBe(1);
    const sent = tracker.sentEmailPayloads[0];
    expect(sent.threadId).toBe('gmail-orig-thread-1');
    expect(sent.inReplyTo).toBe('<rfc-orig-1@mail.gmail.com>');
    expect(sent.references).toContain('<prev-ref@mail.gmail.com>');
    expect(sent.toEmails).toEqual(['reply-buyer@kalbe.co.id']);
    expect(sent.cc).toEqual(['ops@kalbe.co.id', 'qa@kalbe.co.id', 'default-cc@avira.co.id']);
    await expect.poll(() => tracker.emailLinks.length).toBe(1);
  });

  test('Manual inquiry (no source email/thread) uses existing new-email flow', async ({ page }) => {
    const tracker = await setupMocks(page, { totalInqCount: 1, manualInquiry: true });
    await openInquiriesTab(page);

    await page.locator('tbody tr').first().locator('input[type="checkbox"]').check();
    await page.getByRole('button', { name: 'Send Price' }).click();
    await expect(page.getByText('Send Price Quotation')).toBeVisible({ timeout: 5000 });
    await expect(page.locator('input[value="manual-contact@kalbe.co.id"]')).toBeVisible();
    await expect(page.getByText(/Please find our quotation below/i)).toBeVisible();

    await page.getByRole('button', { name: /^Send$/i }).click();
    await expect.poll(() => tracker.sentEmailPayloads.length).toBe(1);
    expect(tracker.sentEmailPayloads[0].threadId).toBeUndefined();
    expect(tracker.sentEmailPayloads[0].inReplyTo).toBeUndefined();
    expect(tracker.sentEmailPayloads[0].cc).toEqual(['default-cc@avira.co.id', 'qa@kalbe.co.id']);
  });
});
