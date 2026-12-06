export interface PurchasePriceIndicatorInquiry {
  id?: string | null;
  canonical_inquiry_id?: string | null;
  accepted_pricing_option_id?: string | null;
  purchase_price?: number | string | null;
}

export interface PurchasePriceIndicatorOption {
  id?: string | null;
  inquiry_id?: string | null;
  source_price?: number | string | null;
  landed_cost_usd?: number | string | null;
  is_selected?: boolean | null;
  is_accepted?: boolean | null;
}

function toPositiveNumber(value: number | string | null | undefined): number | null {
  if (value === null || value === undefined || value === '') return null;
  const num = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(num) && num > 0 ? num : null;
}

/**
 * Returns true only when a valid positive supplier purchase price has been
 * received and saved on the inquiry (or on its selected/accepted supplier
 * pricing option, including canonical inquiry relationships).
 *
 * Intentionally ignores O.Price (offered_price), quote_status, and price_sent_at
 * so P.Price and O.Price remain strictly separate concepts.
 */
export function isPurchasePriceReceived(
  inquiry: PurchasePriceIndicatorInquiry,
  pricingOptions?: PurchasePriceIndicatorOption[] | null
): boolean {
  if (toPositiveNumber(inquiry.purchase_price) !== null) {
    return true;
  }

  if (!Array.isArray(pricingOptions) || pricingOptions.length === 0) {
    return false;
  }

  const validInquiryIds = new Set(
    [inquiry.id, inquiry.canonical_inquiry_id].filter((v): v is string => Boolean(v))
  );

  return pricingOptions.some((opt) => {
    if (!opt) return false;

    // Respect inquiry / canonical inquiry ownership when inquiry_id is present
    if (validInquiryIds.size > 0 && opt.inquiry_id && !validInquiryIds.has(opt.inquiry_id)) {
      return false;
    }
    if (validInquiryIds.size > 0 && !opt.inquiry_id) {
      return false;
    }

    const isAuthoritativeOption = Boolean(
      opt.is_selected ||
      opt.is_accepted ||
      (inquiry.accepted_pricing_option_id && opt.id === inquiry.accepted_pricing_option_id)
    );
    if (!isAuthoritativeOption) {
      return false;
    }

    return (
      toPositiveNumber(opt.landed_cost_usd) !== null ||
      toPositiveNumber(opt.source_price) !== null
    );
  });
}
