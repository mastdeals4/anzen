import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, ChevronUp, Plus, Search, AlertTriangle, CheckCircle2, Scale, Loader2 } from 'lucide-react';
import { supabase } from '../../lib/supabase';
import {
  allocateExpenseByNormalizedWeight,
  formatDoAllocationSummary,
  normalizeQtyToKg,
  updateLineAllocationValue,
  validateExpenseAllocations,
  type AllocationValidationSummary,
  type DoProductAllocationLine,
} from '../../utils/expenseAllocation';

export interface SelectableDoItem {
  delivery_challan_item_id: string;
  product_id: string;
  product_name: string;
  delivered_qty: number;
  unit: string;
}

export interface SelectableDeliveryOrder {
  id: string;
  challan_number: string;
  challan_date: string;
  customer_name: string;
  sales_order_id: string | null;
  so_number: string | null;
  items: SelectableDoItem[];
}

interface DoProductExpenseAllocatorProps {
  expenseAmount: number;
  currency?: string;
  deliveryChallanId: string;
  allocations: DoProductAllocationLine[];
  allowPartialAllocation?: boolean;
  collapsible?: boolean;
  defaultExpanded?: boolean;
  onChange: (next: {
    deliveryChallanId: string;
    allocations: DoProductAllocationLine[];
    validation: AllocationValidationSummary;
  }) => void;
}

const PAGE_SIZE = 50;

const DC_SELECT = `
  id, challan_number, challan_date, sales_order_id,
  customers(company_name),
  sales_orders(id, so_number),
  delivery_challan_items(
    id, product_id, quantity,
    products(id, product_name, unit)
  )
`;

function mapRawDcRows(rows: any[]): SelectableDeliveryOrder[] {
  return (rows || []).map((dc: any) => {
    const cust = Array.isArray(dc.customers) ? dc.customers[0] : dc.customers;
    const so = Array.isArray(dc.sales_orders) ? dc.sales_orders[0] : dc.sales_orders;
    const rawItems = Array.isArray(dc.delivery_challan_items) ? dc.delivery_challan_items : [];
    return {
      id: dc.id,
      challan_number: dc.challan_number || '—',
      challan_date: dc.challan_date || '',
      customer_name: cust?.company_name || 'Unknown Customer',
      sales_order_id: dc.sales_order_id || so?.id || null,
      so_number: so?.so_number || null,
      items: rawItems.map((it: any) => {
        const prod = Array.isArray(it.products) ? it.products[0] : it.products;
        return {
          delivery_challan_item_id: it.id,
          product_id: it.product_id,
          product_name: prod?.product_name || 'Unknown Product',
          delivered_qty: Number(it.quantity || 0),
          unit: prod?.unit || 'kg',
        };
      }),
    };
  });
}

function mergeUniqueDos(existing: SelectableDeliveryOrder[], incoming: SelectableDeliveryOrder[]): SelectableDeliveryOrder[] {
  const map = new Map<string, SelectableDeliveryOrder>();
  for (const d of existing) map.set(d.id, d);
  for (const d of incoming) map.set(d.id, d);
  return Array.from(map.values());
}

export function DoProductExpenseAllocator({
  expenseAmount,
  currency = 'IDR',
  deliveryChallanId,
  allocations,
  allowPartialAllocation = false,
  collapsible = false,
  defaultExpanded = false,
  onChange,
}: DoProductExpenseAllocatorProps) {
  const [isPanelExpanded, setIsPanelExpanded] = useState(!collapsible || defaultExpanded);
  const [deliveryOrders, setDeliveryOrders] = useState<SelectableDeliveryOrder[]>([]);
  const [pinnedDos, setPinnedDos] = useState<SelectableDeliveryOrder[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const [pageOffset, setPageOffset] = useState(0);
  const [searchTerm, setSearchTerm] = useState('');
  const [expandedDoIds, setExpandedDoIds] = useState<Set<string>>(new Set());
  const searchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Always load currently linked DO(s) so older selected DCs are preserved on edit
  useEffect(() => {
    let active = true;
    const linkedIds = Array.from(
      new Set([
        ...(deliveryChallanId ? [deliveryChallanId] : []),
        ...allocations.map((a) => a.delivery_challan_id).filter(Boolean),
      ])
    );
    if (linkedIds.length === 0) {
      setPinnedDos([]);
      return;
    }

    const loadPinned = async () => {
      try {
        const { data, error } = await supabase
          .from('delivery_challans')
          .select(DC_SELECT)
          .in('id', linkedIds);
        if (!error && active && data) {
          setPinnedDos(mapRawDcRows(data));
          setExpandedDoIds((prev) => {
            const next = new Set(prev);
            linkedIds.forEach((id) => next.add(id));
            return next;
          });
        }
      } catch (err) {
        console.warn('Could not load pinned delivery orders:', err);
      }
    };
    void loadPinned();
    return () => {
      active = false;
    };
  }, [deliveryChallanId, allocations]);

  const fetchDoPage = useCallback(async (offset: number, append: boolean) => {
    if (append) setLoadingMore(true);
    else setLoading(true);
    try {
      const { data, error } = await supabase
        .from('delivery_challans')
        .select(DC_SELECT)
        .order('challan_date', { ascending: false })
        .order('challan_number', { ascending: false })
        .range(offset, offset + PAGE_SIZE - 1);

      if (error) throw error;
      const mapped = mapRawDcRows(data || []);
      setHasMore(mapped.length === PAGE_SIZE);
      setPageOffset(offset + mapped.length);
      setDeliveryOrders((prev) => (append ? mergeUniqueDos(prev, mapped) : mapped));
    } catch (err) {
      console.error('Failed to load delivery orders:', err);
    } finally {
      setLoading(false);
      setLoadingMore(false);
    }
  }, []);

  const searchDosServerSide = useCallback(async (query: string) => {
    const q = query.trim();
    if (!q) {
      void fetchDoPage(0, false);
      return;
    }
    setLoading(true);
    try {
      const pattern = `%${q}%`;
      const [byNumRes, custRes, soRes, prodRes] = await Promise.all([
        supabase.from('delivery_challans').select('id').ilike('challan_number', pattern).limit(100),
        supabase.from('customers').select('id').ilike('company_name', pattern).limit(50),
        supabase.from('sales_orders').select('id').ilike('so_number', pattern).limit(50),
        supabase.from('products').select('id').ilike('product_name', pattern).limit(50),
      ]);

      const custIds = (custRes.data || []).map((c: any) => c.id);
      const soIds = (soRes.data || []).map((s: any) => s.id);
      const prodIds = (prodRes.data || []).map((p: any) => p.id);

      const [byCustRes, bySoRes, byProdRes] = await Promise.all([
        custIds.length > 0
          ? supabase.from('delivery_challans').select('id').in('customer_id', custIds).limit(100)
          : Promise.resolve({ data: [] as any[] }),
        soIds.length > 0
          ? supabase.from('delivery_challans').select('id').in('sales_order_id', soIds).limit(100)
          : Promise.resolve({ data: [] as any[] }),
        prodIds.length > 0
          ? supabase.from('delivery_challan_items').select('challan_id').in('product_id', prodIds).limit(150)
          : Promise.resolve({ data: [] as any[] }),
      ]);

      const matchedIds = Array.from(
        new Set([
          ...(byNumRes.data || []).map((r: any) => r.id),
          ...(byCustRes.data || []).map((r: any) => r.id),
          ...(bySoRes.data || []).map((r: any) => r.id),
          ...(byProdRes.data || []).map((r: any) => r.challan_id),
        ].filter(Boolean))
      );

      if (matchedIds.length === 0) {
        setDeliveryOrders([]);
        setHasMore(false);
        return;
      }

      const { data, error } = await supabase
        .from('delivery_challans')
        .select(DC_SELECT)
        .in('id', matchedIds.slice(0, 200))
        .order('challan_date', { ascending: false })
        .order('challan_number', { ascending: false });

      if (error) throw error;
      setDeliveryOrders(mapRawDcRows(data || []));
      setHasMore(false);
    } catch (err) {
      console.error('Server-side DO search failed:', err);
    } finally {
      setLoading(false);
    }
  }, [fetchDoPage]);

  // Initial load + debounced server-side search (only when expanded)
  useEffect(() => {
    if (collapsible && !isPanelExpanded) return;
    if (searchTimerRef.current) clearTimeout(searchTimerRef.current);
    searchTimerRef.current = setTimeout(() => {
      void searchDosServerSide(searchTerm);
    }, searchTerm.trim() ? 200 : 0);
    return () => {
      if (searchTimerRef.current) clearTimeout(searchTimerRef.current);
    };
  }, [collapsible, isPanelExpanded, searchTerm, searchDosServerSide]);

  // Re-proportion automatically when expenseAmount changes if current lines are not manual
  useEffect(() => {
    if (allocations.length === 0) return;
    const anyManual = allocations.some((a) => a.is_manual);
    if (!anyManual) {
      const { lines } = allocateExpenseByNormalizedWeight(expenseAmount, allocations);
      const changed = lines.some((l, i) => Math.abs(l.allocated_amount - (allocations[i]?.allocated_amount || 0)) > 0.009);
      if (changed) {
        onChange({
          deliveryChallanId: deriveHeaderDcId(lines, deliveryChallanId),
          allocations: lines,
          validation: validateExpenseAllocations(expenseAmount, lines),
        });
      }
    }
  }, [expenseAmount]);

  const selectedItemIds = useMemo(
    () => new Set(allocations.map((a) => a.delivery_challan_item_id)),
    [allocations]
  );

  // Merge pinned current DOs with loaded/searched DOs (when not filtering out via search)
  const displayedDos = useMemo(() => {
    if (searchTerm.trim()) return deliveryOrders;
    return mergeUniqueDos(pinnedDos, deliveryOrders);
  }, [pinnedDos, deliveryOrders, searchTerm]);

  const validation = useMemo(
    () => validateExpenseAllocations(expenseAmount, allocations),
    [expenseAmount, allocations]
  );

  function deriveHeaderDcId(lines: DoProductAllocationLine[], fallback: string): string {
    const uniqueDcIds = Array.from(new Set(lines.map((l) => l.delivery_challan_id)));
    if (fallback && uniqueDcIds.includes(fallback)) return fallback;
    return uniqueDcIds[0] || fallback || '';
  }

  const toggleExpandDo = (doId: string) => {
    setExpandedDoIds((prev) => {
      const next = new Set(prev);
      if (next.has(doId)) next.delete(doId);
      else next.add(doId);
      return next;
    });
  };

  const handleToggleProductLine = (dc: SelectableDeliveryOrder, item: SelectableDoItem) => {
    const exists = selectedItemIds.has(item.delivery_challan_item_id);
    const nextBase = exists
      ? allocations.filter((a) => a.delivery_challan_item_id !== item.delivery_challan_item_id)
      : [
          ...allocations,
          {
            delivery_challan_id: dc.id,
            challan_number: dc.challan_number,
            challan_date: dc.challan_date,
            customer_name: dc.customer_name,
            so_number: dc.so_number,
            sales_order_id: dc.sales_order_id,
            delivery_challan_item_id: item.delivery_challan_item_id,
            product_id: item.product_id,
            product_name: item.product_name,
            delivered_qty: item.delivered_qty,
            unit: item.unit,
          },
        ];

    const { lines } = allocateExpenseByNormalizedWeight(expenseAmount, nextBase);
    onChange({
      deliveryChallanId: lines.length > 0 ? deriveHeaderDcId(lines, deliveryChallanId) : '',
      allocations: lines,
      validation: validateExpenseAllocations(expenseAmount, lines),
    });
  };

  const handleAutoSplitByWeight = () => {
    if (allocations.length === 0) return;
    const { lines } = allocateExpenseByNormalizedWeight(expenseAmount, allocations);
    onChange({
      deliveryChallanId: deriveHeaderDcId(lines, deliveryChallanId),
      allocations: lines,
      validation: validateExpenseAllocations(expenseAmount, lines),
    });
  };

  const handleManualChange = (
    dciId: string,
    field: 'allocation_pct' | 'allocated_amount',
    value: number
  ) => {
    const nextLines = updateLineAllocationValue(allocations, dciId, field, value, expenseAmount);
    onChange({
      deliveryChallanId: deriveHeaderDcId(nextLines, deliveryChallanId),
      allocations: nextLines,
      validation: validateExpenseAllocations(expenseAmount, nextLines),
    });
  };

  const fmtIdr = (n: number) =>
    Number(n || 0).toLocaleString('id-ID', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

  const currentLinkedDo = pinnedDos.find((d) => d.id === deliveryChallanId);
  const summaryText = formatDoAllocationSummary(allocations);

  if (collapsible && !isPanelExpanded) {
    return (
      <div
        onClick={() => setIsPanelExpanded(true)}
        role="button"
        tabIndex={0}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            setIsPanelExpanded(true);
          }
        }}
        className="my-1.5 px-2.5 py-2 bg-blue-50/50 hover:bg-blue-50 border border-blue-200 rounded-lg flex items-center justify-between gap-2 cursor-pointer transition"
      >
        <div className="flex items-center gap-2 flex-wrap min-w-0">
          <Scale className="w-3.5 h-3.5 text-blue-700 shrink-0" />
          <span className="text-[11px] font-bold text-blue-900 uppercase tracking-wide">
            Multi-DO / Multi-Product Allocation
          </span>
          <span className={`text-[11px] font-medium px-1.5 py-0.5 rounded ${
            allocations.length > 0
              ? 'bg-blue-100 text-blue-800'
              : 'bg-white text-slate-600 border border-slate-200'
          }`}>
            {summaryText}
          </span>
          {allocations.length > 0 && (
            <span className="text-[11px] font-mono text-slate-700">
              · Rp {fmtIdr(validation.allocatedTotal)}
            </span>
          )}
        </div>
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            setIsPanelExpanded(true);
          }}
          className="h-7 px-2.5 inline-flex items-center gap-1 text-[11px] font-medium bg-white border border-blue-300 text-blue-700 hover:bg-blue-100 rounded shadow-xs shrink-0 transition"
        >
          {allocations.length === 0 ? (
            <>
              <Plus className="w-3 h-3" />
              Add Allocation
            </>
          ) : (
            <>
              <ChevronDown className="w-3.5 h-3.5" />
              Expand
            </>
          )}
        </button>
      </div>
    );
  }

  return (
    <div className="my-1.5 p-2 bg-blue-50/50 border border-blue-200 rounded-lg space-y-1.5">
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <div className="flex items-center gap-1.5 flex-wrap">
          <Scale className="w-3.5 h-3.5 text-blue-700" />
          <span className="text-[11px] font-bold text-blue-900 uppercase tracking-wide">
            Multi-DO / Multi-Product Allocation
          </span>
          <span className="text-[11px] text-blue-700">
            ({summaryText})
          </span>
          {currentLinkedDo && (
            <span className="text-[10px] font-mono px-1.5 py-0.5 bg-white border border-blue-200 text-blue-800 rounded">
              Primary DO: {currentLinkedDo.challan_number}
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          {allocations.length > 0 && (
            <button
              type="button"
              onClick={handleAutoSplitByWeight}
              className="h-7 px-2 text-[11px] bg-white border border-blue-300 text-blue-700 hover:bg-blue-100 rounded shadow-xs font-medium transition"
            >
              Auto-Split by Weight (kg)
            </button>
          )}
          {collapsible && (
            <button
              type="button"
              onClick={() => setIsPanelExpanded(false)}
              className="h-7 px-2 inline-flex items-center gap-1 text-[11px] bg-white border border-slate-300 text-slate-700 hover:bg-slate-100 rounded shadow-xs font-medium transition"
            >
              <ChevronUp className="w-3.5 h-3.5" />
              Collapse
            </button>
          )}
        </div>
      </div>

      {/* Searchable DO / Product Selector (Server-side across ALL historical DOs) */}
      <div className="relative">
        <Search className="w-3.5 h-3.5 text-gray-400 absolute left-2.5 top-2" />
        <input
          type="text"
          value={searchTerm}
          onChange={(e) => setSearchTerm(e.target.value)}
          placeholder="Search DO number (e.g. DO-26-0019), customer, product, or SO..."
          className="w-full h-8 pl-8 pr-8 py-1 text-xs bg-white border border-blue-200 rounded-md focus:ring-1 focus:ring-blue-500 focus:border-blue-500"
        />
        {loading && <Loader2 className="w-3.5 h-3.5 text-blue-500 animate-spin absolute right-2.5 top-2" />}
      </div>

      {/* Expandable DO List with Product Checkboxes */}
      <div className="max-h-36 overflow-y-auto bg-white border border-blue-100 rounded-md divide-y divide-gray-100">
        {loading && displayedDos.length === 0 ? (
          <div className="p-3 text-xs text-gray-400 text-center">Searching delivery orders...</div>
        ) : displayedDos.length === 0 ? (
          <div className="p-3 text-xs text-gray-400 text-center">No matching delivery orders found.</div>
        ) : (
          <>
            {displayedDos.map((dc) => {
              const isExpanded = expandedDoIds.has(dc.id) || searchTerm.trim().length > 0;
              const selectedCount = dc.items.filter((it) => selectedItemIds.has(it.delivery_challan_item_id)).length;
              return (
                <div key={dc.id} className="text-xs">
                  <button
                    type="button"
                    onClick={() => toggleExpandDo(dc.id)}
                    className="w-full px-2.5 py-1.5 flex items-center justify-between hover:bg-blue-50/40 text-left transition"
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      {isExpanded ? (
                        <ChevronDown className="w-3.5 h-3.5 text-gray-500 shrink-0" />
                      ) : (
                        <ChevronRight className="w-3.5 h-3.5 text-gray-500 shrink-0" />
                      )}
                      <span className="font-mono font-semibold text-blue-800 shrink-0">{dc.challan_number}</span>
                      <span className="text-gray-700 truncate">{dc.customer_name}</span>
                      {dc.so_number && (
                        <span className="text-[10px] font-mono px-1.5 py-0.5 bg-slate-100 text-slate-600 rounded shrink-0">
                          {dc.so_number}
                        </span>
                      )}
                    </div>
                    <div className="flex items-center gap-2 shrink-0 text-[11px] text-gray-500">
                      <span>{dc.challan_date ? dc.challan_date.slice(0, 10) : '—'}</span>
                      <span>&bull; {dc.items.length} item{dc.items.length === 1 ? '' : 's'}</span>
                      {selectedCount > 0 && (
                        <span className="px-1.5 py-0.5 rounded bg-blue-100 text-blue-800 font-semibold text-[10px]">
                          {selectedCount} selected
                        </span>
                      )}
                    </div>
                  </button>

                  {isExpanded && dc.items.length > 0 && (
                    <div className="pl-7 pr-2.5 pb-1.5 space-y-1 bg-slate-50/60">
                      {dc.items.map((it) => {
                        const checked = selectedItemIds.has(it.delivery_challan_item_id);
                        const conv = normalizeQtyToKg(it.delivered_qty, it.unit);
                        return (
                          <label
                            key={it.delivery_challan_item_id}
                            className={`flex items-center justify-between gap-2 px-2 py-1 rounded border cursor-pointer transition ${
                              checked ? 'bg-blue-50 border-blue-300' : 'bg-white border-gray-200 hover:border-blue-200'
                            }`}
                          >
                            <div className="flex items-center gap-2 min-w-0">
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={() => handleToggleProductLine(dc, it)}
                                className="rounded border-gray-300 text-blue-600 focus:ring-blue-500"
                              />
                              <span className="font-medium text-gray-800 truncate">{it.product_name}</span>
                            </div>
                            <span className="font-mono text-[11px] text-gray-600 shrink-0">
                              {it.delivered_qty.toLocaleString('id-ID')} {it.unit}
                              {conv.convertible && conv.kg != null && it.unit.toLowerCase() !== 'kg'
                                ? ` (${conv.kg.toLocaleString('id-ID')} kg)`
                                : !conv.convertible
                                  ? ' (manual)'
                                  : ''}
                            </span>
                          </label>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })}
            {hasMore && !searchTerm.trim() && (
              <div className="p-2 text-center bg-slate-50">
                <button
                  type="button"
                  disabled={loadingMore}
                  onClick={() => void fetchDoPage(pageOffset, true)}
                  className="text-xs font-semibold text-blue-700 hover:underline disabled:opacity-50"
                >
                  {loadingMore ? 'Loading older DOs...' : 'Load older Delivery Orders'}
                </button>
              </div>
            )}
          </>
        )}
      </div>

      {/* Allocation Table */}
      {allocations.length === 0 ? (
        <p className="text-xs text-gray-500 italic">
          Select one or more Delivery Order product lines above to allocate this expense across products. Leave empty for unallocated / company-level sales overhead.
        </p>
      ) : (
        <div className="bg-white border border-blue-200 rounded-md overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="bg-slate-100 text-[10px] uppercase text-slate-600 border-b border-slate-200">
                <tr>
                  <th className="px-2.5 py-1.5 text-left">Product</th>
                  <th className="px-2 py-1.5 text-left">DO</th>
                  <th className="px-2 py-1.5 text-right">Delivered Qty (kg)</th>
                  <th className="px-2 py-1.5 text-right">Allocation %</th>
                  <th className="px-2 py-1.5 text-right">Allocated Expense ({currency})</th>
                  <th className="px-2.5 py-1.5 text-right">Cost per kg</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {allocations.map((line) => (
                  <tr key={line.delivery_challan_item_id} className="hover:bg-slate-50 h-9">
                    <td className="px-2 py-1 font-medium text-slate-900">
                      {line.product_name}
                      {line.customer_name && (
                        <span className="ml-1.5 text-[10px] font-normal text-slate-400">({line.customer_name})</span>
                      )}
                    </td>
                    <td className="px-2 py-1 font-mono text-blue-700 whitespace-nowrap">
                      {line.challan_number}
                    </td>
                    <td className="px-2 py-1 text-right font-mono text-slate-700 whitespace-nowrap">
                      {line.normalized_qty_kg != null
                        ? `${line.normalized_qty_kg.toLocaleString('id-ID')} kg`
                        : <span className="text-amber-700 font-sans">{line.delivered_qty} {line.unit} (Manual)</span>}
                    </td>
                    <td className="px-1.5 py-1 text-right">
                      <input
                        type="number"
                        min="0"
                        max="100"
                        step="any"
                        value={line.allocation_pct === 0 ? '' : line.allocation_pct}
                        onChange={(e) => handleManualChange(line.delivery_challan_item_id, 'allocation_pct', parseFloat(e.target.value) || 0)}
                        className="w-24 h-8 text-right font-mono border border-gray-300 rounded px-1.5 py-0.5 text-xs"
                      />
                    </td>
                    <td className="px-1.5 py-1 text-right">
                      <input
                        type="number"
                        min="0"
                        step="any"
                        value={line.allocated_amount === 0 ? '' : line.allocated_amount}
                        onChange={(e) => handleManualChange(line.delivery_challan_item_id, 'allocated_amount', parseFloat(e.target.value) || 0)}
                        className="w-28 h-8 text-right font-mono font-semibold border border-gray-300 rounded px-1.5 py-0.5 text-xs"
                      />
                    </td>
                    <td className="px-2 py-1 text-right font-mono text-slate-800 whitespace-nowrap">
                      {line.cost_per_kg != null ? `Rp ${fmtIdr(line.cost_per_kg)}/kg` : '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="px-2.5 py-1.5 bg-slate-50 border-t border-slate-200 flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="flex items-center gap-4">
              <span>
                Allocated: <strong className="font-mono">Rp {fmtIdr(validation.allocatedTotal)}</strong>
              </span>
              <span>
                Expense: <strong className="font-mono">Rp {fmtIdr(validation.totalExpense)}</strong>
              </span>
            </div>
            {validation.isBalanced ? (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-emerald-100 text-emerald-800 border border-emerald-300 font-semibold text-[11px]">
                <CheckCircle2 className="w-3.5 h-3.5" />
                100% Balanced
              </span>
            ) : allowPartialAllocation && validation.isIncomplete && !validation.exceedsExpense && !validation.requiresManualConversion ? (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-blue-100 text-blue-800 border border-blue-300 font-semibold text-[11px]">
                Unallocated Remainder: Rp {fmtIdr(validation.remainingAmount)}
              </span>
            ) : (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-amber-100 text-amber-900 border border-amber-300 font-semibold text-[11px]">
                <AlertTriangle className="w-3.5 h-3.5" />
                {validation.warningMessage}
              </span>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
