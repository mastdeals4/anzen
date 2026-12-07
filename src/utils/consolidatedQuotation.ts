import { extractParentInquiryNumber } from '../components/crm/inquiries/inquiryGridUtils';
import type { CustomerQuoteInquiryInput } from './emailFormatting';

function normalizeCustomerKey(inq: CustomerQuoteInquiryInput): string {
  return (inq.crm_contact_id || inq.customer_id || inq.company_name || '').trim().toLowerCase();
}

function hasMultiProductDotSuffix(inquiryNumber?: string | null): boolean {
  return /\.\d+$/.test((inquiryNumber || '').trim());
}

/**
 * Finds all products belonging to the same consolidated customer inquiry as `selected`:
 * - Matches by explicit parent/child `.N` base inquiry number (e.g. `INQ-26-0154.1`..`INQ-26-0154.10`)
 * - Matches by explicit `parent_inquiry_id` if present
 * - Matches by same original `source_email_id` (same original source Gmail message)
 *
 * A shared customer `gmail_thread_id` alone is NEVER sufficient to merge separate
 * product requests into one consolidated quotation group.
 */
export function findConsolidatedSiblingInquiries<
  T extends CustomerQuoteInquiryInput & { parent_inquiry_id?: string | null }
>(
  selected: T[],
  pool: T[],
  threadIdsByInquiryId: Record<string, string | null | undefined> = {}
): T[] {
  if (selected.length === 0) return [];
  const firstCustomer = normalizeCustomerKey(selected[0]);

  const targetBases = new Set<string>();
  const targetParentIds = new Set<string>();
  const targetSourceEmailIds = new Set<string>();
  const targetThreadIds = new Set<string>();

  for (const s of selected) {
    if (hasMultiProductDotSuffix(s.inquiry_number)) {
      const base = extractParentInquiryNumber(s.inquiry_number);
      if (base) targetBases.add(base.toUpperCase());
    }
    const parentId = (s.parent_inquiry_id || '').trim();
    if (parentId) targetParentIds.add(parentId);

    const srcId = (s.source_email_id || '').trim();
    if (srcId) targetSourceEmailIds.add(srcId);

    const tId = (threadIdsByInquiryId[s.id] || '').trim();
    if (tId) targetThreadIds.add(tId);
  }

  const selectedIds = new Set(selected.map((s) => s.id));
  const matched: T[] = [];
  const seenIds = new Set<string>();

  for (const candidate of pool) {
    if (seenIds.has(candidate.id)) continue;

    if (selectedIds.has(candidate.id)) {
      seenIds.add(candidate.id);
      matched.push(candidate);
      continue;
    }

    // Must belong to the same customer if customer key is known
    const candCustomer = normalizeCustomerKey(candidate);
    if (firstCustomer && candCustomer && candCustomer !== firstCustomer) {
      continue;
    }

    const candBase = hasMultiProductDotSuffix(candidate.inquiry_number)
      ? extractParentInquiryNumber(candidate.inquiry_number)?.toUpperCase() || null
      : null;
    const candParentId = (candidate.parent_inquiry_id || '').trim() || null;
    const candSrcId = (candidate.source_email_id || '').trim() || null;
    const candThreadId = (threadIdsByInquiryId[candidate.id] || '').trim() || null;

    const matchesBase = Boolean(candBase && targetBases.has(candBase));
    const matchesParent = Boolean(candParentId && targetParentIds.has(candParentId));
    const matchesSource = Boolean(candSrcId && targetSourceEmailIds.has(candSrcId));

    // Never merge solely by shared gmail_thread_id
    if (!matchesBase && !matchesParent && !matchesSource) {
      continue;
    }

    // Guard against merging distinct Gmail conversations when matched only by source
    if (!matchesBase && !matchesParent) {
      if (candThreadId && targetThreadIds.size > 0 && !targetThreadIds.has(candThreadId)) {
        continue;
      }
      if (candSrcId && targetSourceEmailIds.size > 0 && !targetSourceEmailIds.has(candSrcId)) {
        continue;
      }
    }

    seenIds.add(candidate.id);
    matched.push(candidate);
  }

  return matched.sort((a, b) => {
    const ma = String(a.inquiry_number ?? '').match(/\.(\d+)$/);
    const mb = String(b.inquiry_number ?? '').match(/\.(\d+)$/);
    if (ma && mb && extractParentInquiryNumber(a.inquiry_number) === extractParentInquiryNumber(b.inquiry_number)) {
      return Number(ma[1]) - Number(mb[1]);
    }
    return String(a.inquiry_number ?? '').localeCompare(String(b.inquiry_number ?? ''));
  });
}

export interface ConsolidatedThreadAnalysis {
  status: 'single_thread' | 'multiple_threads' | 'no_thread';
  threadId: string | null;
  distinctThreadIds: string[];
}

export function analyzeConsolidatedThreadConsistency(
  inquiryIds: string[],
  threadIdsByInquiryId: Record<string, string | null | undefined>
): ConsolidatedThreadAnalysis {
  const distinct = new Set<string>();
  for (const id of inquiryIds) {
    const t = (threadIdsByInquiryId[id] || '').trim();
    if (t) distinct.add(t);
  }
  const list = Array.from(distinct);
  if (list.length === 1) {
    return { status: 'single_thread', threadId: list[0], distinctThreadIds: list };
  }
  if (list.length > 1) {
    return { status: 'multiple_threads', threadId: null, distinctThreadIds: list };
  }
  return { status: 'no_thread', threadId: null, distinctThreadIds: [] };
}
