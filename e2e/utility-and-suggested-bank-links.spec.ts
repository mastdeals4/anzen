import { test, expect } from '@playwright/test';

const anonKey =
  process.env.VITE_SUPABASE_ANON_KEY ||
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImRrcnRzcWllbmxocG91b2htZmtpIiwicm9sZSI6ImFub24iLCJpYXQiOjE3NjE2NzAwODcsImV4cCI6MjA3NzI0NjA4N30.8J0g1i91y8726537';

test.use({ channel: 'chrome', video: 'off' });

test.describe('Utility Expense Category Mapping & Suggested Bank Match Separation', () => {
  test('EXP/26/416 keeps Electricity category and displays suggested BCA line as amber awaiting confirmation (not green linked)', async ({ page }) => {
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

    const exp416Id = '29f0f602-e412-4910-a177-52f53d00feb6';
    const plnSupplierId = '21cec90f-5a2a-415b-8562-fa65a54c647e';
    const bcaBankId = 'bfe79829-07d1-48ed-8965-ff9d367d758e';

    const suggestedBsl = {
      id: 'a3b66f7f-6e7d-49d6-9c08-f768d10353c3',
      transaction_date: '2026-12-08',
      description: 'TRSF E-BANKING DB 0812/FTFVA/WS95051 20500/NEW PLN MOBI - - 10023582242',
      reference: null,
      debit_amount: 1001750,
      credit_amount: 0,
      bank_account_id: bcaBankId,
      matched_expense_id: exp416Id,
      matching_status: 'suggested',
      reconciliation_status: 'needs_review',
      matched_at: null,
      matched_by: null,
      manually_unlinked: false,
      bank_accounts: { bank_name: 'BCA', account_number: '123456', alias: 'BCA IDR', currency: 'IDR' },
    };

    const exp416 = {
      id: exp416Id,
      voucher_number: 'EXP/26/416',
      expense_category: 'electricity',
      amount: 1000000,
      paid_amount: 0,
      expense_date: '2026-12-08',
      description: '[PT PLN (Persero) · Dec 2026] Token Listrik',
      approval_status: 'pending_approval',
      supplier_id: plnSupplierId,
      payment_method: null,
      bank_account_id: null,
      transaction_currency: 'IDR',
      currency_code: 'IDR',
      exchange_rate: 1,
      created_at: '2026-12-08T08:00:00Z',
      suppliers: { id: plnSupplierId, company_name: 'PT PLN (Persero)' },
      bank_statement_lines: [suggestedBsl],
      voucher_allocations: [],
      salary_advance_applications: [],
    };

    await page.route('**/rest/v1/**', async (route) => {
      await route.fulfill({ json: [] });
    });
    await page.route('**/auth/v1/token*', async (route) => {
      await route.fulfill({ json: mockSession });
    });
    await page.route('**/auth/v1/user*', async (route) => {
      await route.fulfill({ json: mockUser });
    });
    await page.route('**/rest/v1/user_permissions*', async (route) => {
      await route.fulfill({ json: [{ module: 'finance', can_access: true }] });
    });
    await page.route('**/rest/v1/user_profiles*', async (route) => {
      await route.fulfill({
        json: { id: mockUser.id, email: mockUser.email, full_name: 'Kunal Lunkad', role: 'admin', is_active: true },
      });
    });
    await page.route('**/rest/v1/finance_expense_categories*', async (route) => {
      await route.fulfill({
        json: [
          { id: 'cat-elec', code: 'electricity', name: 'Electricity', parent_group: 'Utilities', sort_order: 1, is_active: true },
          { id: 'cat-water', code: 'water', name: 'Water', parent_group: 'Utilities', sort_order: 2, is_active: true },
          { id: 'cat-net', code: 'internet_phone', name: 'Telephone & Internet', parent_group: 'Utilities', sort_order: 3, is_active: true },
        ],
      });
    });
    await page.route('**/rest/v1/suppliers*', async (route) => {
      await route.fulfill({
        json: [
          { id: plnSupplierId, company_name: 'PT PLN (Persero)', pkp_status: false, payment_terms_days: 30, default_expense_category: 'electricity' },
        ],
      });
    });
    await page.route('**/rest/v1/finance_utility_master*', async (route) => {
      await route.fulfill({
        json: [
          { id: 'u-pln', provider_name: 'PT PLN (Persero)', utility_type: 'electricity', supplier_id: plnSupplierId, default_gl_code: '6200' },
          { id: 'u-pam', provider_name: 'PT. PAM JAYA', utility_type: 'water', supplier_id: null, default_gl_code: '6200' },
          { id: 'u-tel', provider_name: 'PT. TELKOM INDONESIA (PERSERO)', utility_type: 'internet', supplier_id: null, default_gl_code: '6200' },
        ],
      });
    });
    await page.route('**/rest/v1/bank_accounts*', async (route) => {
      await route.fulfill({
        json: [{ id: bcaBankId, bank_name: 'BCA', account_number: '123456', alias: 'BCA IDR', currency: 'IDR' }],
      });
    });
    await page.route('**/rest/v1/finance_expenses*', async (route) => {
      await route.fulfill({ json: [exp416] });
    });
    await page.route('**/rest/v1/bank_statement_lines*', async (route) => {
      await route.fulfill({ json: [suggestedBsl] });
    });
    await page.route('**/rest/v1/bank_statement_allocations*', async (route) => {
      await route.fulfill({ json: [] });
    });
    await page.route('**/rest/v1/effective_expense_posting_state*', async (route) => {
      await route.fulfill({ json: [{ expense_id: exp416Id, voucher_number: 'EXP/26/416', document_approval_status: 'pending_approval', effective_posting_state: 'PENDING' }] });
    });
    await page.route('**/rest/v1/rpc/get_effective_expense_posting_states*', async (route) => {
      await route.fulfill({ json: [{ expense_id: exp416Id, effective_posting_state: 'PENDING' }] });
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
    await page.goto('/finance/expenses', { waitUntil: 'domcontentloaded' });
    await expect(page.getByText('EXP/26/416').first()).toBeVisible({ timeout: 15000 });

    // Open Edit modal on EXP/26/416 via Link Bank Transaction button (or View -> Edit)
    await page.getByRole('button', { name: 'Link Bank Transaction for EXP/26/416' }).click();

    // Verify amber Suggested Bank Match appears and green Linked Bank Transactions does NOT appear
    await expect(page.getByText(/Suggested Bank Match — Awaiting Confirmation/i)).toBeVisible({ timeout: 10000 });
    await expect(page.getByText(/Linked Bank Transactions/i)).toHaveCount(0);
    await expect(page.getByText('Not yet paid / unreconciled')).toBeVisible();
  });
});
