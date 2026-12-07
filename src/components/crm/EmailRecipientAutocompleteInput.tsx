import { useEffect, useMemo, useRef, useState } from 'react';
import { X, Building2, UserCheck } from 'lucide-react';
import {
  searchUnifiedEmailContacts,
  type EmailContactSuggestion,
} from '../../services/emailContactAutocomplete';
import {
  isValidRecipientEmail,
  parseUniqueRecipientList,
} from '../../utils/emailContactAutocompleteUtils';

export interface EmailRecipientAutocompleteInputProps {
  id?: string;
  name?: string;
  ariaLabel?: string;
  value: string;
  onChange: (nextValue: string) => void;
  excludeEmails?: string[];
  placeholder?: string;
  disabled?: boolean;
  className?: string;
}

export function EmailRecipientAutocompleteInput({
  id,
  name,
  ariaLabel,
  value,
  onChange,
  excludeEmails = [],
  placeholder = 'Type name, company, or email...',
  disabled = false,
  className = '',
}: EmailRecipientAutocompleteInputProps) {
  const [draft, setDraft] = useState('');
  const [suggestions, setSuggestions] = useState<EmailContactSuggestion[]>([]);
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const [error, setError] = useState<string | null>(null);

  const containerRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const chips = useMemo(() => parseUniqueRecipientList(value), [value]);
  const excludeEmailsKey = excludeEmails.join(',');
  const allExcluded = useMemo(() => {
    const set = new Set<string>();
    for (const e of chips) set.add(e.toLowerCase());
    for (const e of excludeEmails) {
      const t = e.trim().toLowerCase();
      if (t) set.add(t);
    }
    return Array.from(set);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chips, excludeEmailsKey]);

  const commitEmails = (rawTokens: string[]) => {
    const next = [...chips];
    const seen = new Set(allExcluded);
    const invalid: string[] = [];

    for (const raw of rawTokens) {
      const email = raw.trim();
      if (!email) continue;
      if (!isValidRecipientEmail(email)) {
        invalid.push(email);
        continue;
      }
      const lower = email.toLowerCase();
      if (!seen.has(lower)) {
        seen.add(lower);
        next.push(email);
      }
    }

    if (next.length !== chips.length) {
      onChange(next.join(', '));
    }
    return { invalid };
  };

  const handleSelectSuggestion = (item: EmailContactSuggestion) => {
    commitEmails([item.email]);
    setDraft('');
    setSuggestions([]);
    setOpen(false);
    setActiveIndex(-1);
    setError(null);
    inputRef.current?.focus();
  };

  const handleRemoveChip = (idx: number) => {
    if (disabled) return;
    const next = chips.filter((_, i) => i !== idx);
    onChange(next.join(', '));
  };

  const tryCommitDraft = () => {
    const tokens = draft
      .split(/[,;\n]+/)
      .map((t) => t.trim())
      .filter(Boolean);
    if (tokens.length === 0) return;

    const { invalid } = commitEmails(tokens);
    if (invalid.length > 0) {
      setError(`Invalid email: ${invalid.join(', ')}`);
      setDraft(invalid.join(', '));
    } else {
      setError(null);
      setDraft('');
      setSuggestions([]);
      setOpen(false);
      setActiveIndex(-1);
    }
  };

  // Debounced unified search
  useEffect(() => {
    if (disabled) return;
    const q = draft.trim();
    if (!q) {
      setSuggestions((prev) => (prev.length === 0 ? prev : []));
      setOpen((prev) => (prev ? false : prev));
      setActiveIndex((prev) => (prev === -1 ? prev : -1));
      return;
    }

    let cancelled = false;
    const timer = window.setTimeout(async () => {
      setLoading(true);
      try {
        const res = await searchUnifiedEmailContacts({
          query: q,
          excludeEmails: allExcluded,
          limit: 15,
        });
        if (cancelled) return;
        setSuggestions(res);
        setOpen(res.length > 0);
        setActiveIndex(-1); // Never auto-select first match
      } finally {
        if (!cancelled) setLoading(false);
      }
    }, 200);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [draft, allExcluded, disabled]);

  // Close dropdown on outside click
  useEffect(() => {
    const onDocMouseDown = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
        setActiveIndex(-1);
      }
    };
    document.addEventListener('mousedown', onDocMouseDown);
    return () => document.removeEventListener('mousedown', onDocMouseDown);
  }, []);

  return (
    <div ref={containerRef} className={`relative w-full ${className}`}>
      <div
        onClick={() => !disabled && inputRef.current?.focus()}
        className={`flex flex-wrap items-center gap-1 min-h-[30px] px-1.5 py-0.5 rounded bg-transparent ${
          error ? 'ring-1 ring-red-400' : ''
        } ${disabled ? 'opacity-70 cursor-not-allowed' : 'cursor-text'}`}
      >
        {chips.map((email, idx) => (
          <span
            key={email.toLowerCase()}
            className="inline-flex items-center gap-1 px-1.5 py-0.5 text-xs bg-blue-50 text-blue-800 border border-blue-200 rounded"
          >
            <span className="truncate max-w-[220px]">{email}</span>
            {!disabled && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  handleRemoveChip(idx);
                }}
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
            ref={inputRef}
            id={id}
            name={name}
            aria-label={ariaLabel}
            type="text"
            value={draft}
            autoComplete="off"
            onChange={(e) => {
              setDraft(e.target.value);
              if (error) setError(null);
            }}
            onFocus={() => {
              if (suggestions.length > 0) setOpen(true);
            }}
            onKeyDown={(e) => {
              if (open && suggestions.length > 0) {
                if (e.key === 'ArrowDown') {
                  e.preventDefault();
                  setActiveIndex((prev) => (prev + 1) % suggestions.length);
                  return;
                }
                if (e.key === 'ArrowUp') {
                  e.preventDefault();
                  setActiveIndex((prev) => (prev <= 0 ? suggestions.length - 1 : prev - 1));
                  return;
                }
                if (e.key === 'Enter' && activeIndex >= 0 && suggestions[activeIndex]) {
                  e.preventDefault();
                  handleSelectSuggestion(suggestions[activeIndex]);
                  return;
                }
                if (e.key === 'Escape') {
                  e.preventDefault();
                  setOpen(false);
                  setActiveIndex(-1);
                  return;
                }
              }

              if (e.key === 'Enter' || e.key === ',' || e.key === ';') {
                if (draft.trim()) {
                  e.preventDefault();
                  tryCommitDraft();
                }
              } else if (e.key === 'Backspace' && !draft && chips.length > 0) {
                handleRemoveChip(chips.length - 1);
              }
            }}
            onPaste={(e) => {
              const pasted = e.clipboardData.getData('text');
              if (pasted && /[,;\n]/.test(pasted)) {
                e.preventDefault();
                const tokens = pasted.split(/[,;\n]+/).map((t) => t.trim()).filter(Boolean);
                const { invalid } = commitEmails(tokens);
                if (invalid.length > 0) {
                  setError(`Invalid email: ${invalid.join(', ')}`);
                }
              }
            }}
            onBlur={() => {
              if (draft.trim() && isValidRecipientEmail(draft.trim())) {
                tryCommitDraft();
              }
            }}
            placeholder={chips.length === 0 ? placeholder : 'Add recipient...'}
            className="flex-1 min-w-[140px] text-xs outline-none bg-transparent py-0.5 text-gray-900 placeholder-gray-400"
          />
        )}
      </div>

      {error && <p className="text-[11px] text-red-600 px-1.5 mt-0.5">{error}</p>}

      {open && (suggestions.length > 0 || loading) && (
        <div
          role="listbox"
          className="absolute left-0 right-0 top-full mt-1 z-50 bg-white border border-gray-200 rounded-md shadow-lg max-h-[220px] overflow-y-auto divide-y divide-gray-100"
        >
          {suggestions.map((item, idx) => {
            const isActive = idx === activeIndex;
            const title =
              item.source === 'crm' && item.companyName && item.displayName !== item.companyName
                ? `${item.companyName} — ${item.displayName}`
                : item.displayName;
            return (
              <button
                key={item.id}
                type="button"
                role="option"
                aria-selected={isActive}
                onMouseDown={(e) => {
                  // Prevent input blur before selection fires
                  e.preventDefault();
                  handleSelectSuggestion(item);
                }}
                onMouseEnter={() => setActiveIndex(idx)}
                className={`w-full text-left px-2.5 py-1.5 flex items-center justify-between gap-2 text-xs transition ${
                  isActive ? 'bg-blue-50 text-blue-900' : 'hover:bg-gray-50 text-gray-800'
                }`}
              >
                <div className="min-w-0 flex-1">
                  <div className="font-medium truncate">{title}</div>
                  <div className="text-[11px] text-gray-500 truncate">{item.email}</div>
                </div>
                <span
                  className={`shrink-0 inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-medium border ${
                    item.source === 'saved'
                      ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                      : 'bg-slate-50 text-slate-600 border-slate-200'
                  }`}
                >
                  {item.source === 'saved' ? (
                    <>
                      <UserCheck className="w-2.5 h-2.5" />
                      Saved
                    </>
                  ) : (
                    <>
                      <Building2 className="w-2.5 h-2.5" />
                      CRM
                    </>
                  )}
                </span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
