import { supabase } from '../lib/supabase';
import { invalidateCrmInquiriesCache } from '../components/crm/inquiries/useCrmInquiries';

export interface SyncCrmPricePatchParams {
  inquiryId: string;
  canonicalInquiryId?: string | null;
  patch: Record<string, unknown>;
  currentInquiry?: {
    supplier_name?: string | null;
    requested_make?: string | null;
    purchase_price_currency?: string | null;
    offered_price_currency?: string | null;
    quote_status?: string | null;
    source_status?: string | null;
    kunal_price_status?: string | null;
    price_ready?: boolean | null;
  };
  userId?: string | null;
}

/**
 * Keeps `crm_inquiry_pricing_options` and `crm_inquiries` status flags synchronized
 * whenever P.Price (`purchase_price`) or O.Price (`offered_price`) is edited in CRM Inquiries.
 * Preserves existing supplier, make, currency, FX, and other supplier options.
 */
export async function syncCrmPriceEditToPricingOptions(
  params: SyncCrmPricePatchParams
): Promise<void> {
  const { inquiryId, canonicalInquiryId, patch, currentInquiry, userId } = params;
  const hasPPrice = Object.prototype.hasOwnProperty.call(patch, 'purchase_price');
  const hasOPrice = Object.prototype.hasOwnProperty.call(patch, 'offered_price');
  if (!hasPPrice && !hasOPrice) {
    invalidateCrmInquiriesCache();
    return;
  }

  const targetId = canonicalInquiryId || inquiryId;
  const now = new Date().toISOString();

  const pVal = hasPPrice && patch.purchase_price != null ? Number(patch.purchase_price) : null;
  const oVal = hasOPrice && patch.offered_price != null ? Number(patch.offered_price) : null;
  const pCurr = String(patch.purchase_price_currency || currentInquiry?.purchase_price_currency || 'USD');
  const oCurr = String(patch.offered_price_currency || currentInquiry?.offered_price_currency || 'USD');

  // 1. Sync inquiry status flags cleanly without clobbering quote_status='sent'
  const statusPatch: Record<string, unknown> = { updated_at: now };
  if (hasPPrice && pVal !== null && pVal > 0) {
    if (!currentInquiry?.source_status || currentInquiry.source_status === 'not_sent' || currentInquiry.source_status === 'waiting_reply') {
      statusPatch.source_status = 'received';
    }
  }
  if (hasOPrice && oVal !== null && oVal > 0) {
    statusPatch.kunal_price_status = 'entered';
    statusPatch.price_ready = true;
  }
  if (Object.keys(statusPatch).length > 1) {
    await supabase.from('crm_inquiries').update(statusPatch).eq('id', inquiryId);
  }

  // 2. Reconcile authoritative selected option in crm_inquiry_pricing_options
  const { data: existingOpts } = await supabase
    .from('crm_inquiry_pricing_options')
    .select('id, source_price, source_currency, landed_cost_usd, selling_price, selling_currency, is_selected, supplier, offered_make')
    .eq('inquiry_id', targetId)
    .order('is_selected', { ascending: false })
    .order('created_at', { ascending: true });

  const selectedOpt = (existingOpts || []).find((o: any) => o.is_selected) || (existingOpts || [])[0];

  if (selectedOpt) {
    const optUpdate: Record<string, unknown> = { updated_at: now };
    if (hasPPrice) {
      optUpdate.landed_cost_usd = pVal;
      if (selectedOpt.source_price == null || selectedOpt.source_currency === 'USD') {
        optUpdate.source_price = pVal;
        optUpdate.source_currency = pCurr;
      }
    }
    if (hasOPrice) {
      optUpdate.selling_price = oVal;
      optUpdate.selling_currency = oCurr;
      optUpdate.include_in_customer_quote = Boolean(oVal && oVal > 0);
    }
    await supabase
      .from('crm_inquiry_pricing_options')
      .update(optUpdate)
      .eq('id', selectedOpt.id);
  } else {
    const fallbackMake = currentInquiry?.requested_make || currentInquiry?.supplier_name || null;
    await supabase.from('crm_inquiry_pricing_options').insert({
      inquiry_id: targetId,
      source_type: 'india',
      source_channel: 'manual',
      supplier: currentInquiry?.supplier_name || fallbackMake,
      offered_make: fallbackMake,
      source_price: pVal,
      source_currency: pCurr,
      landed_cost_usd: pVal,
      selling_price: oVal,
      selling_currency: oCurr,
      include_in_customer_quote: Boolean(oVal && oVal > 0),
      is_selected: true,
      created_by: userId || null,
      created_at: now,
      updated_at: now,
    });
  }

  invalidateCrmInquiriesCache();
}
