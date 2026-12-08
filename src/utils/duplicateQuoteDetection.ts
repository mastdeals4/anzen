export interface DuplicateQuoteCandidateRow {
  id: string;
  inquiryId?: string | null;
  inquiryNumber: string;
  customerName: string;
  productName: string;
  quantity: string;
  status: string;
  actionReason?: string | null;
  quotePrice?: number | null;
  quoteCurrency?: string | null;
  emailDate?: string | null;
  inquiryReceivedDate?: string | null;
}

export interface OutboundEmailActivity {
  inquiry_id: string | null;
  email_type?: string | null;
  from_email?: string | null;
  to_email?: string[] | string | null;
  cc_email?: string[] | string | null;
  bcc_email?: string[] | string | null;
  subject?: string | null;
}

const INTERNAL_GROUP_DOMAINS = [
  'avira.co.id',
  'anzen.co.in',
  'shubham.co.in',
  'sapharmajaya.co.id',
];

export function normalizeCustomerKey(name: string | null | undefined): string {
  return (name || '')
    .toLowerCase()
    .replace(/\b(pt|cv|tbk|ltd|pvt|inc|corp)\b\.?/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export function normalizeProductKey(name: string | null | undefined): string {
  return (name || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '');
}

export function normalizeQuantityKey(qty: string | null | undefined): string {
  return (qty || '')
    .toLowerCase()
    .replace(/[^a-z0-9.]+/g, '');
}

function toEmailList(val: string[] | string | null | undefined): string[] {
  if (!val) return [];
  if (Array.isArray(val)) return val.map(e => String(e || '').trim().toLowerCase()).filter(Boolean);
  return String(val)
    .split(/[,;]+/)
    .map(e => e.trim().toLowerCase())
    .filter(Boolean);
}

export function isInternalGroupEmail(email: string): boolean {
  const match = email.toLowerCase().match(/@([a-z0-9.-]+)$/);
  if (!match) return false;
  const domain = match[1];
  return INTERNAL_GROUP_DOMAINS.some(d => domain === d || domain.endsWith(`.${d}`));
}

export function classifyCustomerQuoteDelivery(
  activities: OutboundEmailActivity[] | undefined,
  authorizedIntermediaryEmails?: Set<string>
): 'confirmed' | 'internal_only' | 'none' {
  if (!activities || activities.length === 0) return 'none';
  const outbound = activities.filter(a => (a.email_type || 'sent').toLowerCase() === 'sent');
  if (outbound.length === 0) return 'none';

  // Exclude supplier RFQ requests (Pricing Request ...) when checking customer quote delivery
  const quoteEmails = outbound.filter(
    a => !String(a.subject || '').trim().toLowerCase().startsWith('pricing request')
  );
  if (quoteEmails.length === 0) return 'none';

  for (const email of quoteEmails) {
    const recipients = [
      ...toEmailList(email.to_email),
      ...toEmailList(email.cc_email),
      ...toEmailList(email.bcc_email),
    ];
    if (
      recipients.some(
        addr =>
          addr.includes('@') &&
          (!isInternalGroupEmail(addr) || Boolean(authorizedIntermediaryEmails?.has(addr)))
      )
    ) {
      return 'confirmed';
    }
  }
  return 'internal_only';
}

export function applyDuplicateQuotedDetection<T extends DuplicateQuoteCandidateRow>(
  rows: T[],
  activitiesByInquiryId: Record<string, OutboundEmailActivity[]> = {},
  maxGapDays = 14
): T[] {
  const completedRows = rows.filter(
    r => r.status === 'Completed' && r.inquiryId && r.quotePrice != null && r.quotePrice > 0
  );
  if (completedRows.length === 0) return rows;

  return rows.map(row => {
    if (row.status !== 'Ready to Quote' || !row.inquiryId) return row;

    const custKey = normalizeCustomerKey(row.customerName);
    const prodKey = normalizeProductKey(row.productName);
    const qtyKey = normalizeQuantityKey(row.quantity);
    if (!custKey || !prodKey) return row;

    const rowDateMs = Date.parse(row.inquiryReceivedDate || row.emailDate || '');

    const match = completedRows.find(other => {
      if (other.id === row.id || other.inquiryId === row.inquiryId) return false;
      if (normalizeCustomerKey(other.customerName) !== custKey) return false;
      if (normalizeProductKey(other.productName) !== prodKey) return false;

      const otherQty = normalizeQuantityKey(other.quantity);
      if (qtyKey && otherQty && qtyKey !== otherQty) return false;

      const otherDateMs = Date.parse(other.inquiryReceivedDate || other.emailDate || '');
      if (Number.isFinite(rowDateMs) && Number.isFinite(otherDateMs)) {
        const diffDays = Math.abs(rowDateMs - otherDateMs) / 86400000;
        if (diffDays > maxGapDays) return false;
      }
      return true;
    });

    if (!match || !match.inquiryId) return row;

    const delivery = classifyCustomerQuoteDelivery(activitiesByInquiryId[match.inquiryId]);
    const priceLabel = `${match.quoteCurrency || 'USD'} ${Number(match.quotePrice).toFixed(2)}`;
    const reason =
      delivery === 'confirmed'
        ? `Duplicate of ${match.inquiryNumber} (${priceLabel} sent to customer)`
        : delivery === 'internal_only'
          ? `Possible duplicate of ${match.inquiryNumber} (${priceLabel} — quote sent only to internal/group email, verify customer delivery)`
          : `Possible duplicate of ${match.inquiryNumber} (${priceLabel} saved — verify customer delivery)`;

    return {
      ...row,
      status: 'Needs Review',
      actionReason: reason,
    };
  });
}
