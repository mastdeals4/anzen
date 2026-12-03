import { useState, useEffect, Fragment } from 'react';
import { supabase } from '../lib/supabase';
import { useAuth } from '../contexts/AuthContext';
import { useLanguage } from '../contexts/LanguageContext';
import { Plus, Trash2, X, FileText, History } from 'lucide-react';
import { SearchableSelect } from './SearchableSelect';
import { MoneyInput } from './MoneyInput';
import { showToast } from './ToastNotification';
import { showConfirm } from './ConfirmDialog';
import { resolveStorageUrlCached } from '../utils/signedUrlCache';
import { parseIndonesianNumber } from '../utils/currency';
import { CustomerPriceHistoryCard } from './pricing/CustomerPriceHistoryCard';
import { FloatingField, FLOAT_INPUT, FLOAT_TEXTAREA } from './finance/FloatingField';
import { SapRow } from './finance/SapLayout';
import { uploadOptimizedFile } from '../services/storage/uploadOptimizationService';
import { useExchangeRatePrompt } from './finance/ExchangeRatePromptModal';

interface Customer {
  id: string;
  company_name: string;
}

interface Product {
  id: string;
  product_name: string;
  product_code: string;
}

interface StockInfo {
  total_stock: number;
  reserved_stock: number;
  free_stock: number;
}

interface OrderItem {
  id?: string;
  product_id: string;
  make_id: string | null;
  quantity: number;
  unit_price: number;
  discount_percent: number;
  discount_amount: number;
  tax_percent: number;
  tax_amount: number;
  line_total: number;
  item_delivery_date?: string;
  notes?: string;
  quoted_usd_unit_price?: number | null;
  crm_inquiry_id?: string | null;
  crm_inquiry_item_id?: string | null;
}

interface SalesOrder {
  id: string;
  so_number: string;
  customer_id: string;
  customer_po_number: string;
  customer_po_date: string;
  customer_po_file_url?: string;
  so_date: string;
  expected_delivery_date?: string;
  notes?: string;
  status: string;
  subtotal_amount: number;
  tax_amount: number;
  total_amount: number;
  commercial_usd_to_idr_rate?: number | null;
  sales_order_items?: Array<{
    id: string;
    product_id: string;
    make_id?: string | null;
    quantity: number;
    unit_price: number;
    discount_percent: number;
    discount_amount: number;
    tax_percent: number;
    tax_amount: number;
    line_total: number;
    item_delivery_date?: string;
    notes?: string;
    quoted_usd_unit_price?: number | null;
  }>;
}

interface SalesOrderFormProps {
  existingOrder?: SalesOrder;
  prefill?: {
    customer_id?: string;
    product_id?: string;
    product_name?: string;
    make_name?: string | null;
    make_id?: string | null;
    quantity?: number;
    unit_price?: number;
    quoted_usd_unit_price?: number | null;
    expected_delivery_date?: string;
    notes?: string;
    currency?: string;
    commercial_usd_to_idr_rate?: number | null;
    customer_po_number?: string;
    inquiry_id?: string;
    inquiry_item_id?: string;
    inquiry_items?: Array<{
      inquiry_id: string;
      inquiry_item_id?: string | null;
      product_id?: string;
      product_name?: string;
      make_name?: string | null;
      make_id?: string | null;
      quantity?: number;
      unit_price?: number;
      quoted_usd_unit_price?: number | null;
      expected_delivery_date?: string;
    }>;
  };
  onSuccess: () => void;
  onCancel: () => void;
}

export default function SalesOrderForm({ existingOrder, prefill, onSuccess, onCancel }: SalesOrderFormProps) {
  const { user } = useAuth();
  const { t } = useLanguage();
  const { askForExchangeRate, exchangeRatePromptElement } = useExchangeRatePrompt();
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  const [stockInfo, setStockInfo] = useState<Record<string, StockInfo>>({});
  const [productMakes, setProductMakes] = useState<Record<string, Array<{ id: string; supplier_name: string | null; grade: string | null }>>>({});
  const [loading, setLoading] = useState(false);

  const [formData, setFormData] = useState({
    customer_id: '',
    customer_po_number: '',
    customer_po_date: new Date().toISOString().split('T')[0],
    so_date: new Date().toISOString().split('T')[0],
    expected_delivery_date: '',
    notes: '',
    currency: 'IDR',
    commercial_usd_to_idr_rate: null as number | null,
  });

  const [poFile, setPoFile] = useState<File | null>(null);
  const [poFileSignedUrl, setPoFileSignedUrl] = useState<string | null>(null);
  const [items, setItems] = useState<OrderItem[]>([
    {
      product_id: '',
      make_id: null,
      quantity: 1,
      unit_price: 0,
      discount_percent: 0,
      discount_amount: 0,
      tax_percent: 0,
      tax_amount: 0,
      line_total: 0,
      item_delivery_date: '',
      notes: '',
    },
  ]);
  const [expandedHistoryIndex, setExpandedHistoryIndex] = useState<number | null>(null);

  useEffect(() => {
    fetchCustomers();
    fetchProducts();
  }, []);

  useEffect(() => {
    if (existingOrder?.customer_po_file_url) {
      resolveStorageUrlCached(existingOrder.customer_po_file_url, 3600).then(setPoFileSignedUrl);
    } else {
      setPoFileSignedUrl(null);
    }
  }, [existingOrder?.customer_po_file_url]);

  useEffect(() => {
    if (existingOrder) {
      setFormData({
        customer_id: existingOrder.customer_id,
        customer_po_number: existingOrder.customer_po_number,
        customer_po_date: existingOrder.customer_po_date,
        so_date: existingOrder.so_date,
        expected_delivery_date: existingOrder.expected_delivery_date || '',
        notes: existingOrder.notes || '',
        currency: (existingOrder as any).currency || 'IDR',
        commercial_usd_to_idr_rate: existingOrder.commercial_usd_to_idr_rate ?? null,
      });

      if (existingOrder.sales_order_items && existingOrder.sales_order_items.length > 0) {
        const mappedItems: OrderItem[] = existingOrder.sales_order_items.map(item => ({
          id: item.id,
          product_id: item.product_id,
          make_id: item.make_id ?? null,
          quantity: item.quantity,
          unit_price: item.unit_price,
          discount_percent: item.discount_percent,
          discount_amount: item.discount_amount,
          tax_percent: item.tax_percent,
          tax_amount: item.tax_amount,
          line_total: item.line_total,
          item_delivery_date: item.item_delivery_date || '',
          notes: item.notes || '',
          quoted_usd_unit_price: item.quoted_usd_unit_price ?? null,
        }));
        setItems(mappedItems);

        mappedItems.forEach(item => {
          if (item.product_id) {
            fetchStockInfo(item.product_id);
            void fetchProductMakes(item.product_id);
          }
        });
      }
    } else if (prefill) {
      setFormData(prev => ({
        ...prev,
        customer_id: prefill.customer_id || '',
        customer_po_number: prefill.customer_po_number || '',
        expected_delivery_date: prefill.expected_delivery_date || '',
        notes: prefill.notes || '',
        currency: prefill.currency || 'IDR',
        commercial_usd_to_idr_rate: prefill.commercial_usd_to_idr_rate ?? null,
      }));
      if (Array.isArray(prefill.inquiry_items) && prefill.inquiry_items.length > 0) {
        const mappedPrefillItems: OrderItem[] = prefill.inquiry_items.map((pi) => {
          const pid =
            pi.product_id ||
            products.find((p) => p.product_name.toLowerCase() === (pi.product_name || '').toLowerCase())?.id ||
            '';
          const qty = Number(pi.quantity) || 1;
          const up = Number(pi.unit_price) || 0;
          return {
            product_id: pid,
            make_id: pi.make_id || null,
            quantity: qty,
            unit_price: up,
            discount_percent: 0,
            discount_amount: 0,
            tax_percent: 0,
            tax_amount: 0,
            line_total: qty * up,
            item_delivery_date: pi.expected_delivery_date || prefill.expected_delivery_date || '',
            notes: '',
            quoted_usd_unit_price: pi.quoted_usd_unit_price ?? null,
            crm_inquiry_id: pi.inquiry_id,
            crm_inquiry_item_id: pi.inquiry_item_id ?? null,
          };
        });
        setItems(mappedPrefillItems);
        mappedPrefillItems.forEach((it) => {
          if (it.product_id) {
            fetchStockInfo(it.product_id);
            void fetchProductMakes(it.product_id);
          }
        });
      } else {
        const resolvedProductId = prefill.product_id || products.find(product => product.product_name.toLowerCase() === (prefill.product_name || '').toLowerCase())?.id;
        if (resolvedProductId) {
          const quantity = Number(prefill.quantity) || 1;
          const unitPrice = Number(prefill.unit_price) || 0;
          fetchProductMakes(resolvedProductId).then(makes => {
            let resolvedMakeId = prefill.make_id || null;
            if (!resolvedMakeId && prefill.make_name) {
              const matched = makes.find(m => (m.supplier_name || '').toLowerCase() === prefill.make_name!.toLowerCase());
              if (matched) resolvedMakeId = matched.id;
            }
            if (!resolvedMakeId && makes.length === 1) {
              resolvedMakeId = makes[0].id;
            }
            setItems([{
              product_id: resolvedProductId,
              make_id: resolvedMakeId,
              quantity,
              unit_price: unitPrice,
              discount_percent: 0,
              discount_amount: 0,
              tax_percent: 0,
              tax_amount: 0,
              line_total: quantity * unitPrice,
              item_delivery_date: prefill.expected_delivery_date || '',
              notes: '',
              quoted_usd_unit_price: prefill.quoted_usd_unit_price ?? null,
              crm_inquiry_id: prefill.inquiry_id ?? null,
              crm_inquiry_item_id: prefill.inquiry_item_id ?? null,
            }]);
          });
          fetchStockInfo(resolvedProductId);
        }
      }
    }
  }, [existingOrder, prefill, products]);

  const fetchCustomers = async () => {
    try {
      const { data, error } = await supabase
        .from('customers')
        .select('id, company_name')
        .eq('is_active', true)
        .order('company_name');

      if (error) throw error;
      setCustomers(data || []);
    } catch (error: any) {
      console.error('Error fetching customers:', error.message);
    }
  };

  const fetchProducts = async () => {
    try {
      const { data, error } = await supabase
        .from('products')
        .select('id, product_name, product_code')
        .eq('is_active', true)
        .order('product_name');

      if (error) throw error;
      setProducts(data || []);
    } catch (error: any) {
      console.error('Error fetching products:', error.message);
    }
  };

  const fetchStockInfo = async (productId: string) => {
    try {
      const { data: batches, error } = await supabase
        .from('batches')
        .select('id, current_stock')
        .eq('product_id', productId);

      if (error) throw error;

      const totalStock = batches?.reduce((sum, b) => sum + Number(b.current_stock), 0) || 0;
      const { data: atp, error: atpError } = await supabase.rpc('product_available_to_promise', {
        p_product_id: productId,
        p_exclude_sales_order_item_id: null,
      });
      if (atpError) throw atpError;

      const freeStock = Number(atp || 0);
      const reservedStock = totalStock - freeStock;

      setStockInfo(prev => ({
        ...prev,
        [productId]: { total_stock: totalStock, reserved_stock: reservedStock, free_stock: freeStock }
      }));
    } catch (error: any) {
      console.error('Error fetching stock info:', error.message);
    }
  };

  const fetchProductMakes = async (productId: string) => {
    if (productMakes[productId]) return productMakes[productId];
    const { data } = await supabase.from('product_sources').select('id,supplier_name,grade').eq('product_id', productId).order('supplier_name');
    const makes = (data || []) as Array<{ id: string; supplier_name: string | null; grade: string | null }>;
    setProductMakes(prev => ({ ...prev, [productId]: makes }));
    return makes;
  };

  const handleProductChange = async (index: number, productId: string) => {
    const product = products.find(p => p.id === productId);
    if (!product) return;

    const newItems = [...items];
    newItems[index].product_id = productId;
    const makes = await fetchProductMakes(productId);
    newItems[index].make_id = makes.length === 1 ? makes[0].id : null;
    newItems[index].unit_price = 0;
    setItems(newItems);
    calculateLineTotal(index);
    fetchStockInfo(productId);
  };

  const calculateLineTotal = (index: number) => {
    const item = items[index];
    const subtotal = item.quantity * item.unit_price;
    const discountAmount = item.discount_percent > 0
      ? (subtotal * item.discount_percent) / 100
      : item.discount_amount;
    const afterDiscount = subtotal - discountAmount;
    const taxAmount = (afterDiscount * item.tax_percent) / 100;
    const lineTotal = afterDiscount + taxAmount;

    const newItems = [...items];
    newItems[index] = {
      ...item,
      discount_amount: discountAmount,
      tax_amount: taxAmount,
      line_total: lineTotal,
    };
    setItems(newItems);
  };

  const handleItemChange = (index: number, field: keyof OrderItem, value: any) => {
    const newItems = [...items];
    newItems[index] = { ...newItems[index], [field]: value };

    // Smart exchange rate handling:
    if (formData.currency === 'IDR') {
      if (field === 'unit_price') {
        const unitPrice = Number(value) || 0;
        const quotedUsd = Number(newItems[index].quoted_usd_unit_price) || 0;
        if (unitPrice > 0 && quotedUsd > 0) {
          const calculatedRate = Math.round((unitPrice / quotedUsd) * 10000) / 10000;
          setFormData(prev => ({ ...prev, commercial_usd_to_idr_rate: calculatedRate }));
        }
      } else if (field === 'quoted_usd_unit_price') {
        const quotedUsd = Number(value) || 0;
        const currentUnitPrice = Number(newItems[index].unit_price) || 0;
        if (quotedUsd > 0 && currentUnitPrice > 0) {
          const calculatedRate = Math.round((currentUnitPrice / quotedUsd) * 10000) / 10000;
          setFormData(prev => ({ ...prev, commercial_usd_to_idr_rate: calculatedRate }));
        } else if (quotedUsd > 0 && currentUnitPrice === 0 && formData.commercial_usd_to_idr_rate && formData.commercial_usd_to_idr_rate > 0) {
          const calculatedPrice = Math.round(quotedUsd * formData.commercial_usd_to_idr_rate * 100) / 100;
          newItems[index].unit_price = calculatedPrice;
        }
      }
    }

    const item = newItems[index];
    const subtotal = item.quantity * item.unit_price;
    const discountAmount = item.discount_percent > 0
      ? (subtotal * item.discount_percent) / 100
      : item.discount_amount;
    const afterDiscount = subtotal - discountAmount;
    const taxAmount = (afterDiscount * item.tax_percent) / 100;
    const lineTotal = afterDiscount + taxAmount;

    newItems[index] = {
      ...item,
      discount_amount: discountAmount,
      tax_amount: taxAmount,
      line_total: lineTotal,
    };

    setItems(newItems);
  };

  const handleRateChange = (rate: number | null) => {
    const rateVal = rate && rate > 0 ? rate : null;
    setFormData(prev => ({ ...prev, commercial_usd_to_idr_rate: rateVal }));

    if (formData.currency === 'IDR' && rateVal && rateVal > 0) {
      setItems(prevItems =>
        prevItems.map(item => {
          if (item.quoted_usd_unit_price && item.quoted_usd_unit_price > 0) {
            const unit_price = Math.round(item.quoted_usd_unit_price * rateVal * 100) / 100;
            const subtotal = item.quantity * unit_price;
            const discountAmount = item.discount_percent > 0
              ? (subtotal * item.discount_percent) / 100
              : item.discount_amount;
            const afterDiscount = subtotal - discountAmount;
            const taxAmount = (afterDiscount * item.tax_percent) / 100;
            const lineTotal = afterDiscount + taxAmount;
            return {
              ...item,
              unit_price,
              discount_amount: discountAmount,
              tax_amount: taxAmount,
              line_total: lineTotal,
            };
          }
          return item;
        })
      );
    }
  };

  const addItem = () => {
    setItems([
      ...items,
      {
        product_id: '',
        make_id: null,
        quantity: 1,
        unit_price: 0,
        discount_percent: 0,
        discount_amount: 0,
        tax_percent: 0,
        tax_amount: 0,
        line_total: 0,
        item_delivery_date: '',
        notes: '',
      },
    ]);
  };

  const removeItem = (index: number) => {
    if (items.length === 1) {
      showToast({ type: 'warning', title: 'Warning', message: 'At least one item is required' });
      return;
    }
    const newItems = items.filter((_, i) => i !== index);
    setItems(newItems);
  };

  const uploadPoFile = async () => {
    if (!poFile) return null;

    try {
      const fileExt = poFile.name.split('.').pop();
      const fileName = `${Date.now()}_${Math.random().toString(36).substring(7)}.${fileExt}`;
      const filePath = `customer-po/${fileName}`;

      const { data: uploadData, error: uploadError } = await uploadOptimizedFile(
        supabase,
        'sales-order-documents',
        filePath,
        poFile,
        { upsert: false }
      );

      if (uploadError) {
        console.error('Upload error:', uploadError);
        throw uploadError;
      }

      void uploadData;

      const { data: { publicUrl } } = supabase.storage
        .from('sales-order-documents')
        .getPublicUrl(filePath);

      return publicUrl;
    } catch (error: any) {
      console.error('Error uploading file:', error);
      showToast({ type: 'error', title: 'Error', message: `Failed to upload PO file: ${error.message || 'Unknown error'}` });
      throw error;
    }
  };

  const handleSubmit = async (e: React.FormEvent, submitForApproval: boolean = false) => {
    e.preventDefault();

    if (!formData.customer_id) {
      showToast({ type: 'error', title: 'Error', message: 'Please select a customer' });
      return;
    }

    if (!formData.customer_po_number.trim()) {
      showToast({ type: 'error', title: 'Error', message: 'Please enter customer PO number' });
      return;
    }

    if (items.length === 0 || items.some(item => !item.product_id || item.quantity <= 0)) {
      showToast({ type: 'error', title: 'Error', message: 'Please add valid items to the order' });
      return;
    }
    for (const item of items) {
      const makes = await fetchProductMakes(item.product_id);
      if (makes.length > 0 && !item.make_id) {
        showToast({ type: 'error', title: 'Make required', message: 'Select a Make / Manufacturer for each product line.' });
        return;
      }
    }

    // Check if editing an approved/reserved order
    const wasApproved = existingOrder && [
      'approved',
      'stock_reserved',
      'shortage',
      'pending_delivery',
      'partially_delivered',
      'delivered',
      'closed',
      'rejected',
      'cancelled',
    ].includes(existingOrder.status);

    // Prompt for actual exchange rate whenever foreign currency or USD quote lacks a captured rate
    let resolvedCommercialRate = formData.commercial_usd_to_idr_rate;
    const hasQuotedUsd = items.some(item => item.quoted_usd_unit_price != null && Number(item.quoted_usd_unit_price) > 0);
    const needsRatePrompt =
      (formData.currency !== 'IDR' || (formData.currency === 'IDR' && hasQuotedUsd && (wasApproved || submitForApproval))) &&
      (!resolvedCommercialRate || Number(resolvedCommercialRate) <= 1);
    if (needsRatePrompt) {
      const prompted = await askForExchangeRate({
        fromCurrency: formData.currency === 'IDR' ? 'USD' : formData.currency,
        toCurrency: 'IDR',
        transactionDate: formData.so_date,
        defaultRateType: null,
        contextLabel: 'Sales Order (Negotiated Rate)',
        initialRate: null,
      });
      if (!prompted) return;
      resolvedCommercialRate = prompted.rate;
      setFormData(prev => ({ ...prev, commercial_usd_to_idr_rate: prompted.rate }));
    }

    if (wasApproved && existingOrder) {
      // SO item IDs are the durable identity of reservation history. Keep an
      // already prepared DC and its source item together until it is reversed.
      const { data: activeChallan, error: challanError } = await supabase
        .from('delivery_challans')
        .select('challan_number, approval_status')
        .eq('sales_order_id', existingOrder.id)
        .in('approval_status', ['pending_approval', 'approved'])
        .limit(1)
        .maybeSingle();

      if (challanError) {
        showToast({ type: 'error', title: 'Error', message: `Unable to verify linked Delivery Challans: ${challanError.message}` });
        return;
      }

      if (activeChallan) {
        const isApproved = activeChallan.approval_status === 'approved';
        showToast({
          type: 'error',
          title: 'Sales order cannot be edited',
          message: `Delivery Challan ${activeChallan.challan_number} is ${isApproved ? 'already approved' : 'pending approval'}. ${isApproved ? 'Reverse' : 'Reject or cancel'} it before editing this order so its reservation history remains intact.`,
        });
        return;
      }

      const confirmed = await showConfirm({
        title: 'Confirm',
        message: 'Warning: This order has been approved or is awaiting approval.\n\nEditing will:\n- Release existing stock reservations\n- Require re-approval from admin\n- Reset status to "Pending Approval"\n\nDo you want to continue?',
        variant: 'warning',
      });

      if (!confirmed) return;

      const removedHistoricalItem = existingOrder.sales_order_items?.some(
        persisted => !items.some(item => item.id === persisted.id),
      );
      if (removedHistoricalItem) {
        showToast({
          type: 'error',
          title: 'Sales order item cannot be removed',
          message: 'An item with reservation history cannot be deleted. Adjust its quantity, or cancel/void the Sales Order to preserve the audit trail.',
        });
        return;
      }
    }

    try {
      setLoading(true);

      let poFileUrl = existingOrder?.customer_po_file_url || null;
      if (poFile) {
        poFileUrl = await uploadPoFile();
        if (!poFileUrl) {
          throw new Error('File upload returned no URL');
        }
      }

      const subtotal = items.reduce((sum, item) => sum + (item.quantity * item.unit_price - item.discount_amount), 0);
      const tax = items.reduce((sum, item) => sum + item.tax_amount, 0);
      const total = items.reduce((sum, item) => sum + item.line_total, 0);

      if (existingOrder) {
        // Release stock reservations if order was approved
        if (wasApproved) {
          const { error: releaseError } = await supabase.rpc('release_so_product_reservations_v2', {
            p_so_id: existingOrder.id,
            p_reason: 'Approved Sales Order edited and submitted for re-approval'
          });

          if (releaseError) {
            console.error('Error releasing reservations:', releaseError);
            throw new Error(`Unable to release the existing product reservation: ${releaseError.message}`);
          }
        }

        // Determine new status
        let newStatus: string;
        if (wasApproved || submitForApproval) {
          newStatus = 'pending_approval'; // Always require re-approval if it was approved before
        } else {
          newStatus = 'draft';
        }

        // Update existing order
        const { error: soError } = await supabase
          .from('sales_orders')
          .update({
            customer_id: formData.customer_id,
            customer_po_number: formData.customer_po_number,
            customer_po_date: formData.customer_po_date,
            customer_po_file_url: poFileUrl,
            so_date: formData.so_date,
            currency: formData.currency,
            commercial_usd_to_idr_rate: resolvedCommercialRate || null,
            expected_delivery_date: formData.expected_delivery_date || null,
            notes: formData.notes || null,
            status: newStatus,
            subtotal_amount: subtotal,
            tax_amount: tax,
            total_amount: total,
            updated_at: new Date().toISOString(),
          })
          .eq('id', existingOrder.id);

        if (soError) throw soError;

        const itemValues = (item: OrderItem) => ({
          sales_order_id: existingOrder.id,
          product_id: item.product_id,
          make_id: item.make_id,
          quantity: item.quantity,
          unit_price: item.unit_price,
          discount_percent: item.discount_percent,
          discount_amount: item.discount_amount,
          tax_percent: item.tax_percent,
          tax_amount: item.tax_amount,
          line_total: item.line_total,
          item_delivery_date: item.item_delivery_date || null,
          notes: item.notes || null,
          quoted_usd_unit_price: item.quoted_usd_unit_price || null,
        });

        if (wasApproved) {
          for (const item of items.filter(item => item.id)) {
            const { error: itemError } = await supabase
              .from('sales_order_items')
              .update(itemValues(item))
              .eq('id', item.id!);
            if (itemError) throw itemError;
          }
          const newItems = items.filter(item => !item.id).map(itemValues);
          if (newItems.length > 0) {
            const { error: itemError } = await supabase.from('sales_order_items').insert(newItems);
            if (itemError) throw itemError;
          }
        } else {
          const { error: deleteError } = await supabase
            .from('sales_order_items')
            .delete()
            .eq('sales_order_id', existingOrder.id);
          if (deleteError) throw deleteError;

          const { data: insertedItems, error: itemsError } = await supabase
            .from('sales_order_items')
            .insert(items.map(itemValues))
            .select();
          if (itemsError) throw itemsError;
          if (insertedItems && insertedItems.length !== items.length) {
            throw new Error(`Expected ${items.length} items but only ${insertedItems.length} were saved.`);
          }
        }

        const statusMessage = wasApproved
          ? ' and submitted for re-approval. Stock reservations have been released.'
          : submitForApproval
            ? ' and submitted for approval'
            : '';

        showToast({ type: 'success', title: 'Success', message: `Sales order updated successfully${statusMessage}!` });
      } else {
        // Create new order
        const { data: soData, error: soError } = await supabase
          .from('sales_orders')
          .insert({
            so_number: '',
            customer_id: formData.customer_id,
            customer_po_number: formData.customer_po_number,
            customer_po_date: formData.customer_po_date,
            customer_po_file_url: poFileUrl,
            so_date: formData.so_date,
            currency: formData.currency,
            commercial_usd_to_idr_rate: resolvedCommercialRate || null,
            expected_delivery_date: formData.expected_delivery_date || null,
            notes: formData.notes || null,
            status: submitForApproval ? 'pending_approval' : 'draft',
            subtotal_amount: subtotal,
            tax_amount: tax,
            total_amount: total,
            created_by: user?.id,
          })
          .select()
          .single();

        if (soError) throw soError;

        const baseItemsToInsert = items.map(item => ({
          sales_order_id: soData.id,
          product_id: item.product_id,
          make_id: item.make_id,
          quantity: item.quantity,
          unit_price: item.unit_price,
          discount_percent: item.discount_percent,
          discount_amount: item.discount_amount,
          tax_percent: item.tax_percent,
          tax_amount: item.tax_amount,
          line_total: item.line_total,
          item_delivery_date: item.item_delivery_date || null,
          notes: item.notes || null,
          quoted_usd_unit_price: item.quoted_usd_unit_price || null,
        }));

        const itemsWithCrmLinks = items.map((item, idx) => ({
          ...baseItemsToInsert[idx],
          crm_inquiry_id: item.crm_inquiry_id || prefill?.inquiry_id || null,
          crm_inquiry_item_id: item.crm_inquiry_item_id || prefill?.inquiry_item_id || null,
        }));

        const { error: itemsError } = await supabase
          .from('sales_order_items')
          .insert(itemsWithCrmLinks);

        if (itemsError) {
          if (String(itemsError.message || '').includes('crm_inquiry')) {
            const { error: fallbackItemsError } = await supabase
              .from('sales_order_items')
              .insert(baseItemsToInsert);
            if (fallbackItemsError) throw fallbackItemsError;
          } else {
            throw itemsError;
          }
        }

        // Product-level CRM Won tracking (supports partial & multiple orders per inquiry)
        const nowIso = new Date().toISOString();
        const linkedItemIds = Array.from(
          new Set(
            items
              .map(i => i.crm_inquiry_item_id || prefill?.inquiry_item_id)
              .filter((v): v is string => Boolean(v))
          )
        );
        const linkedInquiryIds = Array.from(
          new Set(
            items
              .map(i => i.crm_inquiry_id || prefill?.inquiry_id)
              .filter((v): v is string => Boolean(v))
          )
        );

        if (linkedItemIds.length > 0) {
          const { error: itemWonErr } = await supabase
            .from('crm_inquiry_items')
            .update({
              quote_status: 'won',
              status: 'won',
              won_at: nowIso,
              converted_to_order_id: soData.id,
            })
            .in('id', linkedItemIds);
          if (itemWonErr) {
            console.warn('Sales order saved but CRM inquiry item link could not be updated:', itemWonErr.message);
          }

          // Keep parent inquiry open if any sibling child items are still pending
          for (const parentInqId of linkedInquiryIds) {
            const { data: siblingItems } = await supabase
              .from('crm_inquiry_items')
              .select('id, quote_status, status')
              .eq('parent_inquiry_id', parentInqId);

            const hasOpenSiblings = (siblingItems || []).some(
              (s: any) => !['won', 'lost'].includes(String(s.quote_status || s.status || '').toLowerCase())
            );
            const { error: parentErr } = await supabase
              .from('crm_inquiries')
              .update(
                hasOpenSiblings
                  ? { pipeline_status: 'follow_up' }
                  : { converted_to_order: soData.id, pipeline_status: 'won', quote_status: 'won', status: 'won' }
              )
              .eq('id', parentInqId);
            if (parentErr) console.warn('Parent inquiry status sync warning:', parentErr.message);
          }
        } else if (linkedInquiryIds.length > 0) {
          const { error: inquiryLinkError } = await supabase
            .from('crm_inquiries')
            .update({ converted_to_order: soData.id, pipeline_status: 'won', quote_status: 'won', status: 'won' })
            .in('id', linkedInquiryIds);
          if (inquiryLinkError) console.warn('Sales order saved but CRM inquiry link could not be updated:', inquiryLinkError.message);
        }

        showToast({ type: 'success', title: 'Success', message: `Sales order created successfully${submitForApproval ? ' and submitted for approval' : ''}!` });
      }

      onSuccess();
    } catch (error: any) {
      console.error(existingOrder ? 'Error updating sales order:' : 'Error creating sales order:', error.message);
      showToast({ type: 'error', title: 'Error', message: (existingOrder ? 'Failed to update sales order: ' : 'Failed to create sales order: ') + error.message });
    } finally {
      setLoading(false);
    }
  };

  const getStockBadge = (productId: string, quantity: number) => {
    const stock = stockInfo[productId];
    if (!stock) return null;

    const hasEnough = stock.free_stock >= quantity;
    return (
      <div className={`text-xs ${hasEnough ? 'text-green-600' : 'text-red-600'}`}>
        {t('salesOrders.freeStock')}: {stock.free_stock} {!hasEnough && '(Insufficient!)'}
      </div>
    );
  };

  const subtotal = items.reduce((sum, item) => sum + (item.quantity * item.unit_price - item.discount_amount), 0);
  const totalTax = items.reduce((sum, item) => sum + item.tax_amount, 0);
  const grandTotal = items.reduce((sum, item) => sum + item.line_total, 0);

  const formatCurrency = (amount: number) => {
    if (formData.currency === 'USD') {
      return `$ ${amount.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    }
    return `Rp ${amount.toLocaleString('id-ID', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  };

  return (
    <form className="space-y-3">
      <SapRow>
        <FloatingField label={t('sales.customer')} required span={5} filled={!!formData.customer_id}>
          <SearchableSelect
            value={formData.customer_id}
            onChange={(val) => setFormData({ ...formData, customer_id: val })}
            options={customers.map(c => ({ value: c.id, label: c.company_name }))}
            placeholder={`${t('common.filter')} ${t('sales.customer')}`}
          />
        </FloatingField>

        <FloatingField label={t('salesOrders.customerPoNumber')} required span={3} filled={!!formData.customer_po_number}>
          <input name="t_salesorders_customerponumber" aria-label={t('salesOrders.customerPoNumber')}
            type="text"
            value={formData.customer_po_number}
            onChange={(e) => setFormData({ ...formData, customer_po_number: e.target.value })}
            className={FLOAT_INPUT}
            required
          />
        </FloatingField>

        <FloatingField label={t('salesOrders.customerPoDate')} required span={2} filled={!!formData.customer_po_date}>
          <input name="t_salesorders_customerpodate" aria-label={t('salesOrders.customerPoDate')}
            type="date"
            value={formData.customer_po_date}
            onChange={(e) => setFormData({ ...formData, customer_po_date: e.target.value })}
            className={FLOAT_INPUT}
            required
          />
        </FloatingField>

        <FloatingField label={t('salesOrders.soDate')} span={2} filled={!!formData.so_date}>
          <input name="t_salesorders_sodate" aria-label={t('salesOrders.soDate')}
            type="date"
            value={formData.so_date}
            onChange={(e) => setFormData({ ...formData, so_date: e.target.value })}
            className={FLOAT_INPUT}
          />
        </FloatingField>
      </SapRow>

      <SapRow>
        <FloatingField label="Currency" required span={2} filled={!!formData.currency}>
          <select name="currency" aria-label="Currency"
            value={formData.currency}
            onChange={(e) => setFormData({ ...formData, currency: e.target.value })}
            className={FLOAT_INPUT}
            required
          >
            <option value="IDR">IDR (Rp)</option>
            <option value="USD">USD ($)</option>
          </select>
        </FloatingField>

        <FloatingField
          label="Exchange Rate (USD → IDR)"
          span={3}
          filled={!!formData.commercial_usd_to_idr_rate}
          right={formData.commercial_usd_to_idr_rate ? (
            <span className="text-[10px] font-normal text-blue-600 whitespace-nowrap pr-1">
              1 USD = Rp {formData.commercial_usd_to_idr_rate.toLocaleString('id-ID', { maximumFractionDigits: 2 })}
            </span>
          ) : undefined}
        >
          <MoneyInput
            value={formData.commercial_usd_to_idr_rate}
            onChange={(val) => handleRateChange(val > 0 ? val : null)}
            currency="IDR"
            decimal={true}
            minimumFractionDigits={0}
            maximumFractionDigits={4}
            placeholder={formData.currency === 'IDR' ? 'e.g. 17.670 (auto-calculated from USD & IDR)' : 'Not required for USD'}
            className={FLOAT_INPUT}
          />
        </FloatingField>

        <FloatingField label={t('salesOrders.expectedDeliveryDate')} span={2} filled={!!formData.expected_delivery_date}>
          <input name="t_salesorders_expecteddelivery" aria-label={t('salesOrders.expectedDeliveryDate')}
            type="date"
            value={formData.expected_delivery_date}
            onChange={(e) => setFormData({ ...formData, expected_delivery_date: e.target.value })}
            className={FLOAT_INPUT}
          />
        </FloatingField>

        <FloatingField
          label={t('salesOrders.uploadPo')}
          span={5}
          filled={!!poFile || !!existingOrder?.customer_po_file_url}
          right={
            existingOrder?.customer_po_file_url && !poFile ? (
              <a
                href={poFileSignedUrl || existingOrder.customer_po_file_url}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 px-1.5 py-0.5 bg-blue-50 border border-blue-200 rounded text-[11px] text-blue-700 hover:underline shrink-0"
              >
                <FileText className="w-3 h-3 text-blue-600" />
                <span>View PO</span>
              </a>
            ) : poFile ? (
              <div className="inline-flex items-center gap-1 text-[11px] text-green-700 px-1 shrink-0">
                <span className="truncate max-w-[140px]">{poFile.name}</span>
                <button
                  type="button"
                  onClick={() => setPoFile(null)}
                  className="text-red-600 hover:text-red-800 p-0.5"
                  title="Remove selected file"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            ) : undefined
          }
        >
          <input
            name="file_upload"
            aria-label="Upload file"
            type="file"
            accept=".pdf,.jpg,.jpeg,.png"
            onChange={(e) => setPoFile(e.target.files?.[0] || null)}
            className="w-full text-xs text-gray-500 file:mr-2 file:py-1 file:px-2 file:rounded file:border-0 file:text-[11px] file:font-medium file:bg-blue-50 file:text-blue-700 hover:file:bg-blue-100 cursor-pointer"
          />
        </FloatingField>
      </SapRow>

      <SapRow>
        <FloatingField label={t('salesOrders.notes')} span={12} textarea filled={!!formData.notes}>
          <textarea name="t_salesorders_notes" aria-label={t('salesOrders.notes')}
            value={formData.notes}
            onChange={(e) => setFormData({ ...formData, notes: e.target.value })}
            className={FLOAT_TEXTAREA}
            rows={1}
          />
        </FloatingField>
      </SapRow>

      <div>
        <div className="flex justify-between items-center mb-1.5">
          <label className="block text-sm font-medium text-gray-700">Order Items</label>
          <button
            type="button"
            onClick={addItem}
            className="flex items-center gap-1 text-blue-600 hover:text-blue-800 text-sm"
          >
            <Plus className="w-4 h-4" /> {t('sales.addItem')}
          </button>
        </div>

        <div className="max-h-96 overflow-y-auto overflow-x-auto rounded border border-gray-200">
          <table className="min-w-[1320px] w-full text-xs">
            <thead className="bg-gray-50 text-[10px] uppercase tracking-wide text-gray-500">
              <tr>
                <th className="px-2 py-1.5 text-left w-56">Product</th>
                <th className="px-2 py-1.5 text-left w-40">Make / Manufacturer</th>
                <th className="px-2 py-1.5 text-right w-24">Qty</th>
                <th className="px-2 py-1.5 text-right w-28">Unit Price</th>
                <th className="px-2 py-1.5 text-right w-28">Quoted USD / unit</th>
                <th className="px-2 py-1.5 text-right w-20">Discount %</th>
                <th className="px-2 py-1.5 text-right w-20">Tax %</th>
                <th className="px-2 py-1.5 text-left w-32">Delivery Date</th>
                <th className="px-2 py-1.5 text-left w-48">Notes</th>
                <th className="px-2 py-1.5 text-right w-32">Line Total</th>
                <th className="px-2 py-1.5 w-10" />
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {items.map((item, index) => (
                <Fragment key={index}>
                  <tr className="bg-white hover:bg-blue-50/40">
                  <td className="px-2 py-1 align-top">
                    <SearchableSelect
                      value={item.product_id}
                      onChange={(value) => { void handleProductChange(index, value); }}
                      options={products.map(product => ({
                        value: product.id,
                        label: `${product.product_name}${product.product_code ? ` (${product.product_code})` : ''}`,
                      }))}
                      placeholder="Search product..."
                      className="py-1 text-xs rounded"
                      required
                    />
                    {item.product_id && getStockBadge(item.product_id, item.quantity)}
                    {item.product_id && (
                      <button
                        type="button"
                        onClick={() => setExpandedHistoryIndex(expandedHistoryIndex === index ? null : index)}
                        className="mt-1 flex items-center gap-1 text-[11px] text-blue-700 hover:text-blue-900 font-medium transition"
                      >
                        <History className="w-3 h-3" />
                        <span>{expandedHistoryIndex === index ? 'Hide History' : 'Price History & Rate Card'}</span>
                      </button>
                    )}
                  </td>
                  <td className="px-2 py-1 align-top">
                    <SearchableSelect
                      value={item.make_id || ''}
                      onChange={(value) => handleItemChange(index, 'make_id', value || null)}
                      options={(productMakes[item.product_id] || []).map(make => ({ value: make.id, label: `${make.supplier_name || 'Unnamed make'}${make.grade ? ` (${make.grade})` : ''}` }))}
                      placeholder={item.product_id ? 'Select Make' : 'Select product first'}
                      className="py-1 text-xs rounded"
                      disabled={!item.product_id}
                    />
                  </td>
                  <td className="px-2 py-1 align-top"><input name="quantity" aria-label="0" type="text" value={item.quantity === 0 ? '' : item.quantity} onChange={(e) => { const val = e.target.value; handleItemChange(index, 'quantity', val === '' ? 0 : (parseFloat(val) || 0)); }} className="w-full border rounded px-2 py-1 text-xs text-right" placeholder="0" required /></td>
                  <td className="px-2 py-1 align-top">
                    <MoneyInput
                      value={item.unit_price}
                      onChange={(val) => handleItemChange(index, 'unit_price', val)}
                      currency={formData.currency}
                      decimal={true}
                      minimumFractionDigits={2}
                      maximumFractionDigits={2}
                      placeholder="0,00"
                      className="w-full border rounded px-2 py-1 text-xs text-right"
                    />
                  </td>
                  <td className="px-2 py-1 align-top">
                    <MoneyInput
                      value={item.quoted_usd_unit_price}
                      onChange={(val) => handleItemChange(index, 'quoted_usd_unit_price', val > 0 ? val : null)}
                      currency="USD"
                      decimal={true}
                      minimumFractionDigits={2}
                      maximumFractionDigits={6}
                      placeholder="—"
                      className="w-full border rounded px-2 py-1 text-xs text-right"
                    />
                  </td>
                  <td className="px-2 py-1 align-top"><input name="discount_percent" aria-label="0" type="text" value={item.discount_percent === 0 ? '' : item.discount_percent} onChange={(e) => { const val = e.target.value; const num = val === '' ? 0 : parseFloat(val); if (val === '' || (!isNaN(num) && num >= 0 && num <= 100)) handleItemChange(index, 'discount_percent', val === '' ? 0 : num); }} className="w-full border rounded px-2 py-1 text-xs text-right" placeholder="0" /></td>
                  <td className="px-2 py-1 align-top"><input name="tax_percent" aria-label="0" type="text" value={item.tax_percent === 0 ? '' : item.tax_percent} onChange={(e) => { const val = e.target.value; const num = val === '' ? 0 : parseFloat(val); if (val === '' || (!isNaN(num) && num >= 0 && num <= 100)) handleItemChange(index, 'tax_percent', val === '' ? 0 : num); }} className="w-full border rounded px-2 py-1 text-xs text-right" placeholder="0" /></td>
                  <td className="px-2 py-1 align-top"><input name="item_delivery_date" aria-label="Item Delivery Date" type="date" value={item.item_delivery_date} onChange={(e) => handleItemChange(index, 'item_delivery_date', e.target.value)} className="w-full border rounded px-2 py-1 text-xs" /></td>
                  <td className="px-2 py-1 align-top"><input name="notes" aria-label="Notes" type="text" value={item.notes} onChange={(e) => handleItemChange(index, 'notes', e.target.value)} className="w-full border rounded px-2 py-1 text-xs" /></td>
                  <td className="px-2 py-1 text-right align-top font-medium whitespace-nowrap">{formatCurrency(item.line_total)}</td>
                  <td className="px-2 py-1 text-center align-top">{items.length > 1 && <button type="button" onClick={() => removeItem(index)} className="p-1 text-red-600 hover:bg-red-50 rounded" title="Remove item"><Trash2 className="w-3.5 h-3.5" /></button>}</td>
                </tr>
                {expandedHistoryIndex === index && item.product_id && (
                  <tr key={`${index}-history`} className="bg-blue-50/20">
                    <td colSpan={11} className="px-4 py-2 border-b border-blue-100">
                      <CustomerPriceHistoryCard
                        customerId={formData.customer_id || null}
                        productId={item.product_id}
                        currentCurrency={formData.currency}
                        onApplyPrice={(price) => {
                          handleItemChange(index, 'unit_price', price);
                        }}
                      />
                    </td>
                  </tr>
                )}
              </Fragment>
            ))}
            </tbody>
          </table>
        </div>
      </div>

      <div className="bg-gray-50 p-4 rounded-lg">
        <div className="space-y-2">
          <div className="flex justify-between text-sm">
            <span>{t('sales.subtotal')}:</span>
            <span className="font-medium">{formatCurrency(subtotal)}</span>
          </div>
          <div className="flex justify-between text-sm">
            <span>{t('sales.tax')}:</span>
            <span className="font-medium">{formatCurrency(totalTax)}</span>
          </div>
          <div className="flex justify-between text-lg font-bold border-t pt-2">
            <span>{t('salesOrders.grandTotal')}:</span>
            <span>{formatCurrency(grandTotal)}</span>
          </div>
        </div>
      </div>

      <div className="flex justify-end gap-3">
        <button
          type="button"
          onClick={onCancel}
          className="px-4 py-2 border rounded-lg hover:bg-gray-50"
          disabled={loading}
        >
          {t('common.cancel')}
        </button>
        {/* Hide Save as Draft button if editing an approved/pending order */}
        {!(existingOrder && ['approved', 'stock_reserved', 'shortage', 'pending_approval'].includes(existingOrder.status)) && (
          <button
            type="button"
            onClick={(e) => handleSubmit(e, false)}
            className="px-4 py-2 bg-gray-600 text-white rounded-lg hover:bg-gray-700"
            disabled={loading}
          >
            {loading ? t('common.loading') : t('salesOrders.saveAsDraft')}
          </button>
        )}
        <button
          type="button"
          onClick={(e) => handleSubmit(e, true)}
          className="px-4 py-2 bg-blue-600 text-white rounded-lg hover:bg-blue-700"
          disabled={loading}
        >
          {loading
            ? `${t('common.submit')}...`
            : existingOrder && ['approved', 'stock_reserved', 'shortage', 'pending_approval'].includes(existingOrder.status)
              ? 'Submit for Re-Approval'
              : t('salesOrders.submitForApproval')}
        </button>
      </div>
      {exchangeRatePromptElement}
    </form>
  );
}
