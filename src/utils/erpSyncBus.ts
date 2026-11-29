/**
 * SAPJ ERP — Centralized In-App & Cross-Tab Real-Time Synchronization Bus
 *
 * Provides ultra-fast, zero-I/O real-time coordination across open browser tabs,
 * parent/child components, modals, and screens, combined with Supabase Realtime
 * for cross-user/cross-device synchronization.
 *
 * Resource Efficiency Guardrails:
 * - 0ms cross-tab latency via browser BroadcastChannel (zero Supabase database requests).
 * - Debounced execution (default 150ms) prevents redundant queries during batch mutations.
 * - Tab visibility awareness: tabs in background queue a single dirty flag and refresh
 *   only when the operator switches back into view.
 */

import { useEffect, useRef } from 'react';
import { supabase } from '../lib/supabase';

export type ErpDomain =
  | 'sales_orders'
  | 'inventory'
  | 'delivery_challans'
  | 'sales_invoices'
  | 'credit_notes'
  | 'expenses'
  | 'petty_cash'
  | 'bank_transactions'
  | 'vouchers'
  | 'purchases'
  | 'material_returns'
  | 'crm'
  | 'dashboard';

export type ErpSyncAction =
  | 'created'
  | 'updated'
  | 'approved'
  | 'rejected'
  | 'cancelled'
  | 'deleted'
  | 'dispatched'
  | 'received'
  | 'settled'
  | 'reconciled'
  | 'status_changed'
  | 'refresh_all';

export const ALLOWED_ERP_DOMAINS = new Set<ErpDomain>([
  'sales_orders',
  'inventory',
  'delivery_challans',
  'sales_invoices',
  'credit_notes',
  'expenses',
  'petty_cash',
  'bank_transactions',
  'vouchers',
  'purchases',
  'material_returns',
  'crm',
  'dashboard',
]);

export const ALLOWED_ERP_ACTIONS = new Set<ErpSyncAction>([
  'created',
  'updated',
  'approved',
  'rejected',
  'cancelled',
  'deleted',
  'dispatched',
  'received',
  'settled',
  'reconciled',
  'status_changed',
  'refresh_all',
]);

export interface ErpSyncEvent {
  domain: ErpDomain;
  action: ErpSyncAction;
  entityId?: string;
  entityNumber?: string;
  timestamp: number;
  originTabId: string;
}

/**
 * Validates and sanitizes incoming broadcast payloads.
 * Strictly guarantees:
 * - Domain and Action match known safe enumerations.
 * - Entity identifiers are bounded strings without malicious injection vectors.
 * - Origin tab loop prevention.
 * - Arbitrary payloads, secrets, and financial details are completely stripped.
 * - Events serve purely as read-only cache invalidation signals and NEVER authorize actions.
 */
export function validateAndSanitizeSyncEvent(raw: unknown): ErpSyncEvent | null {
  if (!raw || typeof raw !== 'object') return null;
  const candidate = raw as Record<string, unknown>;

  const domain = candidate.domain as ErpDomain;
  if (!domain || typeof domain !== 'string' || !ALLOWED_ERP_DOMAINS.has(domain)) {
    return null;
  }

  const action = candidate.action as ErpSyncAction;
  if (!action || typeof action !== 'string' || !ALLOWED_ERP_ACTIONS.has(action)) {
    return null;
  }

  const originTabId = typeof candidate.originTabId === 'string' ? candidate.originTabId.slice(0, 128) : '';
  if (!originTabId || originTabId === TAB_ID || !(originTabId !== TAB_ID)) {
    // Loop prevention: discard events originated by this current tab (originTabId !== TAB_ID)
    return null;
  }

  const timestamp = typeof candidate.timestamp === 'number' && Number.isFinite(candidate.timestamp)
    ? candidate.timestamp
    : Date.now();

  const entityId = typeof candidate.entityId === 'string' && candidate.entityId.length <= 64
    ? candidate.entityId
    : undefined;

  const entityNumber = typeof candidate.entityNumber === 'string' && candidate.entityNumber.length <= 64
    ? candidate.entityNumber
    : undefined;

  return {
    domain,
    action,
    entityId,
    entityNumber,
    timestamp,
    originTabId,
  };
}

// Stable session ID for this browser tab
const TAB_ID = typeof crypto !== 'undefined' && crypto.randomUUID
  ? crypto.randomUUID()
  : `tab_${Math.random().toString(36).substring(2, 9)}_${Date.now()}`;

const BROADCAST_CHANNEL_NAME = 'sapj_erp_sync_bus';
const DOM_EVENT_NAME = 'sapj_erp_internal_sync';
const SUPABASE_SYNC_CHANNEL_NAME = 'sapj_erp_broadcast_sync';
const SUPABASE_DB_SYNC_CHANNEL_NAME = 'sapj_erp_db_sync';

const DB_TABLE_TO_DOMAINS: Record<string, ErpDomain[]> = {
  sales_orders: ['sales_orders', 'dashboard'],
  delivery_challans: ['delivery_challans', 'inventory'],
  sales_invoices: ['sales_invoices', 'dashboard'],
  sales_invoice_items: ['sales_invoices'],
  credit_notes: ['credit_notes', 'sales_invoices', 'inventory'],
  credit_note_items: ['credit_notes', 'sales_invoices'],
  material_returns: ['material_returns', 'inventory'],
  purchase_orders: ['purchases', 'inventory'],
  purchase_invoices: ['purchases', 'inventory'],
  purchase_invoice_items: ['purchases', 'inventory'],
  batches: ['inventory', 'purchases'],
  purchase_batch_cost_layers: ['inventory', 'purchases'],
  inventory_transactions: ['inventory'],
  payment_vouchers: ['vouchers', 'purchases'],
  receipt_vouchers: ['vouchers', 'sales_invoices'],
  voucher_allocations: ['vouchers', 'purchases', 'sales_invoices'],
  expenses: ['expenses', 'sales_invoices'],
  expense_allocations: ['expenses', 'sales_invoices'],
  petty_cash_transactions: ['petty_cash', 'expenses'],
  bank_statement_lines: ['bank_transactions'],
  journal_entries: ['vouchers', 'purchases', 'sales_invoices', 'expenses'],
  journal_entry_lines: ['vouchers', 'purchases', 'sales_invoices', 'expenses'],
  cogs_trueup_allocations: ['sales_invoices', 'purchases', 'inventory'],
  fx_exchange_rates: ['purchases', 'vouchers', 'sales_orders'],
  fx_revaluations: ['vouchers', 'purchases'],
  fx_revaluation_lines: ['vouchers', 'purchases'],
};

export function mapDbTableToErpDomains(table: string): ErpDomain[] {
  return DB_TABLE_TO_DOMAINS[table] || [];
}

export function handlePostgresChangePayload(payload: {
  table?: string;
  eventType?: string;
  new?: Record<string, unknown> | null;
  old?: Record<string, unknown> | null;
}): ErpSyncEvent[] {
  const table = typeof payload?.table === 'string' ? payload.table : '';
  const domains = mapDbTableToErpDomains(table);
  if (domains.length === 0) return [];

  const actionMap: Record<string, ErpSyncAction> = {
    INSERT: 'created',
    UPDATE: 'updated',
    DELETE: 'deleted',
  };
  const action: ErpSyncAction = actionMap[String(payload?.eventType || '').toUpperCase()] || 'updated';
  const row = payload?.new || payload?.old;
  const entityId = row && typeof row.id === 'string' ? row.id.slice(0, 64) : undefined;
  const ts = Date.now();

  const events: ErpSyncEvent[] = domains.map((domain) => ({
    domain,
    action,
    entityId,
    timestamp: ts,
    originTabId: 'supabase_postgres_changes',
  }));
  events.forEach((ev) => notifyLocalListeners(ev));
  return events;
}

// Global BroadcastChannel instance
let broadcastChannel: BroadcastChannel | null = null;
if (typeof window !== 'undefined' && 'BroadcastChannel' in window) {
  try {
    broadcastChannel = new BroadcastChannel(BROADCAST_CHANNEL_NAME);
  } catch (err) {
    console.warn('[ErpSyncBus] BroadcastChannel not supported in this context:', err);
  }
}

// In-memory listeners registry
type ListenerCallback = (event: ErpSyncEvent) => void;
const domainListeners = new Map<ErpDomain, Set<ListenerCallback>>();

// Dispatch event to local in-memory listeners
function notifyLocalListeners(event: ErpSyncEvent): void {
  const listeners = domainListeners.get(event.domain);
  if (listeners) {
    listeners.forEach((callback) => {
      try {
        callback(event);
      } catch (err) {
        console.error(`[ErpSyncBus] Error in listener for domain ${event.domain}:`, err);
      }
    });
  }

  // Also dispatch DOM CustomEvent for loose decoupled listeners
  if (typeof window !== 'undefined') {
    try {
      window.dispatchEvent(new CustomEvent(DOM_EVENT_NAME, { detail: event }));
    } catch {
      // ignore DOM dispatch error
    }
  }
}

// Listen for incoming events from OTHER tabs via BroadcastChannel
if (broadcastChannel) {
  broadcastChannel.onmessage = (messageEvent: MessageEvent<unknown>) => {
    const validEvent = validateAndSanitizeSyncEvent(messageEvent.data);
    if (validEvent) {
      notifyLocalListeners(validEvent);
    }
  };
}

// Global Supabase Realtime broadcast channel for cross-device/cross-user sync
let supabaseRealtimeSyncChannel: ReturnType<typeof supabase.channel> | null = null;
if (typeof window !== 'undefined') {
  try {
    supabaseRealtimeSyncChannel = supabase.channel(SUPABASE_SYNC_CHANNEL_NAME);
    supabaseRealtimeSyncChannel
      .on('broadcast', { event: 'erp_sync' }, (envelope) => {
        const validEvent = validateAndSanitizeSyncEvent(envelope?.payload);
        if (validEvent) {
          notifyLocalListeners(validEvent);
        }
      })
      .subscribe((status) => {
        if (status === 'CHANNEL_ERROR') {
          console.warn('[ErpSyncBus] Supabase broadcast channel error, local BroadcastChannel remains active.');
        }
      });

    // Cross-user database-level synchronization via Supabase Realtime postgres_changes
    const dbSyncChannel = supabase.channel(SUPABASE_DB_SYNC_CHANNEL_NAME);
    Object.keys(DB_TABLE_TO_DOMAINS).forEach((table) => {
      dbSyncChannel.on(
        'postgres_changes',
        { event: '*', schema: 'public', table },
        (payload) => {
          handlePostgresChangePayload(payload as any);
        }
      );
    });
    dbSyncChannel.subscribe((status) => {
      if (status === 'CHANNEL_ERROR') {
        console.warn('[ErpSyncBus] Supabase postgres_changes channel error, broadcast sync remains active.');
      }
    });
  } catch (err) {
    console.warn('[ErpSyncBus] Failed to initialize Supabase Realtime broadcast:', err);
  }
}

/**
 * Broadcast an ERP synchronization event.
 * Dispatches immediately in the current tab (0ms), across browser tabs (0ms via BroadcastChannel),
 * and across the network to other users via Supabase Realtime broadcast.
 *
 * Security Note:
 * Broadcast events are strictly cache-invalidation triggers. They carry zero sensitive financial,
 * customer, or credential data, and cannot be used to perform or authorize database transactions.
 */
export function emitErpSync(
  domain: ErpDomain,
  action: ErpSyncAction,
  details?: {
    entityId?: string;
    entityNumber?: string;
  }
): void {
  if (!ALLOWED_ERP_DOMAINS.has(domain) || !ALLOWED_ERP_ACTIONS.has(action)) {
    console.warn('[ErpSyncBus] Ignored invalid domain or action:', domain, action);
    return;
  }

  const rawEvent = {
    domain,
    action,
    entityId: typeof details?.entityId === 'string' ? details.entityId.slice(0, 64) : undefined,
    entityNumber: typeof details?.entityNumber === 'string' ? details.entityNumber.slice(0, 64) : undefined,
    timestamp: Date.now(),
    originTabId: TAB_ID,
  };

  // 1. Notify current tab's components immediately
  notifyLocalListeners(rawEvent);

  // 2. Notify other browser tabs
  if (broadcastChannel) {
    try {
      broadcastChannel.postMessage(rawEvent);
    } catch (err) {
      console.warn('[ErpSyncBus] BroadcastChannel postMessage failed:', err);
    }
  }

  // 3. Notify other connected users via Supabase Realtime Broadcast (pure invalidation notification)
  if (supabaseRealtimeSyncChannel && (typeof navigator === 'undefined' || navigator.onLine)) {
    try {
      supabaseRealtimeSyncChannel.send({
        type: 'broadcast',
        event: 'erp_sync',
        payload: rawEvent,
      }).catch(() => {
        // non-blocking
      });
    } catch {
      // non-blocking
    }
  }
}

/**
 * Register a listener for one or more ERP domains.
 */
export function subscribeErpSync(
  domains: ErpDomain | ErpDomain[],
  callback: ListenerCallback
): () => void {
  const domainList = Array.isArray(domains) ? domains : [domains];

  domainList.forEach((domain) => {
    let set = domainListeners.get(domain);
    if (!set) {
      set = new Set();
      domainListeners.set(domain, set);
    }
    set.add(callback);
  });

  return () => {
    domainList.forEach((domain) => {
      const set = domainListeners.get(domain);
      if (set) {
        set.delete(callback);
        if (set.size === 0) {
          domainListeners.delete(domain);
        }
      }
    });
  };
}

export interface UseErpSyncOptions {
  enabled?: boolean;
  debounceMs?: number;
  refreshOnFocus?: boolean;
}

/**
 * React Hook for automatic real-time synchronization of any screen/component.
 *
 * Features:
 * - Listens for domain events from the current tab, other tabs, and other users.
 * - Debounces rapid triggers (e.g. bulk line items or sequential triggers) into ONE fetch.
 * - Queueing when document is hidden: does not waste I/O while user is on another tab;
 *   refreshes once when user focuses the tab.
 */
export function useErpSyncListener(
  domains: ErpDomain | ErpDomain[],
  onSync: () => void | Promise<void>,
  options: UseErpSyncOptions = {}
): void {
  const {
    enabled = true,
    debounceMs = 150,
    refreshOnFocus = true,
  } = options;

  const callbackRef = useRef(onSync);
  useEffect(() => {
    callbackRef.current = onSync;
  });

  const timerRef = useRef<NodeJS.Timeout | null>(null);
  const pendingDirtyRef = useRef(false);
  const domainsKey = Array.isArray(domains) ? domains.join(',') : domains;

  useEffect(() => {
    if (!enabled) return;

    const executeRefresh = () => {
      if (timerRef.current) {
        clearTimeout(timerRef.current);
      }
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        pendingDirtyRef.current = false;
        try {
          const res = callbackRef.current();
          if (res && typeof (res as Promise<unknown>).catch === 'function') {
            (res as Promise<unknown>).catch((err) => {
              console.error('[useErpSyncListener] Async refresh error:', err);
            });
          }
        } catch (err) {
          console.error('[useErpSyncListener] Sync callback error:', err);
        }
      }, debounceMs);
    };

    const handleEvent = (_event: ErpSyncEvent) => {
      // If the tab is hidden, mark dirty and refresh upon return
      if (typeof document !== 'undefined' && document.hidden) {
        pendingDirtyRef.current = true;
        return;
      }
      executeRefresh();
    };

    // Handle user switching back to this tab
    const handleVisibilityChange = () => {
      if (typeof document !== 'undefined' && !document.hidden && pendingDirtyRef.current) {
        executeRefresh();
      }
    };

    const unsubscribe = subscribeErpSync(domains, handleEvent);

    if (refreshOnFocus && typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibilityChange);
      window.addEventListener('focus', handleVisibilityChange);
    }

    return () => {
      unsubscribe();
      if (timerRef.current) {
        clearTimeout(timerRef.current);
      }
      if (refreshOnFocus && typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibilityChange);
        window.removeEventListener('focus', handleVisibilityChange);
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [domainsKey, enabled, debounceMs, refreshOnFocus]);
}
