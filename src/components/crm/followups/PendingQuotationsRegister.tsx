import { useEffect, useMemo, useState } from 'react';
import { supabase } from '../../../lib/supabase';
import { showToast } from '../../ToastNotification';
import { GmailLikeComposer } from '../GmailLikeComposer';
import {
  buildFollowUpHistoryByInquiry,
  buildProductOpportunities,
  getPendingQuotationsRegister,
  toJakartaDateStr,
  toJakartaTimeStr,
  type FollowUpHistoryEntry,
  type PendingQuoteAgeBucket,
  type ProductOpportunity,
} from '../../../utils/crmFollowupEngine';
import {
  Search,
  Clock,
  X,
  User,
  Send,
  AlertTriangle,
  History,
  Mail,
} from 'lucide-react';

interface Props {
  onOpenInquiry?: (inquiryId: string) => void;
  onOpenCustomer?: (customerId: string) => void;
  initialAgeBucket?: PendingQuoteAgeBucket;
  initialAssignedTo?: string;
}

export function PendingQuotationsRegister({
  onOpenInquiry,
  onOpenCustomer,
  initialAgeBucket = 'all',
  initialAssignedTo = 'all',
}: Props) {
  const [loading, setLoading] = useState(true);
  const [rawInquiries, setRawInquiries] = useState<any[]>([]);
  const [rawItems, setRawItems] = useState<any[]>([]);
  const [opportunities, setOpportunities] = useState<ProductOpportunity[]>([]);
  const [salesMembers, setSalesMembers] = useState<Array<{ id: string; name: string }>>([]);
  const [followUpEmailTargets, setFollowUpEmailTargets] = useState<any[] | null>(null);
  const [followUpHistoryByInquiry, setFollowUpHistoryByInquiry] = useState<Map<string, FollowUpHistoryEntry[]>>(new Map());
  const [historyModalTarget, setHistoryModalTarget] = useState<{
    opp: ProductOpportunity;
    entries: FollowUpHistoryEntry[];
  } | null>(null);
  const [followUpConfirmTarget, setFollowUpConfirmTarget] = useState<{
    opp: ProductOpportunity;
    composerRows: any[];
    history: FollowUpHistoryEntry[];
  } | null>(null);

  const [ageBucket, setAgeBucket] = useState<PendingQuoteAgeBucket>(initialAgeBucket);
  const [assignedTo, setAssignedTo] = useState<string>(initialAssignedTo);
  const [search, setSearch] = useState('');
  const [sortBy, setSortBy] = useState<'days_desc' | 'days_asc' | 'value_desc' | 'date_desc'>('days_desc');

  useEffect(() => {
    setAgeBucket(initialAgeBucket);
  }, [initialAgeBucket]);

  useEffect(() => {
    setAssignedTo(initialAssignedTo);
  }, [initialAssignedTo]);

  const loadData = async () => {
    setLoading(true);
    try {
      const [inqRes, itemsRes, salesRes, emailRes, logRes, linkRes, timelineRes, profilesRes] = await Promise.all([
        supabase
          .from('crm_inquiries')
          .select('*')
          .eq('is_archived', false)
          .order('created_at', { ascending: false }),
        supabase
          .from('crm_inquiry_items')
          .select('*'),
        supabase
          .from('sales_team_members')
          .select('id, name')
          .eq('is_active', true)
          .order('name'),
        supabase
          .from('crm_email_activities')
          .select('id, inquiry_id, email_type, subject, to_email, sent_date, gmail_message_id, gmail_thread_id, created_by')
          .eq('email_type', 'sent')
          .not('inquiry_id', 'is', null)
          .order('sent_date', { ascending: false })
          .limit(1000),
        supabase
          .from('crm_activity_logs')
          .select('id, inquiry_id, activity_title, activity_description, activity_date, created_by, created_at')
          .in('activity_title', ['Quotation email sent', 'Follow-up reminder email sent'])
          .not('inquiry_id', 'is', null),
        supabase
          .from('email_inquiry_links')
          .select('inquiry_id')
          .eq('link_type', 'customer_quote')
          .not('inquiry_id', 'is', null),
        supabase
          .from('crm_inquiry_timeline')
          .select('id, inquiry_id, event_title, event_description, related_email_id, performed_by, event_timestamp, created_at')
          .eq('event_title', 'Follow-up reminder email sent')
          .not('inquiry_id', 'is', null),
        supabase
          .from('user_profiles')
          .select('id, full_name'),
      ]);

      if (inqRes.error) throw inqRes.error;

      const salesList = salesRes.data || [];
      setSalesMembers(salesList);
      const salesNameById = new Map<string, string>(salesList.map((m: any) => [m.id, m.name]));

      const lastEmailByInquiryId = new Map<string, string>();
      for (const e of emailRes.data || []) {
        if (e.inquiry_id && e.sent_date && !lastEmailByInquiryId.has(e.inquiry_id)) {
          lastEmailByInquiryId.set(e.inquiry_id, e.sent_date);
        }
      }

      // Authoritative provenance: only inquiries with verified customer quotation email logs/links
      const verifiedQuoteIds = new Set<string>();
      for (const r of logRes.data || []) {
        if (r.inquiry_id) verifiedQuoteIds.add(r.inquiry_id);
      }
      for (const r of linkRes.data || []) {
        if (r.inquiry_id) verifiedQuoteIds.add(r.inquiry_id);
      }

      setRawInquiries(inqRes.data || []);
      setRawItems(itemsRes.data || []);

      const senderNameById = new Map<string, string>(
        (profilesRes.data || []).map((p: any) => [p.id, p.full_name || 'Sales'])
      );
      const historyMap = buildFollowUpHistoryByInquiry({
        timelineRows: timelineRes.data || [],
        activityLogRows: logRes.data || [],
        emailActivities: emailRes.data || [],
        senderNameById,
      });
      setFollowUpHistoryByInquiry(historyMap);

      const opps = buildProductOpportunities({
        inquiries: inqRes.data || [],
        inquiryItems: itemsRes.data || [],
        salesNameById,
        lastCustomerEmailByInquiryId: lastEmailByInquiryId,
        verifiedCustomerQuoteInquiryIds: verifiedQuoteIds,
      });

      setOpportunities(opps);
    } catch (err: any) {
      console.error('Failed to load Pending Quotations Register:', err);
      showToast({ type: 'error', title: 'Error', message: err.message || 'Failed to load pending quotations' });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadData();
  }, []);

  const rows = useMemo(
    () =>
      getPendingQuotationsRegister({
        opportunities,
        ageBucket,
        assignedTo,
        search,
        sortBy,
      }),
    [opportunities, ageBucket, assignedTo, search, sortBy]
  );

  const handleOpenSendFollowUp = (opp: ProductOpportunity) => {
    const parentRaw = rawInquiries.find((r) => r.id === opp.inquiryId);
    if (!parentRaw) return;

    // Include all open quoted products belonging to the same quotation:
    // 1) Child items under the same parent_inquiry_id, OR
    // 2) Sibling .1/.2/.3 rows sharing the same base inquiry number + customer + submission date.
    const baseNo = (opp.inquiryNumber || '').replace(/\.\d+$/, '');
    const relatedOpenOpps = opportunities.filter((o) => {
      if (o.salesStatus === 'won' || o.salesStatus === 'lost' || !o.quoteSubmittedAt) return false;
      if (opp.isChildItem && o.inquiryId === opp.inquiryId) return true;
      const oBase = (o.inquiryNumber || '').replace(/\.\d+$/, '');
      return (
        baseNo &&
        oBase === baseNo &&
        o.companyName === opp.companyName &&
        o.quoteSubmittedDateJakarta === opp.quoteSubmittedDateJakarta
      );
    });

    const targetOpps = relatedOpenOpps.length > 0 ? relatedOpenOpps : [opp];
    const composerRows = targetOpps.map((t) => {
      const inqRow = rawInquiries.find((r) => r.id === t.inquiryId) || parentRaw;
      if (t.isChildItem && t.itemId) {
        const itemRow = rawItems.find((it) => it.id === t.itemId);
        return {
          ...inqRow,
          inquiryItemId: t.itemId,
          product_name: itemRow?.product_name || t.productName,
          specification: itemRow?.specification ?? inqRow.specification,
          quantity: itemRow?.quantity || t.quantity || '',
          offered_price: itemRow?.offered_price ?? t.quotedPrice,
          offered_price_currency: itemRow?.offered_price_currency ?? t.quotedCurrency,
          delivery_date: itemRow?.delivery_date ?? inqRow.delivery_date,
          delivery_terms: itemRow?.delivery_terms ?? inqRow.delivery_terms,
          supplier_name: itemRow?.supplier_name ?? itemRow?.make ?? inqRow.supplier_name,
        };
      }
      return inqRow;
    });

    const history = followUpHistoryByInquiry.get(opp.inquiryId) || [];
    if (history.length > 0) {
      setFollowUpConfirmTarget({ opp, composerRows, history });
      return;
    }

    setFollowUpEmailTargets(composerRows);
  };

  const ageBadgeClass = (days: number | null) => {
    if ((days ?? 0) > 15) return 'bg-red-100 text-red-800 border-red-200';
    if ((days ?? 0) >= 8) return 'bg-orange-100 text-orange-800 border-orange-200';
    if ((days ?? 0) >= 4) return 'bg-amber-100 text-amber-800 border-amber-200';
    return 'bg-blue-100 text-blue-800 border-blue-200';
  };

  return (
    <div className="bg-white rounded-xl border border-slate-200/90 shadow-2xs overflow-hidden">
      {/* Compact Header & Toolbar */}
      <div className="px-3 py-2 border-b border-slate-200/90 flex items-center justify-between gap-2 flex-wrap">
        <h2 className="text-sm font-bold text-slate-900 flex items-center gap-1.5 shrink-0">
          <Clock className="w-4 h-4 text-blue-600" />
          <span>Quotation Follow-ups</span>
          <span className="px-1.5 py-0.2 text-[11px] font-semibold rounded-full bg-blue-50 text-blue-700 border border-blue-200">
            {rows.length} waiting
          </span>
        </h2>

        {/* Search, Salesperson, Sort in one compact horizontal toolbar */}
        <div className="flex items-center gap-2 flex-wrap flex-1 justify-end min-w-[260px]">
          <div className="relative flex-1 min-w-[180px] max-w-[300px]">
            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search customer, product, or inquiry #..."
              className="w-full pl-7 pr-2.5 py-1 text-xs border border-slate-200 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500"
            />
          </div>

          <div className="flex items-center gap-1">
            <User className="w-3.5 h-3.5 text-slate-400 shrink-0" />
            <select
              aria-label="Filter by salesperson"
              value={assignedTo}
              onChange={(e) => setAssignedTo(e.target.value)}
              className="text-xs border border-slate-200 rounded-md px-2 py-1 bg-white text-slate-700"
            >
              <option value="all">All Salespeople</option>
              {salesMembers.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.name}
                </option>
              ))}
            </select>
          </div>

          <select
            aria-label="Sort quotations"
            value={sortBy}
            onChange={(e) => setSortBy(e.target.value as any)}
            className="text-xs border border-slate-200 rounded-md px-2 py-1 bg-white text-slate-700"
          >
            <option value="days_desc">Sort: Oldest Waiting First</option>
            <option value="days_asc">Sort: Newest Waiting First</option>
            <option value="date_desc">Sort: Latest Submission Date</option>
            <option value="value_desc">Sort: Highest Quoted Price</option>
          </select>
        </div>
      </div>

      {/* Register Table */}
      <div className="overflow-x-auto">
        <table className="w-full text-left border-collapse">
          <thead>
            <tr className="bg-slate-50 border-b border-slate-200 text-[10.5px] font-bold text-slate-600 uppercase tracking-wider">
              <th className="py-1.5 px-2">Customer</th>
              <th className="py-1.5 px-2">Product</th>
              <th className="py-1.5 px-2">Inquiry No.</th>
              <th className="py-1.5 px-2">Submitted Date</th>
              <th className="py-1.5 px-2 text-center">Days Waiting</th>
              <th className="py-1.5 px-2 text-right">Quoted Price</th>
              <th className="py-1.5 px-2">Last Customer Contact</th>
              <th className="py-1.5 px-2">Follow-up History</th>
              <th className="py-1.5 px-2">Salesperson</th>
              <th className="py-1.5 px-2 text-right">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100 text-xs">
            {loading ? (
              <tr>
                <td colSpan={10} className="py-8 text-center text-slate-400">
                  Loading quotation follow-ups...
                </td>
              </tr>
            ) : rows.length === 0 ? (
              <tr>
                <td colSpan={10} className="py-8 text-center text-slate-500">
                  No submitted quotations match the selected filter.
                </td>
              </tr>
            ) : (
              rows.map((opp) => {
                const reminderHistory = followUpHistoryByInquiry.get(opp.inquiryId) || [];
                const latestReminder = reminderHistory.length > 0 ? reminderHistory[reminderHistory.length - 1] : null;
                const salespersonTextClass = opp.assignedSalesName ? 'text-slate-700' : 'text-amber-600';
                const contactDate = opp.lastCustomerCommunication ? toJakartaDateStr(opp.lastCustomerCommunication) : '';
                const contactTime = opp.lastCustomerCommunication ? toJakartaTimeStr(opp.lastCustomerCommunication) : '';
                return (
                <tr
                  key={opp.key}
                  onClick={() => onOpenInquiry?.(opp.inquiryId)}
                  className="hover:bg-blue-50/40 cursor-pointer transition-colors"
                >
                  <td className="py-1.5 px-2 font-semibold text-slate-900">
                    {opp.customerId && onOpenCustomer ? (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onOpenCustomer(opp.customerId!);
                        }}
                        className="no-compact text-left hover:text-blue-600 hover:underline p-0"
                      >
                        {opp.companyName}
                      </button>
                    ) : (
                      opp.companyName
                    )}
                  </td>
                  <td className="py-1.5 px-2 text-slate-800 max-w-[200px] truncate" title={opp.productName}>
                    {opp.productName}
                    {opp.quantity && <span className="text-slate-400 ml-1 text-[11px]">({opp.quantity})</span>}
                  </td>
                  <td className="py-1.5 px-2 font-mono text-[10.5px] text-slate-600 whitespace-nowrap">{opp.inquiryNumber}</td>
                  <td className="py-1.5 px-2 text-xs text-slate-700 whitespace-nowrap">
                    {opp.quoteSubmittedDateJakarta || '-'}
                  </td>
                  <td className="py-1.5 px-2 text-center">
                    <span
                      className={`inline-flex items-center px-1.5 py-0.2 rounded-full text-[10.5px] font-bold border ${ageBadgeClass(
                        opp.daysWaiting
                      )}`}
                    >
                      {opp.daysWaiting}d
                    </span>
                  </td>
                  <td className="py-1.5 px-2 text-right font-mono text-[11px] text-slate-800 whitespace-nowrap">
                    {opp.quotedPrice !== null
                      ? `${opp.quotedCurrency} ${opp.quotedPrice.toLocaleString()}`
                      : '—'}
                  </td>
                  <td className="py-1.5 px-2 text-slate-600 whitespace-nowrap leading-tight">
                    {contactDate ? (
                      <div className="flex flex-col">
                        <span className="text-[11px] text-slate-700">{contactDate}</span>
                        {contactTime && <span className="text-[10px] text-slate-400">{contactTime} WIB</span>}
                      </div>
                    ) : (
                      '—'
                    )}
                  </td>
                  <td className="py-1.5 px-2 whitespace-nowrap leading-tight" onClick={(e) => e.stopPropagation()}>
                    {latestReminder ? (
                      <button
                        type="button"
                        onClick={() => setHistoryModalTarget({ opp, entries: reminderHistory })}
                        className={`no-compact inline-flex items-start gap-1 text-left hover:underline p-0 ${salespersonTextClass}`}
                        title={`View all ${reminderHistory.length} sent follow-up reminder(s)`}
                      >
                        <History className="w-3 h-3 shrink-0 mt-0.5 opacity-75" />
                        <span className="flex flex-col">
                          <span className="text-[11px] font-medium">Follow-up {latestReminder.sequenceNumber}</span>
                          <span className="text-[10px] opacity-75">{latestReminder.dateFormatted}</span>
                        </span>
                      </button>
                    ) : (
                      <span
                        className="text-[11px] text-slate-400"
                        title="No follow-up sent yet"
                      >
                        0 sent
                      </span>
                    )}
                  </td>
                  <td className={`py-1.5 px-2 whitespace-nowrap text-xs ${salespersonTextClass}`}>
                    {opp.assignedSalesName || <span className="font-medium">Unassigned</span>}
                  </td>
                  <td className="py-1.5 px-2 text-right whitespace-nowrap">
                    <div className="inline-flex items-center" onClick={(e) => e.stopPropagation()}>
                      <button
                        type="button"
                        onClick={() => handleOpenSendFollowUp(opp)}
                        className="no-compact inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-semibold text-blue-700 bg-blue-50 hover:bg-blue-100 border border-blue-200 rounded"
                        title="Send Follow-up in original Gmail thread with full product table"
                      >
                        <Send className="w-3 h-3" />
                        <span>Follow-up</span>
                      </button>
                    </div>
                  </td>
                </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      {/* Complete Follow-up History Modal */}
      {historyModalTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
          <div className="bg-white rounded-xl shadow-xl border border-slate-200 w-full max-w-lg overflow-hidden">
            <div className="px-5 py-4 border-b border-slate-100 flex items-start justify-between gap-3">
              <div>
                <h3 className="text-sm font-bold text-slate-900 flex items-center gap-2">
                  <History className="w-4 h-4 text-indigo-600" />
                  <span>Follow-up Sent History</span>
                  <span className="px-2 py-0.5 text-[11px] font-semibold rounded-full bg-indigo-50 text-indigo-700 border border-indigo-200">
                    {historyModalTarget.entries.length} sent
                  </span>
                </h3>
                <p className="text-xs text-slate-500 mt-0.5">
                  {historyModalTarget.opp.companyName} — {historyModalTarget.opp.productName} ({historyModalTarget.opp.inquiryNumber})
                </p>
              </div>
              <button
                type="button"
                onClick={() => setHistoryModalTarget(null)}
                className="p-1 text-slate-400 hover:text-slate-600 rounded"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 max-h-[60vh] overflow-y-auto space-y-2.5">
              {historyModalTarget.entries.map((entry) => (
                <div
                  key={`${entry.sequenceNumber}-${entry.gmailMessageId || entry.emailActivityId || entry.sentAt}`}
                  className="rounded-lg border border-slate-200 bg-slate-50/70 p-3 space-y-1.5"
                >
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-bold bg-indigo-100 text-indigo-800">
                      Follow-up {entry.sequenceNumber}
                    </span>
                    <span className="text-[11px] font-semibold text-slate-700">
                      {entry.dateTimeFormatted}
                    </span>
                  </div>
                  <div className="text-xs font-medium text-slate-900 flex items-start gap-1.5">
                    <Mail className="w-3.5 h-3.5 text-slate-400 shrink-0 mt-0.5" />
                    <span>{entry.subject}</span>
                  </div>
                  {entry.toEmails.length > 0 && (
                    <div className="text-[11px] text-slate-600">
                      To: <span className="font-mono">{entry.toEmails.join(', ')}</span>
                    </div>
                  )}
                  <div className="flex items-center justify-between gap-2 text-[10px] text-slate-500 pt-0.5">
                    <span>{entry.sentByName ? `Sent by ${entry.sentByName}` : 'Sent via Gmail'}</span>
                    {entry.gmailMessageId && (
                      <span className="font-mono text-slate-400 truncate max-w-[180px]" title={`Gmail Msg ID: ${entry.gmailMessageId}`}>
                        Gmail #{entry.gmailMessageId.slice(0, 10)}…
                      </span>
                    )}
                  </div>
                </div>
              ))}
            </div>

            <div className="px-5 py-3 bg-slate-50 border-t border-slate-100 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setHistoryModalTarget(null)}
                className="px-3 py-1.5 text-xs font-semibold text-slate-600 hover:bg-slate-200/60 rounded-lg"
              >
                Close
              </button>
              <button
                type="button"
                onClick={() => {
                  const targetOpp = historyModalTarget.opp;
                  setHistoryModalTarget(null);
                  handleOpenSendFollowUp(targetOpp);
                }}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold bg-blue-600 text-white rounded-lg hover:bg-blue-700"
              >
                <Send className="w-3.5 h-3.5" />
                <span>Send Another Follow-up</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Confirmation Warning Before Sending Another Follow-up */}
      {followUpConfirmTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
          <div className="bg-white rounded-xl shadow-xl border border-amber-200 w-full max-w-md p-5 space-y-4">
            <div className="flex items-start gap-3">
              <div className="p-2 rounded-lg bg-amber-100 text-amber-700 shrink-0">
                <AlertTriangle className="w-5 h-5" />
              </div>
              <div className="flex-1">
                <h3 className="text-sm font-bold text-slate-900">
                  Follow-up Already Sent
                </h3>
                <p className="text-xs text-slate-600 mt-1">
                  {followUpConfirmTarget.opp.companyName} ({followUpConfirmTarget.opp.inquiryNumber}) already has{' '}
                  <strong className="text-slate-900">
                    {followUpConfirmTarget.history.length} follow-up reminder
                    {followUpConfirmTarget.history.length > 1 ? 's' : ''}
                  </strong>{' '}
                  sent.
                </p>
                <div className="mt-2.5 rounded-lg bg-amber-50 border border-amber-200 px-3 py-2 text-xs text-amber-900 space-y-0.5">
                  <div>
                    Latest sent:{' '}
                    <strong>
                      Follow-up{' '}
                      {followUpConfirmTarget.history[followUpConfirmTarget.history.length - 1].sequenceNumber} ·{' '}
                      {followUpConfirmTarget.history[followUpConfirmTarget.history.length - 1].dateTimeFormatted}
                    </strong>
                  </div>
                  <div className="text-[11px] text-amber-800">
                    Please confirm you genuinely need to send Follow-up{' '}
                    {followUpConfirmTarget.history.length + 1} so we do not flood the customer.
                  </div>
                </div>
              </div>
            </div>

            <div className="flex items-center justify-between gap-2 pt-2 border-t border-slate-100">
              <button
                type="button"
                onClick={() => {
                  const target = followUpConfirmTarget;
                  setFollowUpConfirmTarget(null);
                  setHistoryModalTarget({ opp: target.opp, entries: target.history });
                }}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-semibold text-indigo-700 hover:bg-indigo-50 rounded-lg"
              >
                <History className="w-3.5 h-3.5" />
                <span>View History</span>
              </button>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setFollowUpConfirmTarget(null)}
                  className="px-3 py-1.5 text-xs font-semibold text-slate-600 hover:bg-slate-100 rounded-lg"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const rowsToSend = followUpConfirmTarget.composerRows;
                    setFollowUpConfirmTarget(null);
                    setFollowUpEmailTargets(rowsToSend);
                  }}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold bg-amber-600 text-white rounded-lg hover:bg-amber-700"
                >
                  <Send className="w-3.5 h-3.5" />
                  <span>Proceed &amp; Draft Follow-up</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {followUpEmailTargets && followUpEmailTargets.length > 0 && (
        <GmailLikeComposer
          isOpen={true}
          onClose={() => {
            setFollowUpEmailTargets(null);
            void loadData();
          }}
          inquiry={followUpEmailTargets[0]}
          inquiries={followUpEmailTargets}
          mode="followup"
        />
      )}
    </div>
  );
}
