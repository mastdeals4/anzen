import { useState, useEffect, useCallback } from 'react';
import { supabase } from '../../lib/supabase';
import { CheckCircle2, Plus, RefreshCw, ShieldCheck } from 'lucide-react';
import { useAuth } from '../../contexts/AuthContext';
import { fetchAllPages } from '../../utils/fxReportCalculations';

interface FxRateRow {
  id: string;
  from_currency: string;
  to_currency: string;
  effective_date: string;
  rate_type: string;
  rate_source: string;
  rate: number;
  approval_status: 'pending' | 'approved' | 'rejected' | 'historical_recorded';
  created_by: string | null;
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
  const [rateType, setRateType] = useState('BCA_SELL');
  const [rateSource, setRateSource] = useState('BCA USD SELL');
  const [notes, setNotes] = useState('');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const canApprove = Boolean(profile?.role && APPROVER_ROLES.has(profile.role));

  const fetchRates = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    try {
      const data = await fetchAllPages<FxRateRow>((from, to) =>
        supabase
          .from('fx_exchange_rates')
          .select('*')
          .order('effective_date', { ascending: false })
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
      const { error } = await supabase.from('fx_exchange_rates').insert({
        from_currency: currency.toUpperCase().trim(),
        to_currency: 'IDR',
        effective_date: effectiveDate,
        rate_type: rateType,
        rate_source: rateSource,
        rate: parsedRate,
        approval_status: 'pending',
        notes: notes.trim() || null,
        created_by: user?.id || null,
      });
      if (error) throw error;
      setRateValue('');
      setNotes('');
      await fetchRates();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to save FX rate');
    } finally {
      setSubmitting(false);
    }
  };

  const handleApprove = async (row: FxRateRow) => {
    if (!user?.id || !canApprove) return;
    setErrorMsg(null);
    try {
      const { error } = await supabase
        .from('fx_exchange_rates')
        .update({
          approval_status: 'approved',
          approved_by: user.id,
          approved_at: new Date().toISOString(),
        })
        .eq('id', row.id);
      if (error) throw error;
      await fetchRates();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to approve FX rate');
    }
  };

  const approvedBcaSellCount = rates.filter(
    (r) => r.approval_status === 'approved' && r.rate_type === 'BCA_SELL'
  ).length;
  const historicalCount = rates.filter((r) => r.approval_status === 'historical_recorded').length;
  const pendingCount = rates.filter((r) => r.approval_status === 'pending').length;

  return (
    <div className="bg-white rounded-xl border border-gray-200 p-4 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <ShieldCheck className="w-4 h-4 text-blue-600" />
          <h3 className="text-sm font-semibold text-gray-900">Effective-Dated FX Rate Registry</h3>
          <span className={`px-2 py-0.5 rounded text-[11px] font-semibold ${approvedBcaSellCount > 0 ? 'bg-green-100 text-green-800' : 'bg-amber-100 text-amber-800'}`}>
            Approved BCA SELL: {approvedBcaSellCount}
          </span>
          <span className="px-2 py-0.5 rounded text-[11px] font-medium bg-slate-100 text-slate-700">
            Historical Recorded (Unapproved): {historicalCount}
          </span>
          {pendingCount > 0 && (
            <span className="px-2 py-0.5 rounded text-[11px] font-medium bg-blue-100 text-blue-800">
              Pending: {pendingCount}
            </span>
          )}
        </div>
        <button
          type="button"
          onClick={fetchRates}
          className="inline-flex items-center gap-1 px-2 py-1 text-xs text-gray-600 hover:text-gray-900 border border-gray-200 rounded"
        >
          <RefreshCw className={`w-3 h-3 ${loading ? 'animate-spin' : ''}`} />
          Refresh
        </button>
      </div>

      {errorMsg && (
        <div className="text-xs text-red-700 bg-red-50 border border-red-200 rounded px-3 py-2">
          {errorMsg}
        </div>
      )}

      {canApprove && (
        <form onSubmit={handleCreateRate} className="grid grid-cols-1 sm:grid-cols-6 gap-2 items-end bg-gray-50 p-3 rounded-lg border border-gray-200">
          <div>
            <label className="block text-[11px] font-medium text-gray-600 mb-1">Currency</label>
            <select
              value={currency}
              onChange={(e) => setCurrency(e.target.value)}
              className="w-full px-2 py-1.5 text-xs border border-gray-300 rounded bg-white"
            >
              <option value="USD">USD</option>
              <option value="INR">INR</option>
              <option value="EUR">EUR</option>
              <option value="SGD">SGD</option>
            </select>
          </div>
          <div>
            <label className="block text-[11px] font-medium text-gray-600 mb-1">Effective Date</label>
            <input
              type="date"
              value={effectiveDate}
              onChange={(e) => setEffectiveDate(e.target.value)}
              className="w-full px-2 py-1.5 text-xs border border-gray-300 rounded bg-white"
              required
            />
          </div>
          <div>
            <label className="block text-[11px] font-medium text-gray-600 mb-1">Rate (to IDR)</label>
            <input
              type="number"
              step="0.0001"
              min="1"
              placeholder="e.g. 16250"
              value={rateValue}
              onChange={(e) => setRateValue(e.target.value)}
              className="w-full px-2 py-1.5 text-xs border border-gray-300 rounded bg-white"
              required
            />
          </div>
          <div>
            <label className="block text-[11px] font-medium text-gray-600 mb-1">Type / Source</label>
            <input
              type="text"
              value={rateType}
              onChange={(e) => {
                setRateType(e.target.value);
                setRateSource(e.target.value === 'BCA_SELL' ? 'BCA USD SELL' : e.target.value);
              }}
              className="w-full px-2 py-1.5 text-xs border border-gray-300 rounded bg-white"
            />
          </div>
          <div>
            <label className="block text-[11px] font-medium text-gray-600 mb-1">Notes</label>
            <input
              type="text"
              placeholder="Source / reference"
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              className="w-full px-2 py-1.5 text-xs border border-gray-300 rounded bg-white"
            />
          </div>
          <button
            type="submit"
            disabled={submitting}
            className="inline-flex items-center justify-center gap-1 px-3 py-1.5 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 rounded disabled:opacity-50"
          >
            <Plus className="w-3.5 h-3.5" />
            Add Pending Rate
          </button>
        </form>
      )}

      <div className="overflow-x-auto max-h-56">
        <table className="w-full text-xs">
          <thead className="bg-gray-50 text-gray-600 border-b border-gray-200">
            <tr>
              <th className="text-left px-2 py-1.5">Pair</th>
              <th className="text-left px-2 py-1.5">Type</th>
              <th className="text-left px-2 py-1.5">Effective Date</th>
              <th className="text-right px-2 py-1.5">Rate (IDR)</th>
              <th className="text-left px-2 py-1.5">Source</th>
              <th className="text-left px-2 py-1.5">Status</th>
              <th className="text-right px-2 py-1.5">Action</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100">
            {rates.map((r) => (
              <tr key={r.id} className="hover:bg-gray-50">
                <td className="px-2 py-1.5 font-mono font-semibold">{r.from_currency}/{r.to_currency}</td>
                <td className="px-2 py-1.5 font-mono text-[11px] text-gray-700">{r.rate_type}</td>
                <td className="px-2 py-1.5">{r.effective_date}</td>
                <td className="px-2 py-1.5 text-right font-mono">{Number(r.rate).toLocaleString('id-ID', { minimumFractionDigits: 2 })}</td>
                <td className="px-2 py-1.5 text-gray-600">{r.rate_source}</td>
                <td className="px-2 py-1.5">
                  <span
                    className={`px-1.5 py-0.5 rounded text-[10px] font-semibold ${
                      r.approval_status === 'approved'
                        ? 'bg-green-100 text-green-800'
                        : r.approval_status === 'historical_recorded'
                        ? 'bg-amber-100 text-amber-800'
                        : 'bg-gray-100 text-gray-700'
                    }`}
                  >
                    {r.approval_status === 'approved'
                      ? 'Approved (Official)'
                      : r.approval_status === 'historical_recorded'
                        ? 'Historical Recorded (Not Approved)'
                        : r.approval_status === 'pending'
                          ? 'Pending Approval'
                          : r.approval_status}
                  </span>
                </td>
                <td className="px-2 py-1.5 text-right">
                  {r.approval_status === 'pending' && canApprove && (
                    <button
                      type="button"
                      disabled={r.created_by === user?.id}
                      title={r.created_by === user?.id ? 'Maker-checker: another authorized approver must approve this rate' : 'Approve FX rate'}
                      onClick={() => handleApprove(r)}
                      className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-medium text-green-700 bg-green-50 border border-green-200 rounded hover:bg-green-100 disabled:opacity-40 disabled:cursor-not-allowed"
                    >
                      <CheckCircle2 className="w-3 h-3" />
                      Approve
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
