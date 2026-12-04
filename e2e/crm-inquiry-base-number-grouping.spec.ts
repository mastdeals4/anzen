import { test, expect } from '@playwright/test';
import fs from 'fs';

test.describe('CRM Inquiries — Base Inquiry Number Grouping & Selection (UI)', () => {
  let anonKey = '';

  test.beforeAll(() => {
    const envFile = fs.readFileSync('.env', 'utf8');
    const anonKeyMatch = envFile.match(/VITE_SUPABASE_ANON_KEY=(.*)/);
    anonKey = anonKeyMatch ? anonKeyMatch[1].trim() : '';
  });

  test('Groups INQ-26-0160.1..17 separately from INQ-26-0155.1..3 & INQ-26-0159 for the same customer and preserves partial selection across expand/collapse', async ({ page }) => {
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

    const nowIso = new Date().toISOString();
    const todayStr = nowIso.slice(0, 10);
    const makeInq = (id: string, inquiry_number: string, product_name: string) => ({
      id,
      inquiry_number,
      inquiry_date: todayStr,
      company_name: 'PT. Mahakam Beta Farma',
      crm_contact_id: 'cust-mbf',
      contact_person: 'Purchasing Team',
      contact_email: 'purchasing@mahakam.co.id',
      product_name,
      specification: 'BP/USP',
      quantity: '100 kg',
      supplier_name: null,
      supplier_country: 'India',
      aceerp_no: null,
      source_status: 'not_sent',
      quote_status: 'pending',
      pipeline_status: 'new',
      status: 'pending',
      priority: 'normal',
      mail_subject: 'Re: Sourcing - Project Percepatan Diversifikasi BB API',
      source_email_id: null,
      created_at: nowIso,
      updated_at: nowIso,
    });

    const mockInquiries = [
      makeInq('mbf-161', 'INQ-26-0161', 'Ascorbic Acid USP'),
      ...Array.from({ length: 17 }, (_, i) =>
        makeInq(`mbf-160-${i + 1}`, `INQ-26-0160.${i + 1}`, `Product 160-${i + 1}`)
      ),
      makeInq('mbf-159', 'INQ-26-0159', 'Non GMO Soy Lecithin'),
      ...Array.from({ length: 3 }, (_, i) =>
        makeInq(`mbf-155-${i + 1}`, `INQ-26-0155.${i + 1}`, `Product 155-${i + 1}`)
      ),
    ];

    // Register catch-all first so specific routes below take precedence (Playwright LIFO order)
    await page.route('**/rest/v1/**', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) });
    });
    await page.route('**/rest/v1/rpc/lookup_login_email*', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ email: 'kunal@avira.co.id', is_active: true }) });
    });
    await page.route('**/auth/v1/token?grant_type=password*', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(mockSession) });
    });
    await page.route('**/auth/v1/user*', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(mockUser) });
    });
    await page.route('**/rest/v1/user_profiles*', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ id: mockUser.id, email: 'kunal@avira.co.id', role: 'admin', full_name: 'Kunal Lunkad', is_active: true }),
      });
    });
    await page.route('**/rest/v1/user_permissions*', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([{ module: 'crm', can_access: true }]),
      });
    });
    await page.route('**/rest/v1/user_permission_overrides*', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) });
    });
    const patchedRequests: Array<{ url: string; body: Record<string, unknown> }> = [];
    await page.route('**/rest/v1/crm_inquiries*', async (route) => {
      const req = route.request();
      if (req.method() === 'PATCH') {
        const body = JSON.parse(req.postData() || '{}') as Record<string, unknown>;
        patchedRequests.push({ url: req.url(), body });
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        headers: {
          'Content-Range': `0-${mockInquiries.length - 1}/${mockInquiries.length}`,
          'Access-Control-Expose-Headers': 'Content-Range',
        },
        body: JSON.stringify(mockInquiries),
      });
    });
    await page.route('**/rest/v1/crm_contacts*', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([{ id: 'cust-mbf', company_name: 'PT. Mahakam Beta Farma', email: 'purchasing@mahakam.co.id' }]),
      });
    });

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/crm/inquiries');

    const signInBtn = page.getByRole('button', { name: 'Sign In' });
    const groupToggle = page.getByRole('button', { name: /Group by Inquiry #/i });
    await Promise.race([
      signInBtn.waitFor({ state: 'visible', timeout: 15000 }),
      groupToggle.waitFor({ state: 'visible', timeout: 15000 }),
    ]);
    if (await signInBtn.isVisible().catch(() => false)) {
      await page.locator('input[type="text"], input[type="email"]').first().fill('kunal@avira.co.id');
      await page.locator('input[type="password"]').fill('password123');
      await signInBtn.click();
    }

    await expect(groupToggle).toBeVisible({ timeout: 15000 });
    // Grouping must ALREADY be active by default without clicking the toggle!
    const row161 = page.locator('tr', { hasText: 'INQ-26-0161' }).first();
    const row160 = page.locator('tr[data-parent-inquiry-number="INQ-26-0160"]').first();
    const row155 = page.locator('tr[data-parent-inquiry-number="INQ-26-0155"]').first();
    const row159 = page.locator('tr', { hasText: 'INQ-26-0159' }).first();
    await expect(row161).toBeVisible();
    await expect(row160).toContainText('17 products');
    await expect(row155).toContainText('3 products');
    await expect(row159).toBeVisible();
    // Ensure suffix rows (.14, .15, .17) are NOT shown as separate top-level rows while collapsed
    await expect(page.locator('tr', { hasText: 'INQ-26-0160.15' })).toHaveCount(0);

    // Verify grouped parent row renders as an ordinary aligned table row (same td count, no colSpan, white bg)
    const [standaloneTdCount, parentTdCount, parentColSpans] = await Promise.all([
      row161.locator('td').count(),
      row160.locator('td').count(),
      row160.locator('td[colspan]').count(),
    ]);
    expect(parentTdCount).toBe(standaloneTdCount);
    expect(parentColSpans).toBe(0);
    await page.emulateMedia({ colorScheme: 'dark' });
    const parentBg = await row160.evaluate((el) => getComputedStyle(el).backgroundColor);
    expect(parentBg).toBe('rgb(255, 255, 255)');

    await page.screenshot({
      path: '/Users/Kunal/.gemini/antigravity/brain/ba0a5665-f6f0-4bb7-bcd8-a665594273a2/crm_inquiries_default_grouped.png',
    });

    // 1. Click parent checkbox on INQ-26-0160 -> selects all 17, leaves INQ-26-0155 & INQ-26-0159 unchecked
    const checkbox160 = row160.locator('input[type="checkbox"]');
    const checkbox155 = row155.locator('input[type="checkbox"]');
    const checkbox159 = row159.locator('input[type="checkbox"]');
    await checkbox160.check();

    await expect(row160).toContainText('17/17');
    await expect(page.getByText('17 selected', { exact: true })).toBeVisible();
    await expect(checkbox155).not.toBeChecked();
    await expect(checkbox159).not.toBeChecked();

    // 2. Expand INQ-26-0160 and untick 2 child rows -> 15/17 & indeterminate parent
    await row160.getByRole('button', { name: /Expand INQ-26-0160/i }).click();
    const childRow1 = page.locator('tr', { hasText: 'INQ-26-0160.1' }).first();
    const childRow2 = page.locator('tr', { hasText: 'INQ-26-0160.2' }).first();
    const child1 = childRow1.locator('input[type="checkbox"]');
    const child2 = childRow2.locator('input[type="checkbox"]');
    await expect(child1).toBeChecked();
    await expect(child2).toBeChecked();

    await child1.uncheck();
    await child2.uncheck();

    await expect(row160).toContainText('15/17');
    await expect(page.getByText('15 selected', { exact: true })).toBeVisible();
    const isIndeterminate = await checkbox160.evaluate((el: HTMLInputElement) => el.indeterminate);
    expect(isIndeterminate).toBe(true);

    // 3. Collapse and re-expand -> 15 selected preserved and visible states restored
    await row160.getByRole('button', { name: /Collapse INQ-26-0160/i }).click();
    await expect(row160).toContainText('15/17');
    await row160.getByRole('button', { name: /Expand INQ-26-0160/i }).click();
    await expect(child1).not.toBeChecked();
    await expect(child2).not.toBeChecked();
    const child3 = page.locator('tr', { hasText: 'INQ-26-0160.3' }).first().locator('input[type="checkbox"]');
    await expect(child3).toBeChecked();

    // 4. Edit shared Mail Subject on parent row INQ-26-0160 -> updates all 17 child rows & persists PATCH
    const updatedSubject = 'Updated Shared Subject - INQ-26-0160';
    await row160.getByText('Re: Sourcing - Project Percepatan Diversifikasi BB API').click();
    const subjectInput = row160.locator('input[aria-label="mail_subject"]');
    await expect(subjectInput).toBeVisible();
    await subjectInput.fill(updatedSubject);
    await subjectInput.press('Enter');

    await expect(row160).toContainText(updatedSubject);
    await expect(childRow1).toContainText(updatedSubject);
    await expect(childRow2).toContainText(updatedSubject);
    await expect(row159).toContainText('Re: Sourcing - Project Percepatan Diversifikasi BB API');
    await expect
      .poll(() =>
        patchedRequests.filter((r) => r.body.mail_subject === updatedSubject).length
      )
      .toBe(17);

    await page.mouse.move(0, 0);
    await page.screenshot({
      path: '/Users/Kunal/.gemini/antigravity/brain/ba0a5665-f6f0-4bb7-bcd8-a665594273a2/crm_inquiries_expanded_partial_selection.png',
    });

    // 5. Verify top CRM navigation tab order and navigation
    const navButtons = page.locator('div.bg-slate-100\\/80 button');
    await expect(navButtons).toHaveText([
      'DASHBOARD',
      'INBOX',
      'INQUIRIES',
      'FOLLOW-UPS',
      'CAMPAIGNS',
      'CUSTOMERS',
      'DOCUMENT BANK',
    ]);
    await navButtons.nth(3).click();
    await expect(page).toHaveURL(/\/crm\/followups/);
    await expect(page.getByText('Quotation Follow-ups')).toBeVisible();
    await navButtons.nth(2).click();
    await expect(page).toHaveURL(/\/crm\/inquiries/);
  });
});
