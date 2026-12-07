import { extractParentInquiryNumber } from '../components/crm/inquiries/inquiryGridUtils';
import { supabase } from '../lib/supabase';
import type { CustomerQuoteInquiryInput, CustomerQuoteOptionInput } from './emailFormatting';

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

const CONSOLIDATED_INQUIRY_SELECT_FIELDS = `
  id, inquiry_number, inquiry_date, product_name, specification, quantity,
  company_name, customer_id, contact_person, contact_email, contact_phone,
  supplier_name, requested_make, supplier_country, status, pipeline_status, priority,
  purchase_price, purchase_price_currency, offered_price, offered_price_currency,
  delivery_date, delivery_terms, remarks, internal_notes, assigned_to, created_at,
  updated_at, next_follow_up, last_contact_date, price_ready, source_status,
  source_type, document_status, kunal_price_status, quote_status, quote_sent_at,
  last_sourcing_sent_at, last_reminder_sent_at, reminder_count, aceerp_no,
  coa_required, coa_sent, coa_sent_at, sample_required, sample_sent,
  price_required, price_quoted, price_sent_at, mail_subject, email_subject,
  source_email_id, is_multi_product, has_items, crm_contact_id,
  accepted_pricing_option_id, canonical_inquiry_id
`;

/**
 * Shared DB-backed consolidated sibling discovery used across All Inquiries, Price Ready,
 * search results, and other CRM inquiry views.
 *
 * Queries Supabase independently of any active `price_ready`, `statusFilter`, `search`,
 * or pagination filter, fetching ONLY rows that match the selected inquiry's explicit
 * `.N` parent inquiry number (e.g. `INQ-26-0154.%`), `parent_inquiry_id`, or `source_email_id`,
 * plus their approved customer quote options in parallel.
 */
export async function fetchConsolidatedSiblingInquiries<
  T extends CustomerQuoteInquiryInput & { parent_inquiry_id?: string | null }
>(
  selected: T[],
  inMemoryPool: T[] = [],
  existingOptionsMap: Record<string, CustomerQuoteOptionInput[]> = {},
  client: typeof supabase = supabase
): Promise<{
  siblings: T[];
  optionsByInquiryId: Record<string, CustomerQuoteOptionInput[]>;
}> {
  if (selected.length === 0) {
    return { siblings: [], optionsByInquiryId: { ...existingOptionsMap } };
  }

  const orFilters: string[] = [];
  const seenBase = new Set<string>();
  const seenSource = new Set<string>();
  const seenParent = new Set<string>();

  for (const s of selected) {
    const base = extractParentInquiryNumber(s.inquiry_number);
    if (base && (hasMultiProductDotSuffix(s.inquiry_number) || /^INQ-\d+-\d+$/i.test(base))) {
      const upperBase = base.toUpperCase();
      if (!seenBase.has(upperBase)) {
        seenBase.add(upperBase);
        orFilters.push(`inquiry_number.ilike.${base}.%`);
        orFilters.push(`inquiry_number.eq.${base}`);
      }
    }
    const srcId = (s.source_email_id || '').trim();
    if (srcId && !seenSource.has(srcId)) {
      seenSource.add(srcId);
      orFilters.push(`source_email_id.eq.${srcId}`);
    }
    const parentId = (s.parent_inquiry_id || '').trim();
    if (parentId && !seenParent.has(parentId)) {
      seenParent.add(parentId);
      orFilters.push(`id.eq.${parentId}`);
    }
  }

  let fetchedRows: T[] = [];
  if (orFilters.length > 0) {
    const { data, error } = await client
      .from('crm_inquiries')
      .select(CONSOLIDATED_INQUIRY_SELECT_FIELDS)
      .or(orFilters.join(','))
      .limit(100);
    if (!error && Array.isArray(data)) {
      fetchedRows = data as unknown as T[];
    }
  }

  // Merge fetched DB rows with inMemoryPool (preferring fresher DB rows if present, or inMemoryPool)
  const mergedById = new Map<string, T>();
  for (const row of inMemoryPool) {
    mergedById.set(row.id, row);
  }
  for (const row of fetchedRows) {
    const existing = mergedById.get(row.id);
    mergedById.set(row.id, existing ? { ...existing, ...row } : row);
  }
  for (const row of selected) {
    if (!mergedById.has(row.id)) mergedById.set(row.id, row);
  }

  const siblings = findConsolidatedSiblingInquiries(selected, Array.from(mergedById.values()));

  // Fetch approved quote options in a single batch for any sibling not already in existingOptionsMap
  const mergedOptionsMap: Record<string, CustomerQuoteOptionInput[]> = { ...existingOptionsMap };
  const missingOptionIds = siblings
    .map((s) => s.id)
    .filter((id) => !mergedOptionsMap[id]);

  if (missingOptionIds.length > 0) {
    const { data: rpcOpts, error: rpcErr } = await client.rpc('get_approved_customer_quote_options', {
      p_inquiry_ids: missingOptionIds,
    });
    if (!rpcErr && Array.isArray(rpcOpts)) {
      for (const opt of rpcOpts as CustomerQuoteOptionInput[]) {
        if (!opt.inquiry_id) continue;
        if (!mergedOptionsMap[opt.inquiry_id]) mergedOptionsMap[opt.inquiry_id] = [];
        mergedOptionsMap[opt.inquiry_id].push(opt);
      }
    }
  }

  return { siblings, optionsByInquiryId: mergedOptionsMap };
}
