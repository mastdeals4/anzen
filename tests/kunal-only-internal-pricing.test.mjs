import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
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

test('Strict Kunal-Only Internal Pricing Access Across Roles & Routes', async (t) => {
  const {
    OWNER_USER_ID,
    KUNAL_EMAIL,
    canSeeInternalPricing,
    canSeeFinalQuote,
    canAccessAppPage,
    resolveEffectivePermissions,
  } = await loadPermissions();

  await t.test('1. Kunal (kunal@avira.co.id) has full internal pricing & Pricing Worksheet access', () => {
    assert.equal(canSeeInternalPricing('admin', OWNER_USER_ID, KUNAL_EMAIL), true);

    const effective = resolveEffectivePermissions({
      role: 'admin',
      userId: OWNER_USER_ID,
      email: KUNAL_EMAIL,
      isActive: true,
    });
    assert.equal(effective.get('sensitive.crm.internal_pricing')?.allowed, true);
    assert.equal(effective.get('module.pricing-worksheet')?.allowed, true);
    assert.equal(canAccessAppPage(effective, true, 'pricing-worksheet'), true);
    assert.equal(canAccessAppPage(effective, true, 'crm'), true);
  });

  await t.test('2. Another Admin (aanvi@anzen.co.in) has NO internal pricing or Pricing Worksheet access', () => {
    const otherAdminId = 'fff972ac-a5f3-42e6-beb8-61e185273b22';
    const otherAdminEmail = 'aanvi@anzen.co.in';

    assert.equal(canSeeInternalPricing('admin', otherAdminId, otherAdminEmail), false);

    const effective = resolveEffectivePermissions({
      role: 'admin',
      userId: otherAdminId,
      email: otherAdminEmail,
      isActive: true,
    });
    assert.equal(effective.get('sensitive.crm.internal_pricing')?.allowed, false);
    assert.equal(effective.get('module.pricing-worksheet')?.allowed, false);
    assert.equal(canAccessAppPage(effective, true, 'pricing-worksheet'), false);
    assert.equal(canAccessAppPage(effective, true, 'sourcing-outbox'), false);
    assert.equal(canAccessAppPage(effective, true, 'crm'), true);
    assert.equal(canAccessAppPage(effective, true, 'customers'), true);
  });

  await t.test('3. Sales user has normal CRM + approved selling price only, NO internal pricing', () => {
    const salesId = 'a82db049-ed45-4861-a115-a20155129f3a';
    const salesEmail = 'sales@avira.co.id';

    assert.equal(canSeeInternalPricing('sales', salesId, salesEmail), false);
    assert.equal(canSeeFinalQuote('sales', true, salesId), true);
    assert.equal(canSeeFinalQuote('sales', false, salesId), false);

    const effective = resolveEffectivePermissions({
      role: 'sales',
      userId: salesId,
      email: salesEmail,
      isActive: true,
      overrides: [{ permission_key: 'sensitive.crm.internal_pricing', effect: 'allow' }],
    });
    assert.equal(effective.get('sensitive.crm.internal_pricing')?.allowed, false);
    assert.equal(canAccessAppPage(effective, true, 'pricing-worksheet'), false);
    assert.equal(canAccessAppPage(effective, true, 'crm'), true);
  });

  await t.test('4. Accounts user has normal CRM access, NO internal pricing or Pricing Worksheet', () => {
    const accountsId = '20f63eb2-75f9-4ccd-949b-7d3b60823921';
    const accountsEmail = 'sapj.indonesia@gmail.com';

    assert.equal(canSeeInternalPricing('accounts', accountsId, accountsEmail), false);

    const effective = resolveEffectivePermissions({
      role: 'accounts',
      userId: accountsId,
      email: accountsEmail,
      isActive: true,
    });
    assert.equal(effective.get('sensitive.crm.internal_pricing')?.allowed, false);
    assert.equal(canAccessAppPage(effective, true, 'pricing-worksheet'), false);
    assert.equal(canAccessAppPage(effective, true, 'crm'), true);
  });

  await t.test('5. Header shortcut removed from CrmInquiryDrawer, PricingWorksheet & Edge Function enforce Kunal-only', () => {
    const drawerSrc = readFileSync(
      new URL('../src/components/crm/inquiries/CrmInquiryDrawer.tsx', import.meta.url),
      'utf8'
    );
    assert.ok(!drawerSrc.includes('<span>Open Pricing</span>'), 'Header Open Pricing shortcut must be removed');
    assert.ok(drawerSrc.includes('canAccessInternalPricing'), 'Sourcing & Pricing section remains gated');

    const wsSrc = readFileSync(
      new URL('../src/pages/PricingWorksheet.tsx', import.meta.url),
      'utf8'
    );
    assert.ok(wsSrc.includes('isKunalAuthorized'), 'PricingWorksheet must enforce Kunal-only guard');

    const agentSrc = readFileSync(
      new URL('../supabase/functions/sapj-gmail-agent/index.ts', import.meta.url),
      'utf8'
    );
    assert.ok(!agentSrc.includes('role === "admin" || isOwner'), 'sapj-gmail-agent must not authorize non-Kunal admins');
  });
});
