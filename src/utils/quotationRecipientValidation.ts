import { isInternalGroupEmail } from './duplicateQuoteDetection';

export interface QuotationRecipientInquiryInput {
  id?: string;
  company_name?: string | null;
  contact_email?: string | null;
  crm_contact_email?: string | null;
  additional_contact_emails?: string[] | null;
  customer_email?: string | null;
  /** Exact sender email from the linked crm_email_inbox / email_inquiry_links (customer_inquiry) record */
  source_email_from?: string | null;
  source_email_from_name?: string | null;
  /** Authorised intermediary / forwarding handler email explicitly linked to this inquiry */
  intermediary_email?: string | null;
  intermediary_name?: string | null;
}

export interface InquiryRecipientAuthorizationResult {
  authorized: boolean;
  reason: 'customer_contact' | 'linked_intermediary' | 'unauthorised';
  matchedRecipients: string[];
  customerEmails: string[];
  intermediaryEmails: string[];
}

export function normalizeRecipientEmail(raw: string | null | undefined): string {
  const trimmed = String(raw || '').trim().toLowerCase();
  const bracketMatch = trimmed.match(/<([^>]+)>/);
  return (bracketMatch ? bracketMatch[1] : trimmed).trim();
}

export function parseRecipientEmailList(recipients: Array<string | null | undefined> | string | null | undefined): string[] {
  if (!recipients) return [];
  const items = Array.isArray(recipients) ? recipients : [recipients];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of items) {
    if (!entry) continue;
    for (const part of String(entry).split(/[,;]+/)) {
      const addr = normalizeRecipientEmail(part);
      if (addr.includes('@') && !seen.has(addr)) {
        seen.add(addr);
        out.push(addr);
      }
    }
  }
  return out;
}

/**
 * Extracts verified non-internal end-customer email addresses for a single inquiry.
 */
export function extractVerifiedCustomerEmails(inq: QuotationRecipientInquiryInput): Set<string> {
  const out = new Set<string>();
  const candidates = [
    ...parseRecipientEmailList(inq.contact_email),
    ...parseRecipientEmailList(inq.crm_contact_email),
    ...parseRecipientEmailList(inq.customer_email),
    ...(Array.isArray(inq.additional_contact_emails)
      ? parseRecipientEmailList(inq.additional_contact_emails)
      : []),
  ];
  for (const addr of candidates) {
    if (!isInternalGroupEmail(addr)) {
      out.add(addr);
    }
  }
  return out;
}

/**
 * Extracts the exact linked original inquiry sender / authorised intermediary email(s)
 * for a single inquiry. Never infers or whitelists by domain.
 */
export function extractLinkedIntermediaryEmails(inq: QuotationRecipientInquiryInput): Set<string> {
  const out = new Set<string>();
  const candidates = [
    ...parseRecipientEmailList(inq.source_email_from),
    ...parseRecipientEmailList(inq.intermediary_email),
  ];
  for (const addr of candidates) {
    out.add(addr);
  }
  return out;
}

/**
 * Evaluates whether outbound To recipients are authorised for a specific inquiry:
 * - Matches a verified non-internal end-customer contact for that inquiry, OR
 * - Matches the exact sender of the original inquiry email linked to that inquiry
 *   (e.g., an authorised intermediary like aanvi@anzen.co.in handling PT Mahakam Beta Farma).
 * Never whitelists internal domains globally.
 */
export function evaluateInquiryQuotationAuthorization(
  toRecipients: Array<string | null | undefined> | string,
  inquiry: QuotationRecipientInquiryInput
): InquiryRecipientAuthorizationResult {
  const normalizedTo = parseRecipientEmailList(toRecipients);
  const customerEmailsSet = extractVerifiedCustomerEmails(inquiry);
  const intermediaryEmailsSet = extractLinkedIntermediaryEmails(inquiry);

  const matchedCustomer = normalizedTo.filter((addr) => customerEmailsSet.has(addr));
  if (matchedCustomer.length > 0) {
    return {
      authorized: true,
      reason: 'customer_contact',
      matchedRecipients: matchedCustomer,
      customerEmails: Array.from(customerEmailsSet),
      intermediaryEmails: Array.from(intermediaryEmailsSet),
    };
  }

  const matchedIntermediary = normalizedTo.filter((addr) => intermediaryEmailsSet.has(addr));
  if (matchedIntermediary.length > 0) {
    return {
      authorized: true,
      reason: 'linked_intermediary',
      matchedRecipients: matchedIntermediary,
      customerEmails: Array.from(customerEmailsSet),
      intermediaryEmails: Array.from(intermediaryEmailsSet),
    };
  }

  return {
    authorized: false,
    reason: 'unauthorised',
    matchedRecipients: [],
    customerEmails: Array.from(customerEmailsSet),
    intermediaryEmails: Array.from(intermediaryEmailsSet),
  };
}
