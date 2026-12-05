import {
  normalizeCustomerKey,
  normalizeProductKey,
  classifyCustomerQuoteDelivery,
  type OutboundEmailActivity,
} from './duplicateQuoteDetection';

export interface DuplicateCheckInput {
  id?: string | null;
  company_name?: string | null;
  customer_id?: string | null;
  product_name?: string | null;
  quantity?: string | null;
  requested_make?: string | null;
  supplier_name?: string | null;
  inquiry_date?: string | null;
  created_at?: string | null;
  mail_subject?: string | null;
  email_subject?: string | null;
  source_email_id?: string | null;
  is_revised_quotation?: boolean | null;
}

export interface ExistingInquiryCandidate extends DuplicateCheckInput {
  id: string;
  inquiry_number: string;
  canonical_inquiry_id?: string | null;
  duplicate_match_status?: string | null;
  quote_status?: string | null;
  quote_sent_at?: string | null;
  price_ready?: boolean | null;
  offered_price?: number | null;
  offered_price_currency?: string | null;
  pipeline_status?: string | null;
}

export type DuplicateConfidenceTier = 'high' | 'medium' | 'low';

export interface DuplicateMatchResult {
  canonicalInquiryId: string;
  canonicalInquiryNumber: string;
  confidence: number;
  tier: DuplicateConfidenceTier;
  reasons: string[];
  candidate: ExistingInquiryCandidate;
}

const PRODUCT_SYNONYMS: Array<[RegExp, string]> = [
  [/\bmspm\b|monosodium\s*phosphate\s*monohydrate/gi, 'monobasicsodiumpo4h2o'],
  [/\bdsp\b.*heptahydrate|disodium\s*phosphate\s*heptahydrate/gi, 'dibasicsodiumpo47h2o'],
  [/\bvit(?:amin)?\s*c\b/gi, 'ascorbicacid'],
];

export function normalizeProductWithSynonyms(name: string | null | undefined): string {
  let raw = (name || '').toLowerCase();
  for (const [pattern, replacement] of PRODUCT_SYNONYMS) {
    raw = raw.replace(pattern, replacement);
  }
  return normalizeProductKey(raw);
}

export function parseQuantityAndUnit(qty: string | null | undefined): { value: number; unit: string } | null {
  const s = (qty || '').trim().toLowerCase();
  if (!s) return null;
  const m = s.match(/(\d+(?:[.,]\d+)?)\s*(kgs?|kilograms?|g|gms?|grams?|mt|tons?|pcs?|drums?|bags?)?/i);
  if (!m) return null;
  const num = parseFloat(m[1].replace(/,/g, ''));
  if (!Number.isFinite(num) || num <= 0) return null;
  let unit = (m[2] || 'kg').toLowerCase();
  if (unit === 'kgs' || unit === 'kilogram' || unit === 'kilograms') unit = 'kg';
  if (unit === 'gms' || unit === 'gram' || unit === 'grams') unit = 'g';
  if (unit === 'ton' || unit === 'tons') unit = 'mt';
  return { value: num, unit };
}

export function isLinkedDuplicateInquiry(row: { canonical_inquiry_id?: string | null } | null | undefined): boolean {
  return Boolean(row?.canonical_inquiry_id);
}

export function getCanonicalInquiryId(row: { id: string; canonical_inquiry_id?: string | null }): string {
  return row.canonical_inquiry_id || row.id;
}

export function evaluateDuplicateInquiryCandidate(
  incoming: DuplicateCheckInput,
  candidate: ExistingInquiryCandidate,
  allCandidatesById: Map<string, ExistingInquiryCandidate> = new Map()
): DuplicateMatchResult | null {
  if (incoming.id && candidate.id === incoming.id) return null;
  if (incoming.is_revised_quotation) return null;
  if (candidate.pipeline_status === 'lost') return null;

  // 1. Customer gate (never link different customers)
  if (incoming.customer_id && candidate.customer_id && incoming.customer_id !== candidate.customer_id) {
    return null;
  }
  const custIn = normalizeCustomerKey(incoming.company_name);
  const custCand = normalizeCustomerKey(candidate.company_name);
  if (!custIn || !custCand || custIn !== custCand) {
    return null;
  }

  // 2. Product gate
  const prodIn = normalizeProductWithSynonyms(incoming.product_name);
  const prodCand = normalizeProductWithSynonyms(candidate.product_name);
  if (!prodIn || !prodCand) return null;
  const prodExact = prodIn === prodCand;
  const prodContains = !prodExact && prodIn.length >= 5 && prodCand.length >= 5 && (prodIn.includes(prodCand) || prodCand.includes(prodIn));
  if (!prodExact && !prodContains) return null;

  // 3. Quantity & unit gate (never auto-combine different quantities)
  const qIn = parseQuantityAndUnit(incoming.quantity);
  const qCand = parseQuantityAndUnit(candidate.quantity);
  if (qIn && qCand) {
    if (qIn.unit !== qCand.unit || Math.abs(qIn.value - qCand.value) > 0.001) {
      return null;
    }
  }

  // 4. Active requirement window check
  const inDate = Date.parse(incoming.inquiry_date || incoming.created_at || '');
  const candDate = Date.parse(candidate.inquiry_date || candidate.created_at || '');
  let diffDays = 0;
  if (Number.isFinite(inDate) && Number.isFinite(candDate)) {
    diffDays = Math.abs(inDate - candDate) / 86400000;
    if (diffDays > 30) return null;
  }

  let score = 0.65;
  const reasons: string[] = ['Same customer', prodExact ? 'Exact product match' : 'Similar product'];

  if (qIn && qCand) {
    score += 0.12;
    reasons.push(`Same quantity (${qIn.value} ${qIn.unit.toUpperCase()})`);
  }

  if (diffDays <= 7) {
    score += 0.10;
    reasons.push('Within 7 days');
  } else if (diffDays <= 14) {
    score += 0.06;
    reasons.push('Within 14 days');
  }

  const makeIn = normalizeProductKey(incoming.requested_make || incoming.supplier_name);
  const makeCand = normalizeProductKey(candidate.requested_make || candidate.supplier_name);
  if (makeIn && makeCand && (makeIn === makeCand || makeIn.includes(makeCand) || makeCand.includes(makeIn))) {
    score += 0.08;
    reasons.push('Same manufacturer/supplier');
  }

  const subjIn = (incoming.mail_subject || incoming.email_subject || '').trim().toLowerCase();
  const subjCand = (candidate.mail_subject || candidate.email_subject || '').trim().toLowerCase();
  if (subjIn && subjCand && (subjIn === subjCand || subjIn.includes(subjCand) || subjCand.includes(subjIn))) {
    score += 0.08;
    reasons.push('Matching email subject/thread');
  }

  if (incoming.source_email_id && candidate.source_email_id && incoming.source_email_id === candidate.source_email_id) {
    score += 0.10;
    reasons.push('Same source email');
  }

  const finalScore = Math.min(0.99, Number(score.toFixed(3)));
  const tier: DuplicateConfidenceTier =
    finalScore >= 0.90 && Boolean(qIn && qCand) && diffDays <= 14
      ? 'high'
      : finalScore >= 0.70
        ? 'medium'
        : 'low';

  if (tier === 'low') return null;

  // Resolve to root canonical inquiry if candidate is itself linked
  const rootId = candidate.canonical_inquiry_id || candidate.id;
  const rootCand = allCandidatesById.get(rootId) || candidate;

  return {
    canonicalInquiryId: rootCand.id,
    canonicalInquiryNumber: rootCand.inquiry_number,
    confidence: finalScore,
    tier,
    reasons,
    candidate: rootCand,
  };
}

export function findBestDuplicateInquiryMatch(
  incoming: DuplicateCheckInput,
  candidates: ExistingInquiryCandidate[]
): DuplicateMatchResult | null {
  const byId = new Map<string, ExistingInquiryCandidate>();
  for (const c of candidates) byId.set(c.id, c);

  let best: DuplicateMatchResult | null = null;
  for (const c of candidates) {
    const res = evaluateDuplicateInquiryCandidate(incoming, c, byId);
    if (!res) continue;
    if (!best || res.confidence > best.confidence) {
      best = res;
    }
  }
  return best;
}

export { classifyCustomerQuoteDelivery, type OutboundEmailActivity };
