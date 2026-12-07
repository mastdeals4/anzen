import { test, expect } from '@playwright/test';

const anonKey =
  process.env.VITE_SUPABASE_ANON_KEY ||
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImRrcnRzcWllbmxocG91b2htZmtpIiwicm9sZSI6ImFub24iLCJpYXQiOjE3NjE2NzAwODcsImV4cCI6MjA3NzI0NjA4N30.8J0g1i91y8726537';

test.use({ channel: 'chrome', video: 'off' });

test.describe('Kunal Pricing AI — PEG 3350 / 1000 / 1500 Extraction, Inquiry Linking & Attachments', () => {
  test('Extracts 3 of 5 products with per-product inquiry mapping, packing, and attachment classification', async ({ page }) => {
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

    const inqs = [
      { id: '14ff9590-082e-4a23-b3d9-d65eace1210b', inquiry_number: 'INQ-26-0155.1', aceerp_no: 'NA', product_name: 'AMMONIUM NONOXYNOL-4 SULFATE', specification: null, quantity: 'MOQ', company_name: 'PT. Mahakam Beta Farma', requested_make: 'Any Make', status: 'new', inquiry_date: '2026-12-07' },
      { id: '129846ab-bc18-4c30-84b9-caf6a7b9f7e5', inquiry_number: 'INQ-26-0155.2', aceerp_no: 'NA', product_name: 'AURIC ACID DIETHANOLAMIDE', specification: null, quantity: 'MOQ', company_name: 'PT. Mahakam Beta Farma', requested_make: 'Any Make', status: 'new', inquiry_date: '2026-12-07' },
      { id: '4c739015-bf11-4b1f-90e1-3b6b3faafc63', inquiry_number: 'INQ-26-0155.3', aceerp_no: 'NA', product_name: 'PEG 1000', specification: 'USP', quantity: 'MOQ', company_name: 'PT. Mahakam Beta Farma', requested_make: 'Any Make', status: 'new', inquiry_date: '2026-12-07' },
      { id: '8552651c-a661-4a00-863c-723b6d005a3a', inquiry_number: 'INQ-26-0155.4', aceerp_no: 'NA', product_name: 'PEG 1500', specification: 'USP', quantity: 'MOQ', company_name: 'PT. Mahakam Beta Farma', requested_make: 'Any Make', status: 'new', inquiry_date: '2026-12-07' },
      { id: 'eabc7dbf-05c5-463c-8b51-31fb6f3ac939', inquiry_number: 'INQ-26-0155.5', aceerp_no: 'NA', product_name: 'PEG 3350', specification: 'USP', quantity: 'MOQ', company_name: 'PT. Mahakam Beta Farma', requested_make: null, status: 'new', inquiry_date: '2026-12-07' },
    ];

    const attachments = [
      { attachmentId: 'att-1', filename: 'CoA_PEG1500_USP_PharcosSpeciality.pdf', mimeType: 'application/pdf', size: 10240 },
      { attachmentId: 'att-2', filename: 'CoA_PEG3350_USP_PharcosSpeciality.pdf', mimeType: 'application/pdf', size: 10240 },
      { attachmentId: 'att-3', filename: 'PharcosSpeciality_HalalCertificate.pdf', mimeType: 'application/pdf', size: 20480 },
      { attachmentId: 'att-4', filename: 'PharcosSpeciality_GMPCertificate.pdf', mimeType: 'application/pdf', size: 20480 },
      { attachmentId: 'att-5', filename: 'PharcosSpeciality_PEG__MSDS.pdf', mimeType: 'application/pdf', size: 15360 },
      { attachmentId: 'att-6', filename: 'CoA_PEG1000_USP_PharcosSpeciality.pdf', mimeType: 'application/pdf', size: 10240 },
    ];

    let savedReviewPayload: Record<string, unknown> | null = null;
    const savedAttachments: Array<Record<string, unknown>> = [];

    await page.route('**/auth/v1/token?grant_type=password*', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(mockSession) });
    });
    await page.route('**/auth/v1/user*', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(mockUser) });
    });
    await page.route('**/rest/v1/**', async (route) => {
      const url = route.request().url();
      const method = route.request().method();
      if (url.includes('lookup_login_email')) {
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ email: 'kunal@avira.co.id', is_active: true }) });
        return;
      }
      if (url.includes('user_permissions')) {
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([{ module: 'pricing', can_access: true }, { module: 'crm', can_access: true }]) });
        return;
      }
      if (url.includes('/rest/v1/user_profiles')) {
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ id: mockUser.id, email: mockUser.email, full_name: 'Kunal Lunkad', role: 'admin', is_active: true }) });
        return;
      }
      if (url.includes('crm_inquiries')) {
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(inqs) });
        return;
      }
      if (url.includes('email_inquiry_links')) {
        if (method === 'GET') {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify(inqs.map((i) => ({ inquiry_id: i.id, gmail_message_id: '1a24f4ad0939eead', crm_inquiries: { inquiry_number: i.inquiry_number } }))),
          });
          return;
        }
        await route.fulfill({ status: 201, contentType: 'application/json', body: JSON.stringify([]) });
        return;
      }
      if (url.includes('kunal_ai_email_reviews') && method === 'POST') {
        savedReviewPayload = route.request().postDataJSON() as Record<string, unknown>;
        await route.fulfill({ status: 201, contentType: 'application/json', body: JSON.stringify([savedReviewPayload]) });
        return;
      }
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) });
    });

    await page.route('**/functions/v1/**', async (route) => {
      const url = route.request().url();
      if (url.includes('gmail-inbox-list')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            success: true,
            messages: [{
              messageId: '1a24f4ad0939eead',
              threadId: '1a23fff5055cdd9f',
              from: 'Devansh - Shubham Pharmachem Pvt Ltd <devansh@shubham.co.in>',
              to: 'kunal@avira.co.id',
              subject: 'Re: Sourcing - Alternatif',
              snippet: 'Please find prices for 3 out of 5 requested PEG products.',
              date: '2026-12-07T16:00:00Z',
              hasAttachments: true,
              attachments,
            }],
          }),
        });
        return;
      }
      if (url.includes('gmail-inbox-message')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            success: true,
            messages: [{
              messageId: '1a24f4ad0939eead',
              threadId: '1a23fff5055cdd9f',
              from: 'Devansh - Shubham Pharmachem Pvt Ltd <devansh@shubham.co.in>',
              to: 'kunal@avira.co.id',
              subject: 'Re: Sourcing - Alternatif',
              date: '2026-12-07T16:00:00Z',
              bodyText: 'Quoted 3 of 5 PEG items.',
              attachments,
            }],
          }),
        });
        return;
      }
      if (url.includes('parse-source-reply-email')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            success: true,
            source_type: 'india',
            rows: [
              { product_name: 'PEG 3350', offered_make: 'Pharcos', source_price: 375, source_currency: 'INR', pack: '25 kg HMDHPE drum', specification: 'USP', documents_required: 'Both', remark: null, availability: 'available', document_status: 'received', confidence: 0.95, raw_excerpt: 'PEG 3350' },
              { product_name: 'PEG 1000', offered_make: 'Pharcos', source_price: 355, source_currency: 'INR', pack: '50 kg Open top carboys', specification: 'USP', documents_required: 'Both', remark: null, availability: 'available', document_status: 'received', confidence: 0.95, raw_excerpt: 'PEG 1000' },
              { product_name: 'PEG 1500', offered_make: 'Pharcos', source_price: 225, source_currency: 'INR', pack: '50 kg Open top carboys', specification: 'USP', documents_required: 'Both', remark: null, availability: 'available', document_status: 'received', confidence: 0.95, raw_excerpt: 'PEG 1500' },
            ],
          }),
        });
        return;
      }
      if (url.includes('gmail-attachment-save')) {
        const body = route.request().postDataJSON() as Record<string, unknown>;
        savedAttachments.push(body);
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ success: true, storageBucket: 'crm-documents', storagePath: `gmail-attachments/mock/${body.originalFileName}` }),
        });
        return;
      }
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true }) });
    });

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/pricing-worksheet');

    const signInBtn = page.getByRole('button', { name: 'Sign In' });
    const inboxTab = page.getByRole('button', { name: /Inbox.*kunal@avira\.co\.id/i }).first();
    await Promise.race([
      signInBtn.waitFor({ state: 'visible', timeout: 15000 }).catch(() => {}),
      inboxTab.waitFor({ state: 'visible', timeout: 15000 }).catch(() => {}),
    ]);
    if (await signInBtn.isVisible().catch(() => false)) {
      await page.locator('input[type="text"], input[type="email"]').first().fill('kunal@avira.co.id');
      await page.locator('input[type="password"]').fill('password123');
      await signInBtn.click();
    }

    await expect(inboxTab).toBeVisible({ timeout: 15000 });
    await inboxTab.click();

    const extractBtn = page.getByRole('button', { name: /Extract to Pricing/i }).first();
    await expect(extractBtn).toBeVisible({ timeout: 10000 });
    await extractBtn.click();

    await expect(page.getByText('3 of 5 products priced · 2 awaiting supplier')).toBeVisible({ timeout: 8000 });
    await expect(page.getByLabel('Linked CRM Inquiry for PEG 3350')).toHaveValue('eabc7dbf-05c5-463c-8b51-31fb6f3ac939');
    await expect(page.getByLabel('Linked CRM Inquiry for PEG 1000')).toHaveValue('4c739015-bf11-4b1f-90e1-3b6b3faafc63');
    await expect(page.getByLabel('Linked CRM Inquiry for PEG 1500')).toHaveValue('8552651c-a661-4a00-863c-723b6d005a3a');
    await expect(page.getByText('Pack: 25 kg HMDHPE drum')).toBeVisible();
    await expect(page.getByText('6 Attachment(s) · Needs classification')).toBeVisible();

    // Save first COA attachment
    await page.getByRole('button', { name: 'Save / Attach' }).first().click();
    await expect.poll(() => savedAttachments.length, { timeout: 5000 }).toBe(1);
    expect(savedAttachments[0].documentType).toBe('COA');

    // Save Draft to Pricing Queue
    await page.getByRole('button', { name: /Save Draft to Pricing Queue/i }).click();
    await expect.poll(() => Boolean(savedReviewPayload), { timeout: 5000 }).toBe(true);
    const rawResult = savedReviewPayload!.raw_result as { extractionRows: Array<Record<string, unknown>> };
    expect(rawResult.extractionRows.length).toBe(3);
    expect(rawResult.extractionRows[0].matched_inquiry_id).toBe('eabc7dbf-05c5-463c-8b51-31fb6f3ac939');
    expect(rawResult.extractionRows[0].packing).toBe('25 kg HMDHPE drum');
    expect(rawResult.extractionRows[1].matched_inquiry_id).toBe('4c739015-bf11-4b1f-90e1-3b6b3faafc63');
    expect(rawResult.extractionRows[2].matched_inquiry_id).toBe('8552651c-a661-4a00-863c-723b6d005a3a');
  });
});
