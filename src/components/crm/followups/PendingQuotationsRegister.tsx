import { useEffect, useMemo, useState } from 'react';
import { supabase } from '../../../lib/supabase';
import { useNavigation } from '../../../contexts/NavigationContext';
import { showToast } from '../../ToastNotification';
import { GmailLikeComposer } from '../GmailLikeComposer';
import {
  buildFollowUpHistoryByInquiry,
  buildProductOpportunities,
  getPendingQuotationsRegister,
  matchesAgeBucket,
  toJakartaDateStr,
  type FollowUpHistoryEntry,
  type PendingQuoteAgeBucket,
  type ProductOpportunity,
} from '../../../utils/crmFollowupEngine';
import {
  Search,
  RefreshCw,
  Clock,
  ExternalLink,
  XCircle,
  X,
  User,
  FileText,
  ShoppingCart,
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

const LOST_REASONS = [
  'Competitor lower price',
  'Customer project cancelled / on hold',
  'Delivery timeline mismatch',
  'Specification / regulatory issue',
  'No response after follow-ups',
  'Other',
];

export function PendingQuotationsRegister({
  onOpenInquiry,
  onOpenCustomer,
  initialAgeBucket = 'all',
  initialAssignedTo = 'all',
}: Props) {
  const { setCurrentPage, setNavigationData } = useNavigation();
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

  // Explicit Lost modal
  const [lostTarget, setLostTarget] = useState<ProductOpportunity | null>(null);
  const [lostReason, setLostReason] = useState(LOST_REASONS[0]);
  const [lostNotes, setLostNotes] = useState('');
  const [savingLost, setSavingLost] = useState(false);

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

  const allPendingBase = useMemo(
    () =>
      getPendingQuotationsRegister({
        opportunities,
        ageBucket: 'all',
        assignedTo,
        search,
        sortBy,
      }),
    [opportunities, assignedTo, search, sortBy]
  );

  const bucketCounts = useMemo(() => {
    const counts = { all: 0, '1-3': 0, '4-7': 0, '8-15': 0, '15+': 0 };
    for (const opp of allPendingBase) {
      counts.all++;
      if (matchesAgeBucket(opp.daysWaiting, '1-3')) counts['1-3']++;
      else if (matchesAgeBucket(opp.daysWaiting, '4-7')) counts['4-7']++;
      else if (matchesAgeBucket(opp.daysWaiting, '8-15')) counts['8-15']++;
      else if (matchesAgeBucket(opp.daysWaiting, '15+')) counts['15+']++;
    }
    return counts;
  }, [allPendingBase]);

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

  const handleConfirmLost = async () => {
    if (!lostTarget) return;
    const reasonText = lostNotes.trim() ? `${lostReason}: ${lostNotes.trim()}` : lostReason;
    if (!reasonText.trim()) {
      showToast({ type: 'error', title: 'Required', message: 'Please provide a reason before marking as Lost.' });
      return;
    }

    setSavingLost(true);
    try {
      const nowIso = new Date().toISOString();
      if (lostTarget.isChildItem && lostTarget.itemId) {
        const { error } = await supabase
          .from('crm_inquiry_items')
          .update({
            quote_status: 'lost',
            status: 'lost',
            lost_at: nowIso,
            lost_reason: reasonText,
          })
          .eq('id', lostTarget.itemId);
        if (error) throw error;
      } else {
        const { error } = await supabase
          .from('crm_inquiries')
          .update({
            quote_status: 'lost',
            pipeline_status: 'lost',
            status: 'lost',
            lost_at: nowIso,
            lost_reason: reasonText,
          })
          .eq('id', lostTarget.inquiryId);
        if (error) throw error;
      }

      // Preserve complete history via activity log
      await supabase.from('crm_activity_logs').insert([
        {
          inquiry_id: lostTarget.inquiryId,
          activity_type: 'status_change',
          activity_title: `Marked Lost: ${lostTarget.productName}`,
          activity_description: `Reason: ${reasonText}`,
          activity_date: nowIso,
        },
      ]);

      showToast({ type: 'success', title: 'Updated', message: `${lostTarget.productName} marked as Lost.` });
      setLostTarget(null);
      setLostNotes('');
      await loadData();
    } catch (err: any) {
      showToast({ type: 'error', title: 'Error', message: err.message || 'Failed to mark opportunity as Lost' });
    } finally {
      setSavingLost(false);
    }
  };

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
      {/* Header & Controls */}
      <div className="p-4 border-b border-slate-200/90 space-y-3">
        <div className="flex items-center justify-between gap-3 flex-wrap">
          <div>
            <h2 className="text-base font-bold text-slate-900 flex items-center gap-2">
              <Clock className="w-4 h-4 text-blue-600" />
              <span>Pending Quotations Register</span>
              <span className="px-2 py-0.5 text-xs font-semibold rounded-full bg-blue-50 text-blue-700 border border-blue-200">
                {rows.length} waiting
              </span>
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Derived from submitted customer quotations (follow-up starts the day after price submission). Click any row to open inquiry &amp; email history.
            </p>
          </div>
          <button
            type="button"
            onClick={() => void loadData()}
            disabled={loading}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg border border-slate-200 text-slate-700 hover:bg-slate-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span>Refresh</span>
          </button>
        </div>

        {/* Age Buckets */}
        <div className="flex items-center gap-2 flex-wrap">
          {(
            [
              ['all', 'All Pending', bucketCounts.all],
              ['1-3', '1–3 days', bucketCounts['1-3']],
              ['4-7', '4–7 days', bucketCounts['4-7']],
              ['8-15', '8–15 days', bucketCounts['8-15']],
              ['15+', '> 15 days', bucketCounts['15+']],
            ] as const
          ).map(([key, label, count]) => (
            <button
              key={key}
              type="button"
              onClick={() => setAgeBucket(key)}
              className={`px-3 py-1.5 rounded-lg text-xs font-semibold border transition flex items-center gap-1.5 ${
                ageBucket === key
                  ? 'bg-slate-900 text-white border-slate-900'
                  : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
              }`}
            >
              <span>{label}</span>
              <span
                className={`px-1.5 py-0.2 rounded text-[11px] ${
                  ageBucket === key ? 'bg-white/20 text-white' : 'bg-slate-100 text-slate-600'
                }`}
              >
                {count}
              </span>
            </button>
          ))}
        </div>

        {/* Search, Salesperson, Sort */}
        <div className="flex items-center gap-2 flex-wrap">
          <div className="relative flex-1 min-w-[220px]">
            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search customer, product, or inquiry #..."
              className="w-full pl-8 pr-3 py-1.5 text-xs border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500"
            />
          </div>

          <div className="flex items-center gap-1.5">
            <User className="w-3.5 h-3.5 text-slate-400" />
            <select
              value={assignedTo}
              onChange={(e) => setAssignedTo(e.target.value)}
              className="text-xs border border-slate-200 rounded-lg px-2.5 py-1.5 bg-white text-slate-700"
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
            value={sortBy}
            onChange={(e) => setSortBy(e.target.value as any)}
            className="text-xs border border-slate-200 rounded-lg px-2.5 py-1.5 bg-white text-slate-700"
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
            <tr className="bg-slate-50 border-b border-slate-200 text-[11px] font-bold text-slate-600 uppercase tracking-wider">
              <th className="py-2.5 px-3">Customer</th>
              <th className="py-2.5 px-3">Product</th>
              <th className="py-2.5 px-3">Inquiry #</th>
              <th className="py-2.5 px-3">Price Submitted</th>
              <th className="py-2.5 px-3 text-center">Days Waiting</th>
              <th className="py-2.5 px-3 text-right">Quoted Price</th>
              <th className="py-2.5 px-3">Last Customer Comm.</th>
              <th className="py-2.5 px-3">Follow-up History</th>
              <th className="py-2.5 px-3">Next Action</th>
              <th className="py-2.5 px-3">Salesperson</th>
              <th className="py-2.5 px-3">Status</th>
              <th className="py-2.5 px-3 text-right">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100 text-xs">
            {loading ? (
              <tr>
                <td colSpan={12} className="py-10 text-center text-slate-400">
                  Loading pending quotations...
                </td>
              </tr>
            ) : rows.length === 0 ? (
              <tr>
                <td colSpan={12} className="py-10 text-center text-slate-500">
                  No pending quotations match the selected filter.
                </td>
              </tr>
            ) : (
              rows.map((opp) => {
                const reminderHistory = followUpHistoryByInquiry.get(opp.inquiryId) || [];
                const latestReminder = reminderHistory.length > 0 ? reminderHistory[reminderHistory.length - 1] : null;
                return (
                <tr
                  key={opp.key}
                  onClick={() => onOpenInquiry?.(opp.inquiryId)}
                  className="hover:bg-blue-50/40 cursor-pointer transition-colors"
                >
                  <td className="py-2.5 px-3 font-semibold text-slate-900">
                    {opp.customerId && onOpenCustomer ? (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onOpenCustomer(opp.customerId!);
                        }}
                        className="text-left hover:text-blue-600 hover:underline"
                      >
                        {opp.companyName}
                      </button>
                    ) : (
                      opp.companyName
                    )}
                  </td>
                  <td className="py-2.5 px-3 text-slate-800 max-w-[220px] truncate" title={opp.productName}>
                    {opp.productName}
                    {opp.quantity && <span className="text-slate-400 ml-1">({opp.quantity})</span>}
                  </td>
                  <td className="py-2.5 px-3 font-mono text-[11px] text-slate-600">{opp.inquiryNumber}</td>
                  <td className="py-2.5 px-3 text-slate-700 whitespace-nowrap">
                    {opp.quoteSubmittedDateJakarta || '-'}
                  </td>
                  <td className="py-2.5 px-3 text-center">
                    <span
                      className={`inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-bold border ${ageBadgeClass(
                        opp.daysWaiting
                      )}`}
                    >
                      {opp.daysWaiting}d
                    </span>
                  </td>
                  <td className="py-2.5 px-3 text-right font-mono text-slate-800 whitespace-nowrap">
                    {opp.quotedPrice !== null
                      ? `${opp.quotedCurrency} ${opp.quotedPrice.toLocaleString()}`
                      : '—'}
                  </td>
                  <td className="py-2.5 px-3 text-slate-600 whitespace-nowrap">
                    {opp.lastCustomerCommunication ? toJakartaDateStr(opp.lastCustomerCommunication) : '—'}
                  </td>
                  <td className="py-2.5 px-3 whitespace-nowrap" onClick={(e) => e.stopPropagation()}>
                    {latestReminder ? (
                      <button
                        type="button"
                        onClick={() => setHistoryModalTarget({ opp, entries: reminderHistory })}
                        className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md text-[11px] font-semibold bg-indigo-50 text-indigo-700 border border-indigo-200 hover:bg-indigo-100 transition-colors"
                        title={`View all ${reminderHistory.length} sent follow-up reminder(s)`}
                      >
                        <History className="w-3 h-3 shrink-0" />
                        <span>
                          Follow-up {latestReminder.sequenceNumber} · {latestReminder.dateFormatted}
                        </span>
                      </button>
                    ) : (
                      <span
                        className="inline-flex items-center px-2 py-0.5 rounded text-[11px] font-medium bg-slate-100 text-slate-500 border border-slate-200"
                        title="No follow-up sent yet"
                      >
                        0 sent
                      </span>
                    )}
                  </td>
                  <td className="py-2.5 px-3 text-slate-700">{opp.nextAction}</td>
                  <td className="py-2.5 px-3 text-slate-700 whitespace-nowrap">
                    {opp.assignedSalesName || <span className="text-amber-600 font-medium">Unassigned</span>}
                  </td>
                  <td className="py-2.5 px-3">
                    <span className="inline-flex items-center px-2 py-0.5 rounded text-[11px] font-semibold bg-amber-50 text-amber-800 border border-amber-200">
                      Follow-up Due
                    </span>
                  </td>
                  <td className="py-2.5 px-3 text-right whitespace-nowrap">
                    <div className="inline-flex items-center gap-1" onClick={(e) => e.stopPropagation()}>
                      <button
                        type="button"
                        onClick={() => handleOpenSendFollowUp(opp)}
                        className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-semibold text-blue-700 bg-blue-50 hover:bg-blue-100 border border-blue-200 rounded"
                        title="Send Follow-up in original Gmail thread with full product table"
                      >
                        <Send className="w-3 h-3" />
                        <span>Follow-up</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          const numericQty = opp.quantity ? Number(String(opp.quantity).replace(/[^0-9.]/g, '')) || 1 : 1;
                          setNavigationData({
                            createSalesOrder: true,
                            prefill: {
                              customer_id: opp.customerId || undefined,
                              inquiry_id: opp.inquiryId,
                              inquiry_item_id: opp.itemId || undefined,
                              product_name: opp.productName,
                              quantity: numericQty,
                              unit_price: opp.quotedPrice ?? 0,
                              currency: opp.quotedCurrency || 'IDR',
                            },
                          });
                          setCurrentPage('sales-orders');
                        }}
                        className="p-1 text-emerald-600 hover:bg-emerald-50 rounded"
                        title="Convert this product to Sales Order"
                      >
                        <ShoppingCart className="w-3.5 h-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => onOpenInquiry?.(opp.inquiryId)}
                        className="p-1 text-blue-600 hover:bg-blue-50 rounded"
                        title="Open inquiry & communication history"
                      >
                        <ExternalLink className="w-3.5 h-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setLostTarget(opp);
                          setLostReason(LOST_REASONS[0]);
                          setLostNotes('');
                        }}
                        className="p-1 text-red-600 hover:bg-red-50 rounded"
                        title="Mark opportunity as Lost"
                      >
                        <XCircle className="w-3.5 h-3.5" />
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

      {/* Explicit Mark Lost Modal */}
      {lostTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
          <div className="bg-white rounded-xl shadow-xl border border-slate-200 w-full max-w-md p-5 space-y-4">
            <div className="flex items-start justify-between gap-2">
              <div>
                <h3 className="text-sm font-bold text-slate-900">Mark Quotation as Lost</h3>
                <p className="text-xs text-slate-500 mt-0.5">
                  {lostTarget.companyName} — {lostTarget.productName} ({lostTarget.inquiryNumber})
                </p>
              </div>
              <button
                type="button"
                onClick={() => setLostTarget(null)}
                className="p-1 text-slate-400 hover:text-slate-600 rounded"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="space-y-3">
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  Reason (Required)
                </label>
                <select
                  value={lostReason}
                  onChange={(e) => setLostReason(e.target.value)}
                  className="w-full text-xs border border-slate-300 rounded-lg px-3 py-2 bg-white"
                >
                  {LOST_REASONS.map((r) => (
                    <option key={r} value={r}>
                      {r}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  Additional Notes (Optional)
                </label>
                <textarea
                  rows={3}
                  value={lostNotes}
                  onChange={(e) => setLostNotes(e.target.value)}
                  placeholder="Competitor price, customer feedback, or context..."
                  className="w-full text-xs border border-slate-300 rounded-lg px-3 py-2"
                />
              </div>
            </div>

            <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-100">
              <button
                type="button"
                onClick={() => setLostTarget(null)}
                className="px-3 py-1.5 text-xs font-semibold text-slate-600 hover:bg-slate-100 rounded-lg"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={savingLost}
                onClick={() => void handleConfirmLost()}
                className="px-3 py-1.5 text-xs font-semibold bg-red-600 text-white rounded-lg hover:bg-red-700 disabled:opacity-50"
              >
                {savingLost ? 'Saving...' : 'Confirm Lost'}
              </button>
            </div>
          </div>
        </div>
      )}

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
