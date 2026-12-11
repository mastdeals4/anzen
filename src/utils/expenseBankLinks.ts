/**
 * Normalize and classify the two historical representations of an expense/bank link.
 *
 * bank_statement_allocations is authoritative whenever it exists. Legacy
 * matched_expense_id rows are retained only for statement lines that have no
 * canonical allocation, and are classified strictly using matching_status,
 * reconciliation_status, and manually_unlinked.
 */
export interface ExpenseBankLink {
  id: string;
  raw_line_id?: string | null;
  allocation_id?: string | null;
  allocation_amount?: number | null;
  debit_amount?: number | null;
  credit_amount?: number | null;
  matching_status?: string | null;
  reconciliation_status?: string | null;
  matched_at?: string | null;
  matched_by?: string | null;
  manually_unlinked?: boolean | null;
}

const CONFIRMED_RECONCILIATION_STATUSES = new Set([
  'matched',
  'recorded',
  'partially_reconciled',
]);

export function isConfirmedExpenseBankLink(link: Partial<ExpenseBankLink> | null | undefined): boolean {
  if (!link) return false;
  if (link.manually_unlinked === true) return false;
  if (link.allocation_id) return true;

  const matchStatus = String(link.matching_status || '').trim().toLowerCase();
  const reconStatus = String(link.reconciliation_status || '').trim().toLowerCase();
  return matchStatus === 'confirmed' && CONFIRMED_RECONCILIATION_STATUSES.has(reconStatus);
}

export function isSuggestedExpenseBankMatch(link: Partial<ExpenseBankLink> | null | undefined): boolean {
  if (!link) return false;
  if (link.manually_unlinked === true) return false;
  if (isConfirmedExpenseBankLink(link)) return false;

  const matchStatus = String(link.matching_status || '').trim().toLowerCase();
  const reconStatus = String(link.reconciliation_status || '').trim().toLowerCase();
  return matchStatus === 'suggested' || reconStatus === 'needs_review';
}

export function normalizeExpenseBankLinks<T extends ExpenseBankLink>(rows: T[]): T[] {
  const groups = new Map<string, { legacy?: T; canonical: T[] }>();

  for (const row of rows) {
    if (row.manually_unlinked === true) continue;
    const lineId = String(row.raw_line_id || row.id);
    const group = groups.get(lineId) || { canonical: [] };
    if (row.allocation_id) group.canonical.push(row);
    else if (!group.legacy) group.legacy = row;
    groups.set(lineId, group);
  }

  const normalized: T[] = [];
  for (const [lineId, group] of groups) {
    if (group.canonical.length === 0) {
      if (group.legacy) normalized.push(group.legacy);
      continue;
    }

    const first = group.canonical[0];
    const allocated = group.canonical.reduce(
      (sum, row) => sum + Number(row.allocation_amount || 0),
      0,
    );
    normalized.push({
      ...first,
      id: group.canonical.length === 1 ? first.id : `${lineId}_allocations`,
      raw_line_id: lineId,
      allocation_amount: allocated,
      allocation_id: first.allocation_id,
    } as T);
  }
  return normalized;
}

export function partitionExpenseBankLinks<T extends ExpenseBankLink>(
  rows: T[] | null | undefined,
): { confirmed: T[]; suggested: T[] } {
  const normalized = normalizeExpenseBankLinks(rows || []);
  const confirmed: T[] = [];
  const suggested: T[] = [];

  for (const row of normalized) {
    if (isConfirmedExpenseBankLink(row)) {
      confirmed.push(row);
    } else if (isSuggestedExpenseBankMatch(row)) {
      suggested.push(row);
    }
  }

  return { confirmed, suggested };
}
