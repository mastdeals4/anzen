import { useState, useEffect, useCallback, useMemo } from 'react';
import { supabase } from '../../lib/supabase';
import { CheckCircle2, Plus, RefreshCw, Globe, ShieldCheck } from 'lucide-react';
import { useAuth } from '../../contexts/AuthContext';
import { fetchAllPages } from '../../utils/fxReportCalculations';
import {
  fetchDynamicFxReferenceBundle,
  recordFxRateEntry,
  type FxReferenceBundle,
} from '../../services/fxRateService';

interface FxRateRow {
  id: string;
  from_currency: string;
  to_currency: string;
  effective_date: string;
  rate_type: string;
  rate_source: string;
  rate: number;
  approval_status: string;
  created_by: string | null;
  created_at?: string | null;
  approved_by: string | null;
  approved_at: string | null;
  notes: string | null;
}

const APPROVER_ROLES = new Set(['admin', 'accounts', 'auditor_ca']);

export function FxRatesApprovalPanel() {
  const { user, profile } = useAuth();
  const [rates, setRates] = useState<FxRateRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [currency, setCurrency] = useState('USD');
  const [effectiveDate, setEffectiveDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [rateValue, setRateValue] = useState('');
  const [rateType, setRateType] = useState<'SELL' | 'BUY' | 'MID' | 'CLOSING' | 'MANUAL'>('SELL');
  const [rateSource, setRateSource] = useState('Manual / Bank Advice');
  const [notes, setNotes] = useState('');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [fetchingRef, setFetchingRef] = useState(false);
  const [refBundle, setRefBundle] = useState<FxReferenceBundle | null>(null);

  const canConfirm = Boolean(profile?.role && APPROVER_ROLES.has(profile.role));

  const fetchRates = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    try {
      const data = await fetchAllPages<FxRateRow>((from, to) =>
        supabase
          .from('fx_exchange_rates')
          .select('*')
          .order('effective_date', { ascending: false })
          .order('created_at', { ascending: false })
          .order('id', { ascending: true })
          .range(from, to)
      );
      setRates(data);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to load FX rates');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchRates();
  }, [fetchRates]);

  const handleFetchReference = async () => {
    setFetchingRef(true);
    setErrorMsg(null);
    try {
      const bundle = await fetchDynamicFxReferenceBundle({
        fromCurrency: currency,
        toCurrency: 'IDR',
        date: effectiveDate,
      });
      setRefBundle(bundle);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to fetch reference rates');
    } finally {
      setFetchingRef(false);
    }
  };

  const handleCreateRate = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    const parsedRate = Number(rateValue);
    if (!parsedRate || parsedRate <= 0) {
      setErrorMsg('Enter a valid positive exchange rate.');
      return;
    }
    setSubmitting(true);
    try {
      await recordFxRateEntry({
        fromCurrency: currency,
        toCurrency: 'IDR',
        effectiveDate,
        rate: parsedRate,
        rateType,
        rateSource: rateSource.trim() || rateType,
        approvalStatus: canConfirm ? 'confirmed' : 'pending',
        notes: notes.trim() || undefined,
        userId: user?.id || null,
      });
      setRateValue('');
      setNotes('');
      await fetchRates();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to save FX rate');
    } finally {
      setSubmitting(false);
    }
  };

  const handleConfirmRate = async (row: FxRateRow) => {
    if (!user?.id || !canConfirm) return;
    setErrorMsg(null);
    try {
      const { error } = await supabase
        .from('fx_exchange_rates')
        .update({
          approval_status: 'confirmed',
          approved_by: user.id,
          approved_at: new Date().toISOString(),
        })
        .eq('id', row.id);
      if (error) throw error;
      await fetchRates();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to confirm FX rate');
    }
  };

  // Group registry rows by (currency pair + effective_date) for clear BUY/SELL/MID/Closing view
  const groupedSummary = useMemo(() => {
    const map = new Map<string, {
      pair: string;
      effectiveDate: string;
      buy?: FxRateRow;
      sell?: FxRateRow;
      mid?: FxRateRow;
      closing?: FxRateRow;
      manual?: FxRateRow;
    }>();
    for (const r of rates) {
      const pair = `${r.from_currency}/${r.to_currency}`;
      const d = String(r.effective_date).slice(0, 10);
      const key = `${pair}|${d}`;
      const entry = map.get(key) || { pair, effectiveDate: d };
      const t = (r.rate_type || '').toUpperCase();
      if (t === 'CLOSING' && !entry.closing) entry.closing = r;
      else if (t.includes('SELL') && !entry.sell) entry.sell = r;
      else if (t.includes('BUY') && !entry.buy) entry.buy = r;
      else if (t === 'MID' && !entry.mid) entry.mid = r;
      else if (!entry.manual) entry.manual = r;
      map.set(key, entry);
    }
    return Array.from(map.values()).slice(0, 12);
  }, [rates]);

  const confirmedCount = rates.filter(
    (r) => r.approval_status === 'approved' || r.approval_status === 'confirmed'
  ).length;
  const closingCount = rates.filter((r) => (r.rate_type || '').toUpperCase() === 'CLOSING').length;
  const manualOrHistoricalCount = rates.filter(
    (r) => r.approval_status === 'historical_recorded' || (r.rate_type || '').toUpperCase() === 'MANUAL'
  ).length;

  return (
    <div className="bg-white rounded-xl border border-slate-200 p-4 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-sm font-bold text-slate-900 flex items-center gap-2">
            <ShieldCheck className="w-4 h-4 text-blue-600" />
            Dynamic FX Rate Workspace
          </h3>
          <p className="text-xs text-slate-500">
            Date-effective reference (BUY / SELL / MID), manual transaction rates, and confirmed closing rates. No single bank provider is mandatory.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span className="px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200 font-medium">
            {confirmedCount} Confirmed
          </span>
          <span className="px-2 py-0.5 rounded-full bg-blue-50 text-blue-700 border border-blue-200 font-medium">
            {closingCount} Closing Rates
          </span>
          <span className="px-2 py-0.5 rounded-full bg-slate-100 text-slate-700 border border-slate-200 font-medium">
            {manualOrHistoricalCount} Transaction Snapshots
          </span>
          <button
            type="button"
            onClick={fetchRates}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            Refresh
          </button>
        </div>
      </div>

      {/* Live / Historical Public Reference Lookup */}
      <div className="bg-blue-50/70 border border-blue-200 rounded-xl p-3 space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="text-xs font-semibold text-blue-900 flex items-center gap-1.5">
            <Globe className="w-4 h-4 text-blue-600" />
            Public Reference Rate Lookup ({currency.toUpperCase()}/IDR on {effectiveDate})
          </div>
          <button
            type="button"
            onClick={handleFetchReference}
            disabled={fetchingRef}
            className="inline-flex items-center gap-1.5 px-3 py-1 bg-blue-600 hover:bg-blue-700 text-white rounded-lg text-xs font-semibold disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${fetchingRef ? 'animate-spin' : ''}`} />
            {fetchingRef ? 'Retrieving...' : 'Fetch Reference Rates'}
          </button>
        </div>

        {refBundle && (
          <div className="grid grid-cols-1 md:grid-cols-3 gap-2 text-xs">
            {[
              { label: 'Reference MID', quote: refBundle.mid, targetType: 'MID' as const },
              { label: 'Reference BUY', quote: refBundle.buy, targetType: 'BUY' as const },
              { label: 'Reference SELL', quote: refBundle.sell, targetType: 'SELL' as const },
            ].map(({ label, quote, targetType }) => (
              <div key={label} className="bg-white border border-blue-200 rounded-lg p-2.5 flex items-center justify-between gap-2">
                <div>
                  <div className="text-[11px] text-slate-500 font-medium">{label}</div>
                  {quote ? (
                    <>
                      <div className="font-mono font-bold text-slate-900">
                        Rp {quote.rate.toLocaleString('id-ID', { minimumFractionDigits: 2, maximumFractionDigits: 4 })}
                      </div>
                      <div className="text-[10px] text-slate-500">
                        {quote.providerLabel} · {quote.effectiveDate}
                      </div>
                    </>
                  ) : (
                    <div className="text-[11px] text-slate-400">Not supplied by provider</div>
                  )}
                </div>
                {quote && (
                  <button
                    type="button"
                    onClick={() => {
                      setRateType(targetType);
                      setRateValue(String(quote.rate));
                      setRateSource(quote.providerLabel);
                      setNotes(`Retrieved ${quote.retrievedAt.slice(0, 19)}Z (${quote.methodology})`);
                    }}
                    className="px-2 py-1 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded text-[11px] font-semibold shrink-0"
                  >
                    Copy
                  </button>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Record / Confirm Rate Form */}
      <form onSubmit={handleCreateRate} className="grid grid-cols-1 md:grid-cols-6 gap-2 items-end bg-slate-50 p-3 rounded-lg border border-slate-200">
        <div>
          <label className="block text-[11px] font-medium text-slate-600 mb-1">Currency Pair</label>
          <input
            type="text"
            value={currency}
            onChange={(e) => setCurrency(e.target.value.toUpperCase())}
            className="w-full px-2.5 py-1.5 text-xs border border-slate-300 rounded-lg uppercase font-mono"
            placeholder="USD"
          />
        </div>
        <div>
          <label className="block text-[11px] font-medium text-slate-600 mb-1">Effective Date</label>
          <input
            type="date"
            value={effectiveDate}
            onChange={(e) => setEffectiveDate(e.target.value)}
            className="w-full px-2.5 py-1.5 text-xs border border-slate-300 rounded-lg"
          />
        </div>
        <div>
          <label className="block text-[11px] font-medium text-slate-600 mb-1">Rate Type</label>
          <select
            value={rateType}
            onChange={(e) => {
              const next = e.target.value as 'SELL' | 'BUY' | 'MID' | 'CLOSING' | 'MANUAL';
              setRateType(next);
            }}
            className="w-full px-2.5 py-1.5 text-xs border border-slate-300 rounded-lg bg-white"
          >
            <option value="SELL">SELL (Payable / Payment)</option>
            <option value="BUY">BUY (Receivable / Receipt)</option>
            <option value="MID">MID (Public Reference)</option>
            <option value="CLOSING">CLOSING (Period-End)</option>
            <option value="MANUAL">MANUAL (Deal / Advice)</option>
          </select>
        </div>
        <div>
          <label className="block text-[11px] font-medium text-slate-600 mb-1">Rate (IDR per 1 FC)</label>
          <input
            type="number"
            step="0.01"
            value={rateValue}
            onChange={(e) => setRateValue(e.target.value)}
            placeholder="e.g. 18360.35"
            className="w-full px-2.5 py-1.5 text-xs border border-slate-300 rounded-lg font-mono"
            required
          />
        </div>
        <div>
          <label className="block text-[11px] font-medium text-slate-600 mb-1">Provider / Source</label>
          <input
            type="text"
            value={rateSource}
            onChange={(e) => setRateSource(e.target.value)}
            placeholder="e.g. Bank Indonesia / Frankfurter / Bank Advice"
            className="w-full px-2.5 py-1.5 text-xs border border-slate-300 rounded-lg"
            required
          />
        </div>
        <div className="flex gap-1.5">
          <button
            type="submit"
            disabled={submitting}
            className="w-full inline-flex items-center justify-center gap-1 px-3 py-1.5 bg-blue-600 hover:bg-blue-700 text-white text-xs font-medium rounded-lg disabled:opacity-50"
          >
            <Plus className="w-3.5 h-3.5" />
            {submitting ? 'Saving...' : 'Save Rate'}
          </button>
        </div>
        <div className="md:col-span-6">
          <input
            type="text"
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            placeholder="Optional audit note (source link, retrieval timestamp, or deal reference)"
            className="w-full px-2.5 py-1.5 text-xs border border-slate-300 rounded-lg"
          />
        </div>
      </form>

      {errorMsg && (
        <div className="text-xs text-red-700 bg-red-50 border border-red-200 rounded-lg px-3 py-2">
          {errorMsg}
        </div>
      )}

      {/* Daily Snapshot Matrix */}
      {groupedSummary.length > 0 && (
        <div className="overflow-x-auto border border-slate-200 rounded-lg">
          <div className="bg-slate-50 px-3 py-1.5 text-[11px] font-semibold text-slate-700 border-b border-slate-200">
            Effective-Date Matrix (BUY / SELL / MID / Closing / Transaction Snapshot)
          </div>
          <table className="w-full text-xs">
            <thead className="bg-white text-slate-500 border-b border-slate-200">
              <tr>
                <th className="text-left px-3 py-1.5">Pair</th>
                <th className="text-left px-3 py-1.5">Effective Date</th>
                <th className="text-right px-3 py-1.5">Ref BUY</th>
                <th className="text-right px-3 py-1.5">Ref SELL</th>
                <th className="text-right px-3 py-1.5">Ref MID</th>
                <th className="text-right px-3 py-1.5">Closing</th>
                <th className="text-right px-3 py-1.5">Manual / Doc</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {groupedSummary.map((g) => (
                <tr key={`${g.pair}|${g.effectiveDate}`} className="hover:bg-slate-50">
                  <td className="px-3 py-1.5 font-mono font-semibold text-slate-800">{g.pair}</td>
                  <td className="px-3 py-1.5 font-mono">{g.effectiveDate}</td>
                  <td className="px-3 py-1.5 text-right font-mono">{g.buy ? g.buy.rate.toLocaleString('id-ID') : '—'}</td>
                  <td className="px-3 py-1.5 text-right font-mono">{g.sell ? g.sell.rate.toLocaleString('id-ID') : '—'}</td>
                  <td className="px-3 py-1.5 text-right font-mono">{g.mid ? g.mid.rate.toLocaleString('id-ID') : '—'}</td>
                  <td className="px-3 py-1.5 text-right font-mono font-bold text-blue-700">{g.closing ? g.closing.rate.toLocaleString('id-ID') : '—'}</td>
                  <td className="px-3 py-1.5 text-right font-mono">{g.manual ? g.manual.rate.toLocaleString('id-ID') : '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* Full Audit Log Table */}
      <div className="overflow-x-auto border border-slate-200 rounded-lg">
        <table className="w-full text-xs">
          <thead className="bg-slate-50 text-slate-600">
            <tr>
              <th className="text-left px-3 py-2">Effective Date</th>
              <th className="text-left px-3 py-2">Pair</th>
              <th className="text-left px-3 py-2">Type</th>
              <th className="text-right px-3 py-2">Rate (IDR)</th>
              <th className="text-left px-3 py-2">Provider / Source</th>
              <th className="text-left px-3 py-2">Retrieved / Recorded</th>
              <th className="text-left px-3 py-2">Status</th>
              <th className="text-left px-3 py-2">Notes</th>
              <th className="text-right px-3 py-2">Action</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {rates.length === 0 ? (
              <tr>
                <td colSpan={9} className="px-3 py-4 text-center text-slate-400">
                  No FX rates recorded yet.
                </td>
              </tr>
            ) : (
              rates.map((r) => {
                const isConfirmed = r.approval_status === 'approved' || r.approval_status === 'confirmed';
                return (
                  <tr key={r.id} className="hover:bg-slate-50">
                    <td className="px-3 py-2 font-mono">{r.effective_date}</td>
                    <td className="px-3 py-2 font-medium">{r.from_currency}/{r.to_currency}</td>
                    <td className="px-3 py-2 font-mono text-[11px] text-slate-700">{r.rate_type}</td>
                    <td className="px-3 py-2 text-right font-mono font-semibold">
                      {Number(r.rate).toLocaleString('id-ID', { minimumFractionDigits: 2, maximumFractionDigits: 4 })}
                    </td>
                    <td className="px-3 py-2">{r.rate_source}</td>
                    <td className="px-3 py-2 font-mono text-[11px] text-slate-500">
                      {r.created_at ? r.created_at.slice(0, 16).replace('T', ' ') : '—'}
                    </td>
                    <td className="px-3 py-2">
                      <span
                        className={`px-2 py-0.5 rounded-full text-[11px] font-medium ${
                          isConfirmed
                            ? 'bg-emerald-50 text-emerald-700'
                            : r.approval_status === 'historical_recorded'
                              ? 'bg-slate-100 text-slate-700'
                              : r.approval_status === 'rejected'
                                ? 'bg-red-50 text-red-700'
                                : 'bg-amber-50 text-amber-700'
                        }`}
                      >
                        {isConfirmed
                          ? 'Confirmed'
                          : r.approval_status === 'historical_recorded'
                            ? 'Transaction Snapshot'
                            : r.approval_status}
                      </span>
                    </td>
                    <td className="px-3 py-2 text-slate-500 max-w-xs truncate">{r.notes || '—'}</td>
                    <td className="px-3 py-2 text-right">
                      {!isConfirmed && r.approval_status !== 'rejected' && canConfirm ? (
                        <button
                          type="button"
                          onClick={() => handleConfirmRate(r)}
                          className="inline-flex items-center gap-1 px-2 py-1 bg-emerald-600 hover:bg-emerald-700 text-white rounded text-[11px] font-medium"
                        >
                          <CheckCircle2 className="w-3 h-3" />
                          Confirm
                        </button>
                      ) : (
                        <span className="text-slate-400">—</span>
                      )}
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
