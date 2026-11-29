import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  calculateContainerLandedCostPool,
  isCapitalizableLandedCostCategory,
} from '../src/utils/landedCost.ts';

const importContainersSource = fs.readFileSync('src/pages/ImportContainers.tsx', 'utf8');

test('ImportContainers.tsx passes containerDate and date-aware fields in both list and edit modal', () => {
  assert.match(importContainersSource, /containerDate:\s*container\.import_date/);
  assert.match(importContainersSource, /containerDate:\s*formData\.import_date/);
  assert.match(importContainersSource, /\[linkedExpenses,\s*linkedPettyCash,\s*inclusionMap,\s*formData\.other_import_costs,\s*formData\.import_date\]/);
  assert.match(importContainersSource, /expense_date,\s*approval_status/);
  assert.match(importContainersSource, /transaction_date,\s*created_at,\s*approval_status,\s*finance_expense_id/);
  assert.match(importContainersSource, /isCapitalizableLandedCostCategory\(e\.expense_category,\s*e\.expense_date\)/);
  assert.match(importContainersSource, /isCapitalizableLandedCostCategory\(pc\.expense_category \|\| pc\.transaction_type,\s*pc\.transaction_date\)/);
});

test('2nd Air Shipment landed-cost pool includes pre-cutover Other Import Costs and clickable BPOM/SKI fees', () => {
  assert.equal(isCapitalizableLandedCostCategory('bpom_ski_fees', '2026-01-02'), true);
  assert.equal(isCapitalizableLandedCostCategory('bpom_ski_fees', '2026-02-02'), true);

  const linkedExpenses = [
    {
      id: 'exp-broker',
      expense_category: 'import_broker',
      amount: 5210637,
      expense_date: '2026-02-20',
      approval_status: 'approved',
      include_in_landed_cost: true,
    },
    {
      id: 'exp-bpom-1',
      expense_category: 'bpom_ski_fees',
      amount: 50000,
      expense_date: '2026-01-02',
      approval_status: 'approved',
      include_in_landed_cost: true,
    },
    {
      id: 'exp-bpom-2',
      expense_category: 'bpom_ski_fees',
      amount: 50000,
      expense_date: '2026-02-02',
      approval_status: 'approved',
      include_in_landed_cost: true,
    },
    {
      id: 'exp-pib',
      expense_category: 'pib_import',
      amount: 76141281,
      pib_bm_amount: 0,
      expense_date: '2026-01-14',
      approval_status: 'approved',
      include_in_landed_cost: false,
    },
  ];

  // List caller (containerDate: container.import_date, no inclusionMap override)
  const listBreakdown = calculateContainerLandedCostPool({
    linkedExpenses,
    linkedPettyCash: [],
    otherImportCosts: 9609600,
    containerDate: '2026-02-11',
  });

  // Edit modal caller (containerDate: formData.import_date, with inclusionMap)
  const modalBreakdown = calculateContainerLandedCostPool({
    linkedExpenses,
    linkedPettyCash: [],
    inclusionMap: {
      'exp-broker': true,
      'exp-bpom-1': true,
      'exp-bpom-2': true,
      'exp-pib': false,
    },
    otherImportCosts: 9609600,
    containerDate: '2026-02-11',
  });

  assert.equal(listBreakdown.otherImportCosts, 9609600);
  assert.equal(listBreakdown.selectedLandedLinkedTotal, 5310637);
  assert.equal(listBreakdown.excludedOperationalExpensesTotal, 0);
  assert.equal(listBreakdown.pibDutyTotal, 0);
  assert.equal(listBreakdown.containerLandedCostPool, 14920237);

  assert.deepEqual(modalBreakdown, listBreakdown);

  // Post-cutover container must NOT capitalize legacy otherImportCosts
  const postCutoverBreakdown = calculateContainerLandedCostPool({
    linkedExpenses,
    linkedPettyCash: [],
    otherImportCosts: 9609600,
    containerDate: '2026-11-28',
  });
  assert.equal(postCutoverBreakdown.otherImportCosts, 0);
  assert.equal(postCutoverBreakdown.containerLandedCostPool, 5310637);
});

test('HM000004/2627 excludes PIB (NULL/TRUE/FALSE) from pool while keeping PIB breakdown and including BPOM/SKI = Rp1,250,000', async () => {
  const baseExpenses = [
    {
      id: 'exp-394',
      expense_category: 'loading_import',
      amount: 1000000,
      expense_date: '2026-11-25',
      approval_status: 'approved',
      include_in_landed_cost: true,
    },
    {
      id: 'exp-341',
      expense_category: 'bpom_ski_fees',
      amount: 50000,
      expense_date: '2026-10-22',
      approval_status: 'approved',
      include_in_landed_cost: true,
    },
  ];
  const linkedPettyCash = [
    {
      id: 'pc-076',
      transaction_type: 'expense',
      expense_category: 'loading_import',
      amount: 200000,
      transaction_date: '2026-11-25',
      approval_status: 'approved',
      include_in_landed_cost: true,
    },
    {
      id: 'pc-074',
      transaction_type: 'expense',
      expense_category: 'staff_welfare',
      amount: 17000,
      transaction_date: '2026-11-25',
      approval_status: 'approved',
      include_in_landed_cost: null,
    },
  ];

  for (const pibFlag of [null, true, false]) {
    const linkedExpenses = [
      ...baseExpenses,
      {
        id: 'exp-392',
        expense_category: 'pib_import',
        amount: 266313541,
        pib_bm_amount: 69443000,
        pib_ppn_amount: 160413041,
        pib_pph_amount: 36457500,
        expense_date: '2026-11-23',
        approval_status: 'approved',
        include_in_landed_cost: pibFlag,
      },
    ];

    const listRes = calculateContainerLandedCostPool({
      linkedExpenses,
      linkedPettyCash,
      otherImportCosts: 0,
      containerDate: '2026-11-02',
    });

    const modalRes = calculateContainerLandedCostPool({
      linkedExpenses,
      linkedPettyCash,
      inclusionMap: {
        'exp-394': true,
        'exp-341': true,
        'pc-076': true,
        'pc-074': false,
        'exp-392': Boolean(pibFlag),
      },
      otherImportCosts: 0,
      containerDate: '2026-11-02',
    });

    assert.equal(listRes.containerLandedCostPool, 1250000);
    assert.equal(modalRes.containerLandedCostPool, 1250000);
    assert.equal(listRes.pibDutyTotal, 69443000);
    assert.equal(listRes.pibPpnTotal, 160413041);
    assert.equal(listRes.pibPphTotal, 36457500);
    assert.equal(listRes.pibPaymentTotal, 266313541);
    assert.deepEqual(modalRes, listRes);
  }

  if (process.env.SUPABASE_DB_URL) {
    const { default: pg } = await import('pg');
    const c = new pg.Client({ connectionString: process.env.SUPABASE_DB_URL });
    await c.connect();
    try {
      const { rows } = await c.query(
        `SELECT public.calculate_container_landed_cost_pool('672bfb26-b64e-4ee0-a5b6-a2cee71659b2') AS pg_pool`
      );
      assert.equal(Number(rows[0].pg_pool), 1250000);
    } finally {
      await c.end();
    }
  }
});
