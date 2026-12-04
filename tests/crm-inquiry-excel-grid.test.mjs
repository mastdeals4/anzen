import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  INQUIRY_EDITABLE_COLUMNS,
  getNextCellCoord,
  parseClipboardGrid,
  buildPasteUpdates,
  groupInquiriesByCustomer,
  groupInquiriesByParentEmail,
  extractParentInquiryNumber,
  REQUIRE_ACE_ERP_FOR_SOURCING_EMAIL,
  getMissingAceErpInquiries,
  toggleGroupExpansionInSet,
  getGroupSelectionSummary,
  toggleGroupSelectionInSet,
} from '../src/components/crm/inquiries/inquiryGridUtils.ts';

test('CRM Inquiry Excel Grid — Navigation, Paste, Grouping & Autosave Architecture', async (t) => {
  const rowIds = Array.from({ length: 25 }, (_, i) => `inq-${i + 1}`);
  const editableFields = INQUIRY_EDITABLE_COLUMNS.map((c) => c.field);

  await t.test('1. Tab / Shift+Tab navigates 20+ consecutive cells across rows cleanly', () => {
    let coord = { rowId: rowIds[0], field: editableFields[0] };
    const visited = [coord];
    for (let i = 0; i < 20; i++) {
      const next = getNextCellCoord(rowIds, editableFields, coord, 'next');
      assert.ok(next, `Expected next cell at step ${i}`);
      coord = next;
      visited.push(coord);
    }
    assert.equal(visited.length, 21);
    assert.equal(visited[14].rowId, rowIds[1], '15th cell wraps to second row');
    assert.equal(visited[14].field, editableFields[0]);

    const prev = getNextCellCoord(rowIds, editableFields, visited[14], 'prev');
    assert.deepEqual(prev, visited[13], 'Shift+Tab wraps back to previous row last column');
  });

  await t.test('2. ArrowUp / ArrowDown / ArrowLeft / ArrowRight navigate 20+ rows cleanly', () => {
    let coord = { rowId: rowIds[0], field: 'product_name' };
    for (let i = 0; i < 20; i++) {
      const down = getNextCellCoord(rowIds, editableFields, coord, 'down');
      assert.ok(down);
      coord = down;
    }
    assert.equal(coord.rowId, rowIds[20]);
    assert.equal(coord.field, 'product_name');

    for (let i = 0; i < 20; i++) {
      const up = getNextCellCoord(rowIds, editableFields, coord, 'up');
      assert.ok(up);
      coord = up;
    }
    assert.equal(coord.rowId, rowIds[0]);

    const right = getNextCellCoord(rowIds, editableFields, coord, 'right');
    assert.equal(right?.field, 'specification');
    assert.ok(right);
    const left = getNextCellCoord(rowIds, editableFields, right, 'left');
    assert.equal(left?.field, 'product_name');
  });

  await t.test('3. Multi-row (10 rows x 3 cols) Excel TSV paste maps values, preserves untouched cells, and resolves existing customers', () => {
    const customers = [
      { id: 'cust-1', company_name: 'PT Kimia Farma Tbk' },
      { id: 'cust-2', company_name: 'PT Kalbe Farma Tbk' },
    ];
    const tsv = Array.from({ length: 10 }, (_, idx) =>
      `PT Kimia Farma Tbk\tParacetamol ${idx + 1}\tBP 2024`
    ).join('\n') + '\n';

    const matrix = parseClipboardGrid(tsv);
    assert.equal(matrix.length, 10);

    const { patches, errors } = buildPasteUpdates(
      rowIds,
      editableFields,
      { rowId: rowIds[0], field: 'company_name' },
      matrix,
      customers
    );

    assert.equal(errors.length, 0);
    assert.equal(patches.length, 10);
    assert.deepEqual(patches[0], {
      rowId: 'inq-1',
      patch: {
        crm_contact_id: 'cust-1',
        company_name: 'PT Kimia Farma Tbk',
        product_name: 'Paracetamol 1',
        specification: 'BP 2024',
      },
    });
    assert.equal(patches[9].rowId, 'inq-10');
    assert.equal(patches[9].patch.product_name, 'Paracetamol 10');
  });

  await t.test('4. Invalid pasted values produce explicit per-cell validation errors without silent skips', () => {
    const customers = [{ id: 'cust-1', company_name: 'PT Kimia Farma Tbk' }];
    const matrix = [
      ['Unknown Customer Co', '', '500 kg', 'bad-date', 'not-a-number'],
    ];
    const { patches, errors } = buildPasteUpdates(
      rowIds,
      ['company_name', 'product_name', 'quantity', 'delivery_date', 'purchase_price'],
      { rowId: rowIds[0], field: 'company_name' },
      matrix,
      customers
    );

    assert.equal(errors.length, 4, 'Expected 4 validation errors (unknown customer, empty product_name, bad date, invalid price)');
    assert.equal(patches.length, 1);
    assert.deepEqual(patches[0].patch, { quantity: '500 kg' }, 'Only valid cells are patched');
  });

  await t.test('5. Customer grouping uses stable groupKeys and isolates unlinked inquiries', () => {
    const sample = [
      { id: 'i1', crm_contact_id: 'c1', company_name: 'PT Alpha' },
      { id: 'i2', crm_contact_id: 'c1', company_name: 'PT Alpha' },
      { id: 'i3', crm_contact_id: null, customer_id: null, company_name: '' },
      { id: 'i4', crm_contact_id: null, customer_id: null, company_name: '' },
      { id: 'i5', crm_contact_id: null, customer_id: null, company_name: 'Walk-in Co' },
    ];
    const groups = groupInquiriesByCustomer(sample);
    assert.equal(groups.length, 4);
    assert.equal(groups[0].groupKey, 'contact:c1');
    assert.equal(groups[0].items.length, 2);
    assert.equal(groups[1].groupKey, 'unlinked-id:i3');
    assert.equal(groups[2].groupKey, 'unlinked-id:i4');
    assert.equal(groups[3].groupKey, 'unlinked-name:walk-in co');
  });

  await t.test('6. InquiryTableExcel uses background autosave queue + optimistic cache update without full-table onRefresh on inline edits', () => {
    const src = readFileSync(
      new URL('../src/components/crm/InquiryTableExcel.tsx', import.meta.url),
      'utf8'
    );
    assert.ok(src.includes('updateCachedInquiry'), 'Must update cached inquiries optimistically');
    assert.ok(src.includes('saveQueueRef'), 'Must serialize per-record background saves');
    assert.ok(src.includes('SearchableSelect'), 'Must reuse existing SearchableSelect for customer editing');
    assert.ok(src.includes('onPaste={handleGridPaste}'), 'Must support multi-cell Excel paste');
    assert.ok(src.includes('Autosave active'), 'Must show subtle autosave status indicator');
  });

  await t.test('7. Temporary bypass allows India/China email eligibility with blank or populated ACE ERP# while keeping ACE ERP# editable', () => {
    assert.equal(REQUIRE_ACE_ERP_FOR_SOURCING_EMAIL, false, 'Temporary ACE ERP# bypass must be active');
    assert.ok(
      editableFields.includes('aceerp_no'),
      'ACE ERP# column must remain in INQUIRY_EDITABLE_COLUMNS so existing data stays visible and editable'
    );

    const blankAndPopulated = [
      { id: '1', inquiry_number: 'INQ-001', aceerp_no: null },
      { id: '2', inquiry_number: 'INQ-002', aceerp_no: '' },
      { id: '3', inquiry_number: 'INQ-003', aceerp_no: undefined },
      { id: '4', inquiry_number: 'INQ-004', aceerp_no: 'ACE-2026-001' },
    ];
    assert.deepEqual(getMissingAceErpInquiries(blankAndPopulated), []);

    const src = readFileSync(
      new URL('../src/components/crm/InquiryTableExcel.tsx', import.meta.url),
      'utf8'
    );
    assert.ok(src.includes('getMissingAceErpInquiries(indiaSelected)'), 'Email India must use getMissingAceErpInquiries');
    assert.ok(src.includes('getMissingAceErpInquiries(chinaSelected)'), 'Email China must use getMissingAceErpInquiries');
    assert.ok(src.includes('getMissingAceErpInquiries(selectedForToolbar)'), 'Toolbar button state must use getMissingAceErpInquiries');
    assert.ok(!src.includes('.every(i => !!i.aceerp_no)'), 'Toolbar must not hardcode !i.aceerp_no');
  });

  await t.test('8. Grouping is based ONLY on base inquiry number (removing final dot-suffix), ignoring source_email_id/customer', () => {
    assert.equal(extractParentInquiryNumber('INQ-26-0160.1'), 'INQ-26-0160');
    assert.equal(extractParentInquiryNumber('INQ-26-0160.17'), 'INQ-26-0160');
    assert.equal(extractParentInquiryNumber('INQ-26-0159'), 'INQ-26-0159');
    assert.equal(extractParentInquiryNumber(''), null);

    const email1Rows = Array.from({ length: 15 }, (_, i) => ({
      id: `mbf-e1-${i + 1}`,
      inquiry_number: `INQ-26-0160.${i + 1}`,
      // Intentionally vary source_email_id to prove email fields are ignored
      source_email_id: i % 2 === 0 ? 'email-a' : 'email-b',
      crm_contact_id: 'cust-mbf',
      company_name: 'PT. Mahakam Beta Farma',
      mail_subject: 'Re: Sourcing - Project Percepatan Diversifikasi BB API',
    }));
    const email2SameCustomerRows = Array.from({ length: 3 }, (_, i) => ({
      id: `mbf-e2-${i + 1}`,
      inquiry_number: `INQ-26-0155.${i + 1}`,
      source_email_id: 'email-a', // Same source_email_id as some 0160 rows, must still stay separate!
      crm_contact_id: 'cust-mbf',
      company_name: 'PT. Mahakam Beta Farma',
      mail_subject: 'Separate Quotation Request',
    }));
    const standaloneSameCustomer = {
      id: 'mbf-single',
      inquiry_number: 'INQ-26-0159',
      source_email_id: null,
      crm_contact_id: 'cust-mbf',
      company_name: 'PT. Mahakam Beta Farma',
      mail_subject: 'Non GMO Soy Lecithin',
    };

    const groups = groupInquiriesByParentEmail([
      ...email1Rows,
      ...email2SameCustomerRows,
      standaloneSameCustomer,
    ]);
    assert.equal(groups.length, 3, 'Must group ONLY by base inquiry number');
    const e1Group = groups[0];
    const e1Ids = e1Group.items.map((r) => r.id);
    assert.equal(e1Group.groupKey, 'inq:INQ-26-0160');
    assert.equal(e1Group.parentInquiryNumber, 'INQ-26-0160');
    assert.equal(e1Ids.length, 15);

    // 1. Select parent INQ-26-0160 -> selects all 15 children, NOT 0155.* or 0159
    let expanded = new Set();
    let selected = toggleGroupSelectionInSet(new Set(), e1Ids);
    let summary = getGroupSelectionSummary(selected, e1Ids);
    assert.equal(summary.selectedCount, 15);
    assert.equal(summary.allSelected, true);
    assert.equal(summary.someSelected, false);
    assert.equal(selected.has('mbf-e2-1'), false, 'INQ-26-0155.* must NOT be selected');
    assert.equal(selected.has('mbf-single'), false, 'INQ-26-0159 must NOT be selected');

    // 2. Expand, untick 2 children -> 13 remain selected (indeterminate)
    expanded = toggleGroupExpansionInSet(expanded, e1Group.groupKey);
    assert.equal(expanded.has(e1Group.groupKey), true);
    selected.delete('mbf-e1-3');
    selected.delete('mbf-e1-12');
    summary = getGroupSelectionSummary(selected, e1Ids);
    assert.equal(summary.selectedCount, 13);
    assert.equal(summary.allSelected, false);
    assert.equal(summary.someSelected, true);

    // 3. Collapse and re-expand -> 13 preserved
    expanded = toggleGroupExpansionInSet(expanded, e1Group.groupKey);
    assert.equal(expanded.has(e1Group.groupKey), false);
    assert.equal(selected.size, 13);
    expanded = toggleGroupExpansionInSet(expanded, e1Group.groupKey);
    assert.equal(expanded.has(e1Group.groupKey), true);
    assert.equal(selected.has('mbf-e1-3'), false);
    assert.equal(selected.has('mbf-e1-12'), false);
    assert.equal(selected.has('mbf-e1-1'), true);

    // 4. Verify InquiryTableExcel uses groupInquiriesByParentEmail
    const src = readFileSync(
      new URL('../src/components/crm/InquiryTableExcel.tsx', import.meta.url),
      'utf8'
    );
    assert.ok(src.includes('groupInquiriesByParentEmail(filteredData)'));
    assert.ok(src.includes('({selectedCount}/{entry.items.length})'));
    assert.ok(src.includes('aria-expanded={isExpanded}'));
    assert.ok(!src.includes('colSpan={Math.max(1, visibleGridColumns.length - 1)}'));
    assert.ok(src.includes("const sharedParentFields = new Set(['company_name', 'crm_contact_id', 'mail_subject'])"));
  });
});
