import { test, expect } from '@playwright/test';

const anonKey =
  process.env.VITE_SUPABASE_ANON_KEY ||
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImRrcnRzcWllbmxocG91b2htZmtpIiwicm9sZSI6ImFub24iLCJpYXQiOjE3NjE2NzAwODcsImV4cCI6MjA3NzI0NjA4N30.8J0g1i91y8726537';

test.use({ channel: 'chrome', video: 'off' });

test('CRM top nav shows Archive tab with live count, and Filters & Actions dropdowns render unclipped above toolbar', async ({ page }) => {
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

  const activeInq = {
    id: 'b605cf39-2341-46b9-af49-3372fc84d16f',
    inquiry_number: 'INQ-26-0154.2',
    inquiry_date: '2026-12-07',
    company_name: 'PT. Mahakam Beta Farma',
    product_name: 'THIAMINE MONONITRATE',
    quantity: '50 kg',
    status: 'new',
    pipeline_status: 'new',
    is_archived: false,
    created_at: new Date().toISOString(),
  };

  const archivedInq = {
    id: '08fe5338-a586-42b5-a48f-9a98645f8903',
    inquiry_number: 'INQ-26-0050',
    inquiry_date: '2026-09-10',
    company_name: 'PT. Historical Pharma',
    product_name: 'ASCORBIC ACID',
    quantity: '100 kg',
    status: 'new',
    pipeline_status: 'new',
    is_archived: true,
    archived_at: '2026-12-07T00:00:00Z',
    archive_reason: 'historical_cutoff_2026_10_15',
  };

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
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([{ module: 'crm', can_access: true }]) });
      return;
    }
    if (url.includes('/rest/v1/user_profiles')) {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ id: mockUser.id, email: mockUser.email, full_name: 'Kunal Lunkad', role: 'admin', is_active: true }) });
      return;
    }
    if (url.includes('crm_inquiries')) {
      if (method === 'HEAD' || url.includes('is_archived.eq.true')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          headers: {
            'content-range': '0-0/351',
            'access-control-expose-headers': 'content-range',
          },
          body: method === 'HEAD' ? '' : JSON.stringify([archivedInq]),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        headers: {
          'content-range': '0-0/1',
          'access-control-expose-headers': 'content-range',
        },
        body: JSON.stringify([activeInq]),
      });
      return;
    }
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) });
  });

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/crm/inquiries');

  const signInBtn = page.getByRole('button', { name: 'Sign In' });
  const archiveTab = page.getByRole('button', { name: /ARCHIVE/i }).first();
  await Promise.race([
    signInBtn.waitFor({ state: 'visible', timeout: 15000 }).catch(() => {}),
    archiveTab.waitFor({ state: 'visible', timeout: 15000 }).catch(() => {}),
  ]);
  if (await signInBtn.isVisible().catch(() => false)) {
    await page.locator('input[type="text"], input[type="email"]').first().fill('kunal@avira.co.id');
    await page.locator('input[type="password"]').fill('password123');
    await signInBtn.click();
  }

  // 1. Archive tab visible beside Inquiries with live count 351
  await expect(archiveTab).toBeVisible({ timeout: 15000 });
  await expect(archiveTab).toContainText('351');

  // 2. Filters dropdown renders unclipped above toolbar and table
  const filtersBtn = page.getByRole('button', { name: /Filters/i }).first();
  await expect(filtersBtn).toBeVisible({ timeout: 10000 });
  await filtersBtn.click();
  const opViewLabel = page.locator('label', { hasText: 'Operational View' });
  const staffSelect = page.getByTitle('Filter by Assigned Salesperson');
  await expect(opViewLabel).toBeVisible();
  await expect(staffSelect).toBeVisible();
  const staffBox = await staffSelect.boundingBox();
  expect(staffBox).not.toBeNull();
  expect(staffBox!.height).toBeGreaterThan(15);
  expect(staffBox!.y + staffBox!.height).toBeLessThan(900);

  // Close Filters
  await filtersBtn.click();
  await expect(opViewLabel).toBeHidden();

  // 3. Actions dropdown (including Export Excel / CSV / Import / Columns) renders unclipped
  const actionsBtn = page.getByRole('button', { name: /^Actions$/i }).first();
  await expect(actionsBtn).toBeVisible({ timeout: 10000 });
  await actionsBtn.click();
  const exportCsvBtn = page.getByRole('button', { name: 'Export CSV' });
  const columnsBtn = page.getByRole('button', { name: 'Columns' });
  await expect(exportCsvBtn).toBeVisible();
  await expect(columnsBtn).toBeVisible();
  const colBox = await columnsBtn.boundingBox();
  expect(colBox).not.toBeNull();
  expect(colBox!.height).toBeGreaterThan(15);
  expect(colBox!.y + colBox!.height).toBeLessThan(900);

  // 4. Clicking Archive tab loads ArchiveView
  await archiveTab.click();
  await expect(page.getByText('Historical CRM & Lost Deals Archive')).toBeVisible({ timeout: 10000 });
  await expect(page.getByText('INQ-26-0050')).toBeVisible();
});
