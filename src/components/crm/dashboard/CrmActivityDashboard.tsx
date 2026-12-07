import { useEffect, useMemo, useState } from 'react';
import { supabase } from '../../../lib/supabase';
import { useAuth } from '../../../contexts/AuthContext';
import {
  buildProductOpportunities,
  getPendingQuotationsRegister,
  toJakartaDateStr,
} from '../../../utils/crmFollowupEngine';
import {
  buildSalesIdentityBridge,
  buildUnifiedActivities,
  computeSalesTeamPerformance,
  computeTargetCompanies,
  type SalespersonPerformanceRow,
  type UnifiedSalesActivityItem,
} from '../../../utils/crmDashboardMetrics';
import {
  Inbox,
  Send,
  CheckCircle2,
  Building2,
  AlertTriangle,
  Clock,
  Calendar,
  CheckSquare,
  Phone,
  Mail,
  MessageSquare,
  RefreshCw,
  User,
  ExternalLink,
  X,
  ArrowRight,
  Users,
} from 'lucide-react';

interface Props {
  onOpenInquiry?: (inquiryId: string) => void;
  onOpenCustomer?: (customerId: string) => void;
  onNavigateTab?: (tab: string, params?: Record<string, any>) => void;
}

function default10DayRange(): { startDate: string; endDate: string } {
  const now = new Date();
  const end = toJakartaDateStr(now);
  const startD = new Date(now);
  startD.setDate(startD.getDate() - 9);
  return { startDate: toJakartaDateStr(startD), endDate: end };
}

export function CrmActivityDashboard({
  onOpenInquiry,
  onOpenCustomer,
  onNavigateTab,
}: Props) {
  const { profile } = useAuth();
  const isManagementView = ['admin', 'manager', 'auditor_ca'].includes(
    (profile?.role || '').toLowerCase()
  );

  const [loading, setLoading] = useState(true);
  const [dateRange, setDateRange] = useState(default10DayRange);
  const [selectedSalesKey, setSelectedSalesKey] = useState<string>('all');

  const [salesMembers, setSalesMembers] = useState<any[]>([]);
  const [userProfiles, setUserProfiles] = useState<any[]>([]);
  const [inquiries, setInquiries] = useState<any[]>([]);
  const [inquiryItems, setInquiryItems] = useState<any[]>([]);
  const [verifiedQuoteIds, setVerifiedQuoteIds] = useState<Set<string>>(new Set());
  const [supplierIds, setSupplierIds] = useState<Set<string>>(new Set());
  const [lastEmailByInquiryId, setLastEmailByInquiryId] = useState<Map<string, string>>(new Map());
  const [crmActivities, setCrmActivities] = useState<any[]>([]);
  const [emailActivities, setEmailActivities] = useState<any[]>([]);
  const [convMessages, setConvMessages] = useState<any[]>([]);
  const [historicalConversations, setHistoricalConversations] = useState<any[]>([]);
  const [tasks, setTasks] = useState<any[]>([]);
  const [assignments, setAssignments] = useState<any[]>([]);
  const [customers, setCustomers] = useState<any[]>([]);
  const [crmContacts, setCrmContacts] = useState<any[]>([]);

  const [selectedSalesperson, setSelectedSalesperson] = useState<SalespersonPerformanceRow | null>(null);
  const [kpiDrilldown, setKpiDrilldown] = useState<{
    title: string;
    subtitle: string;
    items: Array<{ id: string; primary: string; secondary: string; meta: string; inquiryId?: string; customerId?: string | null }>;
  } | null>(null);

  const loadDashboardData = async () => {
    setLoading(true);
    try {
      const rangeStartIso = `${dateRange.startDate}T00:00:00+07:00`;

      const [
        salesRes,
        profilesRes,
        inqRes,
        itemsRes,
        logRes,
        quoteLinkRes,
        supplierLinkRes,
        crmActRes,
        emailActRes,
        convMsgRes,
        histConvRes,
        tasksRes,
        assignRes,
        custRes,
        contactsRes,
      ] = await Promise.all([
        supabase.from('sales_team_members').select('id, name, email, user_id').eq('is_active', true).order('name'),
        supabase.from('user_profiles').select('id, full_name, email, role').eq('is_active', true),
        supabase.from('crm_inquiries').select('*').eq('is_archived', false).order('created_at', { ascending: false }),
        supabase.from('crm_inquiry_items').select('*'),
        supabase
          .from('crm_activity_logs')
          .select('inquiry_id')
          .in('activity_title', ['Quotation email sent', 'Follow-up reminder email sent'])
          .not('inquiry_id', 'is', null),
        supabase
          .from('email_inquiry_links')
          .select('inquiry_id')
          .eq('link_type', 'customer_quote')
          .not('inquiry_id', 'is', null),
        supabase
          .from('email_inquiry_links')
          .select('gmail_message_id, gmail_thread_id')
          .in('link_type', ['india_rfq', 'source_reply']),
        supabase
          .from('crm_activities')
          .select('id, customer_id, inquiry_id, activity_type, subject, description, follow_up_date, is_completed, completed_at, created_by, created_at, crm_contacts:customer_id(company_name, contact_person)')
          .order('created_at', { ascending: false })
          .limit(500),
        supabase
          .from('crm_email_activities')
          .select('id, inquiry_id, contact_id, email_type, from_email, to_email, subject, sent_date, created_by, gmail_message_id, gmail_thread_id')
          .eq('email_type', 'sent')
          .gte('sent_date', rangeStartIso)
          .order('sent_date', { ascending: false })
          .range(0, 4999),
        supabase
          .from('enquiry_conversation_messages')
          .select('id, conversation_id, channel, direction, external_message_id, sender_name, sender_address, recipient_addresses, subject, body_text, received_or_sent_at, actor_id, created_at, enquiry_conversations:conversation_id(customer_id, crm_contact_id, channel, title)')
          .gte('received_or_sent_at', rangeStartIso)
          .order('received_or_sent_at', { ascending: false })
          .range(0, 4999),
        supabase
          .from('enquiry_conversations')
          .select('id, customer_id, crm_contact_id, channel, participant_identifiers, last_message_at')
          .not('last_message_at', 'is', null)
          .order('last_message_at', { ascending: false })
          .range(0, 2999),
        supabase
          .from('tasks')
          .select('id, title, description, deadline, status, priority, customer_id, inquiry_id, assigned_users, customers:customer_id(company_name)')
          .eq('is_deleted', false)
          .neq('status', 'completed')
          .order('deadline', { ascending: true }),
        supabase
          .from('customer_assignments')
          .select('id, sales_member_id, customer_id, crm_contact_id, customers:customer_id(id, company_name), crm_contacts:crm_contact_id(id, company_name, contact_person, email)')
          .eq('is_active', true),
        supabase.from('customers').select('id, company_name').eq('is_active', true),
        supabase.from('crm_contacts').select('id, company_name, email, contact_person').eq('is_active', true),
      ]);

      setSalesMembers(salesRes.data || []);
      setUserProfiles(profilesRes.data || []);
      setInquiries(inqRes.data || []);
      setInquiryItems(itemsRes.data || []);
      setCrmActivities(crmActRes.data || []);
      setEmailActivities(emailActRes.data || []);
      setConvMessages(convMsgRes.data || []);
      setHistoricalConversations(histConvRes.data || []);
      setTasks(tasksRes.data || []);
      setAssignments(assignRes.data || []);
      setCustomers(custRes.data || []);
      setCrmContacts(contactsRes.data || []);

      const verifiedSet = new Set<string>();
      for (const r of logRes.data || []) if (r.inquiry_id) verifiedSet.add(r.inquiry_id);
      for (const r of quoteLinkRes.data || []) if (r.inquiry_id) verifiedSet.add(r.inquiry_id);
      setVerifiedQuoteIds(verifiedSet);

      const supSet = new Set<string>();
      for (const s of supplierLinkRes.data || []) {
        if (s.gmail_message_id) supSet.add(s.gmail_message_id);
        if (s.gmail_thread_id) supSet.add(s.gmail_thread_id);
      }
      setSupplierIds(supSet);

      const emailMap = new Map<string, string>();
      for (const row of emailActRes.data || []) {
        if (row.inquiry_id && row.sent_date && !emailMap.has(row.inquiry_id)) {
          emailMap.set(row.inquiry_id, row.sent_date);
        }
      }
      setLastEmailByInquiryId(emailMap);
    } catch (err) {
      console.error('Error loading CRM dashboard:', err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadDashboardData();
  }, [dateRange.startDate, dateRange.endDate]);

  const bridge = useMemo(
    () => buildSalesIdentityBridge(salesMembers, userProfiles),
    [salesMembers, userProfiles]
  );

  const customerNameById = useMemo(
    () => new Map(customers.map((c) => [c.id, c.company_name])),
    [customers]
  );

  const { contactById, contactByEmail } = useMemo(() => {
    const byId = new Map<string, any>();
    const byEmail = new Map<string, any>();
    for (const c of crmContacts) {
      byId.set(c.id, c);
      if (c.email) byEmail.set(String(c.email).trim().toLowerCase(), c);
    }
    return { contactById: byId, contactByEmail: byEmail };
  }, [crmContacts]);

  const inquiryById = useMemo(
    () => new Map(inquiries.map((i) => [i.id, i])),
    [inquiries]
  );

  const opportunities = useMemo(
    () =>
      buildProductOpportunities({
        inquiries,
        inquiryItems,
        salesNameById: bridge.nameByAnyId,
        lastCustomerEmailByInquiryId: lastEmailByInquiryId,
        verifiedCustomerQuoteInquiryIds: verifiedQuoteIds,
      }),
    [inquiries, inquiryItems, bridge.nameByAnyId, lastEmailByInquiryId, verifiedQuoteIds]
  );

  const allActivities = useMemo(
    () =>
      buildUnifiedActivities({
        crmActivities,
        emailActivities,
        convMessages,
        supplierThreadOrMsgIds: supplierIds,
        bridge,
        customerNameById,
        contactById,
        contactByEmail,
        inquiryById,
      }),
    [crmActivities, emailActivities, convMessages, supplierIds, bridge, customerNameById, contactById, contactByEmail, inquiryById]
  );

  const activitiesInRange = useMemo(
    () =>
      allActivities.filter(
        (a) => a.dateJakarta >= dateRange.startDate && a.dateJakarta <= dateRange.endDate
      ),
    [allActivities, dateRange.startDate, dateRange.endDate]
  );

  // Strict scope: never guess salesperson assignment via ambiguous name or generic role
  const effectiveFilter = useMemo(() => {
    if (!isManagementView && profile?.id) {
      return {
        userId: profile.id,
        memberId: bridge.userIdToMemberId.get(profile.id) || null,
      };
    }
    if (selectedSalesKey === 'all') return null;
    return {
      userId: selectedSalesKey,
      memberId: bridge.userIdToMemberId.get(selectedSalesKey) || null,
    };
  }, [isManagementView, profile?.id, selectedSalesKey, bridge]);

  const matchesScope = (userId?: string | null, memberId?: string | null) => {
    if (!effectiveFilter) return true;
    return (
      (effectiveFilter.userId && userId === effectiveFilter.userId) ||
      (effectiveFilter.memberId && memberId === effectiveFilter.memberId)
    );
  };

  const scopedInquiries = useMemo(
    () =>
      inquiries.filter((i) => {
        const d = i.inquiry_date || (i.created_at ? toJakartaDateStr(i.created_at) : '');
        return (
          d >= dateRange.startDate &&
          d <= dateRange.endDate &&
          matchesScope(i.assigned_to, i.sales_member_id)
        );
      }),
    [inquiries, dateRange, effectiveFilter]
  );

  const scopedQuotedInRange = useMemo(
    () =>
      opportunities.filter(
        (o) =>
          o.quoteSubmittedDateJakarta &&
          o.quoteSubmittedDateJakarta >= dateRange.startDate &&
          o.quoteSubmittedDateJakarta <= dateRange.endDate &&
          matchesScope(o.assignedTo, null)
      ),
    [opportunities, dateRange, effectiveFilter]
  );

  const scopedWonInRange = useMemo(
    () =>
      opportunities.filter((o) => o.salesStatus === 'won' && matchesScope(o.assignedTo, null)),
    [opportunities, effectiveFilter]
  );

  const scopedActivitiesInRange = useMemo(
    () => activitiesInRange.filter((a) => matchesScope(a.salesUserId, a.salesMemberId)),
    [activitiesInRange, effectiveFilter]
  );

  const { contactedCompanyList, attributedCompanyCount, unattributedCompanyCount } = useMemo(() => {
    const allMap = new Map<string, { companyName: string; customerId: string | null; lastAt: string; channel: string }>();
    const attributedSet = new Set<string>();
    const unattributedSet = new Set<string>();

    for (const a of scopedActivitiesInRange) {
      if (a.status === 'completed' && a.direction !== 'inbound' && a.companyName) {
        const key = a.companyName.toLowerCase();
        if (!allMap.has(key)) {
          allMap.set(key, {
            companyName: a.companyName,
            customerId: a.customerId,
            lastAt: a.dateJakarta,
            channel: a.channel,
          });
        }
        if (a.salesUserId) attributedSet.add(key);
        else unattributedSet.add(key);
      }
    }

    let onlyUnattributed = 0;
    for (const k of unattributedSet) {
      if (!attributedSet.has(k)) onlyUnattributed++;
    }

    return {
      contactedCompanyList: Array.from(allMap.values()),
      attributedCompanyCount: attributedSet.size,
      unattributedCompanyCount: onlyUnattributed,
    };
  }, [scopedActivitiesInRange]);

  const pendingQuotations = useMemo(
    () =>
      getPendingQuotationsRegister({
        opportunities,
        ageBucket: 'all',
        assignedTo: effectiveFilter?.userId || 'all',
        sortBy: 'days_desc',
      }),
    [opportunities, effectiveFilter?.userId]
  );

  const todayStr = toJakartaDateStr(new Date());

  const { overdueTasks, dueTodayTasks } = useMemo(() => {
    const overdue: any[] = [];
    const today: any[] = [];
    for (const t of tasks) {
      const assigned: string[] = Array.isArray(t.assigned_users) ? t.assigned_users : [];
      if (effectiveFilter) {
        const hit =
          (effectiveFilter.userId && assigned.includes(effectiveFilter.userId)) ||
          (effectiveFilter.memberId && assigned.includes(effectiveFilter.memberId));
        if (!hit) continue;
      }
      const dStr = t.deadline ? toJakartaDateStr(t.deadline) : '';
      if (!dStr) continue;
      if (dStr < todayStr) overdue.push(t);
      else if (dStr === todayStr) today.push(t);
    }
    return { overdueTasks: overdue, dueTodayTasks: today };
  }, [tasks, effectiveFilter, todayStr]);

  const { upcomingMeetings, pastUncompletedMeetings, todaysMeetings } = useMemo(() => {
    const upcoming: UnifiedSalesActivityItem[] = [];
    const pastUncompleted: UnifiedSalesActivityItem[] = [];
    const todays: UnifiedSalesActivityItem[] = [];
    for (const a of allActivities) {
      if (a.channel !== 'Meeting' && a.channel !== 'Call') continue;
      if (a.status !== 'scheduled') continue;
      if (!matchesScope(a.salesUserId, a.salesMemberId)) continue;
      if (a.dateJakarta < todayStr) {
        pastUncompleted.push(a);
      } else {
        if (a.dateJakarta === todayStr) todays.push(a);
        upcoming.push(a);
      }
    }
    upcoming.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
    pastUncompleted.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
    return {
      upcomingMeetings: upcoming.slice(0, 6),
      pastUncompletedMeetings: pastUncompleted.slice(0, 6),
      todaysMeetings: todays,
    };
  }, [allActivities, todayStr, effectiveFilter]);

  const teamPerformance = useMemo(
    () =>
      computeSalesTeamPerformance({
        userProfiles,
        bridge,
        activitiesInRange,
        tasks,
        pendingOpps: getPendingQuotationsRegister({ opportunities, ageBucket: 'all' }),
      }),
    [userProfiles, bridge, activitiesInRange, tasks, opportunities]
  );

  const targetCompanyRows = useMemo(() => {
    const scopedAssignments = effectiveFilter
      ? effectiveFilter.memberId
        ? assignments.filter((a) => a.sales_member_id === effectiveFilter.memberId)
        : []
      : assignments;
    return computeTargetCompanies({
      assignments: scopedAssignments,
      inquiries,
      opportunities,
      activities: allActivities,
      historicalConversations,
      bridge,
    });
  }, [assignments, effectiveFilter, inquiries, opportunities, allActivities, historicalConversations, bridge]);

  // Deduplicated Pending Actions count & items
  const { pendingActionsTotal, pendingActionItems } = useMemo(() => {
    const seen = new Set<string>();
    const items: Array<{ id: string; primary: string; secondary: string; meta: string; inquiryId?: string }> = [];
    for (const t of overdueTasks) {
      const k = `task:${t.id}`;
      if (seen.has(k)) continue;
      seen.add(k);
      items.push({
        id: k,
        primary: `[Overdue Task] ${t.title}`,
        secondary: (Array.isArray(t.customers) ? t.customers[0] : t.customers)?.company_name || 'Internal',
        meta: toJakartaDateStr(t.deadline),
      });
    }
    for (const t of dueTodayTasks) {
      const k = `task:${t.id}`;
      if (seen.has(k)) continue;
      seen.add(k);
      items.push({
        id: k,
        primary: `[Due Today] ${t.title}`,
        secondary: (Array.isArray(t.customers) ? t.customers[0] : t.customers)?.company_name || 'Internal',
        meta: todayStr,
      });
    }
    for (const o of pendingQuotations) {
      const k = `quote:${o.key}`;
      if (seen.has(k)) continue;
      seen.add(k);
      items.push({
        id: k,
        primary: `[Pending Quote ${o.daysWaiting}d] ${o.companyName}`,
        secondary: o.productName,
        meta: o.quoteSubmittedDateJakarta || '',
        inquiryId: o.inquiryId,
      });
    }
    return { pendingActionsTotal: items.length, pendingActionItems: items };
  }, [overdueTasks, dueTodayTasks, pendingQuotations, todayStr]);

  const formatTime = (iso: string) =>
    new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Jakarta',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(new Date(iso));

  const channelIcon = (ch: UnifiedSalesActivityItem['channel']) => {
    if (ch === 'Call') return <Phone className="w-3.5 h-3.5 text-blue-600" />;
    if (ch === 'Meeting') return <Calendar className="w-3.5 h-3.5 text-purple-600" />;
    if (ch === 'WhatsApp') return <MessageSquare className="w-3.5 h-3.5 text-emerald-600" />;
    return <Mail className="w-3.5 h-3.5 text-indigo-600" />;
  };

  // =========================================================================
  // SALESPERSON VIEW ("What do I have to do today?")
  // =========================================================================
  if (!isManagementView) {
    const hasExactAssignmentLink = Boolean(profile?.id && bridge.userIdToMemberId.get(profile.id));
    const myCompletedToday = scopedActivitiesInRange.filter(
      (a) => a.status === 'completed' && a.dateJakarta === todayStr
    );
    const myChannelSummary = {
      calls: scopedActivitiesInRange.filter((a) => a.channel === 'Call' && a.status === 'completed').length,
      emails: scopedActivitiesInRange.filter((a) => a.channel === 'Email' && a.status === 'completed').length,
      whatsapp: scopedActivitiesInRange.filter((a) => a.channel === 'WhatsApp').length,
      meetings: scopedActivitiesInRange.filter((a) => a.channel === 'Meeting' && a.status === 'completed').length,
    };

    return (
      <div className="space-y-4 pb-6">
        <div className="bg-white rounded-xl border border-slate-200/90 shadow-2xs p-3.5 flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-bold text-slate-900">
              My Sales Workspace — {profile?.full_name || profile?.email || 'Sales'}
            </h2>
            <p className="text-xs text-slate-500">
              Today&apos;s priorities, assigned companies, and your last 10 days of customer-facing sales activity.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <button onClick={() => onNavigateTab?.('inquiries')} className="px-2.5 py-1 text-xs font-semibold rounded-md border border-slate-200 bg-slate-50 hover:bg-slate-100 text-slate-700">
              My Inquiries
            </button>
            <button onClick={() => onNavigateTab?.('followups')} className="px-2.5 py-1 text-xs font-semibold rounded-md border border-amber-200 bg-amber-50 hover:bg-amber-100 text-amber-800">
              Customer Follow-ups ({pendingQuotations.length})
            </button>
            <button onClick={() => onNavigateTab?.('inbox')} className="px-2.5 py-1 text-xs font-semibold rounded-md border border-slate-200 bg-slate-50 hover:bg-slate-100 text-slate-700">
              Open Inbox
            </button>
            <button onClick={() => onNavigateTab?.('followups', { view: 'meetings' })} className="px-2.5 py-1 text-xs font-semibold rounded-md border border-slate-200 bg-slate-50 hover:bg-slate-100 text-slate-700">
              Meetings
            </button>
            <button onClick={() => onNavigateTab?.('followups', { view: 'todo' })} className="px-2.5 py-1 text-xs font-semibold rounded-md border border-slate-200 bg-slate-50 hover:bg-slate-100 text-slate-700">
              My Tasks
            </button>
            <button onClick={() => onNavigateTab?.('customers')} className="px-2.5 py-1 text-xs font-semibold rounded-md border border-slate-200 bg-slate-50 hover:bg-slate-100 text-slate-700">
              Assigned Customers
            </button>
          </div>
        </div>

        {/* My Day */}
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
          <div className="bg-white rounded-xl border border-slate-200/90 shadow-2xs overflow-hidden">
            <div className="px-4 py-2.5 border-b border-slate-200 flex items-center justify-between">
              <h3 className="text-xs font-bold text-slate-800 uppercase tracking-wider flex items-center gap-1.5">
                <CheckSquare className="w-3.5 h-3.5 text-blue-600" />
                <span>My Tasks ({overdueTasks.length + dueTodayTasks.length})</span>
              </h3>
              <button onClick={() => onNavigateTab?.('followups', { view: 'todo' })} className="text-xs font-semibold text-blue-600 hover:underline">
                Open Tasks →
              </button>
            </div>
            <div className="divide-y divide-slate-100 max-h-64 overflow-y-auto">
              {overdueTasks.length + dueTodayTasks.length === 0 ? (
                <div className="py-6 text-center text-xs text-slate-400">No overdue or due-today tasks.</div>
              ) : (
                [...overdueTasks, ...dueTodayTasks].map((t) => {
                  const cust = Array.isArray(t.customers) ? t.customers[0] : t.customers;
                  const dStr = t.deadline ? toJakartaDateStr(t.deadline) : '';
                  const isOver = dStr < todayStr;
                  return (
                    <button
                      key={t.id}
                      onClick={() => onNavigateTab?.('followups', { view: 'todo' })}
                      className="w-full px-4 py-2.5 text-left hover:bg-slate-50 flex items-center justify-between gap-2 text-xs"
                    >
                      <div className="min-w-0">
                        <div className="font-semibold text-slate-900 truncate">{t.title}</div>
                        <div className="text-[11px] text-slate-500 truncate">{cust?.company_name || 'Internal Task'}</div>
                      </div>
                      <span className={`shrink-0 px-2 py-0.5 rounded text-[10px] font-bold ${isOver ? 'bg-rose-100 text-rose-800' : 'bg-blue-50 text-blue-700'}`}>
                        {isOver ? 'Overdue' : 'Today'}
                      </span>
                    </button>
                  );
                })
              )}
            </div>
          </div>

          <div className="bg-white rounded-xl border border-slate-200/90 shadow-2xs overflow-hidden">
            <div className="px-4 py-2.5 border-b border-slate-200 flex items-center justify-between">
              <h3 className="text-xs font-bold text-slate-800 uppercase tracking-wider flex items-center gap-1.5">
                <Clock className="w-3.5 h-3.5 text-amber-600" />
                <span>Quotes to Follow Up ({pendingQuotations.length})</span>
              </h3>
              <button onClick={() => onNavigateTab?.('followups')} className="text-xs font-semibold text-blue-600 hover:underline">
                Register →
              </button>
            </div>
            <div className="divide-y divide-slate-100 max-h-64 overflow-y-auto">
              {pendingQuotations.length === 0 ? (
                <div className="py-6 text-center text-xs text-slate-400">No pending customer quotations assigned to you.</div>
              ) : (
                pendingQuotations.slice(0, 8).map((opp) => (
                  <button
                    key={opp.key}
                    onClick={() => onOpenInquiry?.(opp.inquiryId)}
                    className="w-full px-4 py-2.5 text-left hover:bg-amber-50/40 flex items-center justify-between gap-2 text-xs"
                  >
                    <div className="min-w-0">
                      <div className="font-semibold text-slate-900 truncate">{opp.companyName}</div>
                      <div className="text-[11px] text-slate-500 truncate">{opp.productName}</div>
                    </div>
                    <span className="shrink-0 px-2 py-0.5 rounded-full text-[11px] font-bold bg-amber-100 text-amber-800">
                      {opp.daysWaiting}d
                    </span>
                  </button>
                ))
              )}
            </div>
          </div>

          <div className="bg-white rounded-xl border border-slate-200/90 shadow-2xs overflow-hidden">
            <div className="px-4 py-2.5 border-b border-slate-200 flex items-center justify-between">
              <h3 className="text-xs font-bold text-slate-800 uppercase tracking-wider flex items-center gap-1.5">
                <Calendar className="w-3.5 h-3.5 text-purple-600" />
                <span>Today&apos;s Meetings &amp; Calls ({todaysMeetings.length})</span>
              </h3>
              <button onClick={() => onNavigateTab?.('followups', { view: 'meetings' })} className="text-xs font-semibold text-blue-600 hover:underline">
                Calendar →
              </button>
            </div>
            <div className="divide-y divide-slate-100 max-h-64 overflow-y-auto">
              {todaysMeetings.length === 0 ? (
                <div className="py-6 text-center text-xs text-slate-400">No meetings or calls scheduled today.</div>
              ) : (
                todaysMeetings.map((m) => (
                  <button
                    key={m.id}
                    onClick={() => onNavigateTab?.('followups', { view: 'meetings' })}
                    className="w-full px-4 py-2.5 text-left hover:bg-slate-50 flex items-center justify-between gap-2 text-xs"
                  >
                    <div className="min-w-0">
                      <div className="font-semibold text-slate-900 truncate">{m.companyName}</div>
                      <div className="text-[11px] text-slate-500 truncate">{m.subject}</div>
                    </div>
                    <span className="shrink-0 font-mono text-[11px] bg-purple-50 text-purple-700 px-2 py-0.5 rounded">
                      {formatTime(m.timestamp)}
                    </span>
                  </button>
                ))
              )}
            </div>
          </div>
        </div>

        {/* My Assigned Companies & My Sales Activities */}
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          <div className="bg-white rounded-xl border border-slate-200/90 shadow-2xs overflow-hidden">
            <div className="px-4 py-2.5 border-b border-slate-200 flex items-center justify-between">
              <h3 className="text-xs font-bold text-slate-800 uppercase tracking-wider flex items-center gap-1.5">
                <Building2 className="w-3.5 h-3.5 text-emerald-600" />
                <span>My Assigned Companies ({targetCompanyRows.length})</span>
              </h3>
              <button onClick={() => onNavigateTab?.('customers')} className="text-xs font-semibold text-blue-600 hover:underline">
                Customers →
              </button>
            </div>
            {!hasExactAssignmentLink ? (
              <div className="p-5 text-xs text-amber-800 bg-amber-50/60">
                Your user account is not yet linked to a <code>sales_team_members.user_id</code> record in the database. Link your profile to view your assigned companies accurately.
              </div>
            ) : (
              <div className="overflow-x-auto max-h-72 overflow-y-auto">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="bg-slate-50 border-b border-slate-200 text-[11px] font-bold text-slate-600 uppercase">
                      <th className="py-2 px-3">Company</th>
                      <th className="py-2 px-3">Last Contact</th>
                      <th className="py-2 px-3 text-center">Pending</th>
                      <th className="py-2 px-3">Next Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {targetCompanyRows.length === 0 ? (
                      <tr><td colSpan={4} className="py-6 text-center text-slate-400">No companies assigned.</td></tr>
                    ) : (
                      targetCompanyRows.map((c) => (
                        <tr
                          key={c.key}
                          onClick={() => c.customerId && onOpenCustomer?.(c.customerId)}
                          className={`hover:bg-slate-50 cursor-pointer ${c.needsAttention ? 'bg-amber-50/40' : ''}`}
                        >
                          <td className="py-2 px-3 font-semibold text-slate-900">
                            <div>{c.companyName}</div>
                            {c.contactPerson && <div className="text-[11px] text-slate-500 font-normal">{c.contactPerson}</div>}
                          </td>
                          <td className="py-2 px-3 text-slate-600 whitespace-nowrap">
                            {c.lastActualContactDate || <span className="text-amber-700 font-medium">No contact</span>}
                          </td>
                          <td className="py-2 px-3 text-center font-semibold">{c.pendingInquiryCount}</td>
                          <td className="py-2 px-3 text-slate-700">{c.nextAction}</td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          <div className="bg-white rounded-xl border border-slate-200/90 shadow-2xs overflow-hidden">
            <div className="px-4 py-2.5 border-b border-slate-200 flex items-center justify-between flex-wrap gap-2">
              <h3 className="text-xs font-bold text-slate-800 uppercase tracking-wider">
                My Sales Activities (Today: {myCompletedToday.length} • 10d)
              </h3>
              <div className="flex items-center gap-2 text-[11px] text-slate-600">
                <span>Calls: <strong>{myChannelSummary.calls}</strong></span>
                <span>Emails: <strong>{myChannelSummary.emails}</strong></span>
                <span>WA: <strong>{myChannelSummary.whatsapp}</strong></span>
                <span>Meetings: <strong>{myChannelSummary.meetings}</strong></span>
              </div>
            </div>
            <div className="divide-y divide-slate-100 max-h-72 overflow-y-auto">
              {scopedActivitiesInRange.length === 0 ? (
                <div className="py-6 text-center text-xs text-slate-400">No recorded customer-facing sales activities in the last 10 days.</div>
              ) : (
                scopedActivitiesInRange.slice(0, 12).map((act) => (
                  <div key={act.id} className="px-4 py-2 flex items-center justify-between gap-2 text-xs">
                    <div className="flex items-start gap-2 min-w-0">
                      <span className="mt-0.5 shrink-0">{channelIcon(act.channel)}</span>
                      <div className="min-w-0">
                        <div className="font-semibold text-slate-900 truncate">
                          {act.companyName} — {act.subject}
                        </div>
                        <div className="text-[11px] text-slate-500 truncate">{act.notes || act.channel}</div>
                      </div>
                    </div>
                    <span className="shrink-0 text-[11px] text-slate-500 whitespace-nowrap">
                      {act.dateJakarta} {formatTime(act.timestamp)}
                    </span>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      </div>
    );
  }

  // =========================================================================
  // OWNER / MANAGEMENT VIEW
  // =========================================================================
  return (
    <div className="space-y-4 pb-6">
      {/* Header + Compact 10-Day Date Range + Salesperson Filter */}
      <div className="bg-white rounded-xl border border-slate-200/90 shadow-2xs px-4 py-2.5 flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-base font-bold text-slate-900">Owner Sales Control Centre</h2>
          <p className="text-xs text-slate-500">
            Customer-facing sales activity, verified quotations, team execution, and target company coverage.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-1 h-7 text-xs bg-slate-50 border border-slate-200 px-2 rounded-md">
            <Calendar className="w-3.5 h-3.5 text-slate-400" />
            <input
              type="date"
              aria-label="Start Date"
              value={dateRange.startDate}
              onChange={(e) => setDateRange((p) => ({ ...p, startDate: e.target.value || p.startDate }))}
              className="bg-transparent border-0 p-0 text-xs text-slate-700 w-[104px] focus:outline-none"
            />
            <span className="text-slate-400">—</span>
            <input
              type="date"
              aria-label="End Date"
              value={dateRange.endDate}
              onChange={(e) => setDateRange((p) => ({ ...p, endDate: e.target.value || p.endDate }))}
              className="bg-transparent border-0 p-0 text-xs text-slate-700 w-[104px] focus:outline-none"
            />
          </div>

          <div className="flex items-center gap-1">
            <User className="w-3.5 h-3.5 text-slate-400" />
            <select
              value={selectedSalesKey}
              onChange={(e) => setSelectedSalesKey(e.target.value)}
              className="h-7 text-xs border border-slate-200 rounded-md px-2 bg-white text-slate-700 font-medium"
            >
              <option value="all">All Salespeople</option>
              {teamPerformance.map((s) => (
                <option key={s.key} value={s.key}>{s.name}</option>
              ))}
            </select>
          </div>

          <button
            type="button"
            onClick={() => void loadDashboardData()}
            disabled={loading}
            className="inline-flex items-center gap-1 h-7 px-2.5 text-xs font-semibold rounded-md border border-slate-200 text-slate-700 hover:bg-slate-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span>Refresh</span>
          </button>
        </div>
      </div>

      {/* Top Section: 5 Clickable KPI Cards */}
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
        <button
          type="button"
          onClick={() =>
            setKpiDrilldown({
              title: 'New Inquiries (Selected Period)',
              subtitle: `${scopedInquiries.length} inquiries recorded between ${dateRange.startDate} and ${dateRange.endDate}`,
              items: scopedInquiries.slice(0, 50).map((i) => ({
                id: i.id,
                primary: `${i.inquiry_number || '-'} — ${i.company_name}`,
                secondary: i.product_name,
                meta: i.inquiry_date || toJakartaDateStr(i.created_at),
                inquiryId: i.id,
              })),
            })
          }
          className="bg-white rounded-xl border border-slate-200/90 p-3 text-left hover:border-blue-300 transition"
        >
          <div className="flex items-center justify-between text-[11px] font-semibold text-slate-500">
            <span>New Inquiries</span>
            <Inbox className="w-3.5 h-3.5 text-blue-600" />
          </div>
          <div className="mt-1 text-2xl font-bold text-slate-900">{scopedInquiries.length}</div>
          <div className="text-[10.5px] text-slate-400">Inquiries in period</div>
        </button>

        <button
          type="button"
          onClick={() =>
            setKpiDrilldown({
              title: 'Customer Selling Prices Submitted',
              subtitle: `${scopedQuotedInRange.length} verified customer quotation product lines sent in period`,
              items: scopedQuotedInRange.map((o) => ({
                id: o.key,
                primary: `${o.companyName} — ${o.productName}`,
                secondary: `${o.inquiryNumber} • ${o.quotedPrice ? `${o.quotedCurrency} ${o.quotedPrice}` : 'Quoted'}`,
                meta: o.quoteSubmittedDateJakarta || '',
                inquiryId: o.inquiryId,
              })),
            })
          }
          className="bg-white rounded-xl border border-slate-200/90 p-3 text-left hover:border-indigo-300 transition"
        >
          <div className="flex items-center justify-between text-[11px] font-semibold text-slate-500">
            <span>Customer Prices Sent</span>
            <Send className="w-3.5 h-3.5 text-indigo-600" />
          </div>
          <div className="mt-1 text-2xl font-bold text-slate-900">{scopedQuotedInRange.length}</div>
          <div className="text-[10.5px] text-slate-400">Verified quoted products</div>
        </button>

        <button
          type="button"
          onClick={() =>
            setKpiDrilldown({
              title: 'Products Converted to Orders (Won)',
              subtitle: `${scopedWonInRange.length} products converted to Sales Orders`,
              items: scopedWonInRange.map((o) => ({
                id: o.key,
                primary: `${o.companyName} — ${o.productName}`,
                secondary: o.inquiryNumber,
                meta: 'Won',
                inquiryId: o.inquiryId,
              })),
            })
          }
          className="bg-white rounded-xl border border-slate-200/90 p-3 text-left hover:border-emerald-300 transition"
        >
          <div className="flex items-center justify-between text-[11px] font-semibold text-slate-500">
            <span>Products Won</span>
            <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600" />
          </div>
          <div className="mt-1 text-2xl font-bold text-slate-900">{scopedWonInRange.length}</div>
          <div className="text-[10.5px] text-slate-400">Converted product lines</div>
        </button>

        <button
          type="button"
          onClick={() =>
            setKpiDrilldown({
              title: 'Team-Wide Unique Customer Companies Contacted',
              subtitle: `${contactedCompanyList.length} team-wide unique (${attributedCompanyCount} attributed to users, ${unattributedCompanyCount} unattributed sync)`,
              items: contactedCompanyList.map((c, idx) => ({
                id: `${c.companyName}-${idx}`,
                primary: c.companyName,
                secondary: `Channel: ${c.channel}`,
                meta: c.lastAt,
                customerId: c.customerId,
              })),
            })
          }
          className="bg-white rounded-xl border border-slate-200/90 p-3 text-left hover:border-teal-300 transition"
        >
          <div className="flex items-center justify-between text-[11px] font-semibold text-slate-500">
            <span>Companies Contacted</span>
            <Building2 className="w-3.5 h-3.5 text-teal-600" />
          </div>
          <div className="mt-1 text-2xl font-bold text-slate-900">{contactedCompanyList.length}</div>
          <div className="text-[10.5px] text-slate-400">
            Team unique ({attributedCompanyCount} user + {unattributedCompanyCount} sync)
          </div>
        </button>

        <button
          type="button"
          onClick={() =>
            setKpiDrilldown({
              title: 'Pending Actions Requiring Attention',
              subtitle: `Breakdown: ${overdueTasks.length} overdue tasks + ${dueTodayTasks.length} due today + ${pendingQuotations.length} pending quotes (deduplicated)`,
              items: pendingActionItems,
            })
          }
          className="bg-white rounded-xl border border-amber-200/90 p-3 text-left hover:border-amber-400 transition"
        >
          <div className="flex items-center justify-between text-[11px] font-semibold text-amber-800">
            <span>Pending Actions</span>
            <AlertTriangle className="w-3.5 h-3.5 text-amber-600" />
          </div>
          <div className="mt-1 text-2xl font-bold text-slate-900">{pendingActionsTotal}</div>
          <div className="text-[10.5px] text-amber-700">
            {overdueTasks.length} overdue • {dueTodayTasks.length} today • {pendingQuotations.length} quotes
          </div>
        </button>
      </div>

      {/* Main Section: Sales Team Performance */}
      <div className="bg-white rounded-xl border border-slate-200/90 shadow-2xs overflow-hidden">
        <div className="px-4 py-2.5 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-xs font-bold text-slate-800 uppercase tracking-wider flex items-center gap-1.5">
            <Users className="w-3.5 h-3.5 text-blue-600" />
            <span>Sales Team Performance ({dateRange.startDate} to {dateRange.endDate})</span>
          </h3>
          <span className="text-[11px] text-slate-500">
            Per-salesperson unique companies (team-wide total: {contactedCompanyList.length}) • Click a row for details
          </span>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="bg-slate-50 border-b border-slate-200 text-[11px] font-bold text-slate-600 uppercase">
                <th className="py-2 px-3">Salesperson</th>
                <th className="py-2 px-3 text-right">Companies Contacted</th>
                <th className="py-2 px-3 text-right">Calls Logged</th>
                <th className="py-2 px-3 text-right">Meetings Completed</th>
                <th className="py-2 px-3 text-right">Pending Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {teamPerformance.map((row) => (
                <tr
                  key={row.key}
                  onClick={() => setSelectedSalesperson(row)}
                  className="hover:bg-blue-50/40 cursor-pointer transition-colors"
                >
                  <td className="py-2 px-3 font-semibold text-slate-900 flex items-center gap-1.5">
                    <span>{row.name}</span>
                    <ArrowRight className="w-3 h-3 text-slate-400" />
                  </td>
                  <td className="py-2 px-3 text-right font-semibold text-slate-800">{row.companiesContacted}</td>
                  <td className="py-2 px-3 text-right text-slate-700">{row.callsLogged}</td>
                  <td className="py-2 px-3 text-right text-slate-700">{row.meetingsCompleted}</td>
                  <td className="py-2 px-3 text-right font-semibold text-amber-700">{row.pendingActions}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {/* Customer Follow-ups Requiring Attention */}
      <div className="bg-white rounded-xl border border-slate-200/90 shadow-2xs overflow-hidden">
        <div className="px-4 py-2.5 border-b border-slate-200 flex items-center justify-between">
          <h3 className="text-xs font-bold text-slate-800 uppercase tracking-wider flex items-center gap-1.5">
            <Clock className="w-3.5 h-3.5 text-amber-600" />
            <span>Customer Follow-ups Requiring Attention ({pendingQuotations.length})</span>
          </h3>
          <button
            type="button"
            onClick={() => onNavigateTab?.('followups')}
            className="text-xs font-semibold text-blue-600 hover:underline"
          >
            Pending Quotations Register →
          </button>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="bg-slate-50 border-b border-slate-200 text-[11px] font-bold text-slate-600 uppercase">
                <th className="py-2 px-3">Customer</th>
                <th className="py-2 px-3">Product</th>
                <th className="py-2 px-3">Submitted</th>
                <th className="py-2 px-3 text-center">Days Waiting</th>
                <th className="py-2 px-3">Last Follow-up</th>
                <th className="py-2 px-3">Salesperson</th>
                <th className="py-2 px-3">Next Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {pendingQuotations.length === 0 ? (
                <tr>
                  <td colSpan={7} className="py-6 text-center text-slate-400">
                    No verified customer quotations awaiting response.
                  </td>
                </tr>
              ) : (
                pendingQuotations.slice(0, 8).map((opp) => (
                  <tr
                    key={opp.key}
                    onClick={() => onOpenInquiry?.(opp.inquiryId)}
                    className="hover:bg-blue-50/40 cursor-pointer"
                  >
                    <td className="py-2 px-3 font-semibold text-slate-900">{opp.companyName}</td>
                    <td className="py-2 px-3 text-slate-700 max-w-[200px] truncate">{opp.productName}</td>
                    <td className="py-2 px-3 text-slate-600 whitespace-nowrap">{opp.quoteSubmittedDateJakarta}</td>
                    <td className="py-2 px-3 text-center">
                      <span className="px-2 py-0.5 rounded-full text-[11px] font-bold bg-amber-100 text-amber-800">
                        {opp.daysWaiting}d
                      </span>
                    </td>
                    <td className="py-2 px-3 text-slate-600 whitespace-nowrap">
                      {opp.lastFollowUpAt ? toJakartaDateStr(opp.lastFollowUpAt) : <span className="text-slate-400">Not Yet Followed Up</span>}
                    </td>
                    <td className="py-2 px-3 text-slate-700">{opp.assignedSalesName || 'Unassigned'}</td>
                    <td className="py-2 px-3 text-slate-700 flex items-center justify-between gap-2">
                      <span>{opp.nextAction}</span>
                      <ExternalLink className="w-3 h-3 text-slate-400 shrink-0" />
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Today's Work & Meetings (Upcoming vs Past Needing Outcome Update) */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <div className="bg-white rounded-xl border border-slate-200/90 shadow-2xs overflow-hidden">
          <div className="px-4 py-2.5 border-b border-slate-200 flex items-center justify-between">
            <h3 className="text-xs font-bold text-slate-800 uppercase tracking-wider flex items-center gap-1.5">
              <CheckSquare className="w-3.5 h-3.5 text-blue-600" />
              <span>Internal Tasks — Overdue ({overdueTasks.length}) &amp; Today ({dueTodayTasks.length})</span>
            </h3>
            <button onClick={() => onNavigateTab?.('followups', { view: 'todo' })} className="text-xs font-semibold text-blue-600 hover:underline">
              Open To-Do →
            </button>
          </div>
          <div className="divide-y divide-slate-100 max-h-60 overflow-y-auto">
            {overdueTasks.length + dueTodayTasks.length === 0 ? (
              <div className="py-6 text-center text-xs text-slate-400">No overdue or due-today tasks.</div>
            ) : (
              [...overdueTasks, ...dueTodayTasks].slice(0, 8).map((t) => {
                const cust = Array.isArray(t.customers) ? t.customers[0] : t.customers;
                const dStr = t.deadline ? toJakartaDateStr(t.deadline) : '';
                const isOver = dStr < todayStr;
                return (
                  <button
                    key={t.id}
                    onClick={() => onNavigateTab?.('followups', { view: 'todo' })}
                    className="w-full px-4 py-2 text-left hover:bg-slate-50 flex items-center justify-between gap-2 text-xs"
                  >
                    <div className="min-w-0">
                      <div className="font-semibold text-slate-900 truncate">{t.title}</div>
                      <div className="text-[11px] text-slate-500 truncate">{cust?.company_name || 'Internal'}</div>
                    </div>
                    <span className={`shrink-0 px-2 py-0.5 rounded text-[10.5px] font-semibold ${isOver ? 'bg-rose-100 text-rose-800' : 'bg-blue-50 text-blue-700'}`}>
                      {isOver ? `Overdue (${dStr})` : 'Due Today'}
                    </span>
                  </button>
                );
              })
            )}
          </div>
        </div>

        <div className="bg-white rounded-xl border border-slate-200/90 shadow-2xs overflow-hidden">
          <div className="px-4 py-2.5 border-b border-slate-200 flex items-center justify-between">
            <h3 className="text-xs font-bold text-slate-800 uppercase tracking-wider flex items-center gap-1.5">
              <Calendar className="w-3.5 h-3.5 text-purple-600" />
              <span>Meetings — Upcoming ({upcomingMeetings.length}) &amp; Past Uncompleted ({pastUncompletedMeetings.length})</span>
            </h3>
            <button onClick={() => onNavigateTab?.('followups', { view: 'meetings' })} className="text-xs font-semibold text-blue-600 hover:underline">
              Open Calendar →
            </button>
          </div>
          <div className="divide-y divide-slate-100 max-h-60 overflow-y-auto">
            {upcomingMeetings.length === 0 && pastUncompletedMeetings.length === 0 ? (
              <div className="py-6 text-center text-xs text-slate-400">No upcoming or uncompleted meetings.</div>
            ) : (
              <>
                {upcomingMeetings.length > 0 && (
                  <div className="px-4 py-1 bg-purple-50/50 text-[10px] font-bold uppercase tracking-wider text-purple-800">
                    Upcoming Meetings
                  </div>
                )}
                {upcomingMeetings.map((m) => (
                  <button
                    key={m.id}
                    onClick={() => onNavigateTab?.('followups', { view: 'meetings' })}
                    className="w-full px-4 py-2 text-left hover:bg-slate-50 flex items-center justify-between gap-2 text-xs"
                  >
                    <div className="min-w-0">
                      <div className="font-semibold text-slate-900 truncate">{m.companyName} — {m.subject}</div>
                      <div className="text-[11px] text-slate-500">{m.salespersonName}</div>
                    </div>
                    <span className="shrink-0 font-mono text-[10.5px] px-2 py-0.5 rounded bg-purple-50 text-purple-700">
                      {m.dateJakarta} {formatTime(m.timestamp)}
                    </span>
                  </button>
                ))}
                {pastUncompletedMeetings.length > 0 && (
                  <div className="px-4 py-1 bg-amber-50/70 text-[10px] font-bold uppercase tracking-wider text-amber-800">
                    Past Meetings Needing Outcome Update
                  </div>
                )}
                {pastUncompletedMeetings.map((m) => (
                  <button
                    key={m.id}
                    onClick={() => onNavigateTab?.('followups', { view: 'meetings' })}
                    className="w-full px-4 py-2 text-left hover:bg-amber-50/30 flex items-center justify-between gap-2 text-xs"
                  >
                    <div className="min-w-0">
                      <div className="font-semibold text-slate-900 truncate">{m.companyName} — {m.subject}</div>
                      <div className="text-[11px] text-slate-500">{m.salespersonName}</div>
                    </div>
                    <span className="shrink-0 font-mono text-[10.5px] px-2 py-0.5 rounded bg-amber-100 text-amber-800">
                      {m.dateJakarta} • Update outcome
                    </span>
                  </button>
                ))}
              </>
            )}
          </div>
        </div>
      </div>

      {/* Target Companies & Recent Sales Activity */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <div className="bg-white rounded-xl border border-slate-200/90 shadow-2xs overflow-hidden">
          <div className="px-4 py-2.5 border-b border-slate-200 flex items-center justify-between">
            <h3 className="text-xs font-bold text-slate-800 uppercase tracking-wider flex items-center gap-1.5">
              <Building2 className="w-3.5 h-3.5 text-emerald-600" />
              <span>Target Companies ({targetCompanyRows.length})</span>
            </h3>
            <button onClick={() => onNavigateTab?.('customers')} className="text-xs font-semibold text-blue-600 hover:underline">
              Customers →
            </button>
          </div>
          <div className="overflow-x-auto max-h-72 overflow-y-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="bg-slate-50 border-b border-slate-200 text-[11px] font-bold text-slate-600 uppercase">
                  <th className="py-2 px-3">Company</th>
                  <th className="py-2 px-3">Salesperson</th>
                  <th className="py-2 px-3">Last Contact</th>
                  <th className="py-2 px-3 text-center">Inq.</th>
                  <th className="py-2 px-3">Next Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {targetCompanyRows.length === 0 ? (
                  <tr><td colSpan={5} className="py-6 text-center text-slate-400">No active assignments.</td></tr>
                ) : (
                  targetCompanyRows.slice(0, 12).map((row) => (
                    <tr
                      key={row.key}
                      onClick={() => row.customerId && onOpenCustomer?.(row.customerId)}
                      className={`hover:bg-slate-50 cursor-pointer ${row.needsAttention ? 'bg-amber-50/40' : ''}`}
                    >
                      <td className="py-2 px-3 font-semibold text-slate-900">{row.companyName}</td>
                      <td className="py-2 px-3 text-slate-700">{row.assignedSalesName}</td>
                      <td className="py-2 px-3 whitespace-nowrap text-slate-600">
                        {row.lastActualContactDate || <span className="text-amber-700 font-medium">No recorded contact</span>}
                      </td>
                      <td className="py-2 px-3 text-center font-semibold">{row.inquiryCount}</td>
                      <td className="py-2 px-3 text-slate-700">{row.nextAction}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>

        <div className="bg-white rounded-xl border border-slate-200/90 shadow-2xs overflow-hidden">
          <div className="px-4 py-2.5 border-b border-slate-200 flex items-center justify-between">
            <h3 className="text-xs font-bold text-slate-800 uppercase tracking-wider">
              Recent Customer-Facing Sales Activity
            </h3>
            <span className="text-[11px] text-slate-500">{scopedActivitiesInRange.length} in period</span>
          </div>
          <div className="divide-y divide-slate-100 max-h-72 overflow-y-auto">
            {scopedActivitiesInRange.length === 0 ? (
              <div className="py-6 text-center text-xs text-slate-400">No recorded customer-facing sales activities in this period.</div>
            ) : (
              scopedActivitiesInRange.slice(0, 15).map((act) => (
                <div
                  key={act.id}
                  onClick={() => {
                    if (act.inquiryId) onOpenInquiry?.(act.inquiryId);
                    else if (act.customerId) onOpenCustomer?.(act.customerId);
                  }}
                  className="px-4 py-2 hover:bg-slate-50 cursor-pointer flex items-center justify-between gap-2 text-xs"
                >
                  <div className="flex items-start gap-2 min-w-0">
                    <span className="mt-0.5 shrink-0">{channelIcon(act.channel)}</span>
                    <div className="min-w-0">
                      <div className="font-semibold text-slate-900 truncate">
                        {act.companyName} — {act.subject}
                      </div>
                      <div className="text-[11px] text-slate-500 truncate">
                        {act.salespersonName} • {act.channel}{act.direction === 'inbound' ? ' (Inbound)' : ''}
                      </div>
                    </div>
                  </div>
                  <span className="shrink-0 text-[11px] text-slate-500 whitespace-nowrap">
                    {act.dateJakarta} {formatTime(act.timestamp)}
                  </span>
                </div>
              ))
            )}
          </div>
        </div>
      </div>

      {/* Modal: Salesperson Detailed Activity Report */}
      {selectedSalesperson && (
        <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4">
          <div className="bg-white rounded-xl shadow-2xl border border-slate-200 w-full max-w-4xl max-h-[85vh] flex flex-col overflow-hidden">
            <div className="px-5 py-3.5 border-b border-slate-200 bg-slate-50 flex items-center justify-between">
              <div>
                <h3 className="text-sm font-bold text-slate-900">
                  Salesperson Activity Detail — {selectedSalesperson.name}
                </h3>
                <p className="text-xs text-slate-500">
                  {dateRange.startDate} to {dateRange.endDate} • {selectedSalesperson.activities.length} customer-facing activities
                </p>
              </div>
              <button onClick={() => setSelectedSalesperson(null)} className="p-1 text-slate-400 hover:text-slate-600 rounded">
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="overflow-auto flex-1">
              <table className="w-full text-left border-collapse text-xs">
                <thead className="sticky top-0 bg-slate-50 border-b border-slate-200 text-[11px] font-bold text-slate-600 uppercase">
                  <tr>
                    <th className="py-2 px-3">Date &amp; Time</th>
                    <th className="py-2 px-3">Company</th>
                    <th className="py-2 px-3">Contact</th>
                    <th className="py-2 px-3">Channel</th>
                    <th className="py-2 px-3">Status / Outcome</th>
                    <th className="py-2 px-3">Notes / Subject</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {selectedSalesperson.activities.length === 0 ? (
                    <tr><td colSpan={6} className="py-8 text-center text-slate-400">No recorded activities in this period.</td></tr>
                  ) : (
                    selectedSalesperson.activities.map((a) => (
                      <tr key={a.id} className="hover:bg-slate-50">
                        <td className="py-2 px-3 whitespace-nowrap text-slate-600">{a.dateJakarta} {formatTime(a.timestamp)}</td>
                        <td className="py-2 px-3 font-semibold text-slate-900">{a.companyName}</td>
                        <td className="py-2 px-3 text-slate-600">{a.contactPerson || '—'}</td>
                        <td className="py-2 px-3">{a.channel}</td>
                        <td className="py-2 px-3 text-slate-600">{a.outcome || (a.status === 'completed' ? 'Completed' : 'Scheduled')}</td>
                        <td className="py-2 px-3 text-slate-700 max-w-xs truncate" title={a.notes || a.subject}>{a.subject}{a.notes ? ` — ${a.notes}` : ''}</td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* Modal: KPI Supporting Records */}
      {kpiDrilldown && (
        <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4">
          <div className="bg-white rounded-xl shadow-2xl border border-slate-200 w-full max-w-2xl max-h-[80vh] flex flex-col overflow-hidden">
            <div className="px-5 py-3.5 border-b border-slate-200 bg-slate-50 flex items-center justify-between">
              <div>
                <h3 className="text-sm font-bold text-slate-900">{kpiDrilldown.title}</h3>
                <p className="text-xs text-slate-500">{kpiDrilldown.subtitle}</p>
              </div>
              <button onClick={() => setKpiDrilldown(null)} className="p-1 text-slate-400 hover:text-slate-600 rounded">
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="divide-y divide-slate-100 overflow-y-auto flex-1">
              {kpiDrilldown.items.length === 0 ? (
                <div className="py-8 text-center text-xs text-slate-400">No matching records.</div>
              ) : (
                kpiDrilldown.items.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => {
                      setKpiDrilldown(null);
                      if (item.inquiryId) onOpenInquiry?.(item.inquiryId);
                      else if (item.customerId) onOpenCustomer?.(item.customerId);
                    }}
                    className="w-full px-4 py-2.5 text-left hover:bg-slate-50 flex items-center justify-between gap-3 text-xs"
                  >
                    <div className="min-w-0">
                      <div className="font-semibold text-slate-900 truncate">{item.primary}</div>
                      <div className="text-[11px] text-slate-500 truncate">{item.secondary}</div>
                    </div>
                    <span className="shrink-0 text-[11px] text-slate-500 font-mono">{item.meta}</span>
                  </button>
                ))
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
