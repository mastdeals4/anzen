import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { build } from 'esbuild';

let helperPromise;
async function loadHelper() {
  if (!helperPromise) {
    helperPromise = (async () => {
      const result = await build({
        entryPoints: ['src/utils/purchasePriceIndicator.ts'],
        bundle: true,
        write: false,
        format: 'esm',
        platform: 'node',
      });
      return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`);
    })();
  }
  return helperPromise;
}

test('P indicator lifecycle (A-G): purchase price received vs pending', async () => {
  const { isPurchasePriceReceived } = await loadHelper();

  // A. No supplier price received -> P RED (false)
  assert.equal(
    isPurchasePriceReceived(
      { id: 'inq-a', purchase_price: null, accepted_pricing_option_id: null },
      []
    ),
    false
  );
  assert.equal(
    isPurchasePriceReceived(
      { id: 'inq-a-zero', purchase_price: 0 },
      [{ id: 'opt-0', inquiry_id: 'inq-a-zero', source_price: 0, landed_cost_usd: 0, is_selected: true }]
    ),
    false
  );
  assert.equal(
    isPurchasePriceReceived(
      { id: 'inq-a-neg', purchase_price: -5 },
      [{ id: 'opt-neg', inquiry_id: 'inq-a-neg', source_price: -10, landed_cost_usd: null, is_selected: true }]
    ),
    false
  );

  // B. Supplier price received and saved (INQ-26-0148 live DB shape: quote_status=not_sent, price_sent_at=null) -> P GREEN (true)
  assert.equal(
    isPurchasePriceReceived(
      {
        id: '02d8fd29-9625-417a-a33d-3face03f2d2f',
        purchase_price: 5.73,
        accepted_pricing_option_id: null,
      },
      [
        {
          id: '4472b658-efc7-4ed9-b67f-224e0fbf14a8',
          inquiry_id: '02d8fd29-9625-417a-a33d-3face03f2d2f',
          source_price: 485,
          landed_cost_usd: 5.73,
          is_selected: true,
          is_accepted: false,
        },
      ]
    ),
    true
  );

  // B2. Selected pricing option saved with valid source_price even if inquiry.purchase_price is not yet populated -> P GREEN (true)
  assert.equal(
    isPurchasePriceReceived(
      { id: 'inq-b2', purchase_price: null, accepted_pricing_option_id: null },
      [{ id: 'opt-b2', inquiry_id: 'inq-b2', source_price: 600, landed_cost_usd: null, is_selected: true }]
    ),
    true
  );

  // C. Before Kunal applies AI-extracted supplier price (is_selected=false, is_accepted=false, purchase_price=null) -> P RED (false)
  assert.equal(
    isPurchasePriceReceived(
      { id: 'inq-c', purchase_price: null, accepted_pricing_option_id: null },
      [{ id: 'opt-ai', inquiry_id: 'inq-c', source_price: 600, landed_cost_usd: 7.05, is_selected: false, is_accepted: false }]
    ),
    false
  );

  // C2. Kunal applies AI-extracted supplier price (purchase_price saved & option selected) -> P GREEN (true)
  assert.equal(
    isPurchasePriceReceived(
      { id: 'inq-c', purchase_price: 7.05, accepted_pricing_option_id: 'opt-ai' },
      [{ id: 'opt-ai', inquiry_id: 'inq-c', source_price: 600, landed_cost_usd: 7.05, is_selected: true, is_accepted: false }]
    ),
    true
  );

  // D. Customer quotation sent after supplier price received -> P remains GREEN (true)
  assert.equal(
    isPurchasePriceReceived(
      { id: 'inq-d', purchase_price: 5.73, accepted_pricing_option_id: 'opt-d' },
      [{ id: 'opt-d', inquiry_id: 'inq-d', source_price: 485, landed_cost_usd: 5.73, is_selected: true, is_accepted: true }]
    ),
    true
  );

  // E. O.Price entered without P.Price -> P remains RED (false)
  assert.equal(
    isPurchasePriceReceived(
      {
        id: 'inq-e',
        purchase_price: null,
        offered_price: 6.14,
        price_ready: true,
        kunal_price_status: 'entered',
        accepted_pricing_option_id: null,
      },
      [{ id: 'opt-e', inquiry_id: 'inq-e', source_price: null, landed_cost_usd: null, selling_price: 6.14, is_selected: true }]
    ),
    false
  );

  // F. Another supplier's unrelated price option (different inquiry_id or unselected) must not turn P GREEN
  assert.equal(
    isPurchasePriceReceived(
      { id: 'inq-f', purchase_price: null, accepted_pricing_option_id: null },
      [
        { id: 'opt-other-inq', inquiry_id: 'inq-other', source_price: 500, landed_cost_usd: 6.0, is_selected: true },
        { id: 'opt-unselected', inquiry_id: 'inq-f', source_price: 500, landed_cost_usd: 6.0, is_selected: false, is_accepted: false },
      ]
    ),
    false
  );

  // G. Canonical inquiry relationship: duplicate inquiry inherits selected option on canonical inquiry -> P GREEN
  assert.equal(
    isPurchasePriceReceived(
      { id: 'inq-dup', canonical_inquiry_id: 'inq-canon', purchase_price: null },
      [{ id: 'opt-canon', inquiry_id: 'inq-canon', source_price: 900, landed_cost_usd: 10.5, is_selected: true }]
    ),
    true
  );
});

test('OurSideChips and InquiryTableExcel wire P indicator to purchase price without altering C/S/A/O', () => {
  const chipsSrc = readFileSync(new URL('../src/components/crm/OurSideChips.tsx', import.meta.url), 'utf8');
  const tableSrc = readFileSync(new URL('../src/components/crm/InquiryTableExcel.tsx', import.meta.url), 'utf8');

  assert.match(chipsSrc, /isPurchasePriceReceived\(inquiry,\s*pricingOptions\)/);
  assert.match(chipsSrc, /const isDone = req\.type === 'price' \? purchasePriceReceived : Boolean\(req\.sent\);/);
  // C/S/A/O still use their respective *_sent_at fields
  assert.match(chipsSrc, /type: 'coa'[\s\S]*sent: inquiry\.coa_sent_at/);
  assert.match(chipsSrc, /type: 'sample'[\s\S]*sent: inquiry\.sample_sent_at/);
  assert.match(chipsSrc, /type: 'agency_letter'[\s\S]*sent: inquiry\.agency_letter_sent_at/);
  assert.match(chipsSrc, /type: 'others'[\s\S]*sent: inquiry\.others_sent_at/);

  // InquiryTableExcel selects source_price, landed_cost_usd, is_accepted and passes pricingOptions to OurSideChips
  assert.match(tableSrc, /source_price,\s*landed_cost_usd,\s*is_accepted/);
  assert.match(tableSrc, /pricingOptions=\{getInquiryPricingOptions\(inquiry\)\}/);
  // Child rows pass item.purchase_price
  assert.match(tableSrc, /purchase_price:\s*item\.purchase_price\s*\?\?\s*null/);
});
