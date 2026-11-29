import { supabase } from '../lib/supabase';

export type FxRateKind = 'BUY' | 'SELL' | 'MID';
export type FxMethodology =
  | 'REFERENCE_MID'
  | 'TRANSACTION_SELL'
  | 'TRANSACTION_BUY'
  | 'CLOSING_CONFIRMED'
  | 'MANUAL';

export type FxProviderId =
  | 'frankfurter'
  | 'fawaz_currency_api'
  | 'open_er_api'
  | 'database_registry'
  | 'manual';

export interface FxRateQuote {
  fromCurrency: string;
  toCurrency: string;
  requestedDate: string;
  effectiveDate: string;
  rate: number;
  rateType: FxRateKind;
  provider: FxProviderId;
  providerLabel: string;
  retrievedAt: string;
  methodology: FxMethodology;
  isFallback: boolean;
  fallbackReason?: string;
  notes?: string;
  id?: string;
  enteredBy?: string | null;
}

export interface FxReferenceBundle {
  mid: FxRateQuote | null;
  buy: FxRateQuote | null;
  sell: FxRateQuote | null;
  confirmedClosing: FxRateQuote | null;
  errors: string[];
}

const DEFAULT_TIMEOUT_MS = 6000;

async function fetchJsonWithTimeout(url: string, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<any> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} from ${new URL(url).hostname}`);
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Retrieves a date-effective public reference rate (MID-market) from configurable
 * public providers with explicit fallback disclosure. Never mislabels MID as BUY/SELL.
 */
export async function fetchPublicReferenceRate(params: {
  fromCurrency: string;
  toCurrency?: string;
  date?: string;
}): Promise<FxRateQuote | null> {
  const from = (params.fromCurrency || 'USD').toUpperCase().trim();
  const to = (params.toCurrency || 'IDR').toUpperCase().trim();
  if (from === to) {
    const today = new Date().toISOString().slice(0, 10);
    return {
      fromCurrency: from,
      toCurrency: to,
      requestedDate: params.date || today,
      effectiveDate: params.date || today,
      rate: 1,
      rateType: 'MID',
      provider: 'manual',
      providerLabel: 'Functional Currency Parity',
      retrievedAt: new Date().toISOString(),
      methodology: 'REFERENCE_MID',
      isFallback: false,
    };
  }

  const today = new Date().toISOString().slice(0, 10);
  const requestedDate = (params.date || today).slice(0, 10);
  const dateSegment = requestedDate > today ? today : requestedDate;

  // 1. Primary: Frankfurter (ECB daily reference mid-market, supports historical dates)
  try {
    const url = `https://api.frankfurter.app/${dateSegment}?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`;
    const data = await fetchJsonWithTimeout(url);
    const rate = Number(data?.rates?.[to]);
    if (Number.isFinite(rate) && rate > 0) {
      return {
        fromCurrency: from,
        toCurrency: to,
        requestedDate,
        effectiveDate: String(data.date || dateSegment).slice(0, 10),
        rate,
        rateType: 'MID',
        provider: 'frankfurter',
        providerLabel: 'Frankfurter / ECB Reference (MID)',
        retrievedAt: new Date().toISOString(),
        methodology: 'REFERENCE_MID',
        isFallback: false,
      };
    }
  } catch {
    // Fall through to secondary public provider
  }

  // 2. Fallback 1: @fawazahmed0/currency-api (daily historical snapshots)
  try {
    const fawazUrl = `https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@${dateSegment}/v1/currencies/${from.toLowerCase()}.json`;
    const data = await fetchJsonWithTimeout(fawazUrl);
    const rate = Number(data?.[from.toLowerCase()]?.[to.toLowerCase()]);
    if (Number.isFinite(rate) && rate > 0) {
      return {
        fromCurrency: from,
        toCurrency: to,
        requestedDate,
        effectiveDate: String(data.date || dateSegment).slice(0, 10),
        rate,
        rateType: 'MID',
        provider: 'fawaz_currency_api',
        providerLabel: 'Currency-API Public Snapshot (MID Fallback)',
        retrievedAt: new Date().toISOString(),
        methodology: 'REFERENCE_MID',
        isFallback: true,
        fallbackReason: 'Primary Frankfurter/ECB feed unavailable for date/pair; used secondary public MID snapshot.',
      };
    }
  } catch {
    // Fall through to latest feed if close to today
  }

  // 3. Fallback 2: open.er-api.com (ONLY for today/latest requests — never substitute a current rate for a historical date!)
  if (requestedDate >= today) {
    try {
      const erUrl = `https://open.er-api.com/v6/latest/${encodeURIComponent(from)}`;
      const data = await fetchJsonWithTimeout(erUrl);
      const rate = Number(data?.rates?.[to]);
      if (Number.isFinite(rate) && rate > 0) {
        const effDate = data?.time_last_update_utc
          ? new Date(data.time_last_update_utc).toISOString().slice(0, 10)
          : today;
        return {
          fromCurrency: from,
          toCurrency: to,
          requestedDate,
          effectiveDate: effDate,
          rate,
          rateType: 'MID',
          provider: 'open_er_api',
          providerLabel: 'ExchangeRate-API Latest (MID Fallback)',
          retrievedAt: new Date().toISOString(),
          methodology: 'REFERENCE_MID',
          isFallback: true,
          fallbackReason: `Primary feed unavailable; showing latest public MID reference (${effDate}) as suggestion only.`,
        };
      }
    } catch {
      // Provider completely unreachable
    }
  }

  return null;
}

function classifyDbRateKind(rateType: string): FxRateKind {
  const upper = (rateType || '').toUpperCase();
  if (upper.includes('SELL')) return 'SELL';
  if (upper.includes('BUY')) return 'BUY';
  return 'MID';
}

/**
 * Fetches all date-effective reference rates (MID, BUY, SELL, and confirmed Closing)
 * from both the ERP fx_exchange_rates registry and the public reference provider.
 * Never blocks on missing BCA rates and never silently substitutes MID for BUY/SELL.
 */
export async function fetchDynamicFxReferenceBundle(params: {
  fromCurrency: string;
  toCurrency?: string;
  date?: string;
}): Promise<FxReferenceBundle> {
  const from = (params.fromCurrency || 'USD').toUpperCase().trim();
  const to = (params.toCurrency || 'IDR').toUpperCase().trim();
  const requestedDate = (params.date || new Date().toISOString().slice(0, 10)).slice(0, 10);
  const errors: string[] = [];

  const [dbResult, publicMid] = await Promise.all([
    supabase
      .from('fx_exchange_rates')
      .select('id, from_currency, to_currency, effective_date, rate_type, rate_source, rate, approval_status, notes, created_by, created_at')
      .eq('from_currency', from)
      .eq('to_currency', to)
      .lte('effective_date', requestedDate)
      .neq('approval_status', 'rejected')
      .order('effective_date', { ascending: false })
      .order('created_at', { ascending: false })
      .limit(50),
    fetchPublicReferenceRate({ fromCurrency: from, toCurrency: to, date: requestedDate }),
  ]);

  let buy: FxRateQuote | null = null;
  let sell: FxRateQuote | null = null;
  let dbMid: FxRateQuote | null = null;
  let confirmedClosing: FxRateQuote | null = null;

  if (dbResult.error) {
    errors.push(`Registry lookup warning: ${dbResult.error.message}`);
  } else {
    for (const row of dbResult.data || []) {
      const rateNum = Number(row.rate);
      if (!Number.isFinite(rateNum) || rateNum <= 0) continue;
      const kind = classifyDbRateKind(row.rate_type);
      const quote: FxRateQuote = {
        id: row.id,
        fromCurrency: row.from_currency,
        toCurrency: row.to_currency,
        requestedDate,
        effectiveDate: String(row.effective_date).slice(0, 10),
        rate: rateNum,
        rateType: kind,
        provider: 'database_registry',
        providerLabel: row.rate_source || row.rate_type || 'FX Registry',
        retrievedAt: row.created_at || new Date().toISOString(),
        methodology:
          row.rate_type === 'CLOSING' || row.approval_status === 'approved' || row.approval_status === 'confirmed'
            ? 'CLOSING_CONFIRMED'
            : kind === 'SELL'
              ? 'TRANSACTION_SELL'
              : kind === 'BUY'
                ? 'TRANSACTION_BUY'
                : 'REFERENCE_MID',
        isFallback: false,
        notes: row.notes || undefined,
        enteredBy: row.created_by || null,
      };

      const isClosingOrConfirmed =
        (row.rate_type || '').toUpperCase().includes('CLOSING') ||
        row.approval_status === 'approved' ||
        row.approval_status === 'confirmed';

      if (!confirmedClosing && isClosingOrConfirmed) {
        confirmedClosing = quote;
      }
      if (!sell && kind === 'SELL') sell = quote;
      if (!buy && kind === 'BUY') buy = quote;
      if (!dbMid && kind === 'MID') dbMid = quote;
    }
  }

  return {
    mid: publicMid || dbMid,
    buy,
    sell,
    confirmedClosing,
    errors,
  };
}

/**
 * Records a user-confirmed, manual, or reference FX snapshot in fx_exchange_rates
 * without requiring BCA-specific fields or approval blocking.
 */
export async function recordFxRateEntry(params: {
  fromCurrency: string;
  toCurrency?: string;
  effectiveDate: string;
  rate: number;
  rateType: 'BUY' | 'SELL' | 'MID' | 'CLOSING' | 'MANUAL';
  rateSource: string;
  approvalStatus?: 'confirmed' | 'approved' | 'pending' | 'reference';
  notes?: string;
  userId?: string | null;
}) {
  const { error } = await supabase.from('fx_exchange_rates').insert({
    from_currency: params.fromCurrency.toUpperCase().trim(),
    to_currency: (params.toCurrency || 'IDR').toUpperCase().trim(),
    effective_date: params.effectiveDate.slice(0, 10),
    rate_type: params.rateType,
    rate_source: params.rateSource,
    rate: params.rate,
    approval_status: params.approvalStatus || 'confirmed',
    approved_by: params.approvalStatus === 'approved' || params.approvalStatus === 'confirmed' ? (params.userId || null) : null,
    approved_at: params.approvalStatus === 'approved' || params.approvalStatus === 'confirmed' ? new Date().toISOString() : null,
    notes: params.notes || null,
    created_by: params.userId || null,
  });
  if (error) throw error;
}
