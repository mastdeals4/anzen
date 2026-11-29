import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import pg from 'pg';

fs.mkdirSync('node_modules/.cache', { recursive: true });
execFileSync('npx', [
  'esbuild',
  'src/utils/fxReportCalculations.ts',
  '--bundle',
  '--platform=node',
  '--format=esm',
  '--outfile=node_modules/.cache/fx_calc_test.mjs',
]);

const { summarizePostedGlFx, computeSupplierSettlementBridge } = await import(
  '../node_modules/.cache/fx_calc_test.mjs'
);

test('1. FXReport.tsx structural guards: no hardcoded 17800, rate metadata, stale exposure disclosure, net reval breakdown', () => {
  const src = fs.readFileSync('src/components/finance/FXReport.tsx', 'utf8');
  assert.doesNotMatch(src, /(useState\(|[|]{2}|[?:=])\s*17800/);
  assert.match(src, /latestPostedRevalMeta/);
  assert.match(src, /Stale \/ Uncertified Valuation Relative to/);
  assert.match(src, /Indicative Unrealized Delta \(Uncertified\)/);
  assert.match(src, /Payable Loss \(GL 7300\)/);
  assert.match(src, /USD Bank-Asset Gain \(GL 4930\)/);
  assert.match(src, /Net Revaluation Impact/);
  assert.match(src, /fetchAllPages/);
});

test('2. Live read-only FX closure audit: GL 7300/4930, REV-2610-0001, rate completeness, and late October PIs', async (t) => {
  const dbUrl = process.env.SUPABASE_DB_URL;
  if (!dbUrl) {
    t.skip('SUPABASE_DB_URL not set');
    return;
  }

  const client = new pg.Client({ connectionString: dbUrl });
  await client.connect();
  try {
    // A. Posted GL 7300 & 4930 in 2025-01-29..2026-11-29
    const { rows: revalRows } = await client.query(`
      SELECT id, revaluation_number, revaluation_date, closing_rate, rate_source, status, journal_entry_id
      FROM public.fx_revaluations
      WHERE status = 'posted'
    `);
    const revalJeSet = new Set(revalRows.map((r) => r.journal_entry_id).filter(Boolean));

    const { rows: glRows } = await client.query(`
      SELECT jel.id, jel.journal_entry_id, je.entry_number, je.entry_date::text AS entry_date,
             je.reference_number, coa.code AS account_code, coa.name AS account_name,
             jel.debit, jel.credit, jel.description
      FROM public.journal_entry_lines jel
      JOIN public.journal_entries je ON je.id = jel.journal_entry_id
      JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
      WHERE coa.code IN ('7300', '4930')
        AND je.is_posted = true
        AND COALESCE(je.is_reversed, false) = false
        AND COALESCE(je.is_cancelled, false) = false
        AND je.entry_date BETWEEN '2025-01-29' AND '2026-11-29'
    `);

    const glSummary = summarizePostedGlFx(glRows, revalJeSet);
    const total7300 = Number((glSummary.realizedLoss + glSummary.unrealizedLoss).toFixed(2));
    const total4930 = Number((glSummary.realizedGain + glSummary.unrealizedGain).toFixed(2));

    assert.equal(total7300, 266131622.2);
    assert.equal(total4930, 21993637.2);
    assert.equal(glSummary.totalNetAccountingFx, -244137985.0);
    assert.equal(glSummary.unrealizedLoss, 128398420.2);
    assert.equal(glSummary.unrealizedGain, 21601932.0);
    assert.equal(glSummary.netUnrealized, -106796488.2);
    assert.equal(glSummary.realizedLoss, 137733202.0);
    assert.equal(glSummary.realizedGain, 391705.2);
    assert.equal(glSummary.netRealized, -137341496.8);

    // B. REV-2610-0001 lines reconcile separately (never sum unsigned fx_difference)
    const { rows: revLineRows } = await client.query(`
      SELECT line_type, gain_loss_type, fx_difference
      FROM public.fx_revaluation_lines
      WHERE revaluation_id = $1
    `, [revalRows[0].id]);

    const revPayableLoss = revLineRows
      .filter((r) => r.gain_loss_type !== 'unrealized_gain')
      .reduce((s, r) => s + Number(r.fx_difference), 0);
    const revBankGain = revLineRows
      .filter((r) => r.gain_loss_type === 'unrealized_gain')
      .reduce((s, r) => s + Number(r.fx_difference), 0);
    assert.equal(Number(revPayableLoss.toFixed(2)), 128398420.2);
    assert.equal(Number(revBankGain.toFixed(2)), 21601932.0);
    assert.equal(Number((revBankGain - revPayableLoss).toFixed(2)), -106796488.2);

    // C. Supplier allocations & settlement bridge
    const { rows: allocRows } = await client.query(`
      SELECT va.id, va.allocated_amount, pv.voucher_number, pv.voucher_date::text AS voucher_date,
             pv.exchange_rate AS pv_rate, pv.amount AS pv_amount, pv.journal_entry_id AS pv_je_id,
             ba.currency AS bank_ccy, pi.id AS pi_id, pi.invoice_number, pi.exchange_rate AS pi_rate
      FROM public.voucher_allocations va
      JOIN public.payment_vouchers pv ON pv.id = va.payment_voucher_id
      JOIN public.purchase_invoices pi ON pi.id = va.purchase_invoice_id
      LEFT JOIN public.bank_accounts ba ON ba.id = pv.bank_account_id
      WHERE pv.is_posted = true AND pi.currency = 'USD'
        AND pv.voucher_date BETWEEN '2025-01-29' AND '2026-11-29'
    `);
    assert.equal(allocRows.length, 13);

    const { rows: piRevLines } = await client.query(`
      SELECT r.revaluation_date::text AS revaluation_date, r.status, rl.purchase_invoice_id,
             rl.line_type, rl.foreign_amount, rl.carrying_rate, rl.revalued_rate, rl.fx_difference, rl.gain_loss_type
      FROM public.fx_revaluation_lines rl
      JOIN public.fx_revaluations r ON r.id = rl.revaluation_id
      WHERE rl.purchase_invoice_id IS NOT NULL
    `);

    let totalRealizedSupplierFx = 0;
    for (const a of allocRows) {
      const isUsdBank = (a.bank_ccy || '').toUpperCase() === 'USD';
      let actualFunctionalIdr = null;
      if (isUsdBank && Number(a.pv_rate) <= 1) {
        // Derived from posted JE2611-0313 (realized FX gain 280,000 on AP carrying 669,720,000)
        actualFunctionalIdr = 669720000 - 280000;
      }
      const bridge = computeSupplierSettlementBridge({
        usdSettled: Number(a.allocated_amount),
        originalPiRate: Number(a.pi_rate),
        settlementRate: Number(a.pv_rate),
        settlementDate: a.voucher_date,
        isUsdBankSettlement: isUsdBank,
        priorRevalLines: piRevLines.filter((rl) => rl.purchase_invoice_id === a.pi_id),
        actualFunctionalSettlementIdr: actualFunctionalIdr,
      });
      assert.equal(bridge.evidence_status, 'resolved', `${a.voucher_number} / ${a.invoice_number} must be resolved`);
      totalRealizedSupplierFx += bridge.realized_fx_on_settlement ?? 0;
    }
    // Bridge sum is loss (+) 137,341,496.40 vs GL net realized loss 137,341,496.80 (Rp 0.40 rounding on PV/26-26/034)
    assert.ok(Math.abs(totalRealizedSupplierFx - Math.abs(glSummary.netRealized)) <= 1.0);

    // D. FX rate registry completeness audit (Requirement E)
    const { rows: rateRows } = await client.query(`
      SELECT effective_date::text AS effective_date, rate_type, rate_source, rate, approval_status
      FROM public.fx_exchange_rates
      ORDER BY effective_date, rate_type
    `);
    assert.equal(rateRows.length, 14);
    assert.equal(rateRows.filter((r) => r.rate_type === 'PI_HISTORICAL').length, 14);
    assert.equal(rateRows.filter((r) => r.rate_type === 'BCA_SELL' && r.approval_status === 'approved').length, 0);
    assert.equal(rateRows.filter((r) => r.rate_type === 'BCA_BUY' && r.approval_status === 'approved').length, 0);

    // E. Late-entered October USD purchase invoices (Requirement F)
    const { rows: lateRows } = await client.query(`
      SELECT id, invoice_number, invoice_date::text AS invoice_date, created_at::text AS created_at,
             total_amount, exchange_rate
      FROM public.purchase_invoices
      WHERE invoice_number IN ('E0000243/2627', 'E0000244/2627')
      ORDER BY invoice_number
    `);
    assert.equal(lateRows.length, 2);
    const lateUsdTotal = lateRows.reduce((s, r) => s + Number(r.total_amount), 0);
    assert.equal(Number(lateUsdTotal.toFixed(2)), 102729.13);

    const lateInRev = await client.query(
      `SELECT COUNT(*)::int AS cnt FROM public.fx_revaluation_lines WHERE purchase_invoice_id = ANY($1::uuid[])`,
      [lateRows.map((r) => r.id)]
    );
    assert.equal(lateInRev.rows[0].cnt, 0);

    const indicativeAdj = lateRows.reduce(
      (s, r) => s + Number(r.total_amount) * (18138 - Number(r.exchange_rate)),
      0
    );
    assert.equal(Number(indicativeAdj.toFixed(2)), 3390061.29);

    // F. Dynamic FX GL date filtering across 1-20 Nov, Full Nov, and 1 Jan-20 Nov
    for (const [s, e, exp7300, exp4930] of [
      ['2026-11-01', '2026-11-20', 0, 111705.2],
      ['2026-11-01', '2026-11-30', 0, 111705.2],
      ['2026-01-01', '2026-11-20', 266131622.2, 21993637.2],
    ]) {
      const { rows: fxRange } = await client.query(`
        SELECT jel.id, jel.journal_entry_id, je.entry_number, je.entry_date::text AS entry_date,
               je.reference_number, coa.code AS account_code, coa.name AS account_name,
               jel.debit, jel.credit, jel.description
        FROM public.journal_entry_lines jel
        JOIN public.journal_entries je ON je.id = jel.journal_entry_id
        JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
        WHERE coa.code IN ('7300', '4930')
          AND je.is_posted = true
          AND COALESCE(je.is_reversed, false) = false
          AND COALESCE(je.is_cancelled, false) = false
          AND je.entry_date BETWEEN $1::date AND $2::date
      `, [s, e]);
      const sumRange = summarizePostedGlFx(fxRange, revalJeSet);
      assert.equal(Number((sumRange.realizedLoss + sumRange.unrealizedLoss).toFixed(2)), exp7300, `${s}..${e} 7300`);
      assert.equal(Number((sumRange.realizedGain + sumRange.unrealizedGain).toFixed(2)), exp4930, `${s}..${e} 4930`);
    }
  } finally {
    await client.end();
  }
});
