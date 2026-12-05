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

test('canSeeFinalQuote enforces Kunal owner, Sales, Warehouse, and Auditor rules', async () => {
  const { canSeeFinalQuote } = await loadPermissions();

  // Kunal owner: full O.Price visibility regardless of role or price_ready
  assert.equal(canSeeFinalQuote('admin', false, KUNAL_OWNER_ID), true);
  assert.equal(canSeeFinalQuote('admin', true, KUNAL_OWNER_ID), true);
  assert.equal(canSeeFinalQuote('sales', false, KUNAL_OWNER_ID), true);

  // Without Kunal owner userId, non-owner admin is NOT granted owner override
  assert.equal(canSeeFinalQuote('admin', false, 'other-user-id'), false);
  assert.equal(canSeeFinalQuote('admin', false, undefined), false);

  // Sales: read-only O.Price only when price_ready is true
  assert.equal(canSeeFinalQuote('sales', false, 'sales-user-id'), false);
  assert.equal(canSeeFinalQuote('sales', null, 'sales-user-id'), false);
  assert.equal(canSeeFinalQuote('sales', true, 'sales-user-id'), true);

  // Warehouse and Auditor: always restricted
  assert.equal(canSeeFinalQuote('warehouse', false, 'wh-user-id'), false);
  assert.equal(canSeeFinalQuote('warehouse', true, 'wh-user-id'), false);
  assert.equal(canSeeFinalQuote('auditor_ca', false, 'auditor-user-id'), false);
  assert.equal(canSeeFinalQuote('auditor_ca', true, 'auditor-user-id'), false);
});

test('InquiryTableExcel shows O.Price to all CRM users without canSeeFinalQuote restriction', () => {
  const src = readFileSync(new URL('../src/components/crm/InquiryTableExcel.tsx', import.meta.url), 'utf8');
  assert.equal(src.includes('canSeeFinalQuote('), false);
  assert.ok(src.includes("const canSeeQuoteColumn = hasPermission('module.crm') || hasPermission('action.crm.view');"));
});
