import { test, expect } from '@playwright/test';
import fs from 'fs';

test.describe('CRM Inbox -> AI Extract & Create -> Add Inquiry (E2E)', () => {
  let anonKey = '';
  const SOURCE_EMAIL_UUID = '11111111-2222-4333-8444-555555555555';
  const EXISTING_CONTACT_UUID = 'd290f1ee-6c54-4b01-90e6-d701748f0851';

  test.beforeAll(() => {
    const envFile = fs.readFileSync('.env', 'utf8');
    const anonKeyMatch = envFile.match(/VITE_SUPABASE_ANON_KEY=(.*)/);
    anonKey = anonKeyMatch ? anonKeyMatch[1].trim() : '';
  });

  const setupCrmMocks = async (
    page: any,
    options: {
      failInsertOnce?: boolean;
      failInboxLinkOnFirstSave?: boolean;
      extractedCompany?: string;
      extractedDeliveryDate?: string;
    } = {},
  ) => {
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

    const insertedPayloads: any[] = [];
    const inboxUpdates: any[] = [];
    let insertAttempt = 0;
    let inboxUpdateAttempt = 0;
    const createdInquiryId = '99999999-8888-4777-8666-555555555555';

    await page.route('**/rest/v1/rpc/lookup_login_email*', async (route: any) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ email: 'kunal@sapharmajaya.co.id', is_active: true }),
      });
    });

    await page.route('**/auth/v1/token?grant_type=password*', async (route: any) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(mockSession) });
    });

    await page.route('**/auth/v1/user*', async (route: any) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(mockUser) });
    });

    await page.route('**/rest/v1/user_profiles*', async (route: any) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ id: mockUser.id, role: 'admin', full_name: 'Kunal Lunkad', is_active: true }),
      });
    });

    await page.route('**/rest/v1/user_permissions*', async (route: any) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([{ module: 'crm', can_access: true }]),
      });
    });

    await page.route('**/rest/v1/crm_contacts*', async (route: any) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([
          {
            id: EXISTING_CONTACT_UUID,
            company_name: 'PT Kalbe Farma Tbk',
            contact_person: 'Ms Wulan',
            email: 'wulan@kalbefarma.com',
            phone: '+62 821-1811-1128',
            country: 'Indonesia',
            address: 'Jakarta',
            city: 'Jakarta Timur',
            is_active: true,
          },
        ]),
      });
    });

    await page.route('**/rest/v1/crm_email_inbox*', async (route: any) => {
      const method = route.request().method();
      if (method === 'PATCH') {
        inboxUpdateAttempt += 1;
        const body = route.request().postDataJSON();
        inboxUpdates.push(body);
        if (options.failInboxLinkOnFirstSave && inboxUpdateAttempt === 1) {
          await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ message: 'Simulated inbox link failure' }) });
          return;
        }
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([{ id: SOURCE_EMAIL_UUID, ...body }]) });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([
          {
            id: SOURCE_EMAIL_UUID,
            gmail_message_id: 'gmail-msg-001',
            gmail_thread_id: 'gmail-thread-001',
            from_email: 'procurement@kalbefarma.com',
            from_name: 'Ms Wulan',
            subject: 'RFQ Paracetamol Micronized 500 kg',
            body_text: 'Dear Team, Please quote Paracetamol Micronized BP 500 kg from China, CIF Jakarta.',
            received_date: '2026-12-01T09:00:00.000Z',
            converted_to_inquiry: null,
            is_processed: false,
            is_inquiry: true,
          },
        ]),
      });
    });

    await page.route('**/functions/v1/gmail-inbox-list*', async (route: any) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          messages: [
            {
              messageId: 'gmail-msg-001',
              threadId: 'gmail-thread-001',
              fromName: 'Ms Wulan',
              fromEmail: 'procurement@kalbefarma.com',
              toEmail: 'crm@sapharmajaya.co.id',
              subject: 'RFQ Paracetamol Micronized 500 kg',
              snippet: 'Dear Team, Please quote Paracetamol Micronized BP 500 kg from China, CIF Jakarta.',
              date: '2026-12-01T09:00:00.000Z',
              isUnread: true,
            },
          ],
        }),
      });
    });

    await page.route('**/rest/v1/kunal_ai_email_reviews*', async (route: any) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) });
    });

    await page.route('**/functions/v1/gmail-inbox-message*', async (route: any) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          thread_messages: [
            {
              messageId: 'gmail-msg-001',
              from: 'Ms Wulan <procurement@kalbefarma.com>',
              to: 'crm@sapharmajaya.co.id',
              date: '2026-12-01T09:00:00.000Z',
              subject: 'RFQ Paracetamol Micronized 500 kg',
              bodyText: 'Dear Team, Please quote Paracetamol Micronized BP 500 kg from China, CIF Jakarta.',
              attachments: [],
            },
          ],
        }),
      });
    });

    await page.route('**/functions/v1/parse-pharma-email*', async (route: any) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          data: {
            companyName: options.extractedCompany ?? 'PT Kalbe Farma Tbk',
            contactPerson: 'Ms Wulan',
            contactEmail: 'procurement@kalbefarma.com',
            contactPhone: '',
            productName: 'Paracetamol Micronized',
            specification: 'BP',
            quantity: '500 kg',
            supplierName: '',
            supplierCountry: 'China',
            purchasePrice: '',
            offeredPrice: '',
            deliveryDateExpected: options.extractedDeliveryDate ?? '2026-12-20',
            deliveryTerms: 'CIF Jakarta',
            priceRequested: true,
            coaRequested: true,
            msdsRequested: false,
            sampleRequested: false,
            agencyLetterRequested: false,
            otherRequests: false,
            confidence: 'high',
            products: [
              {
                productName: 'Paracetamol Micronized',
                specification: 'BP',
                quantity: '500 kg',
                supplierName: '',
                supplierCountry: 'China',
                deliveryDate: options.extractedDeliveryDate ?? '2026-12-20',
                deliveryTerms: 'CIF Jakarta',
              },
            ],
          },
        }),
      });
    });

    await page.route('**/rest/v1/crm_inquiries*', async (route: any) => {
      const method = route.request().method();
      if (method === 'POST') {
        insertAttempt += 1;
        if (options.failInsertOnce && insertAttempt === 1) {
          await route.fulfill({
            status: 400,
            contentType: 'application/json',
            body: JSON.stringify({ message: 'Simulated database insert failure', code: '23514' }),
          });
          return;
        }
        const body = route.request().postDataJSON();
        insertedPayloads.push(body);
        const rows = (Array.isArray(body) ? body : [body]).map((item: any, idx: number) => ({
          ...item,
          id: createdInquiryId,
          inquiry_number: `INQ-26-090${idx + 1}`,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        }));
        await route.fulfill({ status: 201, contentType: 'application/json', body: JSON.stringify(rows) });
        return;
      }

      if (route.request().url().includes(`source_email_id=eq.${SOURCE_EMAIL_UUID}`) && insertedPayloads.length > 0) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify([{ id: createdInquiryId }]),
        });
        return;
      }

      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) });
    });

    // Catch-all for auxiliary CRM endpoints so nothing stalls
    await page.route('**/rest/v1/crm_inquiry_suggestions*', async (route: any) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) });
    });

    return { insertedPayloads, inboxUpdates, getInsertAttempts: () => insertAttempt };
  };

  const loginAndOpenInbox = async (page: any) => {
    await page.goto('/crm/inbox');
    const signInBtn = page.getByRole('button', { name: 'Sign In' });
    const emailSubject = page.getByText('RFQ Paracetamol Micronized 500 kg').first();
    await Promise.race([
      signInBtn.waitFor({ state: 'visible', timeout: 15000 }),
      emailSubject.waitFor({ state: 'visible', timeout: 15000 }),
    ]);
    if (await signInBtn.isVisible().catch(() => false)) {
      await page.locator('input[type="text"], input[type="email"]').first().fill('kunal@sapharmajaya.co.id');
      await page.locator('input[type="password"]').fill('password123');
      await signInBtn.click();
    }
    await expect(emailSubject).toBeVisible({ timeout: 15000 });
    await emailSubject.click();
    await page.getByRole('button', { name: /AI Extract & Create/i }).click();
    await expect(page.getByText(/AI Extraction Review/i)).toBeVisible({ timeout: 10000 });
  };

  test('1-7. Existing customer match does not white-screen; preserves missing prices as null, valid date, and source_email_id', async ({ page }) => {
    const tracker = await setupCrmMocks(page, {
      extractedCompany: 'PT Kalbe Farma Tbk',
      extractedDeliveryDate: '2026-12-20',
    });
    await loginAndOpenInbox(page);

    await page.getByRole('button', { name: /Add Inquiry/i }).click();
    // Should open CustomerSelectionDialog without crashing to a white screen
    await expect(page.getByText('Select Existing Customer')).toBeVisible({ timeout: 5000 });
    await page.locator('h3', { hasText: 'PT Kalbe Farma Tbk' }).click();
    await page.getByRole('button', { name: 'Select Customer' }).click();

    await expect.poll(() => tracker.insertedPayloads.length).toBe(1);
    const inserted = tracker.insertedPayloads[0][0];
    expect(inserted.crm_contact_id).toBe(EXISTING_CONTACT_UUID);
    expect(inserted.product_name).toBe('Paracetamol Micronized');
    expect(inserted.quantity).toBe('500 kg');
    expect(inserted.purchase_price).toBeNull();
    expect(inserted.offered_price).toBeNull();
    expect(inserted.delivery_date).toBe('2026-12-20');
    expect(inserted.source_email_id).toBe(SOURCE_EMAIL_UUID);
    expect(inserted.supplier_name).toBeNull();
    expect('msds_required' in inserted).toBe(false);
    expect('extraction_meta' in inserted).toBe(false);
    await expect.poll(() => tracker.inboxUpdates.length).toBe(1);
    expect(tracker.inboxUpdates[0].converted_to_inquiry).toBeTruthy();
  });

  test('3, 8, 9, 10. New customer, failed DB save shows inline error + restores Saving button + retry succeeds without duplicate', async ({ page }) => {
    const tracker = await setupCrmMocks(page, {
      extractedCompany: 'PT New Pharma Nusantara',
      failInsertOnce: true,
    });
    await loginAndOpenInbox(page);

    const addBtn = page.getByRole('button', { name: /Add Inquiry/i });
    await addBtn.click();

    // First attempt fails -> modal remains open, inline alert shown, button restored
    await expect(page.getByRole('alert')).toContainText('Simulated database insert failure', { timeout: 5000 });
    await expect(addBtn).toBeEnabled();
    await expect(addBtn).toHaveText(/Add Inquiry/i);

    // Retry succeeds cleanly with exactly 1 inserted inquiry
    await addBtn.click();
    await expect.poll(() => tracker.insertedPayloads.length).toBe(1);
    expect(tracker.getInsertAttempts()).toBe(2);
    expect(tracker.insertedPayloads[0][0].company_name).toBe('PT New Pharma Nusantara');
    expect(tracker.insertedPayloads[0][0].purchase_price).toBeNull();
    expect(tracker.insertedPayloads[0][0].offered_price).toBeNull();
  });
});
