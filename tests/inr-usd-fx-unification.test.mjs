import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { build } from 'esbuild';

let pricingServicePromise;
async function loadPricingService() {
  if (!pricingServicePromise) {
    pricingServicePromise = (async () => {
      const result = await build({
        entryPoints: ['src/services/pricingService.ts'],
        bundle: true,
        write: false,
        format: 'esm',
        platform: 'node',
      });
      return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`);
    })();
  }
  return pricingServicePromise;
}

test('INR 3,400/kg FCL calculation and shared FX resolution match between Price Calculator and Kunal Pricing (Scenarios A-I)', async () => {
  const {
    DEFAULT_CONFIG,
    calculateFCL,
    clearLiveInrCache,
    getEffectiveINRRate,
    loadPricingConfig,
    refreshLiveINRRateForConfig,
    resolveEffectiveInrConfig,
  } = await loadPricingService();

  clearLiveInrCache();

  // Simulate live Supabase pricing_settings row with stale Sept 17 cached rate (96.021592 - 1.5 = 94.521592)
  const staleDbConfig = {
    general: {
      fx_mode: 'auto',
      manual_fx_rate: 0,
      fx_buffer_percent: 0,
      inr_usd_mode: 'auto',
      inr_usd_manual_rate: 0,
      inr_usd_buffer: 1.5,
      inr_usd_cached_rate: 96.021592,
      inr_usd_cached_at: Date.parse('2026-09-17T15:02:05.289Z'),
    },
    fcl: {
      '20ft': { clearance: 1100, capacity: { mixed: 12000 } },
      '40ft': { clearance: 1500, capacity: { mixed: 24000 } },
    },
  };

  const mockSupabase = {
    from: () => ({
      select: () => ({
        maybeSingle: async () => ({ data: { id: 'cfg-1', config: staleDbConfig } }),
      }),
    }),
  };

  const LIVE_SPOT_RATE = 93.155299; // 93.155299 - 1.5 = 91.655299
  let fetchCount = 0;
  const mockFetchLive = async () => {
    fetchCount += 1;
    return LIVE_SPOT_RATE;
  };

  // B & I. Both Price Calculator and Kunal Pricing load through the same authoritative loader
  const calcConfig = await loadPricingConfig(mockSupabase, { fetchLiveRate: mockFetchLive });
  const worksheetConfig = await loadPricingConfig(mockSupabase, { fetchLiveRate: mockFetchLive });

  assert.equal(fetchCount, 1, 'Shared live INR cache prevents divergent/duplicate fetches within TTL');
  const calcRate = getEffectiveINRRate(calcConfig);
  const worksheetRate = getEffectiveINRRate(worksheetConfig);

  assert.ok(Math.abs(calcRate - 91.655299) < 1e-6);
  assert.equal(worksheetRate, calcRate, 'Kunal Pricing effective INR rate must match Price Calculator');

  // A, C, D, E. Identical FCL inputs for INR 3,400/kg produce identical purchase USD/kg, landed cost, and quote
  const fclInput = {
    purchase_currency: 'INR',
    purchase_price: 0,
    inr_price: 3400,
    india_margin_percent: 4,
    indonesia_margin_percent: 4,
    freight_type: 'usd_per_kg',
    freight_value: 0.08,
    insurance_percent: 0.1,
    duty_percent: 4,
    container_type: '20ft',
    packing_type: 'mixed',
    selling_quantity: 12000,
  };

  const calcResult = calculateFCL(fclInput, calcConfig, 16000);
  const worksheetResult = calculateFCL(fclInput, worksheetConfig, 16000);

  assert.equal(Math.round(calcResult.purchase_price_usd * 10000) / 10000, 37.0955);
  assert.equal(worksheetResult.purchase_price_usd, calcResult.purchase_price_usd);
  assert.equal(Math.round(calcResult.landed_cost_per_kg_usd * 100) / 100, 40.34);
  assert.equal(worksheetResult.landed_cost_per_kg_usd, calcResult.landed_cost_per_kg_usd);
  assert.equal(Math.round(calcResult.final_price_per_kg_usd * 100) / 100, 41.95);
  assert.equal(worksheetResult.final_price_per_kg_usd, calcResult.final_price_per_kg_usd);

  // F. Refreshing the effective rate updates both screens consistently
  const refreshedConfig = await refreshLiveINRRateForConfig(calcConfig, async () => 94.0);
  const reloadedWorksheetConfig = await loadPricingConfig(mockSupabase);
  assert.equal(getEffectiveINRRate(refreshedConfig), 92.5);
  assert.equal(getEffectiveINRRate(reloadedWorksheetConfig), 92.5);

  // G. Manual override behaves consistently in both screens without auto overwrite
  const manualConfig = JSON.parse(JSON.stringify(DEFAULT_CONFIG));
  manualConfig.general.inr_usd_mode = 'manual';
  manualConfig.general.inr_usd_manual_rate = 92.25;
  const resolvedManual = await resolveEffectiveInrConfig(manualConfig, {
    forceRefresh: true,
    fetchLiveRate: async () => 99.0,
  });
  assert.equal(getEffectiveINRRate(resolvedManual), 92.25);

  // H. Historical approved/sent quote safeguard: PricingWorksheet preserves quotePriceOverride & never auto-overwrites
  const worksheetSrc = readFileSync(new URL('../src/pages/PricingWorksheet.tsx', import.meta.url), 'utf8');
  assert.match(worksheetSrc, /CRITICAL:\s*Preserve difference between Suggested Quote \(recommendation\) and Actual Quoted Price \(approved quote\)/);
  assert.match(worksheetSrc, /const finalQuote = \(overrides\?\.quotePriceOverride !== undefined/);
});

test('PriceCalculator, PublicCalculator, and PricingWorksheet all use shared pricingService loader', () => {
  const priceCalcSrc = readFileSync(new URL('../src/pages/PriceCalculator.tsx', import.meta.url), 'utf8');
  const publicCalcSrc = readFileSync(new URL('../src/pages/PublicCalculator.tsx', import.meta.url), 'utf8');
  const worksheetSrc = readFileSync(new URL('../src/pages/PricingWorksheet.tsx', import.meta.url), 'utf8');

  assert.match(priceCalcSrc, /loadPricingConfigWithId\(supabase\)/);
  assert.match(priceCalcSrc, /refreshLiveINRRateForConfig\(config\)/);
  assert.doesNotMatch(priceCalcSrc, /const staleMs = 4 \* 60 \* 60 \* 1000/);

  assert.match(publicCalcSrc, /loadPricingConfig\(supabase\)/);
  assert.doesNotMatch(publicCalcSrc, /const staleMs = 4 \* 60 \* 60 \* 1000/);

  assert.match(worksheetSrc, /loadPricingConfig\(supabase\)/);
  assert.match(worksheetSrc, /calculateCanonicalFCLFromSource/);
  assert.match(worksheetSrc, /CANONICAL_FCL_DEFAULTS/);
});

test('Price Calculator and Kunal Pricing return identical Purchase USD/kg, Landed cost/kg, and Suggested quote/kg for identical inputs', async () => {
  const svc = await loadPricingService();
  const cfg = JSON.parse(JSON.stringify(svc.DEFAULT_CONFIG));
  cfg.fcl['20ft'].clearance = 1100;
  cfg.general.inr_usd_mode = 'auto';
  cfg.general.inr_usd_cached_rate = 93.155299;
  cfg.general.inr_usd_buffer = 1.5;
  cfg.general.inr_usd_cached_at = Date.now();

  // 1. Price Calculator path (Insurance OFF = 0%)
  const priceCalcRes = svc.calculateFCL(
    {
      purchase_currency: 'INR',
      purchase_price: 0,
      inr_price: 3400,
      india_margin_percent: 4.0,
      indonesia_margin_percent: 4.0,
      freight_type: 'usd_per_kg',
      freight_value: 0.08,
      insurance_percent: 0,
      duty_percent: 4.0,
      container_type: '20ft',
      packing_type: 'mixed',
      selling_quantity: 12000,
    },
    cfg,
    16000
  );

  // 2. Kunal Pricing path using shared calculateCanonicalFCLFromSource & CANONICAL_FCL_DEFAULTS
  const kunalPricingRes = svc.calculateCanonicalFCLFromSource(3400, 'INR', cfg, {
    effectiveInrRate: svc.getEffectiveINRRate(cfg),
    clearanceUsd: 1100,
    sellingQuantityKg: 12000,
  });

  assert.equal(svc.CANONICAL_FCL_DEFAULTS.insurance_percent, 0);
  assert.equal(Number(priceCalcRes.purchase_price_usd.toFixed(4)), 37.0955);
  assert.equal(Number(kunalPricingRes.purchase_price_usd.toFixed(4)), 37.0955);

  assert.equal(
    Math.round(priceCalcRes.landed_cost_per_kg_usd * 100) / 100,
    40.30
  );
  assert.equal(
    Math.round(kunalPricingRes.landed_cost_per_kg_usd * 100) / 100,
    40.30
  );

  assert.equal(
    Math.round(priceCalcRes.final_price_per_kg_usd * 100) / 100,
    41.91
  );
  assert.equal(
    Math.round(kunalPricingRes.final_price_per_kg_usd * 100) / 100,
    41.91
  );

  // 3. When 0.1% insurance is explicitly enabled on BOTH, both return 40.34 / 41.95
  const priceCalcWithIns = svc.calculateFCL(
    {
      purchase_currency: 'INR',
      purchase_price: 0,
      inr_price: 3400,
      india_margin_percent: 4.0,
      indonesia_margin_percent: 4.0,
      freight_type: 'usd_per_kg',
      freight_value: 0.08,
      insurance_percent: 0.1,
      duty_percent: 4.0,
      container_type: '20ft',
      packing_type: 'mixed',
      selling_quantity: 12000,
    },
    cfg,
    16000
  );
  const kunalPricingWithIns = svc.calculateCanonicalFCLFromSource(3400, 'INR', cfg, {
    effectiveInrRate: svc.getEffectiveINRRate(cfg),
    clearanceUsd: 1100,
    insurancePct: 0.1,
    sellingQuantityKg: 12000,
  });

  assert.equal(Math.round(priceCalcWithIns.landed_cost_per_kg_usd * 100) / 100, 40.34);
  assert.equal(Math.round(kunalPricingWithIns.landed_cost_per_kg_usd * 100) / 100, 40.34);
  assert.equal(Math.round(priceCalcWithIns.final_price_per_kg_usd * 100) / 100, 41.95);
  assert.equal(Math.round(kunalPricingWithIns.final_price_per_kg_usd * 100) / 100, 41.95);
});

test('getInrRateMetadata flags stale_cache when cache is expired and live fetch fails, and respects manual mode', async () => {
  const svc = await loadPricingService();
  svc.clearLiveInrCache();

  const expiredConfig = JSON.parse(JSON.stringify(svc.DEFAULT_CONFIG));
  expiredConfig.general.inr_usd_mode = 'auto';
  expiredConfig.general.inr_usd_cached_rate = 96.021592;
  expiredConfig.general.inr_usd_buffer = 1.5;
  expiredConfig.general.inr_usd_cached_at = 1789657015359;

  // Failed live-rate fetch -> does NOT overwrite with 84, flags isStale=true & source='stale_cache'
  const failedResolved = await svc.resolveEffectiveInrConfig(expiredConfig, {
    now: Date.now(),
    fetchLiveRate: async () => {
      throw new Error('Network unreachable');
    },
  });
  const staleMeta = svc.getInrRateMetadata(failedResolved);
  assert.equal(staleMeta.isStale, true);
  assert.equal(staleMeta.source, 'stale_cache');
  assert.equal(staleMeta.effectiveRate, 94.521592);

  // Successful live-rate fetch -> source='live', isStale=false, effectiveRate=91.655299
  const liveResolved = await svc.resolveEffectiveInrConfig(expiredConfig, {
    now: Date.now(),
    fetchLiveRate: async () => 93.155299,
  });
  const liveMeta = svc.getInrRateMetadata(liveResolved);
  assert.equal(liveMeta.isStale, false);
  assert.equal(liveMeta.source, 'live');
  assert.equal(Number(liveMeta.effectiveRate.toFixed(6)), 91.655299);

  // Manual override -> source='manual', isStale=false
  const manualConfig = JSON.parse(JSON.stringify(expiredConfig));
  manualConfig.general.inr_usd_mode = 'manual';
  manualConfig.general.inr_usd_manual_rate = 92.5;
  const manualMeta = svc.getInrRateMetadata(manualConfig);
  assert.equal(manualMeta.isStale, false);
  assert.equal(manualMeta.source, 'manual');
  assert.equal(manualMeta.effectiveRate, 92.5);
});
