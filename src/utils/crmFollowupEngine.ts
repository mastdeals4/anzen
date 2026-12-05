export type ProductSalesStatus =
  | 'new'
  | 'sourcing'
  | 'price_pending'
  | 'quoted'
  | 'follow_up_due'
  | 'won'
  | 'lost';

export type PendingQuoteAgeBucket = 'all' | '1-3' | '4-7' | '8-15' | '15+';

export interface RawInquiryRecord {
  id: string;
  inquiry_number?: string | null;
  inquiry_date?: string | null;
  created_at?: string | null;
  company_name?: string | null;
  customer_id?: string | null;
  contact_person?: string | null;
  contact_email?: string | null;
  product_name?: string | null;
  specification?: string | null;
  quantity?: string | null;
  status?: string | null;
  pipeline_status?: string | null;
  quote_status?: string | null;
  quote_sent_at?: string | null;
  price_sent_at?: string | null;
  price_quoted?: boolean | null;
  price_quoted_date?: string | null;
  offered_price?: number | null;
  offered_price_currency?: string | null;
  quoted_price?: number | null;
  quoted_currency?: string | null;
  estimated_value?: number | null;
  price_ready?: boolean | null;
  source_status?: string | null;
  last_sourcing_sent_at?: string | null;
  last_contact_date?: string | null;
  last_reminder_sent_at?: string | null;
  next_follow_up?: string | null;
  assigned_to?: string | null;
  sales_member_id?: string | null;
  converted_to_order?: string | null;
  lost_at?: string | null;
  lost_reason?: string | null;
  lost_reason_code?: string | null;
  has_items?: boolean | null;
  canonical_inquiry_id?: string | null;
}

export interface RawInquiryItemRecord {
  id: string;
  parent_inquiry_id: string;
  inquiry_number?: string | null;
  product_name?: string | null;
  specification?: string | null;
  quantity?: string | null;
  status?: string | null;
  pipeline_stage?: string | null;
  quote_status?: string | null;
  quote_sent_at?: string | null;
  price_sent_at?: string | null;
  offered_price?: number | null;
  offered_price_currency?: string | null;
  won_at?: string | null;
  converted_to_order_id?: string | null;
  lost_at?: string | null;
  lost_reason?: string | null;
  lost_reason_code?: string | null;
  next_follow_up?: string | null;
  last_contact_date?: string | null;
  last_reminder_sent_at?: string | null;
  created_at?: string | null;
}

export interface ProductOpportunity {
  key: string; // `${inquiryId}` or `${inquiryId}:${itemId}`
  inquiryId: string;
  itemId: string | null;
  isChildItem: boolean;
  inquiryNumber: string;
  customerId: string | null;
  companyName: string;
  contactPerson: string | null;
  contactEmail: string | null;
  productName: string;
  specification: string | null;
  quantity: string | null;
  quotedPrice: number | null;
  quotedCurrency: string;
  estimatedValue: number | null;
  quoteSubmittedAt: string | null;
  quoteSubmittedDateJakarta: string | null;
  daysWaiting: number | null;
  salesStatus: ProductSalesStatus;
  assignedTo: string | null;
  assignedSalesName: string | null;
  lastFollowUpAt: string | null;
  lastCustomerCommunication: string | null;
  nextAction: string;
  nextFollowUpAt: string | null;
  convertedToOrderId: string | null;
  lostReason: string | null;
  lostAt: string | null;
}

export interface OwnerDashboardMetrics {
  totalInquiries: number;
  newInquiriesCount: number;
  quotedProductsCount: number;
  awaitingResponseCount: number;
  sentTodayCount: number;
  convertedProductsCount: number;
  lostProductsCount: number;
  conversionRatePct: number;
  aging: {
    days1to3: number;
    days4to7: number;
    days8to15: number;
    days15Plus: number;
  };
  attentionItems: ProductOpportunity[];
}

const JAKARTA_TZ = 'Asia/Jakarta';

/**
 * Format any date/timestamp into YYYY-MM-DD in Asia/Jakarta timezone.
 */
export function toJakartaDateStr(input: string | Date): string {
  const d = typeof input === 'string' ? new Date(input) : input;
  if (Number.isNaN(d.getTime())) return '';
  return new Intl.DateTimeFormat('en-CA', { timeZone: JAKARTA_TZ }).format(d);
}

/**
 * Format time as HH:mm in Asia/Jakarta timezone.
 */
export function toJakartaTimeStr(input: string | Date): string {
  const d = typeof input === 'string' ? new Date(input) : input;
  if (Number.isNaN(d.getTime())) return '';
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: JAKARTA_TZ,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(d);
}

/**
 * Compute integer calendar days elapsed between quoteSubmittedAt and referenceNow in Asia/Jakarta.
 * Returns null if quoteSubmittedAt is invalid/missing.
 */
export function computeDaysSinceSubmission(
  quoteSubmittedAt: string | null | undefined,
  referenceNow: string | Date = new Date()
): number | null {
  if (!quoteSubmittedAt) return null;
  const submittedStr = toJakartaDateStr(quoteSubmittedAt);
  const nowStr = toJakartaDateStr(referenceNow);
  if (!submittedStr || !nowStr) return null;

  const submittedUtc = Date.parse(`${submittedStr}T00:00:00Z`);
  const nowUtc = Date.parse(`${nowStr}T00:00:00Z`);
  if (Number.isNaN(submittedUtc) || Number.isNaN(nowUtc)) return null;

  return Math.max(0, Math.round((nowUtc - submittedUtc) / (24 * 60 * 60 * 1000)));
}

/**
 * Resolve the latest valid customer-facing quotation submission timestamp.
 * Drafts and internal sourcing timestamps are strictly excluded.
 */
export function getValidQuoteSubmittedAt(params: {
  quoteStatus?: string | null;
  status?: string | null;
  priceQuoted?: boolean | null;
  quoteSentAt?: string | null;
  priceSentAt?: string | null;
  priceQuotedDate?: string | null;
}): string | null {
  const qStatus = (params.quoteStatus || '').toLowerCase();
  const status = (params.status || '').toLowerCase();

  if (qStatus === 'draft') return null;

  const hasCustomerQuoteFlag =
    qStatus === 'sent' ||
    qStatus === 'won' ||
    qStatus === 'lost' ||
    status === 'price_quoted' ||
    params.priceQuoted === true;

  if (!hasCustomerQuoteFlag) return null;

  return params.quoteSentAt || params.priceSentAt || params.priceQuotedDate || null;
}

export function resolveProductSalesStatus(params: {
  quoteStatus?: string | null;
  status?: string | null;
  pipelineStatus?: string | null;
  convertedToOrderId?: string | null;
  quoteSubmittedAt: string | null;
  daysWaiting: number | null;
  priceReady?: boolean | null;
  sourceStatus?: string | null;
  lastSourcingSentAt?: string | null;
}): ProductSalesStatus {
  const qStatus = (params.quoteStatus || '').toLowerCase();
  const status = (params.status || '').toLowerCase();
  const pStatus = (params.pipelineStatus || '').toLowerCase();

  if (
    qStatus === 'won' ||
    status === 'won' ||
    pStatus === 'won' ||
    Boolean(params.convertedToOrderId)
  ) {
    return 'won';
  }

  if (qStatus === 'lost' || status === 'lost' || pStatus === 'lost') {
    return 'lost';
  }

  if (params.quoteSubmittedAt) {
    return (params.daysWaiting ?? 0) >= 1 ? 'follow_up_due' : 'quoted';
  }

  if (params.priceReady) {
    return 'price_pending';
  }

  const sStatus = (params.sourceStatus || '').toLowerCase();
  if (
    Boolean(params.lastSourcingSentAt) ||
    ['sent', 'waiting_reply', 'replied'].includes(sStatus)
  ) {
    return 'sourcing';
  }

  return 'new';
}

function deriveNextAction(
  status: ProductSalesStatus,
  daysWaiting: number | null,
  params?: { assignedTo?: string | null; nextFollowUpAt?: string | null }
): string {
  switch (status) {
    case 'won':
      return 'Order received';
    case 'lost':
      return 'Closed (Lost)';
    case 'follow_up_due': {
      const reasons: string[] = [];
      if (params?.nextFollowUpAt && new Date(params.nextFollowUpAt).getTime() < Date.now()) {
        reasons.push('Follow-up date overdue');
      }
      if (!params?.assignedTo) {
        reasons.push('No salesperson assigned');
      }
      if ((daysWaiting ?? 0) > 15) {
        reasons.push(`No customer response for ${daysWaiting} days`);
      } else if ((daysWaiting ?? 0) >= 8) {
        reasons.push(`Awaiting response (${daysWaiting}d)`);
      }
      if (reasons.length === 0 && !params?.nextFollowUpAt) {
        reasons.push('Follow up with customer');
      }
      return reasons[0] || 'Follow up with customer';
    }
    case 'quoted':
      return 'Quoted today — follow-up starts tomorrow';
    case 'price_pending':
      return 'Send quotation to customer';
    case 'sourcing':
      return 'Await supplier price';
    default:
      return 'Review & start sourcing';
  }
}

export function buildProductOpportunities(params: {
  inquiries: RawInquiryRecord[];
  inquiryItems?: RawInquiryItemRecord[];
  salesNameById?: Map<string, string>;
  lastCustomerEmailByInquiryId?: Map<string, string>;
  verifiedCustomerQuoteInquiryIds?: Set<string>;
  referenceNow?: string | Date;
}): ProductOpportunity[] {
  const {
    inquiries,
    inquiryItems = [],
    salesNameById = new Map<string, string>(),
    lastCustomerEmailByInquiryId = new Map<string, string>(),
    verifiedCustomerQuoteInquiryIds,
    referenceNow = new Date(),
  } = params;

  const itemsByParent = new Map<string, RawInquiryItemRecord[]>();
  for (const item of inquiryItems) {
    const list = itemsByParent.get(item.parent_inquiry_id) || [];
    list.push(item);
    itemsByParent.set(item.parent_inquiry_id, list);
  }

  const opportunities: ProductOpportunity[] = [];

  for (const inq of inquiries) {
    if (inq.canonical_inquiry_id) continue;
    const children = itemsByParent.get(inq.id) || [];
    const assignedId = inq.assigned_to || inq.sales_member_id || null;
    const assignedName = assignedId ? salesNameById.get(assignedId) || null : null;
    const lastEmailComm = lastCustomerEmailByInquiryId.get(inq.id) || null;
    const hasVerifiedQuoteEmail =
      !verifiedCustomerQuoteInquiryIds || verifiedCustomerQuoteInquiryIds.has(inq.id);

    if (children.length > 0) {
      for (const item of children) {
        const quoteSubmittedAt = hasVerifiedQuoteEmail
          ? getValidQuoteSubmittedAt({
              quoteStatus: item.quote_status,
              status: item.status,
              quoteSentAt: item.quote_sent_at,
              priceSentAt: item.price_sent_at,
            })
          : null;
        const daysWaiting = computeDaysSinceSubmission(quoteSubmittedAt, referenceNow);
        const salesStatus = resolveProductSalesStatus({
          quoteStatus: item.quote_status,
          status: item.status,
          pipelineStatus: item.pipeline_stage,
          convertedToOrderId: item.converted_to_order_id,
          quoteSubmittedAt,
          daysWaiting,
          priceReady: inq.price_ready,
          sourceStatus: inq.source_status,
          lastSourcingSentAt: inq.last_sourcing_sent_at,
        });

        opportunities.push({
          key: `${inq.id}:${item.id}`,
          inquiryId: inq.id,
          itemId: item.id,
          isChildItem: true,
          inquiryNumber: item.inquiry_number || inq.inquiry_number || '-',
          customerId: inq.customer_id || null,
          companyName: inq.company_name || 'Unknown Customer',
          contactPerson: inq.contact_person || null,
          contactEmail: inq.contact_email || null,
          productName: item.product_name || inq.product_name || 'Unnamed Product',
          specification: item.specification ?? inq.specification ?? null,
          quantity: item.quantity ?? inq.quantity ?? null,
          quotedPrice: item.offered_price ?? null,
          quotedCurrency: item.offered_price_currency || inq.offered_price_currency || 'USD',
          estimatedValue: null,
          quoteSubmittedAt,
          quoteSubmittedDateJakarta: quoteSubmittedAt ? toJakartaDateStr(quoteSubmittedAt) : null,
          daysWaiting,
          salesStatus,
          assignedTo: assignedId,
          assignedSalesName: assignedName,
          lastFollowUpAt: item.last_reminder_sent_at || null,
          lastCustomerCommunication:
            item.last_reminder_sent_at || item.last_contact_date || lastEmailComm || quoteSubmittedAt,
          nextAction: deriveNextAction(salesStatus, daysWaiting, {
            assignedTo: assignedId,
            nextFollowUpAt: item.next_follow_up || null,
          }),
          nextFollowUpAt: item.next_follow_up || null,
          convertedToOrderId: item.converted_to_order_id || null,
          lostReason: item.lost_reason || null,
          lostAt: item.lost_at || null,
        });
      }
      continue;
    }

    const quoteSubmittedAt = hasVerifiedQuoteEmail
      ? getValidQuoteSubmittedAt({
          quoteStatus: inq.quote_status,
          status: inq.status,
          priceQuoted: inq.price_quoted,
          quoteSentAt: inq.quote_sent_at,
          priceSentAt: inq.price_sent_at,
          priceQuotedDate: inq.price_quoted_date,
        })
      : null;
    const daysWaiting = computeDaysSinceSubmission(quoteSubmittedAt, referenceNow);
    const salesStatus = resolveProductSalesStatus({
      quoteStatus: inq.quote_status,
      status: inq.status,
      pipelineStatus: inq.pipeline_status,
      convertedToOrderId: inq.converted_to_order,
      quoteSubmittedAt,
      daysWaiting,
      priceReady: inq.price_ready,
      sourceStatus: inq.source_status,
      lastSourcingSentAt: inq.last_sourcing_sent_at,
    });

    opportunities.push({
      key: inq.id,
      inquiryId: inq.id,
      itemId: null,
      isChildItem: false,
      inquiryNumber: inq.inquiry_number || '-',
      customerId: inq.customer_id || null,
      companyName: inq.company_name || 'Unknown Customer',
      contactPerson: inq.contact_person || null,
      contactEmail: inq.contact_email || null,
      productName: inq.product_name || 'Unnamed Product',
      specification: inq.specification ?? null,
      quantity: inq.quantity ?? null,
      quotedPrice: inq.offered_price ?? inq.quoted_price ?? null,
      quotedCurrency: inq.offered_price_currency || inq.quoted_currency || 'USD',
      estimatedValue: inq.estimated_value ?? null,
      quoteSubmittedAt,
      quoteSubmittedDateJakarta: quoteSubmittedAt ? toJakartaDateStr(quoteSubmittedAt) : null,
      daysWaiting,
      salesStatus,
      assignedTo: assignedId,
      assignedSalesName: assignedName,
      lastFollowUpAt: inq.last_reminder_sent_at || null,
      lastCustomerCommunication:
        inq.last_reminder_sent_at || inq.last_contact_date || lastEmailComm || quoteSubmittedAt,
      nextAction: deriveNextAction(salesStatus, daysWaiting, {
        assignedTo: assignedId,
        nextFollowUpAt: inq.next_follow_up || null,
      }),
      nextFollowUpAt: inq.next_follow_up || null,
      convertedToOrderId: inq.converted_to_order || null,
      lostReason: inq.lost_reason || null,
      lostAt: inq.lost_at || null,
    });
  }

  return opportunities;
}

export function matchesAgeBucket(
  daysWaiting: number | null,
  bucket: PendingQuoteAgeBucket
): boolean {
  if (daysWaiting === null || daysWaiting < 1) return false;
  switch (bucket) {
    case '1-3':
      return daysWaiting >= 1 && daysWaiting <= 3;
    case '4-7':
      return daysWaiting >= 4 && daysWaiting <= 7;
    case '8-15':
      return daysWaiting >= 8 && daysWaiting <= 15;
    case '15+':
      return daysWaiting > 15;
    case 'all':
    default:
      return true;
  }
}

export function getPendingQuotationsRegister(params: {
  opportunities: ProductOpportunity[];
  ageBucket?: PendingQuoteAgeBucket;
  assignedTo?: string;
  search?: string;
  sortBy?: 'days_desc' | 'days_asc' | 'value_desc' | 'date_desc';
}): ProductOpportunity[] {
  const {
    opportunities,
    ageBucket = 'all',
    assignedTo = 'all',
    search = '',
    sortBy = 'days_desc',
  } = params;

  const q = search.trim().toLowerCase();

  const filtered = opportunities.filter((opp) => {
    if (opp.salesStatus === 'won' || opp.salesStatus === 'lost') return false;
    if (!opp.quoteSubmittedAt) return false;
    // Follow-up register starts from the day after quotation submission (daysWaiting >= 1)
    if (!matchesAgeBucket(opp.daysWaiting, ageBucket)) return false;
    if (assignedTo !== 'all' && opp.assignedTo !== assignedTo) return false;
    if (q) {
      const hay = `${opp.companyName} ${opp.productName} ${opp.inquiryNumber} ${opp.assignedSalesName || ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  return filtered.sort((a, b) => {
    if (sortBy === 'days_asc') return (a.daysWaiting ?? 0) - (b.daysWaiting ?? 0);
    if (sortBy === 'value_desc') {
      return (b.estimatedValue ?? b.quotedPrice ?? 0) - (a.estimatedValue ?? a.quotedPrice ?? 0);
    }
    if (sortBy === 'date_desc') {
      return (b.quoteSubmittedAt || '').localeCompare(a.quoteSubmittedAt || '');
    }
    return (b.daysWaiting ?? 0) - (a.daysWaiting ?? 0);
  });
}

export function computeOwnerDashboardMetrics(params: {
  inquiries: RawInquiryRecord[];
  opportunities: ProductOpportunity[];
  assignedTo?: string;
}): OwnerDashboardMetrics {
  const { inquiries, opportunities, assignedTo = 'all' } = params;

  const scopedInquiries =
    assignedTo === 'all'
      ? inquiries
      : inquiries.filter((i) => (i.assigned_to || i.sales_member_id) === assignedTo);

  const scopedOpps =
    assignedTo === 'all'
      ? opportunities
      : opportunities.filter((o) => o.assignedTo === assignedTo);

  let newInquiriesCount = 0;
  let quotedProductsCount = 0;
  let awaitingResponseCount = 0;
  let sentTodayCount = 0;
  let convertedProductsCount = 0;
  let lostProductsCount = 0;

  let days1to3 = 0;
  let days4to7 = 0;
  let days8to15 = 0;
  let days15Plus = 0;

  const attentionItems: ProductOpportunity[] = [];

  for (const opp of scopedOpps) {
    if (opp.salesStatus === 'won') {
      convertedProductsCount++;
      quotedProductsCount++;
      continue;
    }
    if (opp.salesStatus === 'lost') {
      lostProductsCount++;
      if (opp.quoteSubmittedAt) quotedProductsCount++;
      continue;
    }
    if (opp.quoteSubmittedAt) {
      quotedProductsCount++;
      awaitingResponseCount++;
      const days = opp.daysWaiting ?? 0;
      if (days === 0) {
        sentTodayCount++;
      } else if (days <= 3) {
        days1to3++;
      } else if (days <= 7) {
        days4to7++;
        attentionItems.push(opp);
      } else if (days <= 15) {
        days8to15++;
        attentionItems.push(opp);
      } else {
        days15Plus++;
        attentionItems.push(opp);
      }
      if (days >= 1 && days <= 3 && (!opp.assignedTo || (opp.estimatedValue ?? 0) >= 5000)) {
        attentionItems.push(opp);
      }
      continue;
    }

    // Not yet quoted
    newInquiriesCount++;
  }

  attentionItems.sort((a, b) => (b.daysWaiting ?? 0) - (a.daysWaiting ?? 0));

  const conversionRatePct =
    quotedProductsCount > 0
      ? Math.round((convertedProductsCount / quotedProductsCount) * 1000) / 10
      : 0;

  return {
    totalInquiries: scopedInquiries.length,
    newInquiriesCount,
    quotedProductsCount,
    awaitingResponseCount,
    sentTodayCount,
    convertedProductsCount,
    lostProductsCount,
    conversionRatePct,
    aging: {
      days1to3,
      days4to7,
      days8to15,
      days15Plus,
    },
    attentionItems: attentionItems.slice(0, 15),
  };
}

export interface FollowUpHistoryEntry {
  sequenceNumber: number;
  sentAt: string;
  dateFormatted: string;
  dateTimeFormatted: string;
  subject: string;
  toEmails: string[];
  gmailMessageId: string | null;
  gmailThreadId: string | null;
  emailActivityId: string | null;
  sentByName: string | null;
}

export function formatFollowUpDateJakarta(input: string | Date): string {
  const d = input instanceof Date ? input : new Date(input);
  if (Number.isNaN(d.getTime())) return '—';
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Jakarta',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  }).format(d);
}

export function formatFollowUpDateTimeJakarta(input: string | Date): string {
  const d = input instanceof Date ? input : new Date(input);
  if (Number.isNaN(d.getTime())) return '—';
  const datePart = formatFollowUpDateJakarta(d);
  const timePart = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Jakarta',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(d);
  return `${datePart}, ${timePart} WIB`;
}

/**
 * Builds deduplicated per-inquiry follow-up reminder history from existing
 * crm_inquiry_timeline, crm_activity_logs, and crm_email_activities records.
 * Never counts initial "Quotation email sent" emails or failed/draft sends,
 * and prevents the same Gmail message from being counted more than once.
 */
export function buildFollowUpHistoryByInquiry(params: {
  timelineRows?: Array<{
    id?: string;
    inquiry_id?: string | null;
    event_title?: string | null;
    event_description?: string | null;
    related_email_id?: string | null;
    performed_by?: string | null;
    event_timestamp?: string | null;
    created_at?: string | null;
  }>;
  activityLogRows?: Array<{
    id?: string;
    inquiry_id?: string | null;
    activity_title?: string | null;
    activity_description?: string | null;
    activity_date?: string | null;
    created_by?: string | null;
    created_at?: string | null;
  }>;
  emailActivities?: Array<{
    id: string;
    inquiry_id?: string | null;
    email_type?: string | null;
    subject?: string | null;
    to_email?: string[] | null;
    sent_date?: string | null;
    gmail_message_id?: string | null;
    gmail_thread_id?: string | null;
    created_by?: string | null;
  }>;
  senderNameById?: Map<string, string>;
}): Map<string, FollowUpHistoryEntry[]> {
  const {
    timelineRows = [],
    activityLogRows = [],
    emailActivities = [],
    senderNameById = new Map<string, string>(),
  } = params;

  const emailById = new Map(emailActivities.map((e) => [e.id, e]));
  const rawByInquiry = new Map<
    string,
    Array<{
      dedupeKey: string;
      sentAt: string;
      sentMs: number;
      subject: string;
      toEmails: string[];
      gmailMessageId: string | null;
      gmailThreadId: string | null;
      emailActivityId: string | null;
      sentByName: string | null;
    }>
  >();

  const addCandidate = (
    inquiryId: string,
    cand: {
      dedupeKey: string;
      sentAt: string;
      subject: string;
      toEmails: string[];
      gmailMessageId: string | null;
      gmailThreadId: string | null;
      emailActivityId: string | null;
      sentByName: string | null;
    }
  ) => {
    const sentMs = new Date(cand.sentAt).getTime();
    if (Number.isNaN(sentMs)) return;
    const list = rawByInquiry.get(inquiryId) || [];
    const alreadyExists = list.some((existing) => {
      if (existing.dedupeKey === cand.dedupeKey) return true;
      if (cand.gmailMessageId && existing.gmailMessageId) {
        return existing.gmailMessageId === cand.gmailMessageId;
      }
      if (cand.emailActivityId && existing.emailActivityId) {
        return existing.emailActivityId === cand.emailActivityId;
      }
      // Fallback only when at least one record lacks a distinct Gmail/email ID
      // (e.g. matching crm_activity_logs against crm_inquiry_timeline for the same send)
      return Math.abs(existing.sentMs - sentMs) <= 60_000;
    });
    if (!alreadyExists) {
      list.push({ ...cand, sentMs });
      rawByInquiry.set(inquiryId, list);
    }
  };

  for (const t of timelineRows) {
    if (!t.inquiry_id || t.event_title !== 'Follow-up reminder email sent') continue;
    const linkedEmail = t.related_email_id ? emailById.get(t.related_email_id) : undefined;
    if (linkedEmail && linkedEmail.email_type && linkedEmail.email_type !== 'sent') {
      continue;
    }
    const sentAt = linkedEmail?.sent_date || t.event_timestamp || t.created_at;
    if (!sentAt) continue;

    const gmailMsgId = linkedEmail?.gmail_message_id || null;
    const emailId = t.related_email_id || null;
    const subjectRaw =
      linkedEmail?.subject ||
      (t.event_description || '').replace(/^Subject:\s*/i, '').trim() ||
      'Follow-up reminder';
    const actorId = linkedEmail?.created_by || t.performed_by || null;
    const dedupeKey = gmailMsgId
      ? `gmail:${gmailMsgId}`
      : emailId
        ? `email:${emailId}`
        : `ts:${Math.floor(new Date(sentAt).getTime() / 60_000)}`;

    addCandidate(t.inquiry_id, {
      dedupeKey,
      sentAt,
      subject: subjectRaw,
      toEmails: Array.isArray(linkedEmail?.to_email) ? linkedEmail.to_email : [],
      gmailMessageId: gmailMsgId,
      gmailThreadId: linkedEmail?.gmail_thread_id || null,
      emailActivityId: emailId,
      sentByName: actorId ? senderNameById.get(actorId) || null : null,
    });
  }

  for (const log of activityLogRows) {
    if (!log.inquiry_id || log.activity_title !== 'Follow-up reminder email sent') continue;
    const sentAt = log.activity_date || log.created_at;
    if (!sentAt) continue;
    const subjectRaw =
      (log.activity_description || '').replace(/^Subject:\s*/i, '').trim() ||
      'Follow-up reminder';
    addCandidate(log.inquiry_id, {
      dedupeKey: `ts:${Math.floor(new Date(sentAt).getTime() / 60_000)}`,
      sentAt,
      subject: subjectRaw,
      toEmails: [],
      gmailMessageId: null,
      gmailThreadId: null,
      emailActivityId: null,
      sentByName: log.created_by ? senderNameById.get(log.created_by) || null : null,
    });
  }

  const result = new Map<string, FollowUpHistoryEntry[]>();
  for (const [inquiryId, items] of rawByInquiry.entries()) {
    items.sort((a, b) => a.sentMs - b.sentMs);
    result.set(
      inquiryId,
      items.map((item, idx) => ({
        sequenceNumber: idx + 1,
        sentAt: item.sentAt,
        dateFormatted: formatFollowUpDateJakarta(item.sentAt),
        dateTimeFormatted: formatFollowUpDateTimeJakarta(item.sentAt),
        subject: item.subject,
        toEmails: item.toEmails,
        gmailMessageId: item.gmailMessageId,
        gmailThreadId: item.gmailThreadId,
        emailActivityId: item.emailActivityId,
        sentByName: item.sentByName,
      }))
    );
  }
  return result;
}
