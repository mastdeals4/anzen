import { useEffect, useState } from 'react';
import { Mail, Save, X, AlertCircle, CheckCircle2, Lock } from 'lucide-react';
import { useAuth } from '../../../contexts/AuthContext';
import {
  DEFAULT_SENDER_DISPLAY_NAMES,
  isValidEmail,
  loadAllRouteRecipients,
  loadSenderDisplayNames,
  normalizeSenderDisplayName,
  saveRouteRecipients,
  saveSenderDisplayNames,
  type RouteRecipients,
  type SenderDisplayNames,
} from '../../../services/sourcingRecipients';

interface EmailChipInputProps {
  id: string;
  label: string;
  emails: string[];
  onChange: (next: string[]) => void;
  disabled?: boolean;
  placeholder?: string;
}

function EmailChipInput({ id, label, emails, onChange, disabled = false, placeholder }: EmailChipInputProps) {
  const [draft, setDraft] = useState('');
  const [error, setError] = useState<string | null>(null);

  const commitTokens = (raw: string) => {
    const tokens = raw
      .split(/[,;\s\n]+/)
      .map((t) => t.trim())
      .filter(Boolean);
    if (tokens.length === 0) return;

    const invalid: string[] = [];
    const next = [...emails];
    const seen = new Set(emails.map((e) => e.toLowerCase()));

    for (const token of tokens) {
      if (!isValidEmail(token)) {
        invalid.push(token);
        continue;
      }
      const lower = token.toLowerCase();
      if (!seen.has(lower)) {
        seen.add(lower);
        next.push(token);
      }
    }

    if (next.length !== emails.length) {
      onChange(next);
    }

    if (invalid.length > 0) {
      setError(`Invalid email address: ${invalid.join(', ')}`);
      setDraft(invalid.join(', '));
    } else {
      setError(null);
      setDraft('');
    }
  };

  const removeEmail = (idx: number) => {
    if (disabled) return;
    onChange(emails.filter((_, i) => i !== idx));
  };

  return (
    <div className="space-y-1">
      <label htmlFor={id} className="block text-xs font-medium text-gray-700">
        {label}
      </label>
      <div
        className={`flex flex-wrap items-center gap-1.5 min-h-[38px] px-2.5 py-1.5 border rounded-lg bg-white ${
          error ? 'border-red-400' : 'border-gray-300 focus-within:border-blue-500 focus-within:ring-1 focus-within:ring-blue-500'
        } ${disabled ? 'bg-gray-50 opacity-80' : ''}`}
      >
        {emails.map((email, idx) => (
          <span
            key={email.toLowerCase()}
            className="inline-flex items-center gap-1 px-2 py-0.5 text-xs bg-blue-50 text-blue-800 border border-blue-200 rounded-md"
          >
            <span>{email}</span>
            {!disabled && (
              <button
                type="button"
                onClick={() => removeEmail(idx)}
                aria-label={`Remove ${email}`}
                className="text-blue-500 hover:text-blue-800"
              >
                <X className="w-3 h-3" />
              </button>
            )}
          </span>
        ))}
        {!disabled && (
          <input
            id={id}
            type="text"
            value={draft}
            onChange={(e) => {
              setDraft(e.target.value);
              if (error) setError(null);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ',' || e.key === ';') {
                e.preventDefault();
                commitTokens(draft);
              } else if (e.key === 'Backspace' && !draft && emails.length > 0) {
                removeEmail(emails.length - 1);
              }
            }}
            onPaste={(e) => {
              const pasted = e.clipboardData.getData('text');
              if (pasted && /[,;\n]/.test(pasted)) {
                e.preventDefault();
                commitTokens(pasted);
              }
            }}
            onBlur={() => {
              if (draft.trim()) commitTokens(draft);
            }}
            placeholder={emails.length === 0 ? (placeholder || 'Enter or paste email addresses...') : 'Add another...'}
            className="flex-1 min-w-[160px] text-xs outline-none bg-transparent py-0.5"
          />
        )}
      </div>
      {error && <p className="text-xs text-red-600">{error}</p>}
    </div>
  );
}

export function CrmEmailRecipientSettings() {
  const { profile } = useAuth();
  const canEdit = profile?.role === 'admin' || profile?.role === 'manager';

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [statusMessage, setStatusMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  const [india, setIndia] = useState<RouteRecipients>({ route: 'india', to: [], cc: [], bcc: [] });
  const [china, setChina] = useState<RouteRecipients>({ route: 'china', to: [], cc: [], bcc: [] });
  const [customer, setCustomer] = useState<RouteRecipients>({ route: 'customer', to: [], cc: [], bcc: [] });
  const [senderNames, setSenderNames] = useState<SenderDisplayNames>({ ...DEFAULT_SENDER_DISPLAY_NAMES });

  useEffect(() => {
    let active = true;
    setLoading(true);
    Promise.all([loadAllRouteRecipients(), loadSenderDisplayNames()])
      .then(([all, loadedSenderNames]) => {
        if (!active) return;
        setIndia(all.india);
        setChina(all.china);
        setCustomer(all.customer);
        setSenderNames(loadedSenderNames);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const handleSave = async () => {
    if (!canEdit) return;
    setSaving(true);
    setStatusMessage(null);
    const normalizedSenderNames: SenderDisplayNames = {
      sales: normalizeSenderDisplayName(senderNames.sales, DEFAULT_SENDER_DISPLAY_NAMES.sales),
      kunal: normalizeSenderDisplayName(senderNames.kunal, DEFAULT_SENDER_DISPLAY_NAMES.kunal),
    };
    try {
      const results = await Promise.all([
        saveRouteRecipients(india, profile?.id || null),
        saveRouteRecipients(china, profile?.id || null),
        saveRouteRecipients({ ...customer, to: [], bcc: [] }, profile?.id || null),
        saveSenderDisplayNames(normalizedSenderNames, profile?.id || null),
      ]);
      const failed = results.find((r) => !r.ok);
      if (failed) {
        setStatusMessage({ type: 'error', text: failed.error || 'Failed to save CRM email settings.' });
      } else {
        setSenderNames(normalizedSenderNames);
        setStatusMessage({ type: 'success', text: 'CRM email settings saved.' });
      }
    } finally {
      setSaving(false);
    }
  };

  if (loading) {
    return (
      <div className="p-6 text-sm text-gray-500">Loading CRM email recipient settings...</div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="flex items-start justify-between gap-4 flex-wrap">
        <div>
          <h2 className="text-lg font-semibold text-gray-900 flex items-center gap-2">
            <Mail className="w-5 h-5 text-blue-600" />
            Email Recipients
          </h2>
          <p className="text-sm text-gray-600 mt-0.5">
            Configure default To, CC, and BCC recipients for India supplier emails, China supplier emails, and customer quotation replies.
          </p>
        </div>

        <button
          type="button"
          onClick={handleSave}
          disabled={!canEdit || saving}
          className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium bg-blue-600 text-white rounded-lg hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed transition"
        >
          <Save className="w-4 h-4" />
          {saving ? 'Saving...' : 'Save Settings'}
        </button>
      </div>

      {!canEdit && (
        <div className="flex items-center gap-2 p-3 rounded-lg border border-amber-200 bg-amber-50 text-xs text-amber-800">
          <Lock className="w-4 h-4 shrink-0" />
          <span>Read-only view: only administrators and managers can modify CRM email recipient settings.</span>
        </div>
      )}

      {statusMessage && (
        <div
          role="alert"
          className={`flex items-center gap-2 p-3 rounded-lg border text-sm ${
            statusMessage.type === 'success'
              ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
              : 'border-red-200 bg-red-50 text-red-800'
          }`}
        >
          {statusMessage.type === 'success' ? (
            <CheckCircle2 className="w-4 h-4 shrink-0" />
          ) : (
            <AlertCircle className="w-4 h-4 shrink-0" />
          )}
          <span>{statusMessage.text}</span>
        </div>
      )}

      <div className="grid grid-cols-1 gap-5">
        {/* 1. Send Email to India */}
        <div className="p-4 border border-gray-200 rounded-lg bg-gray-50/50 space-y-3">
          <h3 className="text-sm font-semibold text-gray-900">Send Email to India</h3>
          <EmailChipInput
            id="crm-india-to"
            label="To"
            emails={india.to}
            onChange={(to) => setIndia((prev) => ({ ...prev, to }))}
            disabled={!canEdit}
            placeholder="e.g. sonal@shubham.co.in"
          />
          <EmailChipInput
            id="crm-india-cc"
            label="CC"
            emails={india.cc}
            onChange={(cc) => setIndia((prev) => ({ ...prev, cc }))}
            disabled={!canEdit}
            placeholder="Add CC recipients..."
          />
          <EmailChipInput
            id="crm-india-bcc"
            label="BCC"
            emails={india.bcc}
            onChange={(bcc) => setIndia((prev) => ({ ...prev, bcc }))}
            disabled={!canEdit}
            placeholder="Add BCC recipients..."
          />
        </div>

        {/* 2. Send Email to China */}
        <div className="p-4 border border-gray-200 rounded-lg bg-gray-50/50 space-y-3">
          <h3 className="text-sm font-semibold text-gray-900">Send Email to China</h3>
          <EmailChipInput
            id="crm-china-to"
            label="To"
            emails={china.to}
            onChange={(to) => setChina((prev) => ({ ...prev, to }))}
            disabled={!canEdit}
            placeholder="e.g. import@anzen.co.id"
          />
          <EmailChipInput
            id="crm-china-cc"
            label="CC"
            emails={china.cc}
            onChange={(cc) => setChina((prev) => ({ ...prev, cc }))}
            disabled={!canEdit}
            placeholder="Add CC recipients..."
          />
          <EmailChipInput
            id="crm-china-bcc"
            label="BCC"
            emails={china.bcc}
            onChange={(bcc) => setChina((prev) => ({ ...prev, bcc }))}
            disabled={!canEdit}
            placeholder="Add BCC recipients..."
          />
        </div>

        {/* 3. Send Email to Customer */}
        <div className="p-4 border border-gray-200 rounded-lg bg-gray-50/50 space-y-3">
          <div>
            <h3 className="text-sm font-semibold text-gray-900">Send Email to Customer</h3>
            <p className="text-xs text-gray-500 mt-0.5">
              Automatically merged into CC for customer Reply-All and manual quotation emails (skipping duplicates and the sending mailbox).
            </p>
          </div>
          <EmailChipInput
            id="crm-customer-default-cc"
            label="Default CC"
            emails={customer.cc}
            onChange={(cc) => setCustomer((prev) => ({ ...prev, cc }))}
            disabled={!canEdit}
            placeholder="e.g. manager@avira.co.id"
          />
        </div>

        {/* 4. Sender Display Names */}
        <div className="p-4 border border-gray-200 rounded-lg bg-gray-50/50 space-y-3">
          <div>
            <h3 className="text-sm font-semibold text-gray-900">Sender Display Names</h3>
            <p className="text-xs text-gray-500 mt-0.5">
              Display names used on all ERP-generated emails for each mailbox (never overridden by the logged-in employee&apos;s personal name).
            </p>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <div className="space-y-1">
              <label htmlFor="crm-sender-sales-name" className="block text-xs font-medium text-gray-700">
                Sales Mailbox Display Name
              </label>
              <input
                id="crm-sender-sales-name"
                type="text"
                value={senderNames.sales}
                onChange={(e) => setSenderNames((prev) => ({ ...prev, sales: e.target.value }))}
                disabled={!canEdit}
                placeholder={DEFAULT_SENDER_DISPLAY_NAMES.sales}
                className="w-full px-2.5 py-1.5 text-xs border border-gray-300 rounded-lg bg-white focus:outline-none focus:border-blue-500 focus:ring-1 focus:ring-blue-500 disabled:bg-gray-50 disabled:opacity-80"
              />
              <p className="text-[11px] text-gray-500">
                Email: <span className="font-medium text-gray-700">sales@avira.co.id</span> · Default: {DEFAULT_SENDER_DISPLAY_NAMES.sales}
              </p>
            </div>
            <div className="space-y-1">
              <label htmlFor="crm-sender-kunal-name" className="block text-xs font-medium text-gray-700">
                Kunal Mailbox Display Name
              </label>
              <input
                id="crm-sender-kunal-name"
                type="text"
                value={senderNames.kunal}
                onChange={(e) => setSenderNames((prev) => ({ ...prev, kunal: e.target.value }))}
                disabled={!canEdit}
                placeholder={DEFAULT_SENDER_DISPLAY_NAMES.kunal}
                className="w-full px-2.5 py-1.5 text-xs border border-gray-300 rounded-lg bg-white focus:outline-none focus:border-blue-500 focus:ring-1 focus:ring-blue-500 disabled:bg-gray-50 disabled:opacity-80"
              />
              <p className="text-[11px] text-gray-500">
                Email: <span className="font-medium text-gray-700">kunal@avira.co.id</span> · Default: {DEFAULT_SENDER_DISPLAY_NAMES.kunal}
              </p>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
