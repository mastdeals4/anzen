import {
  calculateFCL,
  type FCLInput,
  type FCLPackingType,
  type PricingConfig,
} from '../services/pricingService';
import type { ParsedSourceRow } from '../services/sourceReplyParser';

export interface ExtractedSupplierOffer {
  id: string;
  offeredMake: string;
  alternateMake: string;
  supplierName: string;
  supplierContact: string;
  sourcePrice: number | null;
  sourceCurrency: 'INR' | 'USD';
  priceUnit: string;
  remark: string;
}

export interface ExtractedSupplierProduct {
  id: string;
  productName: string;
  itemCode: string;
  inquiryNumber: string;
  aceerpNo: string;
  requestedMake: string;
  specification: string;
  quantity: string;
  unit: string;
  deliveryDate: string;
  quotationValidity: string;
  offers: ExtractedSupplierOffer[];
}

export interface OfferCalculatorOverrides {
  containerType?: '20ft' | '40ft';
  packingType?: FCLPackingType;
  effectiveInrRate?: number;
  indiaMarginPct?: number;
  freightUsdPerKg?: number;
  dutyPct?: number;
  insurancePct?: number;
  clearanceUsd?: number;
  indonesiaMarginPct?: number;
  quotePriceOverride?: number | null;
}

export interface OfferCalculatorResult {
  purchasePriceUsdPerKg: number | null;
  landedCostUsd: number | null;
  suggestedQuoteUsd: number | null;
  quotePrice: number | null;
  totalQuoteAmount: number | null;
  needsReview: boolean;
  breakdown: Record<string, number> | null;
}

/**
 * Returns true if a string looks like a currency/price token (e.g. "INR 160/-", "Rs 175", "$12.50/kg")
 * rather than an actual pharmaceutical product name.
 */
export function isPriceLikeText(text: string | null | undefined): boolean {
  const s = (text || '').trim();
  if (!s) return true;
  if (/^(inr|rs\.?|usd|\$|eur|€)\s*[\d,]+(?:\.\d+)?\s*(?:\/-|\s*\/\s*(?:kg|g|gm|mt|t|ton|pc|pcs))?$/i.test(s)) {
    return true;
  }
  if (/^[\d,]+(?:\.\d+)?\s*\/-$/i.test(s)) {
    return true;
  }
  return false;
}

function normalizeProductKey(name: string): string {
  return name
    .toLowerCase()
    .replace(/\b(usp|bp|ep|ip|nf|ph\.?\s*eur|grade)\b/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function parsePriceMatchesFromText(text: string): Array<{
  makeOrSupplier: string;
  price: number;
  currency: 'INR' | 'USD';
  unit: string;
  rawLine: string;
}> {
  const results: Array<{
    makeOrSupplier: string;
    price: number;
    currency: 'INR' | 'USD';
    unit: string;
    rawLine: string;
  }> = [];
  const lines = (text || '').split(/\r?\n/);

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    // Match patterns like:
    // "S Kant - INR 175/-", "Offer 1: S Kant — INR 175/kg", "Prachin Pharmachem: Rs. 160", "USD 12.50/kg"
    const priceMatch = line.match(
      /(?:^|[:\-–—\s(])(INR|Rs\.?|USD|\$)\s*([\d,]+(?:\.\d+)?)\s*(?:\/-)?(?:\s*(?:per|\/)\s*(kg|kgs|g|gm|mt|t|ton|tons|pcs|pack))?/i
    );
    if (!priceMatch) continue;

    const rawCurr = priceMatch[1].toUpperCase();
    const currency: 'INR' | 'USD' = rawCurr === 'USD' || rawCurr === '$' ? 'USD' : 'INR';
    const price = parseFloat(priceMatch[2].replace(/,/g, ''));
    if (!Number.isFinite(price) || price <= 0) continue;

    const unit = (priceMatch[3] || 'kg').toUpperCase();
    // Extract make/supplier label from before the price match
    const beforePrice = line.slice(0, priceMatch.index ?? 0).trim();
    const cleanedLabel = beforePrice
      .replace(/^(?:offer\s*\d+|option\s*\d+|\d+[.)]|[-*•])\s*[:\-–—]?\s*/i, '')
      .replace(/^(?:make|brand|manufacturer|supplier|rate|price)\s*[:\-–—]\s*/i, '')
      .replace(/[:\-–—]+$/, '')
      .trim();

    if (cleanedLabel && !isPriceLikeText(cleanedLabel)) {
      results.push({
        makeOrSupplier: cleanedLabel,
        price,
        currency,
        unit,
        rawLine: line,
      });
    } else if (results.length === 0 || line.length < 80) {
      results.push({
        makeOrSupplier: '',
        price,
        currency,
        unit,
        rawLine: line,
      });
    }
  }

  return results;
}

function extractInlineHeaderField(text: string, labelPattern: RegExp): string {
  const lines = (text || '').split(/\r?\n/);
  for (const line of lines) {
    const m = line.match(labelPattern);
    if (m?.[1]) {
      const val = m[1].trim();
      if (val && !isPriceLikeText(val)) return val;
    }
  }
  return '';
}

/**
 * Normalizes AI-parsed supplier rows + raw email text into grouped products,
 * ensuring multiple makes/prices for one product become multiple offers under
 * that single product (and never treating "INR 160/-" as a product name).
 */
export function buildSupplierQuotationDrafts(params: {
  parsedRows: ParsedSourceRow[];
  emailSubject: string;
  emailBody: string;
  fromEmail: string;
  fromName: string;
}): {
  products: ExtractedSupplierProduct[];
  supplierName: string;
  supplierContact: string;
} {
  const { parsedRows, emailSubject, emailBody, fromEmail, fromName } = params;
  const combinedText = `${emailSubject || ''}\n${emailBody || ''}`;

  const fallbackSpec =
    extractInlineHeaderField(combinedText, /^(?:spec(?:ification)?|grade)\s*[:\-–—]\s*(.+)$/i) ||
    (combinedText.match(/\b(USP|BP|EP|IP|NF|FCC)\b/i)?.[1]?.toUpperCase() ?? '');
  const fallbackQty =
    extractInlineHeaderField(combinedText, /^(?:qty|quantity)\s*[:\-–—]\s*(.+)$/i) ||
    (combinedText.match(/\b(\d+(?:\.\d+)?\s*(?:MT|T|KG|KGS|GM|G|TON|TONS))\b/i)?.[1] ?? '');
  const fallbackDelivery = extractInlineHeaderField(
    combinedText,
    /^(?:delivery(?:\s*date)?|etd|lead\s*time)\s*[:\-–—]\s*(.+)$/i
  );
  const fallbackValidity = extractInlineHeaderField(
    combinedText,
    /^(?:validity|quote\s*validity|valid\s*(?:till|until))\s*[:\-–—]\s*(.+)$/i
  );
  const fallbackInqNum =
    (combinedText.match(/\b(INQ-\d{2,4}-\d+)\b/i)?.[1] || '').toUpperCase();
  const fallbackAceRef =
    (combinedText.match(/\b(ACE[-\s]?\d{2,4}[-\s]?\d+)\b/i)?.[1] || '').toUpperCase();

  const headerProduct =
    extractInlineHeaderField(combinedText, /^(?:product(?:\s*name)?|item|material)\s*[:\-–—]\s*(.+)$/i) ||
    parsedRows.find((r) => r.product_name && !isPriceLikeText(r.product_name))?.product_name?.trim() ||
    '';

  const supplierName = (fromName || fromEmail || '').trim();
  const supplierContact = (fromEmail || '').trim();

  const grouped = new Map<string, ExtractedSupplierProduct>();

  const ensureGroup = (rawName: string, row?: ParsedSourceRow): ExtractedSupplierProduct => {
    const cleanName = !isPriceLikeText(rawName) ? rawName.trim() : headerProduct;
    const key = normalizeProductKey(cleanName) || 'product-1';
    const existing = grouped.get(key);
    if (existing) {
      if (!existing.specification && (row?.specification || row?.grade)) {
        existing.specification = (row.specification || row.grade || '').trim();
      }
      if (!existing.quantity && row?.quantity) {
        existing.quantity = String(row.quantity).trim();
      }
      if (!existing.inquiryNumber && row?.inquiry_number) {
        existing.inquiryNumber = String(row.inquiry_number).trim();
      }
      if (!existing.aceerpNo && row?.aceerp_no) {
        existing.aceerpNo = String(row.aceerp_no).trim();
      }
      return existing;
    }

    const created: ExtractedSupplierProduct = {
      id: `sp-${grouped.size + 1}-${Date.now()}`,
      productName: cleanName,
      itemCode: '',
      inquiryNumber: (row?.inquiry_number || fallbackInqNum || '').trim(),
      aceerpNo: (row?.aceerp_no || fallbackAceRef || '').trim(),
      requestedMake: (row?.preferred_manufacturer || '').trim(),
      specification: (row?.specification || row?.grade || fallbackSpec || '').trim(),
      quantity: (row?.quantity || fallbackQty || '').trim(),
      unit: (row?.unit || 'KG').trim(),
      deliveryDate: (row?.delivery || row?.lead_time || fallbackDelivery || '').trim(),
      quotationValidity: fallbackValidity,
      offers: [],
    };
    grouped.set(key, created);
    return created;
  };

  for (const row of parsedRows) {
    const group = ensureGroup(row.product_name, row);
    const makeLabel = (row.offered_make || '').trim();
    const hasPrice = row.source_price !== null && Number(row.source_price) > 0;
    if (!hasPrice && !makeLabel) continue;

    const dup = group.offers.some(
      (o) =>
        o.sourcePrice === (row.source_price ?? null) &&
        o.offeredMake.toLowerCase() === makeLabel.toLowerCase()
    );
    if (!dup) {
      group.offers.push({
        id: `offer-${group.offers.length + 1}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        offeredMake: makeLabel,
        alternateMake: '',
        supplierName: supplierName || makeLabel,
        supplierContact,
        sourcePrice: row.source_price !== null ? Number(row.source_price) : null,
        sourceCurrency: row.source_currency === 'USD' ? 'USD' : 'INR',
        priceUnit: (row.unit || 'KG').toUpperCase(),
        remark: (row.remark || '').trim(),
      });
    }
  }

  // Fallback / enrichment from raw email body lines (catches multiple offers like
  // "S Kant - INR 175/-" and "Prachin Pharmachem - INR 160/-" when AI missed one)
  const textOffers = parsePriceMatchesFromText(emailBody);
  if (textOffers.length > 0) {
    const primaryGroup =
      grouped.values().next().value || ensureGroup(headerProduct);
    for (const to of textOffers) {
      const exists = primaryGroup.offers.some(
        (o) =>
          o.sourcePrice === to.price &&
          o.sourceCurrency === to.currency &&
          (!to.makeOrSupplier ||
            o.offeredMake.toLowerCase().includes(to.makeOrSupplier.toLowerCase()) ||
            to.makeOrSupplier.toLowerCase().includes(o.offeredMake.toLowerCase()))
      );
      if (!exists) {
        primaryGroup.offers.push({
          id: `offer-${primaryGroup.offers.length + 1}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          offeredMake: to.makeOrSupplier,
          alternateMake: '',
          supplierName: supplierName || to.makeOrSupplier,
          supplierContact,
          sourcePrice: to.price,
          sourceCurrency: to.currency,
          priceUnit: to.unit,
          remark: to.rawLine,
        });
      }
    }
  }

  if (grouped.size === 0) {
    ensureGroup(headerProduct);
  }

  const products = Array.from(grouped.values()).map((prod) => {
    if (prod.offers.length === 0) {
      prod.offers.push({
        id: `offer-1-${Date.now()}`,
        offeredMake: '',
        alternateMake: '',
        supplierName,
        supplierContact,
        sourcePrice: null,
        sourceCurrency: 'INR',
        priceUnit: prod.unit || 'KG',
        remark: '',
      });
    }
    return prod;
  });

  return { products, supplierName, supplierContact };
}

/**
 * Calculates Landed Cost, Suggested Quote, and Total Quote for a single supplier
 * offer using the canonical FCL pricing engine (`calculateFCL` in pricingService.ts).
 */
export function calculateSupplierOfferPricing(
  offer: Pick<ExtractedSupplierOffer, 'sourcePrice' | 'sourceCurrency'>,
  quantityStr: string,
  config: PricingConfig,
  overrides?: OfferCalculatorOverrides
): OfferCalculatorResult {
  if (offer.sourcePrice === null || offer.sourcePrice <= 0) {
    return {
      purchasePriceUsdPerKg: null,
      landedCostUsd: null,
      suggestedQuoteUsd: null,
      quotePrice: overrides?.quotePriceOverride ?? null,
      totalQuoteAmount: null,
      needsReview: true,
      breakdown: null,
    };
  }

  const containerType = overrides?.containerType || '20ft';
  const packingType = overrides?.packingType || 'mixed';
  const indiaMarginPct = overrides?.indiaMarginPct ?? 4.0;
  const freightUsdPerKg = overrides?.freightUsdPerKg ?? 0.08;
  const dutyPct = overrides?.dutyPct ?? 4.0;
  const insurancePct = overrides?.insurancePct ?? 0.1;
  const indonesiaMarginPct = overrides?.indonesiaMarginPct ?? 4.0;
  const clearanceUsd = overrides?.clearanceUsd ?? (config.fcl[containerType]?.clearance || 1100);

  // Convert tonnage quantities (e.g. "26T" / "26 MT") into KG for FCL calculation
  const rawQty = String(quantityStr || '').trim();
  const numericQty = parseFloat(rawQty.replace(/[^0-9.]/g, ''));
  const isTons = /\b\d+(?:\.\d+)?\s*(?:t|mt|ton|tons)\b/i.test(rawQty);
  const sellingQtyKg =
    Number.isFinite(numericQty) && numericQty > 0
      ? isTons
        ? numericQty * 1000
        : numericQty
      : 12000;

  const rowConfig: PricingConfig = JSON.parse(JSON.stringify(config));
  rowConfig.fcl[containerType].clearance = clearanceUsd;
  if (overrides?.effectiveInrRate && overrides.effectiveInrRate > 0) {
    rowConfig.general.inr_usd_mode = 'manual';
    rowConfig.general.inr_usd_manual_rate = overrides.effectiveInrRate;
  }

  const fclInput: FCLInput = {
    purchase_currency: offer.sourceCurrency,
    purchase_price: offer.sourceCurrency === 'USD' ? offer.sourcePrice : 0,
    inr_price: offer.sourceCurrency === 'INR' ? offer.sourcePrice : 0,
    india_margin_percent: indiaMarginPct,
    indonesia_margin_percent: indonesiaMarginPct,
    freight_type: 'usd_per_kg',
    freight_value: freightUsdPerKg,
    insurance_percent: insurancePct,
    duty_percent: dutyPct,
    container_type: containerType,
    packing_type: packingType,
    selling_quantity: sellingQtyKg,
  };

  const res = calculateFCL(fclInput, rowConfig, 16000);
  if (res.is_zero) {
    return {
      purchasePriceUsdPerKg: null,
      landedCostUsd: null,
      suggestedQuoteUsd: null,
      quotePrice: overrides?.quotePriceOverride ?? null,
      totalQuoteAmount: null,
      needsReview: true,
      breakdown: null,
    };
  }

  const finalQuote =
    overrides?.quotePriceOverride !== undefined &&
    overrides?.quotePriceOverride !== null &&
    overrides.quotePriceOverride > 0
      ? overrides.quotePriceOverride
      : null;

  return {
    purchasePriceUsdPerKg: Math.round(res.purchase_price_usd * 100) / 100,
    landedCostUsd: Math.round(res.landed_cost_per_kg_usd * 100) / 100,
    suggestedQuoteUsd: Math.round(res.final_price_per_kg_usd * 100) / 100,
    quotePrice: finalQuote,
    totalQuoteAmount: finalQuote ? Math.round(finalQuote * sellingQtyKg * 100) / 100 : null,
    needsReview: false,
    breakdown: res.breakdown,
  };
}
