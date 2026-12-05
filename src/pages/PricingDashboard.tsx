import { useCallback, useEffect, useState } from 'react';
import { Layout } from '../components/Layout';
import { supabase } from '../lib/supabase';
import { useAuth } from '../contexts/AuthContext';
import { useNavigation } from '../contexts/NavigationContext';
import { canSeeInternalPricing } from '../utils/permissions';
import {
  isSentSourcingInquiry,
  deriveSourcingRouteSimple,
  hasReceivedSupplierPrice,
  isAnviDocsPending,
  isEligibleForDailyIndiaReminder,
  isInquiryClosedOrWonLost,
  type SourcingStatusRow,
} from '../utils/sourcingSheetStatus';
import {
  Clock,
  AlertCircle,
  FileText,
  RefreshCw,
  Send,
  DollarSign,
} from 'lucide-react';

interface PricingOverviewCounts {
  indiaPricePending: number;
  dailyReminderDue: number;
  waitingSupplierReply: number;
  priceReceivedDocsPending: number;
  needKunalPricing: number;
  readyForSalesNotSent: number;
  lastReminderSentAt: string | null;
}

interface CardProps {
  icon: React.ElementType;
  label: string;
  value: number;
  color: string;
  description?: string;
  onClick?: () => void;
}

function Card({ icon: Icon, label, value, color, description, onClick }: CardProps) {
  return (
    <button
      onClick={onClick}
      className="text-left bg-white border border-gray-200 rounded-md px-3 py-2.5 hover:border-blue-300 hover:shadow-sm transition disabled:cursor-default"
      disabled={!onClick}
    >
      <div className="flex items-center justify-between mb-1.5">
        <div className={`w-6 h-6 flex items-center justify-center rounded ${color}`}>
          <Icon className="w-3.5 h-3.5" />
        </div>
        <span className="text-xl font-semibold text-gray-900 leading-none">{value}</span>
      </div>
      <p className="text-xs font-medium text-gray-800 leading-tight">{label}</p>
      {description && <p className="text-[11px] text-gray-500 mt-0.5 leading-snug">{description}</p>}
    </button>
  );
}

export function PricingDashboard() {
  const { profile } = useAuth();
  const { setCurrentPage, setNavigationData } = useNavigation();
  const role = profile?.role || 'sales';
  const showKunal = canSeeInternalPricing(role, profile?.id, profile?.email);
  const showAnvi = role === 'admin' || role === 'manager' || role === 'sales';

  const [counts, setCounts] = useState<PricingOverviewCounts>({
    indiaPricePending: 0,
    dailyReminderDue: 0,
    waitingSupplierReply: 0,
    priceReceivedDocsPending: 0,
    needKunalPricing: 0,
    readyForSalesNotSent: 0,
    lastReminderSentAt: null,
  });
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    const [inqRes, optRes, docRes, runRes] = await Promise.all([
      supabase
        .from('crm_inquiries')
        .select(
          'id, canonical_inquiry_id, source_status, source_type, supplier_name, supplier_country, last_sourcing_sent_at, last_reminder_sent_at, document_status, kunal_price_status, purchase_price, price_ready, quote_status, pipeline_status, coa_required, coa_sent_at, sample_required, sample_sent_at, agency_letter_required, agency_letter_sent_at, others_required, others_sent_at, remarks, kunal_pricing_note'
        ),
      supabase
        .from('crm_inquiry_pricing_options')
        .select('inquiry_id, source_price')
        .gt('source_price', 0),
      supabase
        .from('crm_product_documents')
        .select('inquiry_id, document_type'),
      supabase
        .from('daily_sourcing_reminder_runs')
        .select('completed_at')
        .eq('route', 'india')
        .eq('status', 'sent')
        .order('completed_at', { ascending: false })
        .limit(1)
        .maybeSingle(),
    ]);

    const pricedIds = new Set<string>();
    for (const o of (optRes.data || []) as Array<{ inquiry_id: string }>) {
      if (o.inquiry_id) pricedIds.add(o.inquiry_id);
    }

    const docsByInq = new Map<string, Set<string>>();
    for (const d of (docRes.data || []) as Array<{ inquiry_id: string; document_type: string | null }>) {
      if (!docsByInq.has(d.inquiry_id)) docsByInq.set(d.inquiry_id, new Set());
      if (d.document_type) docsByInq.get(d.inquiry_id)!.add(d.document_type.toUpperCase());
    }

    let indiaPricePending = 0;
    let dailyReminderDue = 0;
    let waitingSupplierReply = 0;
    let priceReceivedDocsPending = 0;
    let needKunalPricing = 0;
    let readyForSalesNotSent = 0;

    for (const raw of (inqRes.data || []) as Array<SourcingStatusRow & { id: string; canonical_inquiry_id?: string | null }>) {
      // Linked duplicate inquiries are governed by their canonical inquiry and must not be double-counted
      if (raw.canonical_inquiry_id) continue;
      const docSet = docsByInq.get(raw.id);
      const row: SourcingStatusRow = {
        ...raw,
        has_pricing_option_price: pricedIds.has(raw.id),
        has_coa_doc: Boolean(raw.coa_sent_at || docSet?.has('COA')),
        has_msds_doc: Boolean(docSet?.has('MSDS')),
      };

      const closed = isInquiryClosedOrWonLost(row);
      const priceReceived = hasReceivedSupplierPrice(row);

      if (isSentSourcingInquiry(row) && !closed && row.source_status !== 'unavailable') {
        const route = deriveSourcingRouteSimple(row);
        if (!priceReceived) {
          waitingSupplierReply += 1;
          if (route === 'india') indiaPricePending += 1;
        }
        if (isEligibleForDailyIndiaReminder(row)) {
          dailyReminderDue += 1;
        }
        if (route === 'india' && isAnviDocsPending(row)) {
          priceReceivedDocsPending += 1;
        }
      }

      if (
        !closed &&
        row.kunal_price_status === 'pending' &&
        (row.source_status === 'received' || row.source_status === 'partial_received')
      ) {
        needKunalPricing += 1;
      }

      if (!closed && row.price_ready === true && (row.quote_status || 'not_sent') === 'not_sent') {
        readyForSalesNotSent += 1;
      }
    }

    setCounts({
      indiaPricePending,
      dailyReminderDue,
      waitingSupplierReply,
      priceReceivedDocsPending,
      needKunalPricing,
      readyForSalesNotSent,
      lastReminderSentAt: (runRes.data as { completed_at?: string | null } | null)?.completed_at || null,
    });
    setLoading(false);
  }, []);

  useEffect(() => {
    load();
    const onInvalidated = () => {
      void load();
    };
    window.addEventListener('crm-inquiries-invalidated', onInvalidated);
    const channel = supabase
      .channel('pricing-dashboard-sync')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'crm_inquiries' }, () => {
        void load();
      })
      .on('postgres_changes', { event: '*', schema: 'public', table: 'crm_inquiry_pricing_options' }, () => {
        void load();
      })
      .subscribe();
    return () => {
      window.removeEventListener('crm-inquiries-invalidated', onInvalidated);
      void supabase.removeChannel(channel);
    };
  }, [load]);

  const openSourcingFilter = (anviFilter: 'india_price_pending' | 'reminder_due' | 'waiting_reply' | 'docs_pending') => {
    setNavigationData({ anviFilter });
    setCurrentPage('sourcing-outbox');
  };

  const lastReminderLabel = counts.lastReminderSentAt
    ? `Last sent ${new Date(counts.lastReminderSentAt).toLocaleString('en-GB', {
        day: '2-digit',
        month: 'short',
        hour: '2-digit',
        minute: '2-digit',
      })}`
    : 'Scheduled daily 09:00 WIB';

  return (
    <Layout>
      <div className="p-4 md:p-6 max-w-6xl">
        <div className="flex items-center justify-between mb-4 flex-wrap gap-2">
          <div>
            <div className="flex items-center gap-2">
              <h1 className="text-lg font-semibold text-gray-900">Pricing Overview</h1>
              <span className="text-[11px] font-medium px-2 py-0.5 rounded bg-slate-100 text-slate-600">
                All-time open queues
              </span>
            </div>
            <p className="text-xs text-gray-500 mt-0.5">All-time open sourcing and pricing queues matching the Sourcing Sheet and Kunal Pricing.</p>
          </div>
          <button
            onClick={load}
            disabled={loading}
            className="flex items-center gap-1.5 px-2.5 py-1 text-xs border border-gray-200 rounded hover:bg-gray-50 disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} /> Refresh
          </button>
        </div>

        {showAnvi && (
          <div className="mb-5">
            <p className="text-[11px] uppercase tracking-wide text-gray-500 font-semibold mb-2">Supplier Sourcing</p>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <Card
                icon={AlertCircle}
                label="Price Pending — India"
                value={counts.indiaPricePending}
                color="bg-amber-100 text-amber-700"
                description="Sent to India, awaiting supplier price"
                onClick={() => openSourcingFilter('india_price_pending')}
              />
              <Card
                icon={Clock}
                label="Reminder Due"
                value={counts.dailyReminderDue}
                color="bg-orange-100 text-orange-700"
                description={lastReminderLabel}
                onClick={() => openSourcingFilter('reminder_due')}
              />
              <Card
                icon={FileText}
                label="Price Received — Documents Pending"
                value={counts.priceReceivedDocsPending}
                color="bg-purple-100 text-purple-700"
                description="Supplier price received, COA/MSDS pending"
                onClick={() => openSourcingFilter('docs_pending')}
              />
            </div>
          </div>
        )}

        {showKunal && (
          <div className="mb-4">
            <p className="text-[11px] uppercase tracking-wide text-gray-500 font-semibold mb-2">Kunal Pricing</p>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
              <Card
                icon={DollarSign}
                label="Need Kunal Pricing"
                value={counts.needKunalPricing}
                color="bg-indigo-100 text-indigo-700"
                description="Supplier replies ready for Kunal review & save"
                onClick={() => setCurrentPage('pricing-worksheet')}
              />
              <Card
                icon={Send}
                label="Ready for Sales — Price Ready, Not Sent"
                value={counts.readyForSalesNotSent}
                color="bg-emerald-100 text-emerald-700"
                description="Saved by Kunal, awaiting Sales quotation (all-time)"
                onClick={() => {
                  setNavigationData({
                    crmTab: 'inquiries',
                    crmInquiryFilter: 'price_ready',
                    crmDatePreset: 'all',
                  });
                  setCurrentPage('crm');
                }}
              />
            </div>
          </div>
        )}
      </div>
    </Layout>
  );
}
