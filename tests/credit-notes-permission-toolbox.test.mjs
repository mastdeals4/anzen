import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

function dbQuery(sql) {
  const stdout = execFileSync('supabase', ['db', 'query', '--linked', '--output-format', 'json', sql], {
    cwd: process.cwd(),
    encoding: 'utf8',
    maxBuffer: 100 * 1024 * 1024,
  });
  const parsed = JSON.parse(stdout.slice(stdout.indexOf('{')));
  if (parsed.error) throw new Error(parsed.error.message || JSON.stringify(parsed.error));
  return parsed.rows || [];
}

test('Live DB: warehouse role honours Permission Toolbox grant & deny for Credit Notes (rolled back)', () => {
  const rows = dbQuery(`
    DO $$
    DECLARE
      v_wh_id uuid;
      v_admin_id uuid;
      v_inv record;
      v_item record;
      v_granted_res jsonb;
      v_denied_msg text := '';
      v_admin_res jsonb;
    BEGIN
      SELECT id INTO v_wh_id FROM public.user_profiles WHERE role = 'warehouse' AND is_active = true LIMIT 1;
      SELECT id INTO v_admin_id FROM public.user_profiles WHERE role = 'admin' AND is_active = true LIMIT 1;
      SELECT id, customer_id, invoice_number INTO v_inv
        FROM public.sales_invoices
       WHERE COALESCE(is_draft, false) = false
       ORDER BY created_at DESC LIMIT 1;
      SELECT id, product_id, batch_id, unit_price INTO v_item
        FROM public.sales_invoice_items
       WHERE invoice_id = v_inv.id LIMIT 1;

      -- Ensure clean subtransaction rollback for test isolation
      -- 1) Granted (warehouse user has module = 'credit-notes', can_access = true)
      IF NOT public.user_has_permission('module.credit-notes', v_wh_id) THEN
        RAISE EXCEPTION 'Expected warehouse user to have module.credit-notes granted';
      END IF;

      PERFORM set_config('request.jwt.claim.sub', v_wh_id::text, true);
      PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
      SET LOCAL ROLE authenticated;

      SELECT public.create_credit_note_atomic(
        jsonb_build_object(
          'credit_note_date', CURRENT_DATE,
          'customer_id', v_inv.customer_id,
          'original_invoice_id', v_inv.id,
          'original_invoice_number', v_inv.invoice_number,
          'reason', 'test-rollback-granted',
          'currency', 'IDR',
          'credit_note_type', 'commercial_credit',
          'business_case', 'price_adjustment',
          'stock_disposition', 'saleable',
          'godown', 'Main Warehouse',
          'subtotal', 1000,
          'tax_amount', 110,
          'total_amount', 1110
        ),
        jsonb_build_array(
          jsonb_build_object(
            'sales_invoice_item_id', v_item.id,
            'product_id', v_item.product_id,
            'batch_id', v_item.batch_id,
            'quantity', 0.001,
            'unit_price', COALESCE(v_item.unit_price, 1000)
          )
        ),
        v_wh_id
      ) INTO v_granted_res;

      IF (v_granted_res->>'credit_note_id') IS NULL THEN
        RAISE EXCEPTION 'Expected credit_note_id from create_credit_note_atomic';
      END IF;

      RESET ROLE;

      -- 2) Revoked (explicit deny override) -> must be denied
      INSERT INTO public.user_permission_overrides(user_id, permission_key, effect)
      VALUES (v_wh_id, 'module.credit-notes', 'deny')
      ON CONFLICT (user_id, permission_key) DO UPDATE SET effect = 'deny';

      IF public.user_has_permission('module.credit-notes', v_wh_id) THEN
        RAISE EXCEPTION 'Expected denied override to revoke module.credit-notes';
      END IF;

      PERFORM set_config('request.jwt.claim.sub', v_wh_id::text, true);
      PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
      SET LOCAL ROLE authenticated;

      BEGIN
        PERFORM public.create_credit_note_atomic(
          jsonb_build_object(
            'credit_note_date', CURRENT_DATE,
            'customer_id', v_inv.customer_id,
            'original_invoice_id', v_inv.id,
            'reason', 'test-rollback-denied',
            'currency', 'IDR',
            'credit_note_type', 'commercial_credit',
            'subtotal', 1000,
            'tax_amount', 110,
            'total_amount', 1110
          ),
          jsonb_build_array(
            jsonb_build_object(
              'sales_invoice_item_id', v_item.id,
              'product_id', v_item.product_id,
              'batch_id', v_item.batch_id,
              'quantity', 0.001,
              'unit_price', COALESCE(v_item.unit_price, 1000)
            )
          ),
          v_wh_id
        );
        RAISE EXCEPTION 'UNEXPECTED_ALLOW_WHEN_REVOKED';
      EXCEPTION WHEN OTHERS THEN
        v_denied_msg := SQLERRM;
      END;

      RESET ROLE;

      IF v_denied_msg NOT LIKE '%Permission denied%' THEN
        RAISE EXCEPTION 'Expected Permission denied when revoked, got: %', v_denied_msg;
      END IF;

      -- 3) Admin remains unaffected
      PERFORM set_config('request.jwt.claim.sub', v_admin_id::text, true);
      PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
      SET LOCAL ROLE authenticated;

      SELECT public.create_credit_note_atomic(
        jsonb_build_object(
          'credit_note_date', CURRENT_DATE,
          'customer_id', v_inv.customer_id,
          'original_invoice_id', v_inv.id,
          'reason', 'test-rollback-admin',
          'currency', 'IDR',
          'credit_note_type', 'commercial_credit',
          'subtotal', 1000,
          'tax_amount', 110,
          'total_amount', 1110
        ),
        jsonb_build_array(
          jsonb_build_object(
            'sales_invoice_item_id', v_item.id,
            'product_id', v_item.product_id,
            'batch_id', v_item.batch_id,
            'quantity', 0.001,
            'unit_price', COALESCE(v_item.unit_price, 1000)
          )
        ),
        v_admin_id
      ) INTO v_admin_res;

      RESET ROLE;

      -- Always roll back all test inserts/overrides
      RAISE EXCEPTION 'ROLLBACK_TEST_OK';
    EXCEPTION WHEN OTHERS THEN
      IF SQLERRM <> 'ROLLBACK_TEST_OK' THEN
        RAISE;
      END IF;
    END $$;
    SELECT 'OK' AS status;
  `);

  assert.equal(rows[0]?.status, 'OK');
});

test('CreditNotes.tsx uses module.credit-notes for manage actions and preserves admin/manager approval', () => {
  const src = readFileSync(new URL('../src/pages/CreditNotes.tsx', import.meta.url), 'utf8');
  assert.match(src, /const canManage = hasPermission\('module\.credit-notes'\);/);
  assert.match(src, /const isManager = profile\?\.role === 'admin' \|\| profile\?\.role === 'manager';/);
});
