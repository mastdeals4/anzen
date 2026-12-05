/**
 * Shared status and aging helpers for Anvi Sourcing Sheet & Pricing Overview.
 * Ensures dashboard counts and the Sourcing Sheet use identical definitions.
 */

export type AnviPriceStatus =
  | 'Price Pending'
  | 'Price Received — Awaiting COA'
  | 'Price Received — Awaiting MSDS'
  | 'Price Received — Other Documents Pending'
  | 'Price Received — Documents Complete'
  | 'Not Available';

export interface SourcingStatusRow {
  source_status?: string | null;
  source_type?: string | null;
  supplier_name?: string | null;
  supplier_country?: string | null;
  document_status?: string | null;
  kunal_price_status?: string | null;
  purchase_price?: number | null;
  price_ready?: boolean | null;
  quote_status?: string | null;
  pipeline_status?: string | null;
  last_sourcing_sent_at?: string | null;
  last_reminder_sent_at?: string | null;
  reminder_count?: number | null;
  coa_required?: boolean | null;
  coa_sent_at?: string | null;
  sample_required?: boolean | null;
  sample_sent_at?: string | null;
  agency_letter_required?: boolean | null;
  agency_letter_sent_at?: string | null;
  others_required?: boolean | null;
  others_sent_at?: string | null;
  remarks?: string | null;
  kunal_pricing_note?: string | null;
  has_pricing_option_price?: boolean;
  has_coa_doc?: boolean;
  has_msds_doc?: boolean;
}

export function isSentSourcingInquiry(row: SourcingStatusRow): boolean {
  return Boolean(row.last_sourcing_sent_at);
}

export function deriveSourcingRouteSimple(row: SourcingStatusRow): 'india' | 'china' | 'local' {
  const src = (row.source_type || '').trim().toLowerCase();
  if (src === 'china') return 'china';
  if (src === 'local') return 'local';
  if (src === 'india') return 'india';
  const country = (row.supplier_country || '').trim().toLowerCase();
  if (country === 'china') return 'china';
  if (country === 'local' || country === 'indonesia') return 'local';
  const supplier = (row.supplier_name || '').toLowerCase();
  if (supplier.includes('china')) return 'china';
  if (supplier.includes('local')) return 'local';
  return 'india';
}

export function hasReceivedSupplierPrice(row: SourcingStatusRow): boolean {
  if (row.source_status === 'unavailable') return false;
  return (
    row.kunal_price_status === 'entered' ||
    (row.purchase_price !== null && row.purchase_price !== undefined && Number(row.purchase_price) > 0) ||
    row.price_ready === true ||
    row.source_status === 'received' ||
    Boolean(row.has_pricing_option_price)
  );
}

export function isInquiryClosedOrWonLost(row: SourcingStatusRow): boolean {
  return (
    row.quote_status === 'won' ||
    row.quote_status === 'lost' ||
    row.pipeline_status === 'won' ||
    row.pipeline_status === 'lost'
  );
}

export function getAnviPriceStatus(row: SourcingStatusRow): AnviPriceStatus {
  if (row.source_status === 'unavailable') {
    return 'Not Available';
  }
  if (!hasReceivedSupplierPrice(row)) {
    return 'Price Pending';
  }

  const docStatus = (row.document_status || '').toLowerCase();
  const docsMarkedComplete = docStatus === 'received' || docStatus === 'not_required';

  const coaPending =
    !docsMarkedComplete &&
    row.coa_required !== false &&
    !row.coa_sent_at &&
    !row.has_coa_doc &&
    (docStatus === 'pending' || docStatus === 'partial' || row.coa_required === true);

  const msdsMentioned =
    `${row.remarks || ''} ${row.kunal_pricing_note || ''}`.toLowerCase().includes('msds');
  const msdsPending = !docsMarkedComplete && msdsMentioned && !row.has_msds_doc;

  const otherDocsPending =
    !docsMarkedComplete &&
    (Boolean(row.sample_required && !row.sample_sent_at) ||
      Boolean(row.agency_letter_required && !row.agency_letter_sent_at) ||
      Boolean(row.others_required && !row.others_sent_at) ||
      docStatus === 'pending' ||
      docStatus === 'partial');

  if (coaPending) return 'Price Received — Awaiting COA';
  if (msdsPending) return 'Price Received — Awaiting MSDS';
  if (otherDocsPending) return 'Price Received — Other Documents Pending';
  return 'Price Received — Documents Complete';
}

export function isAnviDocsPending(row: SourcingStatusRow): boolean {
  const status = getAnviPriceStatus(row);
  return (
    status === 'Price Received — Awaiting COA' ||
    status === 'Price Received — Awaiting MSDS' ||
    status === 'Price Received — Other Documents Pending'
  );
}

export function calculateOriginalSourcingAgingDays(lastSourcingSentAt: string | null | undefined): number {
  if (!lastSourcingSentAt) return 0;
  const sentKey = getJakartaDateKey(lastSourcingSentAt);
  const todayKey = getJakartaDateKey(new Date());
  const sentMs = Date.parse(`${sentKey}T00:00:00Z`);
  const todayMs = Date.parse(`${todayKey}T00:00:00Z`);
  if (!Number.isFinite(sentMs) || !Number.isFinite(todayMs)) return 0;
  return Math.max(0, Math.round((todayMs - sentMs) / 86400000));
}

export function getJakartaDateKey(dateInput: Date | string = new Date()): string {
  const d = typeof dateInput === 'string' ? new Date(dateInput) : dateInput;
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Jakarta',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(d);
}

export function isEligibleForDailyIndiaReminder(row: SourcingStatusRow, now: Date = new Date()): boolean {
  if (!isSentSourcingInquiry(row)) return false;
  if (deriveSourcingRouteSimple(row) !== 'india') return false;
  if (isInquiryClosedOrWonLost(row)) return false;
  if (row.source_status === 'unavailable') return false;
  if (hasReceivedSupplierPrice(row)) return false;
  // Do not send a reminder for an RFQ sent on the same Jakarta calendar day,
  // or if a reminder was already successfully sent on the same Jakarta calendar day.
  const todayJakarta = getJakartaDateKey(now);
  const sentDay = getJakartaDateKey(row.last_sourcing_sent_at!);
  if (sentDay >= todayJakarta) return false;
  if (row.last_reminder_sent_at) {
    const reminderDay = getJakartaDateKey(row.last_reminder_sent_at);
    if (reminderDay >= todayJakarta) return false;
  }
  return true;
}
