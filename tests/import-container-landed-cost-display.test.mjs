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
