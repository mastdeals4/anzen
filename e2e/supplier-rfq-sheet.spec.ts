import { test, expect } from '@playwright/test';

test.describe('Live India Supplier RFQ Spreadsheet — Token Access (/supplier/rfq)', () => {
  test('Opens directly with valid token, remembers across refresh, saves price, uploads COA, and blocks revoked/invalid tokens', async ({ page }) => {
    const validToken = 'a'.repeat(64);
    const revokedToken = 'b'.repeat(64);
    const saveCalls: Array<Record<string, unknown>> = [];
    const uploadCalls: number[] = [];

    const mockRows = [
      {
        inquiry_id: 'inq-india-1',
        last_sourcing_sent_at: new Date(Date.now() - 4 * 86400000).toISOString(),
        inquiry_number: 'INQ-26-0181',
        aceerp_no: 'ACE-8801',
        product_name: 'Ascorbic Acid USP',
        specification: 'USP 43',
        quantity: '200 kg',
        preferred_make: 'DSM / CSPC',
        delivery_date: '2026-12-20',
        aging_days: 4,
        reminder_count: 2,
        last_reminder_sent_at: new Date(Date.now() - 86400000).toISOString(),
        source_status: 'sent',
        document_status: 'pending',
        kunal_price_status: 'pending',
        coa_required: true,
        coa_sent_at: null,
        sample_required: false,
        sample_sent_at: null,
        agency_letter_required: false,
        agency_letter_sent_at: null,
        others_required: false,
        others_sent_at: null,
        price_ready: false,
        has_purchase_price: false,
        source_price: null,
        source_currency: 'INR',
        offered_make: null,
        moq: null,
        lead_time: null,
        availability: 'available',
        remark: null,
        submitted_by_email: null,
        submitted_at: null,
        documents: [],
      },
      {
        inquiry_id: 'inq-india-2',
        last_sourcing_sent_at: new Date(Date.now() - 6 * 86400000).toISOString(),
        inquiry_number: 'INQ-26-0182',
        aceerp_no: null,
        product_name: 'Metformin HCl BP',
        specification: 'BP 2024',
        quantity: '500 kg',
        preferred_make: 'Wanbury',
        delivery_date: '2026-12-25',
        aging_days: 6,
        reminder_count: 3,
        last_reminder_sent_at: new Date(Date.now() - 86400000).toISOString(),
        source_status: 'received',
        document_status: 'pending',
        kunal_price_status: 'pending',
        coa_required: true,
        coa_sent_at: null,
        sample_required: false,
        sample_sent_at: null,
        agency_letter_required: false,
        agency_letter_sent_at: null,
        others_required: false,
        others_sent_at: null,
        price_ready: false,
        has_purchase_price: false,
        source_price: 920,
        source_currency: 'INR',
        offered_make: 'Wanbury Ltd',
        moq: '100 kg',
        lead_time: '7 days',
        availability: 'available',
        remark: 'Ex-works Mumbai',
        submitted_by_email: 'India Supplier Sheet',
        submitted_at: new Date(Date.now() - 3600000).toISOString(),
        documents: [],
      },
    ];

    await page.route('**/functions/v1/supplier-rfq-api*', async (route) => {
      const req = route.request();
      const ct = req.headers()['content-type'] || '';
      const hdrToken = req.headers()['x-supplier-token'] || '';

      if (hdrToken === revokedToken || !hdrToken) {
        await route.fulfill({
          status: 401,
          contentType: 'application/json',
          body: JSON.stringify({ success: false, code: 'INVALID_TOKEN', error: 'This RFQ link has been revoked.' }),
        });
        return;
      }

      if (ct.includes('multipart/form-data')) {
        uploadCalls.push(1);
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            success: true,
            document: {
              id: 'doc-coa-1',
              document_type: 'COA',
              file_name: 'ascorbic_coa.pdf',
              storage_path: 'supplier-rfqs/inq-india-1/ascorbic_coa.pdf',
              created_at: new Date().toISOString(),
            },
          }),
        });
        return;
      }

      const body = JSON.parse(req.postData() || '{}') as Record<string, unknown>;
      if (body.action === 'load') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            success: true,
            company: { company_name: 'PT Shubham Anzen Pharma Jaya', company_logo_url: null },
            rows: mockRows,
          }),
        });
        return;
      }
      if (body.action === 'save') {
        saveCalls.push(body);
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            success: true,
            option_id: 'opt-1',
            submitted_at: new Date().toISOString(),
            source_status: 'received',
          }),
        });
        return;
      }
      await route.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ success: false }) });
    });

    await page.setViewportSize({ width: 1440, height: 900 });

    // 1. Fresh browser with permanent link (#token= fragment) opens directly into spreadsheet (NO OTP / NO login)
    await page.goto(`/supplier/rfq#token=${validToken}`);
    await expect(page.getByText('PT Shubham Anzen Pharma Jaya — Live India RFQ Sheet')).toBeVisible({ timeout: 15000 });
    await expect(page.getByText('Send Verification Link')).toHaveCount(0);
    await expect(page.locator('tbody').getByText('INQ-26-0181')).toBeVisible();
    await expect(page.locator('tbody').getByText('INQ-26-0182')).toBeVisible();

    // 2. Navigate to /supplier/rfq without ?token= (refresh / remembered in browser) -> still works!
    await page.goto('/supplier/rfq');
    await expect(page.locator('tbody').getByText('INQ-26-0181')).toBeVisible({ timeout: 10000 });

    // 3. Edit price + offered make -> autosaves
    await page.getByLabel('Price for INQ-26-0181').fill('1450');
    const makeInput = page.getByLabel('Offered Make for INQ-26-0181');
    await makeInput.fill('CSPC Pharmaceutical');
    await makeInput.blur();
    await expect.poll(() => saveCalls.length).toBeGreaterThan(0);
    expect(saveCalls[saveCalls.length - 1].inquiryId).toBe('inq-india-1');
    expect(saveCalls[saveCalls.length - 1].price).toBe(1450);

    // 4. Upload COA document -> attaches to INQ-26-0181
    await page.locator('tbody tr').first().getByRole('button', { name: /Docs/i }).click();
    await page.locator('input[type="file"]').setInputFiles({
      name: 'ascorbic_coa.pdf',
      mimeType: 'application/pdf',
      buffer: Buffer.from('%PDF-1.4 test coa'),
    });
    await expect.poll(() => uploadCalls.length).toBe(1);
    await expect(page.getByText('ascorbic_coa.pdf')).toBeVisible();
    await page.getByRole('button', { name: '×' }).click();

    await page.screenshot({
      path: '/Users/Kunal/.gemini/antigravity/brain/ba0a5665-f6f0-4bb7-bcd8-a665594273a2/supplier_rfq_live_sheet.png',
    });

    // 5. Revoked token -> blocked immediately with clear message
    await page.goto(`/supplier/rfq#token=${revokedToken}`);
    await expect(page.getByText('RFQ Link Invalid or Revoked')).toBeVisible({ timeout: 10000 });
  });
});
