import { toJakartaDateStr, type ProductOpportunity } from './crmFollowupEngine';
import { isAutomatedSystemAddress, isBounceOrNotificationMessage } from './resolveInquiryReplyContext';
import { extractEmailAddresses } from './gmailReplyAll';

export interface SalesMemberRow {
  id: string;
  name: string;
  email?: string | null;
  user_id?: string | null;
}

export interface UserProfileRow {
  id: string;
  full_name?: string | null;
  email?: string | null;
  role?: string | null;
}

export interface UnifiedSalesActivityItem {
  id: string;
  source: 'crm_activity' | 'email' | 'whatsapp';
  channel: 'Call' | 'Meeting' | 'Email' | 'WhatsApp' | 'Note';
  direction?: 'inbound' | 'outbound' | 'internal';
  status: 'completed' | 'scheduled';
  timestamp: string;
  dateJakarta: string;
  companyName: string;
  customerId: string | null;
  crmContactId: string | null;
  inquiryId: string | null;
  contactPerson: string | null;
  participantEmails: string[];
  subject: string;
  notes: string;
  outcome: string | null;
  salesUserId: string | null;
  salesMemberId: string | null;
  salespersonName: string;
  dedupeKey?: string;
}

export interface SalespersonPerformanceRow {
  key: string;
  salesMemberId: string | null;
  userId: string | null;
  name: string;
  companiesContacted: number;
  callsLogged: number;
  meetingsCompleted: number;
  pendingActions: number;
  activities: UnifiedSalesActivityItem[];
}

export interface TargetCompanyRow {
  key: string;
  customerId: string | null;
  crmContactId: string | null;
  companyName: string;
  contactPerson: string | null;
  contactEmail: string | null;
  assignedSalesName: string;
  lastActualContactAt: string | null;
  lastActualContactDate: string | null;
  daysSinceLastContact: number | null;
  needsAttention: boolean;
  inquiryCount: number;
  pendingInquiryCount: number;
  nextAction: string;
}

export interface IdentityBridge {
  memberIdToUserId: Map<string, string>;
  userIdToMemberId: Map<string, string>;
  nameByAnyId: Map<string, string>;
}

const INTERNAL_DOMAINS = new Set([
  'avira.co.id',
  'anzen.co.in',
  'anzen.in',
  'lunkad.com',
  'sapharmajaya.co.id',
  'aavia.co.id',
]);

const KNOWN_SUPPLIER_DOMAINS = new Set(['shubham.co.in']);

const SUPPLIER_SUBJECT_RE = /^(pricing request|india rfq|china rfq|sourcing\b|re:\s*sourcing\b|re:\s*pricing request)/i;

function isInternalOrSupplierEmail(params: {
  fromEmail?: string | null;
  toEmails?: string[] | null;
  subject?: string | null;
  gmailMessageId?: string | null;
  gmailThreadId?: string | null;
  supplierThreadOrMsgIds?: ReadonlySet<string>;
}): boolean {
  if (params.gmailMessageId && params.supplierThreadOrMsgIds?.has(params.gmailMessageId)) return true;
  if (params.gmailThreadId && params.supplierThreadOrMsgIds?.has(params.gmailThreadId)) return true;
  if (params.subject && SUPPLIER_SUBJECT_RE.test(params.subject.trim())) return true;
  if (isBounceOrNotificationMessage({ from: params.fromEmail, subject: params.subject })) return true;

  const fromAddr = extractEmailAddresses(params.fromEmail)[0]?.toLowerCase() || '';
  // kunal@avira.co.id is used for India/China supplier RFQs
  if (fromAddr === 'kunal@avira.co.id') return true;

  const toAddrs = (params.toEmails || []).flatMap((e) => extractEmailAddresses(e)).map((e) => e.toLowerCase());
  if (toAddrs.length === 0) return true;
  if (toAddrs.every((e) => isAutomatedSystemAddress(e))) return true;

  const hasExternalCustomerRecipient = toAddrs.some((addr) => {
    const domain = addr.split('@')[1] || '';
    return domain && !INTERNAL_DOMAINS.has(domain) && !KNOWN_SUPPLIER_DOMAINS.has(domain);
  });

  return !hasExternalCustomerRecipient;
}

/**
 * Exact user-to-salesperson identity mapping.
 * Only maps sales_team_members <-> user_profiles via explicit user_id or exact email.
 * Never guesses via ambiguous first name or generic role.
 */
export function buildSalesIdentityBridge(
  salesMembers: SalesMemberRow[],
  userProfiles: UserProfileRow[]
): IdentityBridge {
  const memberIdToUserId = new Map<string, string>();
  const userIdToMemberId = new Map<string, string>();
  const nameByAnyId = new Map<string, string>();

  for (const u of userProfiles) {
    if (u.full_name) nameByAnyId.set(u.id, u.full_name);
    else if (u.email) nameByAnyId.set(u.id, u.email);
  }
  for (const m of salesMembers) {
    nameByAnyId.set(m.id, m.name);
  }

  for (const m of salesMembers) {
    let matchedUser: UserProfileRow | undefined;
    if (m.user_id) {
      matchedUser = userProfiles.find((u) => u.id === m.user_id);
    }
    if (!matchedUser && m.email) {
      matchedUser = userProfiles.find(
        (u) => (u.email || '').trim().toLowerCase() === m.email!.trim().toLowerCase()
      );
    }
    if (matchedUser) {
      memberIdToUserId.set(m.id, matchedUser.id);
      userIdToMemberId.set(matchedUser.id, m.id);
    }
  }

  return { memberIdToUserId, userIdToMemberId, nameByAnyId };
}

export function buildUnifiedActivities(params: {
  crmActivities: any[];
  emailActivities: any[];
  convMessages: any[];
  supplierThreadOrMsgIds?: ReadonlySet<string>;
  bridge: IdentityBridge;
  customerNameById: Map<string, string>;
  contactById: Map<string, { company_name?: string | null; email?: string | null; contact_person?: string | null }>;
  contactByEmail: Map<string, { id: string; company_name?: string | null }>;
  inquiryById: Map<string, any>;
}): UnifiedSalesActivityItem[] {
  const {
    crmActivities,
    emailActivities,
    convMessages,
    supplierThreadOrMsgIds,
    bridge,
    customerNameById,
    contactById,
    contactByEmail,
    inquiryById,
  } = params;

  const items: UnifiedSalesActivityItem[] = [];
  const seenExternalIds = new Set<string>();

  // 1. crm_activities (calls, meetings, notes)
  for (const a of crmActivities) {
    const type = String(a.activity_type || '').toLowerCase();
    const channel: UnifiedSalesActivityItem['channel'] =
      type === 'call' ? 'Call' : type === 'meeting' || type === 'video_call' ? 'Meeting' : 'Note';
    const ts = a.is_completed ? (a.completed_at || a.follow_up_date || a.created_at) : (a.follow_up_date || a.created_at);
    if (!ts) continue;

    const contactObj = Array.isArray(a.crm_contacts) ? a.crm_contacts[0] : a.crm_contacts;
    const mappedContact = a.customer_id ? contactById.get(a.customer_id) : null;
    const inq = a.inquiry_id ? inquiryById.get(a.inquiry_id) : null;
    const companyName =
      contactObj?.company_name ||
      mappedContact?.company_name ||
      (a.customer_id ? customerNameById.get(a.customer_id) : null) ||
      inq?.company_name ||
      'Customer';

    const userId = a.created_by || null;
    const memberId = userId ? bridge.userIdToMemberId.get(userId) || null : null;

    items.push({
      id: `act-${a.id}`,
      source: 'crm_activity',
      channel,
      direction: 'outbound',
      status: a.is_completed ? 'completed' : 'scheduled',
      timestamp: ts,
      dateJakarta: toJakartaDateStr(ts),
      companyName,
      customerId: inq?.customer_id || (customerNameById.has(a.customer_id) ? a.customer_id : null),
      crmContactId: mappedContact ? a.customer_id : null,
      inquiryId: a.inquiry_id || null,
      contactPerson: contactObj?.contact_person || mappedContact?.contact_person || inq?.contact_person || null,
      participantEmails: mappedContact?.email ? [mappedContact.email.toLowerCase()] : [],
      subject: a.subject || channel,
      notes: a.description || '',
      outcome: null,
      salesUserId: userId,
      salesMemberId: memberId,
      salespersonName: (userId && bridge.nameByAnyId.get(userId)) || 'Sales Team',
    });
  }

  // 2. crm_email_activities (ONLY verified customer-facing sent emails; exclude supplier RFQs & bounces)
  for (const e of emailActivities) {
    if (e.email_type !== 'sent' || !e.sent_date) continue;
    if (e.gmail_message_id) seenExternalIds.add(String(e.gmail_message_id));

    const toList: string[] = Array.isArray(e.to_email) ? e.to_email : e.to_email ? [e.to_email] : [];
    if (
      isInternalOrSupplierEmail({
        fromEmail: e.from_email,
        toEmails: toList,
        subject: e.subject,
        gmailMessageId: e.gmail_message_id,
        gmailThreadId: e.gmail_thread_id,
        supplierThreadOrMsgIds,
      })
    ) {
      continue;
    }

    const toEmailsLower = toList.flatMap((x) => extractEmailAddresses(x)).map((x) => x.toLowerCase());
    const inq = e.inquiry_id ? inquiryById.get(e.inquiry_id) : null;
    const contactFromId = e.contact_id ? contactById.get(e.contact_id) : null;
    const contactFromEmail = toEmailsLower.map((addr) => contactByEmail.get(addr)).find(Boolean) || null;

    const companyName =
      inq?.company_name ||
      contactFromId?.company_name ||
      contactFromEmail?.company_name ||
      toEmailsLower[0] ||
      'Customer Email';

    const userId = e.created_by || null;
    const memberId = userId ? bridge.userIdToMemberId.get(userId) || null : null;

    items.push({
      id: `email-${e.id}`,
      source: 'email',
      channel: 'Email',
      direction: 'outbound',
      status: 'completed',
      timestamp: e.sent_date,
      dateJakarta: toJakartaDateStr(e.sent_date),
      companyName,
      customerId: inq?.customer_id || null,
      crmContactId: e.contact_id || contactFromEmail?.id || inq?.crm_contact_id || null,
      inquiryId: e.inquiry_id || null,
      contactPerson: inq?.contact_person || contactFromId?.contact_person || null,
      participantEmails: toEmailsLower,
      subject: e.subject || 'Sent Email',
      notes: toList.length > 0 ? `To: ${toList.join(', ')}` : '',
      outcome: null,
      salesUserId: userId,
      salesMemberId: memberId,
      salespersonName: (userId && bridge.nameByAnyId.get(userId)) || 'Unattributed',
      dedupeKey: e.gmail_message_id || undefined,
    });
  }

  // 3. enquiry_conversation_messages (WhatsApp + customer emails not already in crm_email_activities)
  for (const m of convMessages) {
    if (m.external_message_id && seenExternalIds.has(String(m.external_message_id))) {
      continue;
    }
    const ts = m.received_or_sent_at || m.created_at;
    if (!ts) continue;

    const conv = Array.isArray(m.enquiry_conversations) ? m.enquiry_conversations[0] : m.enquiry_conversations;
    const chLower = String(m.channel || conv?.channel || '').toLowerCase();
    const channel: UnifiedSalesActivityItem['channel'] = chLower === 'whatsapp' ? 'WhatsApp' : 'Email';

    if (channel === 'Email') {
      if (
        isInternalOrSupplierEmail({
          fromEmail: m.sender_address,
          toEmails: Array.isArray(m.recipient_addresses) ? m.recipient_addresses : [],
          subject: m.subject,
          gmailMessageId: m.external_message_id,
          supplierThreadOrMsgIds,
        })
      ) {
        continue;
      }
    }

    const custId = conv?.customer_id || null;
    const crmContactId = conv?.crm_contact_id || null;
    const mappedContact = crmContactId ? contactById.get(crmContactId) : null;
    const companyName =
      (custId ? customerNameById.get(custId) : null) ||
      mappedContact?.company_name ||
      conv?.title ||
      m.sender_name ||
      m.sender_address ||
      'Conversation';

    const userId = m.actor_id || null;
    const memberId = userId ? bridge.userIdToMemberId.get(userId) || null : null;

    items.push({
      id: `msg-${m.id}`,
      source: channel === 'WhatsApp' ? 'whatsapp' : 'email',
      channel,
      direction: m.direction === 'inbound' ? 'inbound' : 'outbound',
      status: 'completed',
      timestamp: ts,
      dateJakarta: toJakartaDateStr(ts),
      companyName,
      customerId: custId,
      crmContactId,
      inquiryId: null,
      contactPerson: m.sender_name || mappedContact?.contact_person || null,
      participantEmails: m.sender_address ? [String(m.sender_address).toLowerCase()] : [],
      subject: m.subject || (channel === 'WhatsApp' ? 'WhatsApp Message' : 'Email'),
      notes: (m.body_text || '').slice(0, 140),
      outcome: null,
      salesUserId: userId,
      salesMemberId: memberId,
      salespersonName:
        (userId && bridge.nameByAnyId.get(userId)) ||
        (m.direction === 'inbound' ? 'Customer' : 'Unattributed'),
    });
  }

  items.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
  return items;
}

export function computeSalesTeamPerformance(params: {
  userProfiles: UserProfileRow[];
  bridge: IdentityBridge;
  activitiesInRange: UnifiedSalesActivityItem[];
  tasks: any[];
  pendingOpps: ProductOpportunity[];
}): SalespersonPerformanceRow[] {
  const { userProfiles, bridge, activitiesInRange, tasks, pendingOpps } = params;

  const roster = userProfiles.filter((u) => {
    const r = (u.role || '').toLowerCase();
    return r === 'sales' || r === 'admin' || r === 'manager';
  });

  const rows: SalespersonPerformanceRow[] = [];
  for (const u of roster) {
    const memberId = bridge.userIdToMemberId.get(u.id) || null;
    const personActs = activitiesInRange.filter((a) => a.salesUserId === u.id);

    const contactedCompanies = new Set<string>();
    let callsLogged = 0;
    let meetingsCompleted = 0;

    for (const a of personActs) {
      if (a.status === 'completed' && a.direction !== 'inbound' && a.companyName) {
        contactedCompanies.add(a.companyName.toLowerCase());
      }
      if (a.channel === 'Call' && a.status === 'completed') callsLogged++;
      if (a.channel === 'Meeting' && a.status === 'completed') meetingsCompleted++;
    }

    const openTaskIds = new Set<string>();
    for (const t of tasks) {
      if (t.status === 'completed' || t.is_deleted) continue;
      const assigned: string[] = Array.isArray(t.assigned_users) ? t.assigned_users : [];
      if (assigned.includes(u.id) || (memberId && assigned.includes(memberId))) {
        openTaskIds.add(t.id);
      }
    }

    const openQuotes = pendingOpps.filter((o) => o.assignedTo === u.id).length;

    rows.push({
      key: u.id,
      salesMemberId: memberId,
      userId: u.id,
      name: u.full_name || u.email || 'Salesperson',
      companiesContacted: contactedCompanies.size,
      callsLogged,
      meetingsCompleted,
      pendingActions: openTaskIds.size + openQuotes,
      activities: personActs,
    });
  }

  return rows.sort(
    (a, b) =>
      b.companiesContacted + b.callsLogged + b.meetingsCompleted -
      (a.companiesContacted + a.callsLogged + a.meetingsCompleted)
  );
}

export function computeTargetCompanies(params: {
  assignments: any[];
  inquiries: any[];
  opportunities: ProductOpportunity[];
  activities: UnifiedSalesActivityItem[];
  historicalConversations?: any[];
  bridge: IdentityBridge;
  referenceNow?: Date;
}): TargetCompanyRow[] {
  const {
    assignments,
    inquiries,
    opportunities,
    activities,
    historicalConversations = [],
    bridge,
    referenceNow = new Date(),
  } = params;
  const todayStr = toJakartaDateStr(referenceNow);
  const todayUtc = Date.parse(`${todayStr}T00:00:00Z`);

  const seen = new Set<string>();
  const rows: TargetCompanyRow[] = [];

  for (const a of assignments) {
    const cust = Array.isArray(a.customers) ? a.customers[0] : a.customers;
    const contact = Array.isArray(a.crm_contacts) ? a.crm_contacts[0] : a.crm_contacts;
    const companyName = cust?.company_name || contact?.company_name;
    if (!companyName) continue;

    const dedupe = `${companyName.toLowerCase()}::${a.sales_member_id || ''}`;
    if (seen.has(dedupe)) continue;
    seen.add(dedupe);

    const companyLower = companyName.toLowerCase();
    const contactEmailLower = contact?.email ? String(contact.email).trim().toLowerCase() : null;

    const companyInqs = inquiries.filter(
      (i) =>
        (a.customer_id && i.customer_id === a.customer_id) ||
        (a.crm_contact_id && i.crm_contact_id === a.crm_contact_id) ||
        (i.company_name || '').toLowerCase() === companyLower
    );
    const pendingInqCount = companyInqs.filter(
      (i) => !['won', 'lost'].includes(String(i.pipeline_status || i.status || '').toLowerCase())
    ).length;

    // 1. Check unified completed customer-facing activities by crm_contact_id, customer_id, email, or company name
    const matchingAct = activities.find(
      (act) =>
        act.status === 'completed' &&
        ((a.crm_contact_id && act.crmContactId === a.crm_contact_id) ||
          (a.customer_id && act.customerId === a.customer_id) ||
          (contactEmailLower && act.participantEmails.includes(contactEmailLower)) ||
          act.companyName.toLowerCase() === companyLower)
    );

    // 2. Also check historical enquiry_conversations.last_message_at (covers older than 10 days!)
    let convLastAt: string | null = null;
    for (const c of historicalConversations) {
      if (!c.last_message_at) continue;
      const matches =
        (a.crm_contact_id && c.crm_contact_id === a.crm_contact_id) ||
        (a.customer_id && c.customer_id === a.customer_id) ||
        (contactEmailLower &&
          Array.isArray(c.participant_identifiers) &&
          c.participant_identifiers.some((p: string) => String(p).toLowerCase() === contactEmailLower));
      if (matches && (!convLastAt || c.last_message_at > convLastAt)) {
        convLastAt = c.last_message_at;
      }
    }

    const lastAt =
      matchingAct && convLastAt
        ? matchingAct.timestamp > convLastAt
          ? matchingAct.timestamp
          : convLastAt
        : matchingAct?.timestamp || convLastAt || null;

    const lastDate = lastAt ? toJakartaDateStr(lastAt) : null;
    let daysSince: number | null = null;
    if (lastDate) {
      const lastUtc = Date.parse(`${lastDate}T00:00:00Z`);
      if (!Number.isNaN(lastUtc)) {
        daysSince = Math.max(0, Math.round((todayUtc - lastUtc) / 86400000));
      }
    }

    const openOpp = opportunities.find(
      (o) =>
        o.companyName.toLowerCase() === companyLower &&
        o.salesStatus !== 'won' &&
        o.salesStatus !== 'lost'
    );

    const needsAttention = daysSince === null || daysSince >= 14;
    const assignedSalesName = bridge.nameByAnyId.get(a.sales_member_id) || 'Assigned';

    rows.push({
      key: a.id,
      customerId: a.customer_id || null,
      crmContactId: a.crm_contact_id || null,
      companyName,
      contactPerson: contact?.contact_person || null,
      contactEmail: contact?.email || null,
      assignedSalesName,
      lastActualContactAt: lastAt,
      lastActualContactDate: lastDate,
      daysSinceLastContact: daysSince,
      needsAttention,
      inquiryCount: companyInqs.length,
      pendingInquiryCount: pendingInqCount,
      nextAction: openOpp?.nextAction || (needsAttention ? 'Schedule outreach' : 'Active follow-up'),
    });
  }

  return rows.sort((a, b) => {
    if (a.needsAttention !== b.needsAttention) return a.needsAttention ? -1 : 1;
    return (b.daysSinceLastContact ?? 9999) - (a.daysSinceLastContact ?? 9999);
  });
}
