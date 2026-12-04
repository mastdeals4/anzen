import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';

let permissionsModPromise;
async function loadPermissions() {
  if (!permissionsModPromise) {
    permissionsModPromise = (async () => {
      const result = await build({
        entryPoints: ['src/utils/permissions.ts'],
        bundle: true,
        write: false,
        format: 'esm',
        platform: 'node',
      });
      const code = result.outputFiles[0].text;
      return import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);
    })();
  }
  return permissionsModPromise;
}

test('admin role grants all modules, actions, finance tabs, and sensitive fields', async () => {
  const { resolveEffectivePermissions, hasEffectivePermission } = await loadPermissions();
  const effective = resolveEffectivePermissions({
    role: 'admin',
    isActive: true,
    legacyModules: null,
    overrides: null,
  });

  assert.equal(hasEffectivePermission(effective, 'module.finance'), true);
  assert.equal(hasEffectivePermission(effective, 'finance.expenses'), true);
  assert.equal(hasEffectivePermission(effective, 'sensitive.batches.purchase_price'), true);
  assert.equal(hasEffectivePermission(effective, 'sensitive.batches.edit_bm_duty'), true);
  assert.equal(hasEffectivePermission(effective, 'sensitive.crm.final_quote'), true);
  assert.equal(hasEffectivePermission(effective, 'sensitive.crm.internal_pricing'), false);
  assert.equal(effective.get('module.crm')?.source, 'admin');
});

test('inactive user is denied every permission regardless of role or overrides', async () => {
  const { resolveEffectivePermissions, hasEffectivePermission } = await loadPermissions();
  const effective = resolveEffectivePermissions({
    role: 'admin',
    isActive: false,
    legacyModules: [{ module: 'crm', can_access: true }],
    overrides: [{ permission_key: 'sensitive.crm.internal_pricing', effect: 'allow' }],
  });

  assert.equal(hasEffectivePermission(effective, 'module.crm'), false);
  assert.equal(hasEffectivePermission(effective, 'module.dashboard'), false);
  assert.equal(hasEffectivePermission(effective, 'sensitive.crm.internal_pricing'), false);
});

test('warehouse (Chintia profile) separates BM duty & NDPBM from purchase price and landed cost', async () => {
  const { resolveEffectivePermissions, hasEffectivePermission } = await loadPermissions();
  const effective = resolveEffectivePermissions({
    role: 'warehouse',
    isActive: true,
    legacyModules: [
      { module: 'batches', can_access: true },
      { module: 'purchase-invoices', can_access: true },
      { module: 'tax-compliance', can_access: true },
    ],
    overrides: null,
  });

  // BM Duty & NDPBM allowed
  assert.equal(hasEffectivePermission(effective, 'sensitive.batches.edit_bm_duty'), true);
  assert.equal(hasEffectivePermission(effective, 'sensitive.batches.edit_ndpbm'), true);
  // Purchase price & Landed cost strictly denied
  assert.equal(hasEffectivePermission(effective, 'sensitive.batches.purchase_price'), false);
  assert.equal(hasEffectivePermission(effective, 'sensitive.batches.landed_cost'), false);
  // Finance tab isolation: purchase allowed (draft/operational only), tax & general finance denied
  assert.equal(hasEffectivePermission(effective, 'finance.purchase'), true);
  assert.equal(hasEffectivePermission(effective, 'action.finance.purchase.create'), true);
  assert.equal(hasEffectivePermission(effective, 'action.finance.purchase.edit'), true);
  assert.equal(hasEffectivePermission(effective, 'action.finance.purchase.approve'), false);
  assert.equal(hasEffectivePermission(effective, 'action.finance.purchase.pay'), false);
  assert.equal(hasEffectivePermission(effective, 'action.finance.purchase.delete'), false);
  assert.equal(hasEffectivePermission(effective, 'module.tax-compliance'), false);
  assert.equal(hasEffectivePermission(effective, 'finance.tax'), false);
  assert.equal(hasEffectivePermission(effective, 'finance.expenses'), false);
  assert.equal(hasEffectivePermission(effective, 'finance.payment'), false);
  assert.equal(hasEffectivePermission(effective, 'finance.journal'), false);
});

test('explicit deny overrides inherited allow and explicit allow overrides not_granted', async () => {
  const { resolveEffectivePermissions, hasEffectivePermission } = await loadPermissions();
  const effective = resolveEffectivePermissions({
    role: 'sales',
    isActive: true,
    legacyModules: [{ module: 'crm', can_access: true }],
    overrides: [
      { permission_key: 'action.crm.send_quotation', effect: 'deny' },
      { permission_key: 'sensitive.batches.purchase_price', effect: 'allow' },
    ],
  });

  assert.equal(hasEffectivePermission(effective, 'action.crm.send_quotation'), false);
  assert.equal(effective.get('action.crm.send_quotation')?.source, 'custom_deny');
  assert.equal(hasEffectivePermission(effective, 'sensitive.batches.purchase_price'), true);
  assert.equal(effective.get('sensitive.batches.purchase_price')?.source, 'custom_allow');
});

test('all 6 role templates resolve expected pricing and finance boundaries', async () => {
  const { resolveEffectivePermissions, hasEffectivePermission } = await loadPermissions();

  const manager = resolveEffectivePermissions({ role: 'manager', isActive: true });
  assert.equal(hasEffectivePermission(manager, 'sensitive.crm.internal_pricing'), false);
  assert.equal(hasEffectivePermission(manager, 'sensitive.crm.alternative_sources'), true);
  assert.equal(hasEffectivePermission(manager, 'sensitive.batches.purchase_price'), false);

  const sales = resolveEffectivePermissions({ role: 'sales', isActive: true });
  assert.equal(hasEffectivePermission(sales, 'sensitive.crm.internal_pricing'), false);
  assert.equal(hasEffectivePermission(sales, 'sensitive.crm.final_quote'), true);
  assert.equal(hasEffectivePermission(sales, 'action.crm.send_quotation'), true);
  assert.equal(hasEffectivePermission(sales, 'action.sales_orders.manage'), true);
  assert.equal(hasEffectivePermission(sales, 'action.delivery_challan.manage'), true);
  assert.equal(hasEffectivePermission(sales, 'action.sales.manage'), true);
  assert.equal(hasEffectivePermission(sales, 'module.purchase-orders'), true);
  assert.equal(hasEffectivePermission(sales, 'module.sales-orders'), true);
  assert.equal(hasEffectivePermission(sales, 'module.delivery-challan'), true);
  assert.equal(hasEffectivePermission(sales, 'finance.expenses'), false);

  const accounts = resolveEffectivePermissions({ role: 'accounts', isActive: true });
  assert.equal(hasEffectivePermission(accounts, 'finance.expenses'), true);
  assert.equal(hasEffectivePermission(accounts, 'action.finance.purchase.view'), true);
  assert.equal(hasEffectivePermission(accounts, 'action.finance.purchase.create'), false);
  assert.equal(hasEffectivePermission(accounts, 'action.finance.purchase.edit'), false);
  assert.equal(hasEffectivePermission(accounts, 'action.sales.manage'), false);
  assert.equal(hasEffectivePermission(accounts, 'action.purchase_orders.manage'), true);
  assert.equal(hasEffectivePermission(accounts, 'action.sales_orders.manage'), true);
  assert.equal(hasEffectivePermission(accounts, 'action.delivery_challan.manage'), true);
  assert.equal(hasEffectivePermission(accounts, 'action.products.manage'), true);
  assert.equal(hasEffectivePermission(accounts, 'action.import_containers.manage'), true);
  assert.equal(hasEffectivePermission(accounts, 'action.crm.send_quotation'), true);
  assert.equal(hasEffectivePermission(accounts, 'sensitive.finance.salary_bpjs'), true);
  assert.equal(hasEffectivePermission(accounts, 'sensitive.batches.purchase_price'), false);
  assert.equal(hasEffectivePermission(accounts, 'sensitive.batches.landed_cost'), false);
  assert.equal(hasEffectivePermission(accounts, 'sensitive.crm.internal_pricing'), false);
  assert.equal(hasEffectivePermission(accounts, 'sensitive.crm.margins'), false);

  const auditor = resolveEffectivePermissions({ role: 'auditor_ca', isActive: true });
  assert.equal(hasEffectivePermission(auditor, 'module.purchase-orders'), true);
  assert.equal(hasEffectivePermission(auditor, 'module.sales-orders'), true);
  assert.equal(hasEffectivePermission(auditor, 'module.delivery-challan'), true);
  assert.equal(hasEffectivePermission(auditor, 'action.purchase_orders.manage'), false);
  assert.equal(hasEffectivePermission(auditor, 'action.sales_orders.manage'), false);
  assert.equal(hasEffectivePermission(auditor, 'action.delivery_challan.manage'), false);
  assert.equal(hasEffectivePermission(auditor, 'finance.trial_balance'), true);
  assert.equal(hasEffectivePermission(auditor, 'action.finance.vouchers.create'), false);
  assert.equal(hasEffectivePermission(auditor, 'action.crm.create_inquiry'), false);
});

test('computeEffectiveAccessSummary and previewTemplateDiff reflect effective permissions', async () => {
  const { resolveEffectivePermissions, computeEffectiveAccessSummary, previewTemplateDiff } = await loadPermissions();
  const warehouseEff = resolveEffectivePermissions({ role: 'warehouse', isActive: true });
  const summary = computeEffectiveAccessSummary(warehouseEff);

  const bmPill = summary.find((s) => s.group === 'BM / Duty & NDPBM');
  const pricePill = summary.find((s) => s.group === 'Batch Purchase Price / Landed Cost');
  assert.equal(bmPill?.summary, 'BM Duty + NDPBM');
  assert.equal(pricePill?.summary, 'Restricted');

  const diffToAccounts = previewTemplateDiff(warehouseEff, 'accounts');
  assert.ok(diffToAccounts.some((d) => d.key === 'finance.expenses' && d.from === false && d.to === true));
  assert.ok(diffToAccounts.some((d) => d.key === 'sensitive.finance.salary_bpjs' && d.from === false && d.to === true));
});

test('canAccessAppPage enforces consistent Sidebar, Direct URL, and Sub-page access for all roles', async () => {
  const { resolveEffectivePermissions, canAccessAppPage, FINANCE_TAB_PERMISSION_DEFS } = await loadPermissions();

  const adminEff = resolveEffectivePermissions({ role: 'admin', isActive: true });
  const accountsEff = resolveEffectivePermissions({
    role: 'accounts',
    isActive: true,
    legacyModules: ['batches','crm','customers','dashboard','delivery-challan','finance','import-containers','purchase-orders','sales','sales-orders','settings','stock','tasks'].map(m => ({ module: m, can_access: true })),
  });
  const chintiaEff = resolveEffectivePermissions({
    role: 'warehouse',
    isActive: true,
    legacyModules: ['batches','customers','dashboard','delivery-challan','import-containers','import-requirements','inventory','products','purchase-invoices','purchase-orders','sales','sales-orders','settings','stock','tasks','tax-compliance'].map(m => ({ module: m, can_access: true })),
  });
  const ricardoEff = resolveEffectivePermissions({ role: 'auditor_ca', isActive: true });
  const salesEff = resolveEffectivePermissions({ role: 'sales', isActive: true });
  const inactiveEff = resolveEffectivePermissions({ role: 'admin', isActive: false });

  // All active users can access PO, SO, DC
  for (const eff of [adminEff, accountsEff, chintiaEff, ricardoEff, salesEff]) {
    assert.equal(canAccessAppPage(eff, true, 'purchase-orders'), true);
    assert.equal(canAccessAppPage(eff, true, 'sales-orders'), true);
    assert.equal(canAccessAppPage(eff, true, 'delivery-challan'), true);
  }

  // Inactive user blocked everywhere
  assert.equal(canAccessAppPage(inactiveEff, false, 'dashboard'), false);
  assert.equal(canAccessAppPage(inactiveEff, false, 'purchase-orders'), false);
  assert.equal(canAccessAppPage(inactiveEff, false, 'finance'), false);

  // Chintia: Finance parent Yes (via purchase-invoices), Tax Compliance No, CRM No
  assert.equal(canAccessAppPage(chintiaEff, true, 'finance'), true);
  assert.equal(canAccessAppPage(chintiaEff, true, 'tax-compliance'), false);
  assert.equal(canAccessAppPage(chintiaEff, true, 'crm'), false);

  // Sales: CRM & Pricing Overview Yes; internal pricing pages & Finance No
  assert.equal(canAccessAppPage(salesEff, true, 'crm'), true);
  assert.equal(canAccessAppPage(salesEff, true, 'pricing-dashboard'), true);
  assert.equal(canAccessAppPage(salesEff, true, 'pricing-worksheet'), false);
  assert.equal(canAccessAppPage(salesEff, true, 'sourcing-outbox'), false);
  assert.equal(canAccessAppPage(salesEff, true, 'finance'), false);

  // Accounts: CRM & Finance Yes, internal pricing No
  assert.equal(canAccessAppPage(accountsEff, true, 'crm'), true);
  assert.equal(canAccessAppPage(accountsEff, true, 'finance'), true);
  assert.equal(canAccessAppPage(accountsEff, true, 'pricing-worksheet'), false);
  assert.equal(FINANCE_TAB_PERMISSION_DEFS.length, 34);
});

test('Warehouse user (Chintia) can be granted Tax Compliance (Faktur Pajak) override without general Finance', async () => {
  const { resolveEffectivePermissions, canAccessAppPage } = await loadPermissions();

  // Baseline Warehouse without override: Tax Compliance restricted
  const baseline = resolveEffectivePermissions({
    role: 'warehouse',
    isActive: true,
    legacyModules: [
      { module: 'finance', can_access: false },
      { module: 'tax-compliance', can_access: false },
    ],
    overrides: [],
  });
  assert.equal(baseline.get('module.tax-compliance')?.allowed, false);
  assert.equal(baseline.get('finance.tax')?.allowed, false);
  assert.equal(baseline.get('module.finance')?.allowed, false);
  assert.equal(canAccessAppPage(baseline, true, 'tax-compliance'), false);

  // With per-user override for Tax Compliance only (e.g. Chintia handling Faktur Pajak)
  const withOverride = resolveEffectivePermissions({
    role: 'warehouse',
    isActive: true,
    legacyModules: [
      { module: 'finance', can_access: false },
      { module: 'tax-compliance', can_access: true },
    ],
    overrides: [
      { permission_key: 'module.tax-compliance', effect: 'allow' },
      { permission_key: 'finance.tax', effect: 'allow' },
    ],
  });

  assert.equal(withOverride.get('module.tax-compliance')?.allowed, true);
  assert.equal(withOverride.get('module.tax-compliance')?.source, 'custom_allow');
  assert.equal(withOverride.get('finance.tax')?.allowed, true);
  assert.equal(withOverride.get('finance.tax')?.source, 'custom_allow');
  // General Finance & other Finance tabs remain denied
  assert.equal(withOverride.get('module.finance')?.allowed, false);
  assert.equal(withOverride.get('finance.expenses')?.allowed, false);
  assert.equal(withOverride.get('finance.journal')?.allowed, false);
  assert.equal(withOverride.get('finance.pnl')?.allowed, false);
  assert.equal(withOverride.get('finance.balance_sheet')?.allowed, false);
  assert.equal(canAccessAppPage(withOverride, true, 'finance'), true);
});
