import { test, expect } from '@playwright/test';

const anonKey =
  process.env.VITE_SUPABASE_ANON_KEY ||
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImRrcnRzcWllbmxocG91b2htZmtpIiwicm9sZSI6ImFub24iLCJpYXQiOjE3NjE2NzAwODcsImV4cCI6MjA3NzI0NjA4N30.8J0g1i91y8726537';

test.use({ channel: 'chrome', video: 'off' });

test.describe('Universal Document Bank Redesign — Browser Verification', () => {
  test('Default view shows approved technical library, hides transaction/inline clutter, separates Pending Review & Manufacturer/Supplier', async ({ page }) => {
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

    const bankRows = [
      {
        id: 'u-coa-1000',
        title: 'CoA_PEG1000_USP_PharcosSpeciality.pdf',
        document_type: 'COA',
        specification: 'USP',
        document_date: '2026-12-01',
        valid_until: '2028-12-01',
        lifecycle_status: 'BANKED',
        source_module: 'crm',
        product_name: 'PEG 1000',
        make_name: 'Pharcos Speciality',
        manufacturer_name: 'Pharcos Speciality',
        supplier_name: 'Shubham Pharmachem Pvt Ltd',
        batch_number: null,
        version_number: 1,
        storage_bucket: 'crm-documents',
        storage_path: 'p/coa1000.pdf',
        original_file_name: 'CoA_PEG1000_USP_PharcosSpeciality.pdf',
        file_size: 587187,
        mime_type: 'application/pdf',
        link_count: 1,
        is_expired: false,
      },
      {
        id: 'u-halal-1',
        title: 'PharcosSpeciality_HalalCertificate.pdf',
        document_type: 'HALAL',
        specification: null,
        document_date: '2026-01-10',
        valid_until: '2027-01-10',
        lifecycle_status: 'BANKED',
        source_module: 'crm',
        product_name: 'PEG 1000, PEG 1500, PEG 3350',
        make_name: 'Pharcos Speciality',
        manufacturer_name: 'Pharcos Speciality',
        supplier_name: 'Shubham Pharmachem Pvt Ltd',
        batch_number: null,
        version_number: 1,
        storage_bucket: 'crm-documents',
        storage_path: 'p/halal.pdf',
        original_file_name: 'PharcosSpeciality_HalalCertificate.pdf',
        file_size: 870307,
        mime_type: 'application/pdf',
        link_count: 3,
        is_expired: false,
      },
      {
        id: 'u-temp-msds',
        title: 'PharcosSpeciality_PEG __MSDS.pdf',
        document_type: 'MSDS',
        specification: null,
        document_date: null,
        valid_until: null,
        lifecycle_status: 'TEMP',
        source_module: 'crm',
        product_name: 'PEG 1000, PEG 1500, PEG 3350',
        make_name: 'Sonal Gangawane', // Must be filtered out as supplier noise!
        manufacturer_name: 'Pharcos Speciality',
        supplier_name: 'Shubham Pharmachem Pvt Ltd',
        batch_number: null,
        version_number: 1,
        storage_bucket: 'crm-documents',
        storage_path: 'p/msds.pdf',
        original_file_name: 'PharcosSpeciality_PEG __MSDS.pdf',
        file_size: 2723634,
        mime_type: 'application/pdf',
        link_count: 3,
        is_expired: false,
      },
      {
        id: 'u-po-1',
        title: 'PO 1305.pdf',
        document_type: 'PURCHASE ORDER',
        lifecycle_status: 'TEMP',
        source_module: 'crm',
        product_name: 'DOMPERIDONE MALEATE',
        storage_bucket: 'crm-documents',
        storage_path: 'p/po1305.pdf',
        original_file_name: 'PO 1305.pdf',
        file_size: 342479,
        mime_type: 'application/pdf',
        link_count: 1,
        is_expired: false,
      },
      {
        id: 'u-inline-1',
        title: 'inline-b4acdc6b-57af-4a18-b4be-95201de00f83',
        document_type: 'OTHER',
        lifecycle_status: 'TEMP',
        source_module: 'crm',
        product_name: 'Corn Starch',
        storage_bucket: 'crm-documents',
        storage_path: 'p/inline1',
        original_file_name: 'inline-b4acdc6b-57af-4a18-b4be-95201de00f83',
        file_size: 474,
        mime_type: 'image/jpeg',
        link_count: 1,
        is_expired: false,
      },
    ];

    await page.route('**/rest/v1/**', async (route) => {
      await route.fulfill({ json: [] });
    });
    await page.route('**/auth/v1/token*', async (route) => {
      await route.fulfill({ json: mockSession });
    });
    await page.route('**/auth/v1/user*', async (route) => {
      await route.fulfill({ json: mockUser });
    });
    await page.route('**/rest/v1/rpc/lookup_login_email*', async (route) => {
      await route.fulfill({ json: { email: 'kunal@avira.co.id', is_active: true } });
    });
    await page.route('**/rest/v1/user_permissions*', async (route) => {
      await route.fulfill({ json: [{ module: 'products', can_access: true }, { module: 'crm', can_access: true }] });
    });
    await page.route('**/rest/v1/user_profiles*', async (route) => {
      await route.fulfill({ json: { id: mockUser.id, email: mockUser.email, full_name: 'Kunal Lunkad', role: 'admin', is_active: true } });
    });
    await page.route('**/rest/v1/vw_universal_document_bank*', async (route) => {
      await route.fulfill({ json: bankRows });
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
    await page.goto('/document-bank', { waitUntil: 'domcontentloaded' });

    // 1. Default view is Product COAs (approved technical library only)
    await expect(page.getByRole('button', { name: 'Product COAs' })).toBeVisible({ timeout: 15000 });
    await expect(page.getByText('CoA_PEG1000_USP_PharcosSpeciality.pdf').first()).toBeVisible();
    await expect(page.getByText('PEG 1000').first()).toBeVisible();
    await expect(page.getByText('Pharcos Speciality').first()).toBeVisible();
    await expect(page.getByText('Supplier: Shubham Pharmachem Pvt Ltd').first()).toBeVisible();

    // Transaction docs and inline images NEVER appear
    await expect(page.getByText('PO 1305.pdf')).toHaveCount(0);
    await expect(page.getByText('inline-b4acdc6b-57af-4a18-b4be-95201de00f83')).toHaveCount(0);
    await expect(page.getByText('PharcosSpeciality_PEG __MSDS.pdf')).toHaveCount(0);

    // 2. Manufacturer Certificates tab shows 1 shared HALAL master with 3 links
    await page.getByRole('button', { name: 'Manufacturer Certificates' }).click();
    await expect(page.getByText('PharcosSpeciality_HalalCertificate.pdf').first()).toBeVisible();
    await expect(page.getByRole('button', { name: '3' })).toBeVisible();

    // 3. Pending Review tab shows TEMP MSDS (without PO or inline image) and has Approve as Banked
    await page.getByRole('button', { name: /Pending Review/i }).click();
    await expect(page.getByText('PharcosSpeciality_PEG __MSDS.pdf').first()).toBeVisible();
    await expect(page.getByRole('button', { name: 'Approve as Banked' })).toBeVisible();
    await expect(page.getByText('PO 1305.pdf')).toHaveCount(0);
    await expect(page.getByText('inline-b4acdc6b-57af-4a18-b4be-95201de00f83')).toHaveCount(0);
  });
});
