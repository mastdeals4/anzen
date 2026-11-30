import { useState, useEffect, useCallback, useRef } from 'react';
import { Globe, RefreshCw, Check, X, AlertTriangle } from 'lucide-react';
import {
  fetchDynamicFxReferenceBundle,
  type FxRateKind,
  type FxRateQuote,
  type FxReferenceBundle,
} from '../../services/fxRateService';

export interface ExchangeRatePromptResult {
  rate: number;
  rateType: FxRateKind;
  rateSource: string;
  effectiveDate?: string;
  fxRateId?: string | null;
  usedSuggested: boolean;
}

interface ExchangeRatePromptModalProps {
  open: boolean;
  fromCurrency: string;
  toCurrency?: string;
  transactionDate: string;
  defaultRateType?: FxRateKind | null;
  contextLabel?: string;
  initialRate?: number | null;
  onConfirm: (result: ExchangeRatePromptResult) => void;
  onCancel: () => void;
}

export function ExchangeRatePromptModal({
  open,
  fromCurrency,
  toCurrency = 'IDR',
  transactionDate,
  defaultRateType = null,
  contextLabel,
  initialRate,
  onConfirm,
  onCancel,
}: ExchangeRatePromptModalProps) {
  const [bundle, setBundle] = useState<FxReferenceBundle | null>(null);
  const [loading, setLoading] = useState(false);
  const [selectedType, setSelectedType] = useState<FxRateKind>(defaultRateType || 'MID');
  const [actualRateInput, setActualRateInput] = useState<string>('');
  const [rateSourceInput, setRateSourceInput] = useState<string>('Manual / Transaction Document');
  const [selectedQuoteDate, setSelectedQuoteDate] = useState<string | null>(null);
  const [selectedQuoteId, setSelectedQuoteId] = useState<string | null>(null);
  const [usedSuggested, setUsedSuggested] = useState(false);
  const [validationError, setValidationError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setSelectedType(defaultRateType || 'MID');
    setActualRateInput(initialRate && initialRate > 1 ? String(initialRate) : '');
    setRateSourceInput(initialRate && initialRate > 1 ? 'Transaction Rate' : 'Manual / Transaction Document');
    setSelectedQuoteDate(null);
    setSelectedQuoteId(null);
    setUsedSuggested(false);
    setValidationError(null);

    let cancelled = false;
    setLoading(true);
    fetchDynamicFxReferenceBundle({
      fromCurrency,
      toCurrency,
      date: transactionDate,
    })
      .then((res) => {
        if (!cancelled) setBundle(res);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [open, fromCurrency, toCurrency, transactionDate, defaultRateType, initialRate]);

  if (!open) return null;

  const pair = `${fromCurrency.toUpperCase()}/${toCurrency.toUpperCase()}`;
  const suggestedQuote: FxRateQuote | null =
    selectedType === 'SELL'
      ? bundle?.sell || bundle?.confirmedClosing || null
      : selectedType === 'BUY'
        ? bundle?.buy || null
        : bundle?.mid || null;

  const fallbackMidQuote = !suggestedQuote && bundle?.mid ? bundle.mid : null;

  const handleApplySuggested = (quote: FxRateQuote) => {
    setActualRateInput(String(quote.rate));
    setSelectedType(quote.rateType);
    setRateSourceInput(`${quote.providerLabel} (${quote.effectiveDate})`);
    setSelectedQuoteDate(quote.effectiveDate || transactionDate);
    setSelectedQuoteId(quote.id || null);
    setUsedSuggested(true);
    setValidationError(null);
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const parsed = Number(actualRateInput.replace(/,/g, '').trim());
    if (!Number.isFinite(parsed) || parsed <= 1) {
      setValidationError(`Please enter a valid positive ${pair} exchange rate.`);
      return;
    }
    onConfirm({
      rate: parsed,
      rateType: selectedType,
      rateSource: rateSourceInput.trim() || 'Manual / Transaction Document',
      effectiveDate: selectedQuoteDate || transactionDate,
      fxRateId: selectedQuoteId,
      usedSuggested,
    });
  };

  return (
    <div className="fixed inset-0 z-[80] flex items-center justify-center bg-slate-900/50 p-4">
      <div className="bg-white rounded-2xl shadow-xl border border-slate-200 max-w-lg w-full overflow-hidden">
        <div className="px-5 py-4 bg-slate-900 text-white flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <Globe className="w-5 h-5 text-blue-400" />
            <div>
              <h3 className="text-sm font-bold">What exchange rate should we use?</h3>
              <p className="text-xs text-slate-300">
                {contextLabel ? `${contextLabel} · ` : ''}{pair} on {transactionDate}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onCancel}
            className="text-slate-400 hover:text-white p-1 rounded-lg"
            aria-label="Close"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="p-5 space-y-4 text-sm">
          <div className="grid grid-cols-2 gap-3 bg-slate-50 border border-slate-200 rounded-xl p-3 text-xs">
            <div>
              <span className="text-slate-500 block">Currency Pair</span>
              <span className="font-bold text-slate-900 font-mono">{pair}</span>
            </div>
            <div>
              <span className="text-slate-500 block">Transaction Date</span>
              <span className="font-bold text-slate-900 font-mono">{transactionDate}</span>
            </div>
          </div>

          <div>
            <label className="block text-xs font-semibold text-slate-700 mb-1.5">
              Rate Type
            </label>
            <div className="grid grid-cols-3 gap-2">
              {(['BUY', 'SELL', 'MID'] as FxRateKind[]).map((kind) => (
                <button
                  key={kind}
                  type="button"
                  onClick={() => setSelectedType(kind)}
                  className={`py-2 px-3 rounded-lg border text-xs font-semibold transition-colors ${
                    selectedType === kind
                      ? 'bg-blue-600 text-white border-blue-600'
                      : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-50'
                  }`}
                >
                  {kind}
                </button>
              ))}
            </div>
          </div>

          <div className="bg-blue-50/70 border border-blue-200 rounded-xl p-3.5 space-y-2 text-xs">
            <div className="flex items-center justify-between">
              <span className="font-semibold text-blue-900">
                Reference Only ({selectedType} — public MID / bank BUY &amp; SELL)
              </span>
              {loading && (
                <span className="inline-flex items-center gap-1 text-blue-600">
                  <RefreshCw className="w-3 h-3 animate-spin" /> Fetching...
                </span>
              )}
            </div>

            {!loading && suggestedQuote && (
              <div className="flex items-center justify-between gap-2 bg-white border border-blue-200 rounded-lg p-2.5">
                <div>
                  <div className="font-mono font-bold text-slate-900 text-sm">
                    Rp {suggestedQuote.rate.toLocaleString('id-ID', { minimumFractionDigits: 2, maximumFractionDigits: 4 })}
                  </div>
                  <div className="text-[11px] text-slate-500">
                    {suggestedQuote.providerLabel} · Effective {suggestedQuote.effectiveDate}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => handleApplySuggested(suggestedQuote)}
                  className="px-3 py-1.5 bg-blue-600 hover:bg-blue-700 text-white rounded-lg font-semibold shrink-0"
                >
                  Use Suggested
                </button>
              </div>
            )}

            {!loading && !suggestedQuote && fallbackMidQuote && (
              <div className="space-y-1.5">
                <div className="flex items-start gap-1.5 text-amber-800">
                  <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                  <span>
                    No {selectedType} quote on file for {transactionDate}. Public <strong>MID</strong> reference is shown below (not a bank {selectedType} rate):
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2 bg-white border border-amber-200 rounded-lg p-2.5">
                  <div>
                    <div className="font-mono font-bold text-slate-900 text-sm">
                      Rp {fallbackMidQuote.rate.toLocaleString('id-ID', { minimumFractionDigits: 2, maximumFractionDigits: 4 })} (MID)
                    </div>
                    <div className="text-[11px] text-slate-500">
                      {fallbackMidQuote.providerLabel} · Effective {fallbackMidQuote.effectiveDate}
                    </div>
                    {fallbackMidQuote.isFallback && fallbackMidQuote.fallbackReason && (
                      <div className="text-[11px] text-amber-700 mt-0.5">{fallbackMidQuote.fallbackReason}</div>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() => handleApplySuggested(fallbackMidQuote)}
                    className="px-3 py-1.5 bg-amber-600 hover:bg-amber-700 text-white rounded-lg font-semibold shrink-0"
                  >
                    Use Reference MID
                  </button>
                </div>
              </div>
            )}

            {!loading && !suggestedQuote && !fallbackMidQuote && (
              <div className="text-slate-600">
                No automatic reference rate available for {pair} on {transactionDate}. Enter the actual transaction rate below.
              </div>
            )}
          </div>

          <div className="space-y-2.5">
            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1">
                Actual Negotiated / Transaction-Date Rate ({pair}) *
              </label>
              <input
                type="number"
                step="0.01"
                value={actualRateInput}
                onChange={(e) => {
                  setActualRateInput(e.target.value);
                  setSelectedQuoteId(null);
                  setSelectedQuoteDate(null);
                  setUsedSuggested(false);
                  setValidationError(null);
                }}
                placeholder="Enter actual rate (e.g. 18295)"
                className="w-full px-3 py-2 border border-slate-300 rounded-lg font-mono text-sm focus:ring-2 focus:ring-blue-500 focus:border-blue-500"
                autoFocus
                required
              />
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1">
                Rate Source / Evidence Note
              </label>
              <input
                type="text"
                value={rateSourceInput}
                onChange={(e) => setRateSourceInput(e.target.value)}
                placeholder="e.g., Bank Advice / Negotiated Deal Rate / Reference"
                className="w-full px-3 py-1.5 border border-slate-300 rounded-lg text-xs"
              />
            </div>
          </div>

          {validationError && (
            <div className="p-2.5 bg-red-50 border border-red-200 rounded-lg text-xs text-red-700">
              {validationError}
            </div>
          )}

          <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-100">
            <button
              type="button"
              onClick={onCancel}
              className="px-4 py-2 text-xs font-semibold text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg"
            >
              Cancel
            </button>
            <button
              type="submit"
              className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-emerald-600 hover:bg-emerald-700 rounded-lg"
            >
              <Check className="w-3.5 h-3.5" />
              Confirm Exchange Rate
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

export interface AskExchangeRateParams {
  fromCurrency: string;
  toCurrency?: string;
  transactionDate: string;
  defaultRateType?: FxRateKind | null;
  contextLabel?: string;
  initialRate?: number | null;
}

export function useExchangeRatePrompt() {
  const [promptState, setPromptState] = useState<(AskExchangeRateParams & { open: boolean }) | null>(null);
  const resolverRef = useRef<((res: ExchangeRatePromptResult | null) => void) | null>(null);

  const askForExchangeRate = useCallback((params: AskExchangeRateParams): Promise<ExchangeRatePromptResult | null> => {
    return new Promise((resolve) => {
      resolverRef.current = resolve;
      setPromptState({ ...params, open: true });
    });
  }, []);

  const handleConfirm = useCallback((result: ExchangeRatePromptResult) => {
    setPromptState(null);
    resolverRef.current?.(result);
    resolverRef.current = null;
  }, []);

  const handleCancel = useCallback(() => {
    setPromptState(null);
    resolverRef.current?.(null);
    resolverRef.current = null;
  }, []);

  const exchangeRatePromptElement = promptState ? (
    <ExchangeRatePromptModal
      open={promptState.open}
      fromCurrency={promptState.fromCurrency}
      toCurrency={promptState.toCurrency}
      transactionDate={promptState.transactionDate}
      defaultRateType={promptState.defaultRateType}
      contextLabel={promptState.contextLabel}
      initialRate={promptState.initialRate}
      onConfirm={handleConfirm}
      onCancel={handleCancel}
    />
  ) : null;

  return { askForExchangeRate, exchangeRatePromptElement };
}
