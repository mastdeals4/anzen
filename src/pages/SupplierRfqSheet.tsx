import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  CheckCircle2,
  Download,
  FileText,
  Loader2,
  Paperclip,
  RefreshCw,
  Search,
  AlertCircle,
  ArrowUpDown,
  Upload,
} from 'lucide-react';
import * as XLSX from 'xlsx';
import { getAnviPriceStatus, type AnviPriceStatus } from '../utils/sourcingSheetStatus';

interface SupplierDoc {
  id: string;
  document_type: string;
  file_name: string;
  storage_path: string;
  created_at: string;
}

export interface SupplierRfqRow {
  inquiry_id: string;
  last_sourcing_sent_at: string;
  inquiry_number: string;
  aceerp_no: string | null;
  product_name: string;
  specification: string | null;
  quantity: string | null;
  preferred_make: string | null;
  delivery_date: string | null;
  aging_days: number;
  reminder_count: number;
  last_reminder_sent_at: string | null;
  source_status: string | null;
  document_status: string | null;
  kunal_price_status: string | null;
  coa_required: boolean;
  coa_sent_at: string | null;
  sample_required: boolean;
  sample_sent_at: string | null;
  agency_letter_required: boolean;
  agency_letter_sent_at: string | null;
  others_required: boolean;
  others_sent_at: string | null;
  price_ready: boolean;
  has_purchase_price: boolean;
  source_price: number | null;
  source_currency: string;
  offered_make: string | null;
  moq: string | null;
  lead_time: string | null;
  availability: 'available' | 'partial' | 'na';
  remark: string | null;
  submitted_by_email: string | null;
  submitted_at: string | null;
  documents: SupplierDoc[];
}

interface CompanyProfileInfo {
  company_name: string;
  company_logo_url: string | null;
}

type SortKey =
  | 'last_sourcing_sent_at'
  | 'inquiry_number'
  | 'product_name'
  | 'aging_days'
  | 'reminder_count'
  | 'source_price';

const TOKEN_STORAGE_KEY = 'anzen_india_rfq_token';
const ALLOWED_DOC_TYPES = ['COA', 'MSDS', 'GMP', 'TDS', 'OTHER'] as const;
const MAX_UPLOAD_BYTES = 15 * 1024 * 1024;
const ALLOWED_MIME_PREFIXES = [
  'application/pdf',
  'image/',
  'application/msword',
  'application/vnd.openxmlformats-officedocument',
  'text/plain',
];

function getApiUrl(): string {
  const base = (import.meta.env.VITE_SUPABASE_URL || '').replace(/\/+$/, '');
  return `${base}/functions/v1/supplier-rfq-api`;
}

function resolveAccessToken(): string | null {
  const hashRaw = window.location.hash.startsWith('#') ? window.location.hash.slice(1) : window.location.hash;
  const hashParams = new URLSearchParams(hashRaw);
  const hashToken = hashParams.get('token')?.trim();
  const queryParams = new URLSearchParams(window.location.search);
  const queryToken = queryParams.get('token')?.trim();
  const urlToken = hashToken || queryToken;

  if (urlToken && urlToken.length >= 32) {
    try {
      localStorage.setItem(TOKEN_STORAGE_KEY, urlToken);
    } catch {
      // ignore storage errors
    }
    if (queryToken) {
      // Strip any legacy query-string token immediately from the address bar
      window.history.replaceState(null, '', `${window.location.pathname}#token=${encodeURIComponent(urlToken)}`);
    }
    return urlToken;
  }
  try {
    const stored = localStorage.getItem(TOKEN_STORAGE_KEY)?.trim();
    if (stored && stored.length >= 32) return stored;
  } catch {
    // ignore storage errors
  }
  return null;
}

function formatJakartaDate(iso: string | null | undefined): string {
  if (!iso) return '-';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '-';
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Jakarta',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  }).format(d);
}

function getRowSubmissionStatus(row: SupplierRfqRow): AnviPriceStatus {
  const hasCoaDoc = row.documents.some((d) => d.document_type?.toUpperCase() === 'COA');
  const hasMsdsDoc = row.documents.some((d) => d.document_type?.toUpperCase() === 'MSDS');
  const hasOptionPrice = row.source_price !== null && Number(row.source_price) > 0;
  return getAnviPriceStatus({
    source_status: row.availability === 'na' ? 'unavailable' : row.source_status,
    document_status: row.document_status,
    kunal_price_status: row.kunal_price_status,
    purchase_price: row.has_purchase_price ? 1 : null,
    price_ready: row.price_ready,
    coa_required: row.coa_required,
    coa_sent_at: row.coa_sent_at,
    sample_required: row.sample_required,
    sample_sent_at: row.sample_sent_at,
    agency_letter_required: row.agency_letter_required,
    agency_letter_sent_at: row.agency_letter_sent_at,
    others_required: row.others_required,
    others_sent_at: row.others_sent_at,
    has_pricing_option_price: hasOptionPrice,
    has_coa_doc: hasCoaDoc,
    has_msds_doc: hasMsdsDoc,
  });
}

function statusPillClass(status: AnviPriceStatus): string {
  switch (status) {
    case 'Price Pending':
      return 'bg-amber-50 text-amber-800 border-amber-200';
    case 'Price Received — Documents Complete':
      return 'bg-emerald-50 text-emerald-800 border-emerald-200';
    case 'Not Available':
      return 'bg-rose-50 text-rose-700 border-rose-200';
    default:
      return 'bg-orange-50 text-orange-800 border-orange-200';
  }
}

export function SupplierRfqSheet() {
  const [token, setToken] = useState<string | null>(() => resolveAccessToken());
  const [company, setCompany] = useState<CompanyProfileInfo>({
    company_name: '',
    company_logo_url: null,
  });
  const [rows, setRows] = useState<SupplierRfqRow[]>([]);
  const [loadingRows, setLoadingRows] = useState(true);
  const [accessDeniedMsg, setAccessDeniedMsg] = useState<string | null>(null);

  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | 'price_pending' | 'docs_pending'>('all');
  const [sortKey, setSortKey] = useState<SortKey>('last_sourcing_sent_at');
  const [sortAsc, setSortAsc] = useState(false);

  const [saveState, setSaveState] = useState<Record<string, 'saving' | 'saved' | 'error'>>({});
  const [saveErrors, setSaveErrors] = useState<Record<string, string>>({});
  const [uploadingRow, setUploadingRow] = useState<string | null>(null);
  const [uploadModalRow, setUploadModalRow] = useState<SupplierRfqRow | null>(null);
  const [uploadDocType, setUploadDocType] = useState<(typeof ALLOWED_DOC_TYPES)[number]>('COA');

  const debounceTimersRef = useRef<Map<string, number>>(new Map());
  const rowQueueRef = useRef<Map<string, Promise<void>>>(new Map());

  const loadSheet = useCallback(async (activeToken: string | null) => {
    if (!activeToken) {
      setAccessDeniedMsg('A valid permanent RFQ link token is required. Open the link from Kunal’s email.');
      setRows([]);
      setLoadingRows(false);
      return;
    }

    setLoadingRows(true);
    setAccessDeniedMsg(null);
    try {
      const resp = await fetch(getApiUrl(), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Supplier-Token': activeToken,
        },
        body: JSON.stringify({ action: 'load', token: activeToken }),
      });
      const json = await resp.json().catch(() => ({}));
      if (!resp.ok || !json?.success) {
        if (resp.status === 401) {
          try {
            localStorage.removeItem(TOKEN_STORAGE_KEY);
          } catch {
            // ignore
          }
          setToken(null);
        }
        setAccessDeniedMsg(json?.error || 'This RFQ link is invalid, expired, or has been revoked.');
        setRows([]);
      } else {
        if (json.company) {
          setCompany({
            company_name: json.company.company_name || '',
            company_logo_url: json.company.company_logo_url || null,
          });
        }
        const list = Array.isArray(json.rows) ? json.rows : [];
        setRows(
          list.map((r: any) => ({
            ...r,
            documents: Array.isArray(r.documents) ? r.documents : [],
          }))
        );
      }
    } catch (err: any) {
      setAccessDeniedMsg(err?.message || 'Unable to load the RFQ spreadsheet.');
      setRows([]);
    } finally {
      setLoadingRows(false);
    }
  }, []);

  useEffect(() => {
    const onHashChange = () => {
      const next = resolveAccessToken();
      if (next !== token) {
        setToken(next);
      } else {
        void loadSheet(next);
      }
    };
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, [loadSheet, token]);

  useEffect(() => {
    void loadSheet(token);
  }, [loadSheet, token]);

  const persistRow = useCallback(
    async (row: SupplierRfqRow) => {
      if (!token) return;
      const id = row.inquiry_id;
      setSaveState((prev) => ({ ...prev, [id]: 'saving' }));
      setSaveErrors((prev) => {
        const next = { ...prev };
        delete next[id];
        return next;
      });

      const prevJob = rowQueueRef.current.get(id) || Promise.resolve();
      const nextJob = prevJob
        .catch(() => {})
        .then(async () => {
          const resp = await fetch(getApiUrl(), {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-Supplier-Token': token,
            },
            body: JSON.stringify({
              action: 'save',
              token,
              inquiryId: id,
              price: row.source_price !== null && row.source_price !== undefined ? Number(row.source_price) : null,
              currency: row.source_currency || 'INR',
              offeredMake: row.offered_make || '',
              moq: row.moq || '',
              leadTime: row.lead_time || '',
              availability: row.availability || 'available',
              remark: row.remark || '',
            }),
          });
          const res = await resp.json().catch(() => ({}));
          if (!resp.ok || !res?.success) {
            setSaveState((prev) => ({ ...prev, [id]: 'error' }));
            setSaveErrors((prev) => ({ ...prev, [id]: res?.error || 'Save failed' }));
            return;
          }

          setRows((current) =>
            current.map((r) =>
              r.inquiry_id === id
                ? {
                    ...r,
                    submitted_at: res.submitted_at || new Date().toISOString(),
                    source_status: res.source_status || r.source_status,
                  }
                : r
            )
          );
          setSaveState((prev) => ({ ...prev, [id]: 'saved' }));
          window.setTimeout(() => {
            setSaveState((prev) => {
              if (prev[id] !== 'saved') return prev;
              const next = { ...prev };
              delete next[id];
              return next;
            });
          }, 2500);
        });

      rowQueueRef.current.set(id, nextJob);
      await nextJob;
    },
    [token]
  );

  const updateRowField = (inquiryId: string, patch: Partial<SupplierRfqRow>, immediate = false) => {
    let updatedRow: SupplierRfqRow | null = null;
    setRows((current) =>
      current.map((r) => {
        if (r.inquiry_id !== inquiryId) return r;
        updatedRow = { ...r, ...patch };
        return updatedRow;
      })
    );

    const existingTimer = debounceTimersRef.current.get(inquiryId);
    if (existingTimer) window.clearTimeout(existingTimer);

    if (immediate) {
      if (updatedRow) void persistRow(updatedRow);
    } else {
      const timer = window.setTimeout(() => {
        setRows((latest) => {
          const target = latest.find((r) => r.inquiry_id === inquiryId);
          if (target) void persistRow(target);
          return latest;
        });
      }, 650);
      debounceTimersRef.current.set(inquiryId, timer);
    }
  };

  const handleFileUpload = async (row: SupplierRfqRow, file: File) => {
    if (!file || !token) return;
    if (file.size > MAX_UPLOAD_BYTES) {
      setSaveErrors((prev) => ({ ...prev, [row.inquiry_id]: 'File exceeds 15 MB limit.' }));
      return;
    }
    const mimeOk =
      ALLOWED_MIME_PREFIXES.some((prefix) => (file.type || '').startsWith(prefix)) ||
      /\.(pdf|png|jpe?g|docx?|xlsx?|txt)$/i.test(file.name);
    if (!mimeOk) {
      setSaveErrors((prev) => ({
        ...prev,
        [row.inquiry_id]: 'Unsupported file type. Upload PDF, image, or Office document.',
      }));
      return;
    }

    setUploadingRow(row.inquiry_id);
    setSaveErrors((prev) => {
      const next = { ...prev };
      delete next[row.inquiry_id];
      return next;
    });

    try {
      const fd = new FormData();
      fd.append('action', 'upload_doc');
      fd.append('token', token);
      fd.append('inquiryId', row.inquiry_id);
      fd.append('documentType', uploadDocType);
      fd.append('file', file);

      const resp = await fetch(getApiUrl(), {
        method: 'POST',
        headers: {
          'X-Supplier-Token': token,
        },
        body: fd,
      });
      const res = await resp.json().catch(() => ({}));
      if (!resp.ok || !res?.success || !res.document) {
        throw new Error(res?.error || 'Document upload failed.');
      }

      const inserted = res.document as SupplierDoc;
      setRows((current) =>
        current.map((r) =>
          r.inquiry_id === row.inquiry_id ? { ...r, documents: [inserted, ...r.documents] } : r
        )
      );
      setUploadModalRow((prev) =>
        prev && prev.inquiry_id === row.inquiry_id
          ? { ...prev, documents: [inserted, ...prev.documents] }
          : prev
      );
    } catch (err: any) {
      setSaveErrors((prev) => ({ ...prev, [row.inquiry_id]: err?.message || 'Document upload failed.' }));
    } finally {
      setUploadingRow(null);
    }
  };

  const handleDownloadDoc = async (doc: SupplierDoc) => {
    if (!token) return;
    const resp = await fetch(getApiUrl(), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Supplier-Token': token,
      },
      body: JSON.stringify({ action: 'download_doc', token, docId: doc.id }),
    });
    const res = await resp.json().catch(() => ({}));
    if (resp.ok && res?.signedUrl) {
      window.open(res.signedUrl, '_blank', 'noopener,noreferrer');
    }
  };

  const filteredSortedRows = useMemo(() => {
    const q = search.trim().toLowerCase();
    const list = rows.filter((row) => {
      const status = getRowSubmissionStatus(row);
      if (statusFilter === 'price_pending' && status !== 'Price Pending') return false;
      if (
        statusFilter === 'docs_pending' &&
        !['Price Received — Awaiting COA', 'Price Received — Awaiting MSDS', 'Price Received — Other Documents Pending'].includes(status)
      ) {
        return false;
      }
      if (q) {
        const hay = [
          row.inquiry_number,
          row.aceerp_no,
          row.product_name,
          row.specification,
          row.preferred_make,
          row.offered_make,
        ]
          .filter(Boolean)
          .join(' ')
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    return [...list].sort((a, b) => {
      let cmp = 0;
      if (sortKey === 'aging_days' || sortKey === 'reminder_count') {
        cmp = (a[sortKey] ?? 0) - (b[sortKey] ?? 0);
      } else if (sortKey === 'source_price') {
        cmp = (a.source_price ?? 0) - (b.source_price ?? 0);
      } else {
        cmp = String(a[sortKey] || '').localeCompare(String(b[sortKey] || ''));
      }
      return sortAsc ? cmp : -cmp;
    });
  }, [rows, search, statusFilter, sortKey, sortAsc]);

  const toggleSort = (key: SortKey) => {
    if (sortKey === key) setSortAsc((v) => !v);
    else {
      setSortKey(key);
      setSortAsc(key === 'inquiry_number' || key === 'product_name');
    }
  };

  const handleExportWorkbook = () => {
    const exportRows = filteredSortedRows.map((row) => ({
      'RFQ Date': formatJakartaDate(row.last_sourcing_sent_at),
      'Inquiry Number': row.inquiry_number,
      'ACE ERP Reference': row.aceerp_no || '-',
      'Product Name': row.product_name,
      'Specification': row.specification || '-',
      'Quantity': row.quantity || '-',
      'Preferred Make': row.preferred_make || '-',
      'Required Delivery Date': formatJakartaDate(row.delivery_date),
      'Aging (Days)': row.aging_days,
      'Reminder Count': row.reminder_count,
      'Price': row.source_price ?? '',
      'Currency': row.source_currency || 'INR',
      'Offered Make / Manufacturer': row.offered_make || '',
      'MOQ': row.moq || '',
      'Lead Time': row.lead_time || '',
      'Availability': row.availability === 'na' ? 'Not Available' : row.availability === 'partial' ? 'Partial' : 'Available',
      'Remarks': row.remark || '',
      'Documents': row.documents.map((d) => `${d.document_type}: ${d.file_name}`).join('; ') || '-',
      'Submission Status': getRowSubmissionStatus(row),
    }));

    const ws = XLSX.utils.json_to_sheet(exportRows);
    ws['!cols'] = [
      { wch: 13 }, { wch: 15 }, { wch: 14 }, { wch: 26 }, { wch: 20 }, { wch: 12 }, { wch: 18 },
      { wch: 16 }, { wch: 12 }, { wch: 13 }, { wch: 12 }, { wch: 10 }, { wch: 22 }, { wch: 12 },
      { wch: 14 }, { wch: 14 }, { wch: 24 }, { wch: 26 }, { wch: 26 },
    ];
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'India RFQ Sheet');
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta' }).format(new Date());
    XLSX.writeFile(wb, `India_RFQ_Sheet_${today}.xlsx`);
  };

  const anySaving = Object.values(saveState).some((s) => s === 'saving');
  const anyError = Object.values(saveState).some((s) => s === 'error');
  const anySaved = Object.values(saveState).some((s) => s === 'saved');

  if (accessDeniedMsg) {
    return (
      <div className="min-h-screen bg-slate-50 flex items-center justify-center p-4">
        <div className="w-full max-w-md bg-white border border-rose-200 rounded-xl shadow-sm p-6 text-center space-y-3">
          <AlertCircle className="w-9 h-9 text-rose-600 mx-auto" />
          <h1 className="text-base font-semibold text-slate-900">RFQ Link Invalid or Revoked</h1>
          <p className="text-xs text-slate-600 leading-relaxed">{accessDeniedMsg}</p>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-slate-50 flex flex-col">
      {/* Compact Spreadsheet Top Bar (No ERP menus, dashboards, or login friction) */}
      <header className="bg-white border-b border-slate-200 px-4 py-2.5 flex items-center justify-between gap-3 flex-wrap">
        <div className="flex items-center gap-3 min-w-0">
          {company.company_logo_url && (
            <img src={company.company_logo_url} alt={company.company_name} className="h-8 w-auto object-contain shrink-0" />
          )}
          <div className="min-w-0">
            <h1 className="text-sm font-semibold text-slate-900 truncate">
              {company.company_name ? `${company.company_name} — ` : ''}Live India RFQ Sheet
            </h1>
            <p className="text-[11px] text-slate-500 truncate">
              Enter Price, Currency, Offered Make, MOQ, Lead Time, Availability, Remarks, or upload COA/MSDS directly. Changes autosave.
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          {anySaving && (
            <span className="inline-flex items-center gap-1 px-2 py-1 rounded text-[11px] font-medium bg-blue-50 text-blue-700 border border-blue-200">
              <Loader2 className="w-3 h-3 animate-spin" /> Saving...
            </span>
          )}
          {!anySaving && anyError && (
            <span className="inline-flex items-center gap-1 px-2 py-1 rounded text-[11px] font-medium bg-rose-50 text-rose-700 border border-rose-200">
              <AlertCircle className="w-3 h-3" /> Save Error
            </span>
          )}
          {!anySaving && !anyError && anySaved && (
            <span className="inline-flex items-center gap-1 px-2 py-1 rounded text-[11px] font-medium bg-emerald-50 text-emerald-700 border border-emerald-200">
              <CheckCircle2 className="w-3 h-3" /> Saved
            </span>
          )}
        </div>
      </header>

      {/* Compact Toolbar */}
      <div className="bg-white border-b border-slate-200 px-4 py-2 flex items-center justify-between gap-2 flex-wrap">
        <div className="flex items-center gap-2 flex-wrap">
          <div className="relative">
            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-2" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search inquiry #, ACE ERP, product, spec..."
              className="pl-8 pr-2.5 py-1 text-xs border border-slate-300 rounded w-64 max-w-full focus:outline-none focus:ring-1 focus:ring-blue-500"
            />
          </div>
          <select
            aria-label="Filter status"
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value as typeof statusFilter)}
            className="text-xs border border-slate-300 rounded px-2 py-1 bg-white"
          >
            <option value="all">All Active RFQs ({rows.length})</option>
            <option value="price_pending">Price Pending</option>
            <option value="docs_pending">Price Received — Docs Pending</option>
          </select>
          <span className="text-xs text-slate-500">{filteredSortedRows.length} rows</span>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => void loadSheet(token)}
            disabled={loadingRows}
            className="inline-flex items-center gap-1 px-2.5 py-1 text-xs border border-slate-300 rounded bg-white hover:bg-slate-50 text-slate-700"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loadingRows ? 'animate-spin' : ''}`} /> Refresh
          </button>
          <button
            type="button"
            onClick={handleExportWorkbook}
            disabled={filteredSortedRows.length === 0}
            className="inline-flex items-center gap-1.5 px-3 py-1 text-xs bg-emerald-600 hover:bg-emerald-700 text-white font-medium rounded disabled:opacity-50"
          >
            <Download className="w-3.5 h-3.5" /> Download Excel (.xlsx)
          </button>
        </div>
      </div>

      <div className="flex-1 overflow-auto bg-white">
        <table className="min-w-[1900px] w-full border-collapse text-xs">
          <thead className="bg-slate-100 sticky top-0 z-10 border-b border-slate-300">
            <tr className="text-[11px] font-semibold text-slate-700 uppercase">
              <th className="px-2 py-2 text-left border-r border-slate-300 whitespace-nowrap">
                <button type="button" onClick={() => toggleSort('last_sourcing_sent_at')} className="inline-flex items-center gap-1">
                  RFQ Date <ArrowUpDown className="w-3 h-3 text-slate-400" />
                </button>
              </th>
              <th className="px-2 py-2 text-left border-r border-slate-300 whitespace-nowrap">
                <button type="button" onClick={() => toggleSort('inquiry_number')} className="inline-flex items-center gap-1">
                  Inquiry Number <ArrowUpDown className="w-3 h-3 text-slate-400" />
                </button>
              </th>
              <th className="px-2 py-2 text-left border-r border-slate-300 whitespace-nowrap">ACE ERP Ref</th>
              <th className="px-2 py-2 text-left border-r border-slate-300 whitespace-nowrap">
                <button type="button" onClick={() => toggleSort('product_name')} className="inline-flex items-center gap-1">
                  Product Name <ArrowUpDown className="w-3 h-3 text-slate-400" />
                </button>
              </th>
              <th className="px-2 py-2 text-left border-r border-slate-300 whitespace-nowrap">Specification</th>
              <th className="px-2 py-2 text-left border-r border-slate-300 whitespace-nowrap">Quantity</th>
              <th className="px-2 py-2 text-left border-r border-slate-300 whitespace-nowrap">Preferred Make</th>
              <th className="px-2 py-2 text-left border-r border-slate-300 whitespace-nowrap">Req. Delivery</th>
              <th className="px-2 py-2 text-center border-r border-slate-300 whitespace-nowrap">
                <button type="button" onClick={() => toggleSort('aging_days')} className="inline-flex items-center gap-1">
                  Aging (Days) <ArrowUpDown className="w-3 h-3 text-slate-400" />
                </button>
              </th>
              <th className="px-2 py-2 text-center border-r border-slate-300 whitespace-nowrap">
                <button type="button" onClick={() => toggleSort('reminder_count')} className="inline-flex items-center gap-1">
                  Reminders <ArrowUpDown className="w-3 h-3 text-slate-400" />
                </button>
              </th>
              <th className="px-2 py-2 text-left border-r border-slate-300 whitespace-nowrap bg-blue-50/70">Price</th>
              <th className="px-2 py-2 text-left border-r border-slate-300 whitespace-nowrap bg-blue-50/70">Currency</th>
              <th className="px-2 py-2 text-left border-r border-slate-300 whitespace-nowrap bg-blue-50/70">Offered Make / Manufacturer</th>
              <th className="px-2 py-2 text-left border-r border-slate-300 whitespace-nowrap bg-blue-50/70">MOQ</th>
              <th className="px-2 py-2 text-left border-r border-slate-300 whitespace-nowrap bg-blue-50/70">Lead Time</th>
              <th className="px-2 py-2 text-left border-r border-slate-300 whitespace-nowrap bg-blue-50/70">Availability</th>
              <th className="px-2 py-2 text-left border-r border-slate-300 whitespace-nowrap bg-blue-50/70">Remarks</th>
              <th className="px-2 py-2 text-left border-r border-slate-300 whitespace-nowrap bg-blue-50/70">COA / MSDS / Other Docs</th>
              <th className="px-2 py-2 text-left whitespace-nowrap">Submission Status</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-200">
            {loadingRows ? (
              <tr>
                <td colSpan={19} className="py-12 text-center text-slate-500">
                  <Loader2 className="w-5 h-5 animate-spin inline mr-2" /> Loading pending RFQs...
                </td>
              </tr>
            ) : filteredSortedRows.length === 0 ? (
              <tr>
                <td colSpan={19} className="py-12 text-center text-slate-500">
                  No pending India RFQs right now.
                </td>
              </tr>
            ) : (
              filteredSortedRows.map((row) => {
                const status = getRowSubmissionStatus(row);
                const rowSaving = saveState[row.inquiry_id];
                const rowErr = saveErrors[row.inquiry_id];
                return (
                  <tr key={row.inquiry_id} className="hover:bg-slate-50/80">
                    <td className="px-2 py-1.5 border-r border-slate-200 text-slate-600 whitespace-nowrap">{formatJakartaDate(row.last_sourcing_sent_at)}</td>
                    <td className="px-2 py-1.5 border-r border-slate-200 font-medium text-slate-900 whitespace-nowrap">{row.inquiry_number}</td>
                    <td className="px-2 py-1.5 border-r border-slate-200 text-slate-600 whitespace-nowrap">{row.aceerp_no || '-'}</td>
                    <td className="px-2 py-1.5 border-r border-slate-200 font-medium text-slate-900 max-w-[220px] truncate" title={row.product_name}>{row.product_name}</td>
                    <td className="px-2 py-1.5 border-r border-slate-200 text-slate-600 max-w-[180px] truncate" title={row.specification || ''}>{row.specification || '-'}</td>
                    <td className="px-2 py-1.5 border-r border-slate-200 text-slate-700 whitespace-nowrap">{row.quantity || '-'}</td>
                    <td className="px-2 py-1.5 border-r border-slate-200 text-slate-700 max-w-[160px] truncate" title={row.preferred_make || ''}>{row.preferred_make || '-'}</td>
                    <td className="px-2 py-1.5 border-r border-slate-200 text-slate-600 whitespace-nowrap">{formatJakartaDate(row.delivery_date)}</td>
                    <td className="px-2 py-1.5 border-r border-slate-200 text-center font-semibold whitespace-nowrap">
                      <span className={row.aging_days > 7 ? 'text-rose-600' : row.aging_days > 3 ? 'text-amber-600' : 'text-emerald-700'}>
                        {row.aging_days}d
                      </span>
                    </td>
                    <td className="px-2 py-1.5 border-r border-slate-200 text-center text-slate-700 whitespace-nowrap">{row.reminder_count}</td>

                    {/* Editable Supplier Columns */}
                    <td className="px-1 py-1 border-r border-slate-200 bg-blue-50/20 min-w-[115px]">
                      <input
                        type="number"
                        step="0.01"
                        min="0"
                        aria-label={`Price for ${row.inquiry_number}`}
                        value={row.source_price ?? ''}
                        onChange={(e) => {
                          const v = e.target.value === '' ? null : Number(e.target.value);
                          updateRowField(row.inquiry_id, { source_price: v });
                        }}
                        onBlur={() => void persistRow(row)}
                        placeholder="0.00"
                        className="w-full px-1.5 py-1 text-xs border border-slate-200 rounded bg-white focus:outline-none focus:border-blue-500"
                      />
                    </td>
                    <td className="px-1 py-1 border-r border-slate-200 bg-blue-50/20 w-20">
                      <select
                        aria-label={`Currency for ${row.inquiry_number}`}
                        value={row.source_currency || 'INR'}
                        onChange={(e) => updateRowField(row.inquiry_id, { source_currency: e.target.value }, true)}
                        className="w-full px-1 py-1 text-xs border border-slate-200 rounded bg-white focus:outline-none focus:border-blue-500"
                      >
                        {['INR', 'USD', 'EUR', 'CNY', 'IDR'].map((c) => (
                          <option key={c} value={c}>{c}</option>
                        ))}
                      </select>
                    </td>
                    <td className="px-1 py-1 border-r border-slate-200 bg-blue-50/20 w-44">
                      <input
                        type="text"
                        aria-label={`Offered Make for ${row.inquiry_number}`}
                        value={row.offered_make || ''}
                        onChange={(e) => updateRowField(row.inquiry_id, { offered_make: e.target.value })}
                        onBlur={() => void persistRow(row)}
                        placeholder="Manufacturer / Make"
                        className="w-full px-1.5 py-1 text-xs border border-slate-200 rounded bg-white focus:outline-none focus:border-blue-500"
                      />
                    </td>
                    <td className="px-1 py-1 border-r border-slate-200 bg-blue-50/20 w-24">
                      <input
                        type="text"
                        aria-label={`MOQ for ${row.inquiry_number}`}
                        value={row.moq || ''}
                        onChange={(e) => updateRowField(row.inquiry_id, { moq: e.target.value })}
                        onBlur={() => void persistRow(row)}
                        placeholder="e.g. 25 kg"
                        className="w-full px-1.5 py-1 text-xs border border-slate-200 rounded bg-white focus:outline-none focus:border-blue-500"
                      />
                    </td>
                    <td className="px-1 py-1 border-r border-slate-200 bg-blue-50/20 w-28">
                      <input
                        type="text"
                        aria-label={`Lead Time for ${row.inquiry_number}`}
                        value={row.lead_time || ''}
                        onChange={(e) => updateRowField(row.inquiry_id, { lead_time: e.target.value })}
                        onBlur={() => void persistRow(row)}
                        placeholder="e.g. 7-10 days"
                        className="w-full px-1.5 py-1 text-xs border border-slate-200 rounded bg-white focus:outline-none focus:border-blue-500"
                      />
                    </td>
                    <td className="px-1 py-1 border-r border-slate-200 bg-blue-50/20 w-28">
                      <select
                        aria-label={`Availability for ${row.inquiry_number}`}
                        value={row.availability || 'available'}
                        onChange={(e) =>
                          updateRowField(
                            row.inquiry_id,
                            { availability: e.target.value as SupplierRfqRow['availability'] },
                            true
                          )
                        }
                        className="w-full px-1 py-1 text-xs border border-slate-200 rounded bg-white focus:outline-none focus:border-blue-500"
                      >
                        <option value="available">Available</option>
                        <option value="partial">Partial</option>
                        <option value="na">Not Available</option>
                      </select>
                    </td>
                    <td className="px-1 py-1 border-r border-slate-200 bg-blue-50/20 w-44">
                      <input
                        type="text"
                        aria-label={`Remarks for ${row.inquiry_number}`}
                        value={row.remark || ''}
                        onChange={(e) => updateRowField(row.inquiry_id, { remark: e.target.value })}
                        onBlur={() => void persistRow(row)}
                        placeholder="Notes / packing..."
                        className="w-full px-1.5 py-1 text-xs border border-slate-200 rounded bg-white focus:outline-none focus:border-blue-500"
                      />
                    </td>
                    <td className="px-2 py-1 border-r border-slate-200 bg-blue-50/20 whitespace-nowrap">
                      <button
                        type="button"
                        onClick={() => setUploadModalRow(row)}
                        className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium bg-white border border-slate-300 rounded hover:bg-slate-50 text-slate-700"
                      >
                        <Paperclip className="w-3 h-3" />
                        <span>Docs ({row.documents.length})</span>
                      </button>
                    </td>
                    <td className="px-2 py-1.5 whitespace-nowrap">
                      <div className="flex flex-col gap-0.5">
                        <span className={`inline-flex w-fit px-1.5 py-0.5 rounded text-[10px] font-semibold border ${statusPillClass(status)}`}>
                          {status}
                        </span>
                        {rowSaving === 'saving' && <span className="text-[10px] text-blue-600">Saving...</span>}
                        {rowSaving === 'saved' && <span className="text-[10px] text-emerald-600">Saved</span>}
                        {rowErr && <span className="text-[10px] text-rose-600" title={rowErr}>Error: {rowErr}</span>}
                      </div>
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      {/* Compact Private Document Upload Modal */}
      {uploadModalRow && (
        <div className="fixed inset-0 bg-black/40 z-50 flex items-center justify-center p-4">
          <div className="bg-white rounded-xl border border-slate-200 shadow-xl w-full max-w-md overflow-hidden">
            <div className="px-4 py-3 border-b border-slate-200 flex items-center justify-between">
              <div>
                <h2 className="text-sm font-semibold text-slate-900">Upload / View Documents</h2>
                <p className="text-[11px] text-slate-500">{uploadModalRow.inquiry_number} · {uploadModalRow.product_name}</p>
              </div>
              <button
                type="button"
                onClick={() => setUploadModalRow(null)}
                className="w-9 h-9 inline-flex items-center justify-center rounded-lg hover:bg-slate-100 text-slate-600"
              >
                ×
              </button>
            </div>
            <div className="p-4 space-y-3">
              <div className="flex items-center gap-2">
                <select
                  aria-label="Document type"
                  value={uploadDocType}
                  onChange={(e) => setUploadDocType(e.target.value as (typeof ALLOWED_DOC_TYPES)[number])}
                  className="text-xs border border-slate-300 rounded px-2.5 py-1.5 bg-white"
                >
                  {ALLOWED_DOC_TYPES.map((dt) => (
                    <option key={dt} value={dt}>{dt}</option>
                  ))}
                </select>
                <label className="flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-blue-600 hover:bg-blue-700 text-white rounded cursor-pointer">
                  {uploadingRow === uploadModalRow.inquiry_id ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Upload className="w-3.5 h-3.5" />
                  )}
                  <span>{uploadingRow === uploadModalRow.inquiry_id ? 'Uploading...' : 'Choose File'}</span>
                  <input
                    type="file"
                    className="hidden"
                    accept=".pdf,.png,.jpg,.jpeg,.doc,.docx,.xls,.xlsx,.txt"
                    disabled={uploadingRow === uploadModalRow.inquiry_id}
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      if (f) void handleFileUpload(uploadModalRow, f);
                      e.target.value = '';
                    }}
                  />
                </label>
              </div>

              <div className="border-t border-slate-200 pt-3 space-y-1.5 max-h-60 overflow-y-auto">
                {uploadModalRow.documents.length === 0 ? (
                  <p className="text-xs text-slate-500 text-center py-4">No documents uploaded yet.</p>
                ) : (
                  uploadModalRow.documents.map((doc) => (
                    <div key={doc.id} className="flex items-center justify-between gap-2 px-2.5 py-1.5 bg-slate-50 border border-slate-200 rounded text-xs">
                      <div className="flex items-center gap-2 min-w-0">
                        <FileText className="w-3.5 h-3.5 text-blue-600 shrink-0" />
                        <span className="px-1.5 py-0.5 rounded bg-slate-200 text-slate-700 text-[10px] font-semibold shrink-0">{doc.document_type}</span>
                        <span className="truncate text-slate-800">{doc.file_name}</span>
                      </div>
                      <button
                        type="button"
                        onClick={() => void handleDownloadDoc(doc)}
                        className="text-blue-600 hover:underline text-[11px] shrink-0"
                      >
                        Open
                      </button>
                    </div>
                  ))
                )}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
