import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { build } from 'esbuild';

const KUNAL_OWNER_ID = '1075a773-bb55-4296-bc71-af2eab9a0780';

let permsPromise;
async function loadPermissions() {
  if (!permsPromise) {
    permsPromise = (async () => {
      const result = await build({
        entryPoints: ['src/utils/permissions.ts'],
        bundle: true,
        write: false,
        format: 'esm',
        platform: 'node',
      });
      return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`);
    })();
  }
  return permsPromise;
}

function hasPerm(effective, key) {
  return effective.get(key)?.allowed === true;
}

function hasCrmAccess(effective) {
  return hasPerm(effective, 'module.crm') || hasPerm(effective, 'action.crm.view');
}

test('O.Price is visible to all roles with CRM access and never gated behind price_ready or canSeeFinalQuote', async () => {
  const { resolveEffectivePermissions } = await loadPermissions();

  // 1. Sales with CRM access -> sees O.Price
  const salesPerms = resolveEffectivePermissions({ role: 'sales', userId: 'sales-1', isActive: true });
  assert.equal(hasCrmAccess(salesPerms), true);

  // 2. Warehouse with explicit CRM access -> sees O.Price
  const warehouseWithCrm = resolveEffectivePermissions({
    role: 'warehouse',
    userId: 'wh-1',
    isActive: true,
    overrides: [{ permission_key: 'module.crm', effect: 'allow' }],
  });
  assert.equal(hasCrmAccess(warehouseWithCrm), true);

  // 3. Accounts with CRM access -> sees O.Price
  const accountsPerms = resolveEffectivePermissions({ role: 'accounts', userId: 'acc-1', isActive: true });
  assert.equal(hasCrmAccess(accountsPerms), true);

  // 4. Auditor with CRM access -> sees O.Price
  const auditorPerms = resolveEffectivePermissions({ role: 'auditor_ca', userId: 'aud-1', isActive: true });
  assert.equal(hasCrmAccess(auditorPerms), true);

  // Verify InquiryTableExcel & ArchiveView no longer gate O.Price behind canSeeFinalQuote or price_ready
  const tableSrc = readFileSync(new URL('../src/components/crm/InquiryTableExcel.tsx', import.meta.url), 'utf8');
  assert.equal(tableSrc.includes('canSeeFinalQuote('), false);
  assert.ok(tableSrc.includes("const canSeeQuoteColumn = hasPermission('module.crm') || hasPermission('action.crm.view');"));
  const archiveSrc = readFileSync(new URL('../src/components/crm/ArchiveView.tsx', import.meta.url), 'utf8');
  assert.equal(archiveSrc.includes("profile?.role === 'admin' && selectedInquiry.offered_price"), false);
});

test('P.Price (sensitive.crm.internal_pricing) is Kunal-only by default, grantable via Permission Toolbox, and immediately revocable', async () => {
  const { resolveEffectivePermissions } = await loadPermissions();

  // 1. Only Kunal sees P.Price by default
  const kunalPerms = resolveEffectivePermissions({
    role: 'admin',
    userId: KUNAL_OWNER_ID,
    email: 'kunal@avira.co.id',
    isActive: true,
  });
  assert.equal(hasPerm(kunalPerms, 'sensitive.crm.internal_pricing'), true);

  for (const [role, userId] of [
    ['admin', 'other-admin-1'],
    ['manager', 'mgr-1'],
    ['sales', 'sales-1'],
    ['accounts', 'acc-1'],
    ['warehouse', 'wh-1'],
    ['auditor_ca', 'aud-1'],
  ]) {
    const perms = resolveEffectivePermissions({ role, userId, isActive: true });
    assert.equal(
      hasPerm(perms, 'sensitive.crm.internal_pricing'),
      false,
      `${role} must NOT see P.Price by default`
    );
  }

  // 2. Admin and Manager see P.Price ONLY after explicit Permission Toolbox allow
  const grantedAdmin = resolveEffectivePermissions({
    role: 'admin',
    userId: 'other-admin-1',
    isActive: true,
    overrides: [{ permission_key: 'sensitive.crm.internal_pricing', effect: 'allow' }],
  });
  assert.equal(hasPerm(grantedAdmin, 'sensitive.crm.internal_pricing'), true);

  const grantedManager = resolveEffectivePermissions({
    role: 'manager',
    userId: 'mgr-1',
    isActive: true,
    overrides: [{ permission_key: 'sensitive.crm.internal_pricing', effect: 'allow' }],
  });
  assert.equal(hasPerm(grantedManager, 'sensitive.crm.internal_pricing'), true);

  // 3. Revoking override immediately removes P.Price visibility
  const revokedAdmin = resolveEffectivePermissions({
    role: 'admin',
    userId: 'other-admin-1',
    isActive: true,
    overrides: [],
  });
  assert.equal(hasPerm(revokedAdmin, 'sensitive.crm.internal_pricing'), false);

  const deniedManager = resolveEffectivePermissions({
    role: 'manager',
    userId: 'mgr-1',
    isActive: true,
    overrides: [{ permission_key: 'sensitive.crm.internal_pricing', effect: 'deny' }],
  });
  assert.equal(hasPerm(deniedManager, 'sensitive.crm.internal_pricing'), false);
});
