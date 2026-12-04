import { isProductMatch } from './productMatcher';

export type ProductMatchTier = 'confirmed' | 'possible_needs_review' | 'unmatched';

export interface ProductMatchVerification {
  tier: ProductMatchTier;
  label: string;
  confidencePct: number | null;
  reason: string;
}

export interface QuotationFreshnessResult {
  isStale: boolean;
  daysBeforeInquiry: number;
  inquiryDateFormatted: string;
  supplierDateFormatted: string;
  warningText: string | null;
}

const QUALIFIER_TOKENS = new Set([
  'sodium',
  'potassium',
  'calcium',
  'magnesium',
  'hcl',
  'hydrochloride',
  'sulfate',
  'sulphate',
  'phosphate',
  'maleate',
  'tartrate',
  'citrate',
  'acetate',
  'dihydrate',
  'monohydrate',
  'trihydrate',
  'anhydrous',
  'injeksi',
  'injection',
  'injectable',
  'sterile',
  'micronized',
  'granular',
  'dc',
  'direct',
  'compression',
  'usp',
  'bp',
  'ep',
  'ip',
  'jp',
  'nf',
  'fcc',
  'food',
  'feed',
  'technical',
]);

function normalizeTokens(text?: string | null): string[] {
  if (!text) return [];
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
}

/**
 * Classifies an extracted supplier offer against a CRM inquiry product into
 * Confirmed Match, Possible Match — Needs Review, or Unmatched Offer.
 * Never silently treats different salt/hydrate/grade forms (e.g. Ibuprofen vs
 * Ibuprofen Sodium Dihydrate Injeksi Grade) as an exact confirmed match.
 */
export function evaluateProductMatchVerification(params: {
  crmProductName?: string | null;
  crmSpecification?: string | null;
  offerProductName?: string | null;
  offerProductCode?: string | null;
  offerSpecification?: string | null;
  isLinkedInquiry?: boolean;
  aiNeedsManualLink?: boolean;
  rawConfidence?: number | null;
  rawReason?: string | null;
}): ProductMatchVerification {
  const {
    crmProductName,
    crmSpecification,
    offerProductName,
    offerSpecification,
    isLinkedInquiry = true,
    aiNeedsManualLink = false,
    rawConfidence = null,
    rawReason = null,
  } = params;

  const confPct =
    rawConfidence != null && Number.isFinite(rawConfidence)
      ? Math.round(rawConfidence <= 1 ? rawConfidence * 100 : rawConfidence)
      : null;

  if (!crmProductName || !offerProductName || !isLinkedInquiry) {
    return {
      tier: 'unmatched',
      label: 'Unmatched Offer',
      confidencePct: confPct,
      reason: rawReason || 'No linked CRM inquiry product',
    };
  }

  const matched = isProductMatch(crmProductName, offerProductName);
  if (!matched) {
    return {
      tier: 'unmatched',
      label: 'Unmatched Offer',
      confidencePct: confPct,
      reason: rawReason || `Supplier product "${offerProductName}" does not match CRM product "${crmProductName}"`,
    };
  }

  const crmTokens = normalizeTokens(`${crmProductName} ${crmSpecification || ''}`);
  const offerTokens = normalizeTokens(`${offerProductName} ${offerSpecification || ''}`);
  const crmSet = new Set(crmTokens);
  const offerSet = new Set(offerTokens);

  const missingInOffer = crmTokens.filter((t) => QUALIFIER_TOKENS.has(t) && !offerSet.has(t));
  const extraInOffer = offerTokens.filter((t) => QUALIFIER_TOKENS.has(t) && !crmSet.has(t));

  if (missingInOffer.length > 0 || extraInOffer.length > 0) {
    const parts: string[] = [];
    if (missingInOffer.length > 0) {
      parts.push(`CRM specifies [${[...new Set(missingInOffer)].join(', ')}] not in supplier offer`);
    }
    if (extraInOffer.length > 0) {
      parts.push(`Supplier specifies [${[...new Set(extraInOffer)].join(', ')}] not in CRM request`);
    }
    return {
      tier: 'possible_needs_review',
      label: 'Possible Match — Needs Review',
      confidencePct: confPct ?? 55,
      reason: rawReason ? `${rawReason}; ${parts.join('; ')}` : parts.join('; '),
    };
  }

  const cleanCrm = normalizeTokens(crmProductName).join(' ');
  const cleanOffer = normalizeTokens(offerProductName).join(' ');

  if (aiNeedsManualLink || cleanCrm !== cleanOffer) {
    return {
      tier: 'possible_needs_review',
      label: 'Possible Match — Needs Review',
      confidencePct: confPct ?? (cleanCrm === cleanOffer ? 75 : 70),
      reason:
        rawReason ||
        (aiNeedsManualLink
          ? 'AI flagged inquiry link as ambiguous — verify before accepting'
          : `Partial name match ("${offerProductName}" vs "${crmProductName}") — verify grade/spec`),
    };
  }

  return {
    tier: 'confirmed',
    label: 'Confirmed Match',
    confidencePct: confPct ?? 95,
    reason: rawReason || 'Exact product name and qualifier match',
  };
}

function toJakartaDayStr(input: string): string | null {
  const trimmed = input.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;
  const d = new Date(trimmed);
  if (Number.isNaN(d.getTime())) return null;
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta' }).format(d);
}

export function formatPricingDateJakarta(input?: string | null): string {
  if (!input) return '—';
  const dayStr = toJakartaDayStr(input);
  if (!dayStr) return '—';
  const d = new Date(`${dayStr}T00:00:00+07:00`);
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Jakarta',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  }).format(d);
}

/**
 * Compares supplier email date against original CRM inquiry received date.
 * Never alters or rejects old prices; flags when supplier quote predates inquiry.
 */
export function evaluateQuotationFreshness(params: {
  inquiryDate?: string | null;
  supplierEmailDate?: string | null;
}): QuotationFreshnessResult {
  const inquiryDay = params.inquiryDate ? toJakartaDayStr(params.inquiryDate) : null;
  const supplierDay = params.supplierEmailDate ? toJakartaDayStr(params.supplierEmailDate) : null;

  const inquiryDateFormatted = formatPricingDateJakarta(params.inquiryDate);
  const supplierDateFormatted = formatPricingDateJakarta(params.supplierEmailDate);

  if (!inquiryDay || !supplierDay) {
    return {
      isStale: false,
      daysBeforeInquiry: 0,
      inquiryDateFormatted,
      supplierDateFormatted,
      warningText: null,
    };
  }

  const inqMs = Date.parse(`${inquiryDay}T00:00:00Z`);
  const supMs = Date.parse(`${supplierDay}T00:00:00Z`);
  const diffDays = Math.round((inqMs - supMs) / 86_400_000);

  if (diffDays > 0) {
    return {
      isStale: true,
      daysBeforeInquiry: diffDays,
      inquiryDateFormatted,
      supplierDateFormatted,
      warningText: `Supplier quote (${supplierDateFormatted}) predates inquiry (${inquiryDateFormatted}) by ${diffDays} day${diffDays === 1 ? '' : 's'} — price needs reconfirmation`,
    };
  }

  return {
    isStale: false,
    daysBeforeInquiry: 0,
    inquiryDateFormatted,
    supplierDateFormatted,
    warningText: null,
  };
}
