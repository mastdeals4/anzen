export interface CellCoord {
  rowId: string;
  field: string;
}

export interface CrmCustomerOption {
  id: string;
  company_name: string;
  contact_person?: string | null;
  email?: string | null;
  phone?: string | null;
}

export type EditableColumnType = 'text' | 'number' | 'date' | 'select' | 'customer';

export interface EditableColumnDef {
  field: string;
  label: string;
  type: EditableColumnType;
  required?: boolean;
  options?: string[];
}

export const PIPELINE_STAGE_VALUES = [
  'new',
  'in_progress',
  'follow_up',
  'won',
  'lost',
  'on_hold',
] as const;

export const PRIORITY_VALUES = ['low', 'medium', 'high', 'urgent'] as const;

export const INQUIRY_EDITABLE_COLUMNS: EditableColumnDef[] = [
  { field: 'inquiry_date', label: 'Date', type: 'date', required: true },
  { field: 'company_name', label: 'Customer', type: 'customer', required: true },
  { field: 'product_name', label: 'Product', type: 'text', required: true },
  { field: 'specification', label: 'Spec', type: 'text' },
  { field: 'quantity', label: 'Qty', type: 'text', required: true },
  { field: 'supplier_name', label: 'Supplier', type: 'text' },
  { field: 'aceerp_no', label: 'ACE ERP No', type: 'text' },
  { field: 'purchase_price', label: 'P.Price', type: 'number' },
  { field: 'offered_price', label: 'O.Price', type: 'number' },
  { field: 'delivery_date', label: 'Delivery Date', type: 'date' },
  { field: 'pipeline_status', label: 'Stage', type: 'select', options: [...PIPELINE_STAGE_VALUES] },
  { field: 'priority', label: 'Priority', type: 'select', options: [...PRIORITY_VALUES] },
  { field: 'mail_subject', label: 'Subject', type: 'text' },
  { field: 'remarks', label: 'Remarks', type: 'text' },
];

export type NavDirection = 'next' | 'prev' | 'up' | 'down' | 'left' | 'right';

export function getNextCellCoord(
  visibleRowIds: string[],
  visibleEditableFields: string[],
  current: CellCoord,
  direction: NavDirection
): CellCoord | null {
  if (visibleRowIds.length === 0 || visibleEditableFields.length === 0) return null;
  const rowIdx = visibleRowIds.indexOf(current.rowId);
  const colIdx = visibleEditableFields.indexOf(current.field);
  if (rowIdx === -1 || colIdx === -1) {
    return { rowId: visibleRowIds[0], field: visibleEditableFields[0] };
  }

  switch (direction) {
    case 'next': {
      if (colIdx + 1 < visibleEditableFields.length) {
        return { rowId: visibleRowIds[rowIdx], field: visibleEditableFields[colIdx + 1] };
      }
      if (rowIdx + 1 < visibleRowIds.length) {
        return { rowId: visibleRowIds[rowIdx + 1], field: visibleEditableFields[0] };
      }
      return null;
    }
    case 'prev': {
      if (colIdx - 1 >= 0) {
        return { rowId: visibleRowIds[rowIdx], field: visibleEditableFields[colIdx - 1] };
      }
      if (rowIdx - 1 >= 0) {
        return {
          rowId: visibleRowIds[rowIdx - 1],
          field: visibleEditableFields[visibleEditableFields.length - 1],
        };
      }
      return null;
    }
    case 'right': {
      if (colIdx + 1 < visibleEditableFields.length) {
        return { rowId: visibleRowIds[rowIdx], field: visibleEditableFields[colIdx + 1] };
      }
      return null;
    }
    case 'left': {
      if (colIdx - 1 >= 0) {
        return { rowId: visibleRowIds[rowIdx], field: visibleEditableFields[colIdx - 1] };
      }
      return null;
    }
    case 'down': {
      if (rowIdx + 1 < visibleRowIds.length) {
        return { rowId: visibleRowIds[rowIdx + 1], field: visibleEditableFields[colIdx] };
      }
      return null;
    }
    case 'up': {
      if (rowIdx - 1 >= 0) {
        return { rowId: visibleRowIds[rowIdx - 1], field: visibleEditableFields[colIdx] };
      }
      return null;
    }
  }
}

/**
 * Parse tab-separated clipboard text from Excel / Google Sheets into a 2D string matrix.
 */
export function parseClipboardGrid(rawText: string): string[][] {
  if (!rawText) return [];
  const normalized = rawText.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lines = normalized.split('\n');
  // Trim single trailing empty line added by Excel copy
  if (lines.length > 1 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  return lines.map((line) => line.split('\t').map((cell) => cell.trim()));
}

export interface PasteCellError {
  rowId: string;
  field: string;
  message: string;
}

export interface PasteRowPatch {
  rowId: string;
  patch: Record<string, any>;
}

export interface PasteBuildResult {
  patches: PasteRowPatch[];
  errors: PasteCellError[];
}

function isValidIsoDate(val: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(val)) return false;
  const d = new Date(`${val}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === val;
}

/**
 * Map a 2D clipboard matrix onto visible rows & editable columns starting at `startCoord`.
 * Validates each cell, preserves untouched cells, and never creates duplicate customers or inquiries.
 */
export function buildPasteUpdates(
  visibleRowIds: string[],
  visibleEditableFields: string[],
  startCoord: CellCoord,
  matrix: string[][],
  customers: CrmCustomerOption[]
): PasteBuildResult {
  const patches: PasteRowPatch[] = [];
  const errors: PasteCellError[] = [];

  const startRowIdx = visibleRowIds.indexOf(startCoord.rowId);
  const startColIdx = visibleEditableFields.indexOf(startCoord.field);
  if (startRowIdx === -1 || startColIdx === -1 || matrix.length === 0) {
    return { patches, errors };
  }

  const colDefMap = new Map(INQUIRY_EDITABLE_COLUMNS.map((c) => [c.field, c]));
  const customerByName = new Map<string, CrmCustomerOption>();
  for (const c of customers) {
    const key = c.company_name.trim().toLowerCase();
    if (key && !customerByName.has(key)) {
      customerByName.set(key, c);
    }
  }

  for (let rOffset = 0; rOffset < matrix.length; rOffset++) {
    const targetRowIdx = startRowIdx + rOffset;
    if (targetRowIdx >= visibleRowIds.length) break;
    const rowId = visibleRowIds[targetRowIdx];
    const rowValues = matrix[rOffset];
    const patch: Record<string, any> = {};

    for (let cOffset = 0; cOffset < rowValues.length; cOffset++) {
      const targetColIdx = startColIdx + cOffset;
      if (targetColIdx >= visibleEditableFields.length) break;
      const field = visibleEditableFields[targetColIdx];
      const rawVal = rowValues[cOffset];
      const def = colDefMap.get(field);
      if (!def) continue;

      if (def.required && rawVal === '') {
        errors.push({ rowId, field, message: `${def.label} cannot be empty` });
        continue;
      }

      if (def.type === 'number') {
        if (rawVal === '' || rawVal === '-') {
          patch[field] = null;
        } else {
          const cleaned = rawVal.replace(/[$,\s]/g, '');
          const num = Number(cleaned);
          if (!Number.isFinite(num) || num < 0) {
            errors.push({ rowId, field, message: `Invalid ${def.label}: "${rawVal}"` });
          } else {
            patch[field] = num;
          }
        }
      } else if (def.type === 'date') {
        if (rawVal === '' || rawVal === '-') {
          if (def.required) {
            errors.push({ rowId, field, message: `${def.label} is required` });
          } else {
            patch[field] = null;
          }
        } else if (!isValidIsoDate(rawVal)) {
          errors.push({ rowId, field, message: `Invalid date "${rawVal}" (expected YYYY-MM-DD)` });
        } else {
          patch[field] = rawVal;
        }
      } else if (def.type === 'select') {
        const normalized = rawVal.toLowerCase().replace(/\s+/g, '_');
        if (def.options && !def.options.includes(normalized)) {
          errors.push({ rowId, field, message: `Invalid ${def.label}: "${rawVal}"` });
        } else {
          patch[field] = normalized;
        }
      } else if (def.type === 'customer') {
        const matched = customerByName.get(rawVal.toLowerCase());
        if (!matched) {
          errors.push({
            rowId,
            field,
            message: `Customer "${rawVal}" not found in CRM contacts (select from dropdown)`,
          });
        } else {
          patch.crm_contact_id = matched.id;
          patch.company_name = matched.company_name;
        }
      } else {
        patch[field] = rawVal === '' ? null : rawVal;
      }
    }

    if (Object.keys(patch).length > 0) {
      patches.push({ rowId, patch });
    }
  }

  return { patches, errors };
}

export interface CustomerInquiryGroup<T extends { id: string; crm_contact_id?: string | null; customer_id?: string | null; company_name?: string | null }> {
  groupKey: string;
  customerId: string | null;
  companyName: string;
  isUnlinked: boolean;
  items: T[];
}

/**
 * Deterministic, stable customer grouping for inquiries.
 * - Linked inquiries group by `crm_contact_id` (or fallback `customer_id`).
 * - Unlinked inquiries with a non-empty company_name group by normalized name (`unlinked-name:...`),
 *   and inquiries without a company name stay isolated (`unlinked-id:...`) so unrelated rows never merge.
 */
export function groupInquiriesByCustomer<
  T extends { id: string; crm_contact_id?: string | null; customer_id?: string | null; company_name?: string | null }
>(rows: T[]): CustomerInquiryGroup<T>[] {
  const groups = new Map<string, CustomerInquiryGroup<T>>();

  for (const row of rows) {
    const contactId = row.crm_contact_id || null;
    const customerId = row.customer_id || null;
    const trimmedCompany = (row.company_name || '').trim();

    let groupKey: string;
    let isUnlinked = false;
    if (contactId) {
      groupKey = `contact:${contactId}`;
    } else if (customerId) {
      groupKey = `customer:${customerId}`;
    } else if (trimmedCompany) {
      groupKey = `unlinked-name:${trimmedCompany.toLowerCase()}`;
      isUnlinked = true;
    } else {
      groupKey = `unlinked-id:${row.id}`;
      isUnlinked = true;
    }

    const existing = groups.get(groupKey);
    if (existing) {
      existing.items.push(row);
    } else {
      groups.set(groupKey, {
        groupKey,
        customerId: contactId || customerId,
        companyName: trimmedCompany || 'Unlinked Inquiry',
        isUnlinked,
        items: [row],
      });
    }
  }

  return Array.from(groups.values());
}

export interface ParentEmailInquiryGroup<T> {
  groupKey: string;
  parentInquiryNumber: string | null;
  companyName: string;
  mailSubject: string | null;
  items: T[];
}

/**
 * Derives the base inquiry number by removing only the final dot-suffix
 * (e.g. "INQ-26-0160.1" -> "INQ-26-0160", "INQ-26-0160.17" -> "INQ-26-0160").
 * Returns null if `inquiryNumber` is blank.
 */
export function extractParentInquiryNumber(
  inquiryNumber: string | null | undefined
): string | null {
  const trimmed = String(inquiryNumber ?? '').trim();
  if (!trimmed) return null;
  const match = trimmed.match(/^(.+)\.(\d+)$/);
  return match ? match[1] : trimmed;
}

/**
 * Groups multi-product inquiries ONLY by their base inquiry number
 * (removing only the final `.N` dot-suffix).
 * Never groups by customer_id, source_email_id, mail_subject, or created_at.
 */
export function groupInquiriesByParentEmail<
  T extends {
    id: string;
    inquiry_number?: string | null;
    company_name?: string | null;
    mail_subject?: string | null;
    email_subject?: string | null;
  }
>(rows: T[]): ParentEmailInquiryGroup<T>[] {
  const groups = new Map<string, ParentEmailInquiryGroup<T>>();

  for (const row of rows) {
    const baseInqNo = extractParentInquiryNumber(row.inquiry_number);
    const companyName = String(row.company_name ?? '').trim() || 'Unknown Customer';
    const mailSubject =
      String(row.mail_subject ?? row.email_subject ?? '').trim() || null;

    const groupKey = baseInqNo
      ? `inq:${baseInqNo.toUpperCase()}`
      : `standalone:${row.id}`;

    const existing = groups.get(groupKey);
    if (existing) {
      existing.items.push(row);
      if (!existing.mailSubject && mailSubject) {
        existing.mailSubject = mailSubject;
      }
    } else {
      groups.set(groupKey, {
        groupKey,
        parentInquiryNumber: baseInqNo,
        companyName,
        mailSubject,
        items: [row],
      });
    }
  }

  const result = Array.from(groups.values());
  for (const grp of result) {
    if (grp.items.length > 1) {
      grp.items.sort((a, b) => {
        const ma = String(a.inquiry_number ?? '').match(/\.(\d+)$/);
        const mb = String(b.inquiry_number ?? '').match(/\.(\d+)$/);
        if (ma && mb) return Number(ma[1]) - Number(mb[1]);
        return String(a.inquiry_number ?? '').localeCompare(String(b.inquiry_number ?? ''));
      });
    }
  }
  return result;
}

/**
 * TEMPORARY BYPASS: allow Email India / Email China without ACE ERP#.
 * Set back to `true` to restore mandatory ACE ERP# validation.
 */
export const REQUIRE_ACE_ERP_FOR_SOURCING_EMAIL = false;

/**
 * Returns inquiries missing `aceerp_no` when `REQUIRE_ACE_ERP_FOR_SOURCING_EMAIL`
 * is enabled, or an empty array while the temporary bypass is active.
 */
export function getMissingAceErpInquiries<
  T extends { aceerp_no?: string | null }
>(inquiries: T[]): T[] {
  if (!REQUIRE_ACE_ERP_FOR_SOURCING_EMAIL) return [];
  return inquiries.filter((i) => !i.aceerp_no);
}

/**
 * Toggles a customer group key in the expanded-groups Set without mutating selection state.
 */
export function toggleGroupExpansionInSet(
  expanded: ReadonlySet<string>,
  groupKey: string
): Set<string> {
  const next = new Set(expanded);
  if (next.has(groupKey)) {
    next.delete(groupKey);
  } else {
    next.add(groupKey);
  }
  return next;
}

/**
 * Computes selection counts and checkbox states (checked / indeterminate) for a customer group.
 */
export function getGroupSelectionSummary(
  selected: ReadonlySet<string>,
  groupIds: readonly string[]
): {
  selectedCount: number;
  totalCount: number;
  allSelected: boolean;
  someSelected: boolean;
} {
  const totalCount = groupIds.length;
  let selectedCount = 0;
  for (const id of groupIds) {
    if (selected.has(id)) selectedCount++;
  }
  return {
    selectedCount,
    totalCount,
    allSelected: totalCount > 0 && selectedCount === totalCount,
    someSelected: selectedCount > 0 && selectedCount < totalCount,
  };
}

/**
 * Toggles selection for all inquiry IDs in a customer group without affecting other customers' selections.
 * - If all inquiries in the group are selected, deselects all of them.
 * - Otherwise (none or partial), selects all inquiries in the group.
 */
export function toggleGroupSelectionInSet(
  selected: ReadonlySet<string>,
  groupIds: readonly string[]
): Set<string> {
  const next = new Set(selected);
  const { allSelected } = getGroupSelectionSummary(selected, groupIds);
  if (allSelected) {
    for (const id of groupIds) next.delete(id);
  } else {
    for (const id of groupIds) next.add(id);
  }
  return next;
}
