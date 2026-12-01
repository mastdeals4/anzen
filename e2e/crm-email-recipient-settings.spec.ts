import { test, expect } from '@playwright/test';
import fs from 'fs';

test.describe('Settings > CRM Email Recipient Settings & Workflow Integration (E2E)', () => {
  let anonKey = '';

  test.beforeAll(() => {
    const envFile = fs.readFileSync('.env', 'utf8');
    const anonKeyMatch = envFile.match(/VITE_SUPABASE_ANON_KEY=(.*)/);
    anonKey = anonKeyMatch ? anonKeyMatch[1].trim() : '';
  });

  const setupSettingsMocks = async (page: any, role: 'admin' | 'sales' = 'admin') => {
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

    let storedRoutes: Record<string, { route: string; to_emails: string[]; cc_emails: string[]; bcc_emails: string[] }> = {
      india: { route: 'india', to_emails: ['india1@shubham.co.in'], cc_emails: [], bcc_emails: [] },
      china: { route: 'china', to_emails: ['china1@anzen.co.id'], cc_emails: [], bcc_emails: [] },
      local: { route: 'local', to_emails: [], cc_emails: [], bcc_emails: [] },
      customer: { route: 'customer', to_emails: [], cc_emails: ['cfo@avira.co.id'], bcc_emails: [] },
    };

    const upserts: any[] = [];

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
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ id: mockUser.id, role, full_name: 'Kunal Lunkad', is_active: true }),
      });
    });
    await page.route('**/rest/v1/user_permissions*', async (route: any) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([{ module: 'settings', can_access: true }, { module: 'crm', can_access: true }]),
      });
    });
    await page.route('**/rest/v1/app_settings*', async (route: any) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ id: 'app-1', company_name: 'PT. Avira Parama Farma' }) });
    });
    await page.route('**/rest/v1/company_profiles*', async (route: any) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) });
    });
    await page.route('**/rest/v1/suppliers*', async (route: any) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) });
    });
    await page.route('**/rest/v1/sourcing_email_recipients*', async (route: any) => {
      const method = route.request().method();
      if (method === 'POST' || method === 'PATCH') {
        const body = route.request().postDataJSON();
        const rows = Array.isArray(body) ? body : [body];
        for (const r of rows) {
          upserts.push(r);
          storedRoutes[r.route] = {
            route: r.route,
            to_emails: r.to_emails || [],
            cc_emails: r.cc_emails || [],
            bcc_emails: r.bcc_emails || [],
          };
        }
        await route.fulfill({ status: 201, contentType: 'application/json', body: JSON.stringify(rows) });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(Object.values(storedRoutes)),
      });
    });

    return { upserts, getStored: () => storedRoutes };
  };

  const openCrmSettingsTab = async (page: any) => {
    await page.goto('/settings');
    const signInBtn = page.getByRole('button', { name: 'Sign In' });
    const crmTabBtn = page.getByRole('button', { name: 'CRM', exact: true });
    await Promise.race([
      signInBtn.waitFor({ state: 'visible', timeout: 15000 }),
      crmTabBtn.waitFor({ state: 'visible', timeout: 15000 }),
    ]);
    if (await signInBtn.isVisible().catch(() => false)) {
      await page.locator('input[type="text"], input[type="email"]').first().fill('kunal@sapharmajaya.co.id');
      await page.locator('input[type="password"]').fill('password123');
      await signInBtn.click();
    }
    await expect(crmTabBtn).toBeVisible({ timeout: 15000 });
    await crmTabBtn.click();
    await expect(page.getByRole('heading', { name: 'Email Recipients' })).toBeVisible({ timeout: 5000 });
  };

  test('Admin configures India, China, and Customer Default CC recipients and persists across refresh', async ({ page }) => {
    const tracker = await setupSettingsMocks(page, 'admin');
    await openCrmSettingsTab(page);

    // India To, CC, BCC
    const indiaTo = page.locator('#crm-india-to');
    await indiaTo.fill('india2@shubham.co.in, INDIA1@SHUBHAM.CO.IN');
    await indiaTo.press('Enter');

    const indiaCc = page.locator('#crm-india-cc');
    await indiaCc.fill('indiacc@avira.co.id');
    await indiaCc.press('Enter');

    const indiaBcc = page.locator('#crm-india-bcc');
    await indiaBcc.fill('indiabcc@avira.co.id');
    await indiaBcc.press('Enter');

    // China To, CC, BCC
    const chinaTo = page.locator('#crm-china-to');
    await chinaTo.fill('china2@anzen.co.id');
    await chinaTo.press('Enter');

    const chinaBcc = page.locator('#crm-china-bcc');
    await chinaBcc.fill('chinabcc@avira.co.id');
    await chinaBcc.press('Enter');

    // Customer Default CC
    const custCc = page.locator('#crm-customer-default-cc');
    await custCc.fill('director@avira.co.id');
    await custCc.press('Enter');

    await page.getByRole('button', { name: 'Save Settings' }).click();
    await expect(page.getByText('CRM email recipient settings saved.')).toBeVisible({ timeout: 5000 });

    expect(tracker.getStored().india.to_emails).toEqual(['india1@shubham.co.in', 'india2@shubham.co.in']);
    expect(tracker.getStored().india.cc_emails).toEqual(['indiacc@avira.co.id']);
    expect(tracker.getStored().india.bcc_emails).toEqual(['indiabcc@avira.co.id']);
    expect(tracker.getStored().china.to_emails).toEqual(['china1@anzen.co.id', 'china2@anzen.co.id']);
    expect(tracker.getStored().china.bcc_emails).toEqual(['chinabcc@avira.co.id']);
    expect(tracker.getStored().customer.cc_emails).toEqual(['cfo@avira.co.id', 'director@avira.co.id']);

    // Reload and confirm persistence from Supabase
    await page.reload();
    await page.getByRole('button', { name: 'CRM', exact: true }).click();
    await expect(page.getByText('india2@shubham.co.in')).toBeVisible({ timeout: 5000 });
    await expect(page.getByText('director@avira.co.id')).toBeVisible();
  });

  test('Non-admin/non-manager (sales) sees read-only view and cannot save settings', async ({ page }) => {
    await setupSettingsMocks(page, 'sales');
    await openCrmSettingsTab(page);

    await expect(page.getByText(/Read-only view: only administrators and managers can modify CRM email recipient settings/i)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Save Settings' })).toBeDisabled();
  });
});
