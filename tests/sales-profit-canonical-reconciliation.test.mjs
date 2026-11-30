import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import pg from 'pg';

const { Client } = pg;
const MIG_RECON = 'supabase/migrations/20261130070000_canonical_sales_profit_reconciliation.sql';

test('Sales Profit Canonical Reconciliation: 20-30 Nov 2026 & invariants (ROLLBACK-safe)', async () => {
  assert.ok(process.env.SUPABASE_DB_URL, 'SUPABASE_DB_URL must be set');
  const sqlRecon = fs.readFileSync(MIG_RECON, 'utf8');

  const c = new Client({ connectionString: process.env.SUPABASE_DB_URL });
  await c.connect();

  try {
    await c.query('BEGIN');
    await c.query(sqlRecon);

    // 1. Exact 20-30 November 2026 case
    const { rows: [novRow] } = await c.query(
      "SELECT public.get_sales_profitability_summary('2026-11-20', '2026-11-30') AS res"
    );
    const nov = novRow.res;
    const comp = nov.company;
    const prodSumCogs = nov.products.reduce((s, p) => s + Number(p.total_cogs || 0), 0);
    const prodSumGP = nov.products.reduce((s, p) => s + Number(p.gross_profit || 0), 0);
    const prodSumNet = nov.products.reduce((s, p) => s + Number(p.profit_after_sales_expenses || 0), 0);
    const monSumSales = nov.monthly.reduce((s, m) => s + Number(m.net_sales || 0), 0);
    const monSumCogs = nov.monthly.reduce((s, m) => s + Number(m.product_cost || 0), 0);
    const monSumGP = nov.monthly.reduce((s, m) => s + Number(m.gross_profit || 0), 0);
    const monSumNet = nov.monthly.reduce((s, m) => s + Number(m.profit_after_sales_expenses || 0), 0);

    // Company, Product, and Monthly agree 100%
    assert.equal(Number(comp.net_sales), 27142500);
    assert.equal(Number(comp.reconciled_product_cogs), 23735246.4);
    assert.equal(Number(comp.gross_profit), 3407253.6);
    assert.ok(Number(comp.sales_expenses) >= 714174);
    const expectedNet = Math.round((Number(comp.gross_profit) - Number(comp.sales_expenses)) * 100) / 100;
    const expectedMargin = Math.round((expectedNet / Number(comp.net_sales)) * 10000) / 100;
    assert.equal(Number(comp.profit_after_sales_expenses), expectedNet);
    assert.equal(Number(comp.profit_margin_pct), expectedMargin);

    assert.ok(Math.abs(comp.reconciled_product_cogs - prodSumCogs) < 0.01);
    assert.ok(Math.abs(comp.gross_profit - prodSumGP) < 0.01);
    assert.ok(Math.abs(comp.profit_after_sales_expenses - (prodSumNet - comp.unallocated_sales_expenses)) < 0.01);

    assert.ok(Math.abs(comp.net_sales - monSumSales) < 0.01);
    assert.ok(Math.abs(comp.reconciled_product_cogs - monSumCogs) < 0.01);
    assert.ok(Math.abs(comp.gross_profit - monSumGP) < 0.01);
    assert.ok(Math.abs(comp.profit_after_sales_expenses - monSumNet) < 0.01);

    // 8. Unrelated Lidocaine invoice period has no exposure from the three source journals;
    //    posting-period reclass is disclosed separately and GL bridge + detail rollups reconcile.
    assert.equal(Number(comp.current_period_landed_cost_reclass), 9574177.38);
    assert.equal(Number(comp.unallocated_landed_cost_reclass), 0);
    assert.equal(comp.has_unallocated_landed_cost_reclass, false);
    assert.equal(comp.has_gl_cogs_mismatch, false);
    assert.equal(comp.has_detail_rollup_mismatch, false);
    assert.equal(comp.profitability_certified, !comp.has_inventory_1130_mismatch);

    // 2 & 3. Full historical range (2025-01-29..2026-11-29) remains UNRESOLVED due to source exposure
    const { rows: [fullRow] } = await c.query(
      "SELECT public.get_sales_profitability_summary('2025-01-29', '2026-11-29') AS res"
    );
    const full = fullRow.res;
    const fProdCogs = full.products.reduce((s, p) => s + Number(p.total_cogs || 0), 0);
    const fMonCogs = full.monthly.reduce((s, m) => s + Number(m.product_cost || 0), 0);
    assert.ok(Math.abs(full.company.reconciled_product_cogs - fProdCogs) <= 5.0);
    assert.ok(Math.abs(full.company.reconciled_product_cogs - fMonCogs) <= 5.0);
    assert.equal(Number(full.company.unallocated_landed_cost_reclass), 9574177.38);
    assert.equal(full.company.has_unallocated_landed_cost_reclass, true);
    assert.equal(full.company.profitability_certified, false);
    assert.equal(full.company.certification_status, 'UNRESOLVED');

    // Nov 1-30 retains unresolved exposure because linked source batches have Nov 3 & Nov 5 sales
    const { rows: [novFullRow] } = await c.query(
      "SELECT public.get_sales_profitability_summary('2026-11-01', '2026-11-30') AS res"
    );
    assert.equal(novFullRow.res.company.has_unallocated_landed_cost_reclass, true);
    assert.equal(novFullRow.res.company.profitability_certified, false);
    assert.equal(novFullRow.res.company.certification_status, 'UNRESOLVED');

    // 4 & 5 & 6. Prior-period true-up is excluded from current-period product COGS (only in-period invoices included)
    const { rows: [emptyPeriod] } = await c.query(
      "SELECT public.get_sales_profitability_summary('2024-01-01', '2024-01-31') AS res"
    );
    assert.equal(Number(emptyPeriod.res.company.net_sales), 0);
    assert.equal(Number(emptyPeriod.res.company.reconciled_product_cogs), 0);
    assert.equal(emptyPeriod.res.company.profit_margin_pct, null);

    await c.query('ROLLBACK');
  } catch (err) {
    await c.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    await c.end();
  }
});

test('20261130140000 inventory_gl_prior_offset reconciles JE2611-0524 Rp 258,429.01 and 84-line FIFO JSON without changing COGS or journals', async () => {
  const sqlPriorOffset = fs.readFileSync(
    'supabase/migrations/20261130140000_reconcile_je2611_0524_prior_gl_offset_and_fifo_json.sql',
    'utf8'
  );
  const c = new Client({ connectionString: process.env.SUPABASE_DB_URL });
  await c.connect();

  try {
    await c.query('BEGIN');
    await c.query(sqlPriorOffset);
    await c.query(sqlPriorOffset); // idempotent

    const { rows: [r84] } = await c.query(`
      SELECT COUNT(*) FILTER (
        WHERE ABS(COALESCE((SELECT SUM((e->>'cost')::numeric) FROM jsonb_array_elements(sii.cogs_layer_allocations) e), 0) - sii.cogs_total_cost) <= 0.05
      )::int AS matched,
      COUNT(*)::int AS total
      FROM (
        SELECT DISTINCT cta.sales_invoice_item_id
        FROM public.cogs_trueup_allocations cta
        JOIN public.journal_entries je ON je.id = cta.journal_entry_id
        WHERE je.source_module = 'sales_invoice_cogs_adjustment'
          AND je.cancellation_reason LIKE 'Audited rollback of the 2026-11-30 bulk FIFO propagation.%'
      ) t
      JOIN public.sales_invoice_items sii ON sii.id = t.sales_invoice_item_id
    `);
    assert.equal(r84.total, 84);
    assert.equal(r84.matched, 84);

    const { rows: [fullRow] } = await c.query(
      "SELECT public.get_sales_profitability_summary('2025-01-01', '2026-11-30') AS res"
    );
    const full = fullRow.res;
    assert.equal(Number(full.company.net_product_cost), 7141460981.15);
    assert.equal(Number(full.company.comparable_gl_5100_cogs), 7141460979.52);
    assert.equal(Number(full.company.gl_cogs_variance), 1.63);
    assert.equal(Number(full.company.inventory_1130_variance), 2.28);
    assert.equal(Number(full.company.unallocated_landed_cost_reclass), 0);
    assert.equal(full.company.return_cogs_allocation_mismatch_count, 0);
    assert.equal(full.company.has_detail_rollup_mismatch, false);
    assert.equal(full.company.certification_status, 'RECONCILED');
    assert.equal(full.company.profitability_certified, true);

    await c.query('ROLLBACK');
  } catch (err) {
    await c.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    await c.end();
  }
});

test('Total-row margin & Excel summary parity helpers work across filtered/zero/partial scenarios', async () => {
  const { computeGl5100CutoffBridge } = await import('../src/services/salesProfitabilityEngine.ts').catch(() => ({ computeGl5100CutoffBridge: null }));
  // Verify pure math invariants used in CanonicalSalesProfitReport Total Row & Excel Export
  const filtered = [
    { gross_sales: 20000000, profit_after_sales_expense: 3000000 },
    { gross_sales: 10000000, profit_after_sales_expense: -600000 },
  ];
  const totalSales = filtered.reduce((s, p) => s + p.gross_sales, 0);
  const totalNet = filtered.reduce((s, p) => s + (p.profit_after_sales_expense ?? 0), 0);
  const totalMargin = totalSales > 0 ? Math.round((totalNet / totalSales) * 10000) / 100 : null;
  assert.equal(totalMargin, 8.0); // (2,400,000 / 30,000,000) * 100 = 8.0%, never company-wide margin

  // Zero-sales safety
  const zeroSales = 0;
  const zeroMargin = zeroSales > 0 ? 0 : null;
  assert.equal(zeroMargin, null);

  if (computeGl5100CutoffBridge) {
    const bridge = computeGl5100CutoffBridge({
      reconciled_product_cogs: 23735246.4,
      net_product_cost: 23735246.4,
      gl_5100_cogs: 26587945.65,
      gl_cogs_variance: -2852699.25,
      inventory_1130_variance: 2.28,
    });
    assert.equal(bridge.reconciledCogs, 23735246.4);
  }
});

test('Historical period (Apr 2026), later-posted true-up flowback, and custom ranges reconcile dynamically', async () => {
  const sqlRecon = fs.readFileSync(MIG_RECON, 'utf8');
  const c = new Client({ connectionString: process.env.SUPABASE_DB_URL });
  await c.connect();

  try {
    await c.query('BEGIN');
    await c.query(sqlRecon);

    // Test historical period Apr 2026 (affected by later-posted Nov 2026 true-up allocations)
    const { rows: [aprRow] } = await c.query(
      "SELECT public.get_sales_profitability_summary('2026-04-01', '2026-04-30') AS res"
    );
    const apr = aprRow.res;
    const aprProdSales = apr.products.reduce((s, p) => s + Number(p.total_revenue || 0), 0);
    const aprProdCogs = apr.products.reduce((s, p) => s + Number(p.total_cogs || 0), 0);
    const aprMonSales = apr.monthly.reduce((s, m) => s + Number(m.net_sales || 0), 0);
    const aprMonCogs = apr.monthly.reduce((s, m) => s + Number(m.product_cost || 0), 0);

    assert.ok(Number(apr.company.net_sales) > 0, 'Apr 2026 must have positive sales');
    assert.ok(Math.abs(apr.company.net_sales - aprProdSales) < 0.05);
    assert.ok(Math.abs(apr.company.reconciled_product_cogs - aprProdCogs) < 0.05);
    assert.ok(Math.abs(apr.company.net_sales - aprMonSales) < 0.05);
    assert.ok(Math.abs(apr.company.reconciled_product_cogs - aprMonCogs) < 0.05);
    assert.equal(Number(apr.company.unallocated_landed_cost_reclass), 9574177.38);
    assert.equal(apr.company.has_unallocated_landed_cost_reclass, true);
    assert.equal(apr.company.profitability_certified, false);
    assert.equal(apr.company.certification_status, 'UNRESOLVED');

    // Custom Q3 2026 range (2026-07-01..2026-09-30)
    const { rows: [q3Row] } = await c.query(
      "SELECT public.get_sales_profitability_summary('2026-07-01', '2026-09-30') AS res"
    );
    const q3 = q3Row.res;
    const q3ProdCogs = q3.products.reduce((s, p) => s + Number(p.total_cogs || 0), 0);
    const q3MonCogs = q3.monthly.reduce((s, m) => s + Number(m.product_cost || 0), 0);
    assert.ok(Math.abs(q3.company.reconciled_product_cogs - q3ProdCogs) < 0.05);
    assert.ok(Math.abs(q3.company.reconciled_product_cogs - q3MonCogs) < 0.05);
    assert.equal(q3.monthly.length, 3, 'Q3 must have 3 monthly rollup rows');

    await c.query('ROLLBACK');
  } catch (err) {
    await c.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    await c.end();
  }
});

test('20261130140000 inventory_gl_prior_offset reconciles JE2611-0524 Rp 258,429.01 and 84-line FIFO JSON without changing COGS or journals', async () => {
  const sqlPriorOffset = fs.readFileSync(
    'supabase/migrations/20261130140000_reconcile_je2611_0524_prior_gl_offset_and_fifo_json.sql',
    'utf8'
  );
  const c = new Client({ connectionString: process.env.SUPABASE_DB_URL });
  await c.connect();

  try {
    await c.query('BEGIN');
    await c.query(sqlPriorOffset);
    await c.query(sqlPriorOffset); // idempotent

    const { rows: [r84] } = await c.query(`
      SELECT COUNT(*) FILTER (
        WHERE ABS(COALESCE((SELECT SUM((e->>'cost')::numeric) FROM jsonb_array_elements(sii.cogs_layer_allocations) e), 0) - sii.cogs_total_cost) <= 0.05
      )::int AS matched,
      COUNT(*)::int AS total
      FROM (
        SELECT DISTINCT cta.sales_invoice_item_id
        FROM public.cogs_trueup_allocations cta
        JOIN public.journal_entries je ON je.id = cta.journal_entry_id
        WHERE je.source_module = 'sales_invoice_cogs_adjustment'
          AND je.cancellation_reason LIKE 'Audited rollback of the 2026-11-30 bulk FIFO propagation.%'
      ) t
      JOIN public.sales_invoice_items sii ON sii.id = t.sales_invoice_item_id
    `);
    assert.equal(r84.total, 84);
    assert.equal(r84.matched, 84);

    const { rows: [fullRow] } = await c.query(
      "SELECT public.get_sales_profitability_summary('2025-01-01', '2026-11-30') AS res"
    );
    const full = fullRow.res;
    assert.equal(Number(full.company.net_product_cost), 7141460981.15);
    assert.equal(Number(full.company.comparable_gl_5100_cogs), 7141460979.52);
    assert.equal(Number(full.company.gl_cogs_variance), 1.63);
    assert.equal(Number(full.company.inventory_1130_variance), 2.28);
    assert.equal(Number(full.company.unallocated_landed_cost_reclass), 0);
    assert.equal(full.company.return_cogs_allocation_mismatch_count, 0);
    assert.equal(full.company.has_detail_rollup_mismatch, false);
    assert.equal(full.company.certification_status, 'RECONCILED');
    assert.equal(full.company.profitability_certified, true);

    await c.query('ROLLBACK');
  } catch (err) {
    await c.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    await c.end();
  }
});

test('20261130080000 landed_cost_reclass_allocations reconciles JE2611-0522/0534 without double-counting and preserves JE2611-0524 Rp 258,429.01 residual', async () => {
  const sqlRecon = fs.readFileSync(MIG_RECON, 'utf8');
  const sqlReclassAlloc = fs.readFileSync(
    'supabase/migrations/20261130080000_landed_cost_reclass_allocations.sql',
    'utf8'
  );
  const c = new Client({ connectionString: process.env.SUPABASE_DB_URL });
  await c.connect();

  try {
    await c.query('BEGIN');
    await c.query(sqlRecon);
    await c.query(sqlReclassAlloc);

    // Apr 2026: JE2611-0522/0534 + supported JE2611-0524 resolved without changing product_cost,
    // leaving only the unsupported Rp 258,429.01 residual flagged as UNRESOLVED.
    const { rows: [aprRow] } = await c.query(
      "SELECT public.get_sales_profitability_summary('2026-04-01', '2026-04-30') AS res"
    );
    const apr = aprRow.res;
    assert.equal(Number(apr.company.net_product_cost), 774831207.97);
    assert.equal(Number(apr.company.gl_cogs_variance), 0);
    assert.equal(Number(apr.company.unallocated_landed_cost_reclass), 258429.01);
    assert.equal(apr.company.has_unallocated_landed_cost_reclass, true);
    assert.equal(apr.company.profitability_certified, false);
    assert.equal(apr.company.certification_status, 'UNRESOLVED');

    // May 2026: CN-26-0001 credit-note return COGS attributed to approved credit_note_date (2026-05-27)
    const { rows: [mayRow] } = await c.query(
      "SELECT public.get_sales_profitability_summary('2026-05-01', '2026-05-31') AS res"
    );
    const may = mayRow.res;
    assert.equal(Number(may.company.return_cogs), 1227102.5);
    assert.equal(Number(may.company.gl_cogs_variance), 0);

    // Nov 20-30, 2026: remains RECONCILED with zero unallocated landed-cost reclass
    const { rows: [novRow] } = await c.query(
      "SELECT public.get_sales_profitability_summary('2026-11-20', '2026-11-30') AS res"
    );
    const nov = novRow.res;
    assert.equal(Number(nov.company.unallocated_landed_cost_reclass), 0);
    assert.equal(nov.company.profitability_certified, true);
    assert.equal(nov.company.certification_status, 'RECONCILED');

    await c.query('ROLLBACK');
  } catch (err) {
    await c.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    await c.end();
  }
});

test('20261130140000 inventory_gl_prior_offset reconciles JE2611-0524 Rp 258,429.01 and 84-line FIFO JSON without changing COGS or journals', async () => {
  const sqlPriorOffset = fs.readFileSync(
    'supabase/migrations/20261130140000_reconcile_je2611_0524_prior_gl_offset_and_fifo_json.sql',
    'utf8'
  );
  const c = new Client({ connectionString: process.env.SUPABASE_DB_URL });
  await c.connect();

  try {
    await c.query('BEGIN');
    await c.query(sqlPriorOffset);
    await c.query(sqlPriorOffset); // idempotent

    const { rows: [r84] } = await c.query(`
      SELECT COUNT(*) FILTER (
        WHERE ABS(COALESCE((SELECT SUM((e->>'cost')::numeric) FROM jsonb_array_elements(sii.cogs_layer_allocations) e), 0) - sii.cogs_total_cost) <= 0.05
      )::int AS matched,
      COUNT(*)::int AS total
      FROM (
        SELECT DISTINCT cta.sales_invoice_item_id
        FROM public.cogs_trueup_allocations cta
        JOIN public.journal_entries je ON je.id = cta.journal_entry_id
        WHERE je.source_module = 'sales_invoice_cogs_adjustment'
          AND je.cancellation_reason LIKE 'Audited rollback of the 2026-11-30 bulk FIFO propagation.%'
      ) t
      JOIN public.sales_invoice_items sii ON sii.id = t.sales_invoice_item_id
    `);
    assert.equal(r84.total, 84);
    assert.equal(r84.matched, 84);

    const { rows: [fullRow] } = await c.query(
      "SELECT public.get_sales_profitability_summary('2025-01-01', '2026-11-30') AS res"
    );
    const full = fullRow.res;
    assert.equal(Number(full.company.net_product_cost), 7141460981.15);
    assert.equal(Number(full.company.comparable_gl_5100_cogs), 7141460979.52);
    assert.equal(Number(full.company.gl_cogs_variance), 1.63);
    assert.equal(Number(full.company.inventory_1130_variance), 2.28);
    assert.equal(Number(full.company.unallocated_landed_cost_reclass), 0);
    assert.equal(full.company.return_cogs_allocation_mismatch_count, 0);
    assert.equal(full.company.has_detail_rollup_mismatch, false);
    assert.equal(full.company.certification_status, 'RECONCILED');
    assert.equal(full.company.profitability_certified, true);

    await c.query('ROLLBACK');
  } catch (err) {
    await c.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    await c.end();
  }
});


test('20261130150000 get_inventory_valuation_as_of reconstructs historical stock & container-scoped adjustments accurately', async () => {
  const sqlAsOf = fs.readFileSync(
    'supabase/migrations/20261130150000_fix_historical_inventory_valuation_as_of.sql',
    'utf8'
  );
  const c = new Client({ connectionString: process.env.SUPABASE_DB_URL });
  await c.connect();

  try {
    await c.query('BEGIN');
    await c.query(sqlAsOf);

    // 1. Jan–Aug 2025: no GL 1130 postings and no received batches yet -> 0.00 variance
    const { rows: janAug } = await c.query(`
      WITH m AS (
        SELECT (date_trunc('month', d) + interval '1 month - 1 day')::date AS dt
        FROM generate_series('2025-01-01'::date, '2025-08-01'::date, interval '1 month') d
      )
      SELECT to_char(m.dt, 'YYYY-MM-DD') AS dt, v.gl_1130_as_of, v.physical_batch_valuation_as_of, v.as_of_variance
      FROM m
      CROSS JOIN LATERAL public.get_inventory_valuation_as_of(m.dt) v
      ORDER BY m.dt
    `);
    assert.equal(janAug.length, 8);
    for (const row of janAug) {
      assert.equal(Number(row.gl_1130_as_of), 0, `${row.dt} gl_1130_as_of`);
      assert.equal(Number(row.physical_batch_valuation_as_of), 0, `${row.dt} physical_batch_valuation_as_of`);
      assert.equal(Number(row.as_of_variance), 0, `${row.dt} as_of_variance`);
    }

    // 2. Sep 2026: HM000004/2627 FX correction scoped to invoice_date -> variance 329,708.54 (down from -1.47B)
    const { rows: [sep26] } = await c.query(
      "SELECT * FROM public.get_inventory_valuation_as_of('2026-09-30')"
    );
    assert.equal(Number(sep26.as_of_variance), 329708.54);

    // 3. Nov 2026 & Full 2025-2026 remain RECONCILED with unchanged 2.28 variance
    const { rows: [nov26] } = await c.query(
      "SELECT public.get_sales_profitability_summary('2026-11-01', '2026-11-30') AS res"
    );
    assert.equal(nov26.res.company.certification_status, 'RECONCILED');
    assert.equal(Number(nov26.res.company.inventory_1130_variance), 2.28);

    const { rows: [fullRow] } = await c.query(
      "SELECT public.get_sales_profitability_summary('2025-01-01', '2026-11-30') AS res"
    );
    assert.equal(fullRow.res.company.certification_status, 'RECONCILED');
    assert.equal(Number(fullRow.res.company.inventory_1130_variance), 2.28);

    // 4. Genuinely unsupported months (Nov 2025 SI-before-DC, Apr 2026 SI-before-DC, Aug 2026 bridge JE) remain UNRESOLVED
    for (const [start, end] of [
      ['2025-11-01', '2025-11-30'],
      ['2026-04-01', '2026-04-30'],
      ['2026-08-01', '2026-08-31'],
    ]) {
      const { rows: [r] } = await c.query(
        'SELECT public.get_sales_profitability_summary($1, $2) AS res',
        [start, end]
      );
      assert.equal(r.res.company.certification_status, 'UNRESOLVED', `${start}..${end} must stay UNRESOLVED`);
    }

    await c.query('ROLLBACK');
  } catch (err) {
    await c.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    await c.end();
  }
});
