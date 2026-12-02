/**
 * Canonical Supplier / Offered Make & Original Requested Make helpers.
 *
 * Commercial convention:
 * - Each pricing option has ONE commercial offered identity: `Supplier`
 *   (stored canonically in `crm_inquiry_pricing_options.offered_make`, while
 *   `supplier` is retained in DB for backward compatibility & email provenance).
 * - The customer's originally requested manufacturer (`requested_make`) is
 *   preserved separately from offered alternatives and never overwritten.
 */

const GENERIC_MAKE_VALUES = new Set([
  '',
  '-',
  'na',
  'n/a',
  'any',
  'any make',
  'any supplier',
  'tbd',
  'none',
]);

export function normalizeMakeName(name: string | null | undefined): string {
  return (name || '')
    .trim()
    .toLowerCase()
    .replace(/\b(pvt\.?|ltd\.?|inc\.?|co\.?|corp\.?|pharma(?:ceuticals?)?|chem(?:icals?)?|india)\b/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export function isGenericMakeValue(name: string | null | undefined): boolean {
  const cleaned = (name || '').trim().toLowerCase();
  return GENERIC_MAKE_VALUES.has(cleaned);
}

/**
 * Resolves the single canonical offered Supplier for a pricing option without
 * discarding legacy `supplier` data, and detects genuine conflicts when both
 * `offered_make` and `supplier` are populated with different values.
 */
export function resolveCanonicalOfferedSupplier(opt: {
  offered_make?: string | null;
  supplier?: string | null;
}): {
  value: string;
  hasConflict: boolean;
  legacyOfferedMake: string;
  legacySupplier: string;
} {
  const offered = (opt.offered_make || '').trim();
  const legacySup = (opt.supplier || '').trim();

  const hasConflict =
    Boolean(offered && legacySup) &&
    normalizeMakeName(offered) !== normalizeMakeName(legacySup) &&
    !legacySup.includes('@'); // ignore email-address provenance

  return {
    value: offered || legacySup,
    hasConflict,
    legacyOfferedMake: offered,
    legacySupplier: legacySup,
  };
}

/**
 * Derives whether an offered Supplier matches the customer's original
 * Requested Make or is an Alternative Make, without mutating either value.
 */
export function classifyOfferVsRequestedMake(
  requestedMake: string | null | undefined,
  offeredSupplier: string | null | undefined
): 'requested' | 'alternative' | 'unspecified' {
  if (isGenericMakeValue(requestedMake) || isGenericMakeValue(offeredSupplier)) {
    return 'unspecified';
  }
  const reqNorm = normalizeMakeName(requestedMake);
  const offNorm = normalizeMakeName(offeredSupplier);
  if (!reqNorm || !offNorm) return 'unspecified';
  if (reqNorm === offNorm || reqNorm.includes(offNorm) || offNorm.includes(reqNorm)) {
    return 'requested';
  }
  return 'alternative';
}

/**
 * Extracts the customer's original requested manufacturer from an inquiry,
 * checking explicit `requested_make`, `Requested Make:` / `Make:` in remarks,
 * or `supplier_name` (only if `supplier_name` is not already one of the offered options).
 */
export function extractRequestedMakeFromInquiry(
  inq: {
    requested_make?: string | null;
    supplier_name?: string | null;
    remarks?: string | null;
  },
  offeredSuppliers: string[] = []
): string {
  const explicit = (inq.requested_make || '').trim();
  if (explicit && !isGenericMakeValue(explicit)) return explicit;

  const remarksText = (inq.remarks || '').trim();
  const reqMatch = remarksText.match(/(?:requested\s*make|make)\s*:\s*([^,;\n|]+)/i);
  if (reqMatch?.[1]) {
    const val = reqMatch[1].trim();
    if (val && !isGenericMakeValue(val)) return val;
  }

  const supName = (inq.supplier_name || '').trim();
  if (supName && !isGenericMakeValue(supName)) {
    const supNorm = normalizeMakeName(supName);
    const matchesOffered = offeredSuppliers.some((o) => {
      const oNorm = normalizeMakeName(o);
      return Boolean(oNorm && supNorm && oNorm === supNorm);
    });
    if (!matchesOffered) {
      return supName;
    }
  }

  return '';
}

/**
 * Preserves `Requested Make: <value>` inside `remarks` (internal-only) so
 * updating `crm_inquiries.supplier_name` to an active alternative Supplier
 * never erases the customer's original requested manufacturer.
 */
export function preserveRequestedMakeInRemarks(
  existingRemarks: string | null | undefined,
  requestedMake: string | null | undefined
): string | null {
  const req = (requestedMake || '').trim();
  const base = (existingRemarks || '').trim();
  if (!req || isGenericMakeValue(req)) return base || null;
  if (/(?:requested\s*make|make)\s*:/i.test(base)) {
    return base;
  }
  return base ? `${base} | Requested Make: ${req}` : `Requested Make: ${req}`;
}
