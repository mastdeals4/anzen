-- Migration: Transactional RPC for controlled posted Sales Invoice revision
--
-- Fixes the client-side multi-step update where sales_invoice_items was updated
-- with a nonexistent total_amount column and COGS journals were overwritten even
-- when quantities/batches did not change.

CREATE OR REPLACE FUNCTION public.revise_posted_sales_invoice(
  p_invoice_id uuid,
  p_items jsonb,
  p_subtotal numeric,
  p_tax_amount numeric,
  p_discount_amount numeric,
  p_stamp_duty_amount numeric,
  p_total_amount numeric,
  p_due_date date,
  p_payment_terms_days integer,
  p_po_number text,
  p_notes text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_role text;
  v_inv public.sales_invoices%ROWTYPE;
  v_item jsonb;
  v_existing public.sales_invoice_items%ROWTYPE;
  v_new_qty numeric(18,3);
  v_new_price numeric(18,2);
  v_new_tax_rate numeric(10,4);
  v_line_sub numeric(18,2);
  v_line_tax numeric(18,2);
  v_line_total numeric(18,2);
  v_dc_qty numeric(18,3);
  v_dc_num text;
  v_paid numeric(18,2);
  v_balance numeric(18,2);
  v_status text;
  v_qty_changed boolean := false;
BEGIN
  IF auth.role() <> 'service_role' THEN
    SELECT role INTO v_role FROM public.user_profiles WHERE id = auth.uid();
    IF v_role NOT IN ('admin', 'accounts') THEN
      RAISE EXCEPTION 'Only Admin and Accounts can edit financially posted invoices.';
    END IF;
  END IF;

  SELECT * INTO v_inv
  FROM public.sales_invoices
  WHERE id = p_invoice_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Sales invoice % not found', p_invoice_id;
  END IF;

  IF COALESCE(v_inv.is_draft, false) OR v_inv.document_status = 'cancelled' THEN
    RAISE EXCEPTION 'Invoice % is not an active posted invoice', v_inv.invoice_number;
  END IF;

  v_paid := GREATEST(COALESCE(v_inv.paid_amount, 0), 0);
  IF COALESCE(p_total_amount, 0) < v_paid - 0.01 THEN
    RAISE EXCEPTION 'Revised invoice total (%) cannot be less than already collected payments (%)',
      p_total_amount, v_paid;
  END IF;

  v_balance := GREATEST(ROUND(COALESCE(p_total_amount, 0) - v_paid, 2), 0);
  IF v_balance <= 0.01 AND v_paid > 0 THEN
    v_status := 'paid';
  ELSIF v_paid > 0.01 THEN
    v_status := 'partial';
  ELSE
    v_status := 'pending';
  END IF;

  -- Update child items only when quantity, unit_price, or tax_rate changed.
  -- Never touch batch_id, delivery_challan_item_id, or cogs_* when unchanged.
  IF p_items IS NOT NULL AND jsonb_typeof(p_items) = 'array' THEN
    FOR v_item IN SELECT * FROM jsonb_array_elements(p_items) LOOP
      IF NULLIF(v_item->>'id', '') IS NULL THEN
        CONTINUE;
      END IF;

      SELECT * INTO v_existing
      FROM public.sales_invoice_items
      WHERE id = (v_item->>'id')::uuid
        AND invoice_id = p_invoice_id
      FOR UPDATE;

      IF NOT FOUND THEN
        RAISE EXCEPTION 'Invoice item % not found on invoice %', v_item->>'id', v_inv.invoice_number;
      END IF;

      v_new_qty := COALESCE((v_item->>'quantity')::numeric, v_existing.quantity);
      v_new_price := COALESCE((v_item->>'unit_price')::numeric, v_existing.unit_price);
      v_new_tax_rate := COALESCE((v_item->>'tax_rate')::numeric, v_existing.tax_rate);

      IF v_new_qty IS DISTINCT FROM v_existing.quantity THEN
        v_qty_changed := true;
        IF v_existing.delivery_challan_item_id IS NOT NULL THEN
          SELECT dci.quantity, dc.challan_number
            INTO v_dc_qty, v_dc_num
          FROM public.delivery_challan_items dci
          JOIN public.delivery_challans dc ON dc.id = dci.challan_id
          WHERE dci.id = v_existing.delivery_challan_item_id;

          IF COALESCE(v_dc_qty, 0) > 0 AND v_new_qty > v_dc_qty + 0.0001 THEN
            RAISE EXCEPTION 'Invoice quantity (%) cannot exceed Delivery Challan % dispatched quantity (%)',
              v_new_qty, COALESCE(v_dc_num, ''), v_dc_qty;
          END IF;
        END IF;
      END IF;

      v_line_sub := ROUND(v_new_qty * v_new_price, 2);
      v_line_tax := ROUND(v_line_sub * v_new_tax_rate / 100, 2);
      v_line_total := ROUND(v_line_sub + v_line_tax, 2);

      IF v_new_qty IS DISTINCT FROM v_existing.quantity
         OR v_new_price IS DISTINCT FROM v_existing.unit_price
         OR v_new_tax_rate IS DISTINCT FROM v_existing.tax_rate
         OR v_line_tax IS DISTINCT FROM v_existing.tax_amount
         OR v_line_total IS DISTINCT FROM v_existing.line_total THEN
        UPDATE public.sales_invoice_items
        SET quantity = v_new_qty,
            unit_price = v_new_price,
            tax_rate = v_new_tax_rate,
            tax_amount = v_line_tax,
            line_total = v_line_total
        WHERE id = v_existing.id;
      END IF;
    END LOOP;
  END IF;

  -- Update invoice header; post_sales_invoice_journal trigger atomically
  -- synchronizes 1120 (A/R), 4100 (Revenue), 2130 (VAT), 6950 (Bea Meterai), and 4200 (Discount).
  UPDATE public.sales_invoices
  SET subtotal = ROUND(COALESCE(p_subtotal, 0), 2),
      tax_amount = ROUND(COALESCE(p_tax_amount, 0), 2),
      discount_amount = ROUND(COALESCE(p_discount_amount, 0), 2),
      stamp_duty_amount = ROUND(COALESCE(p_stamp_duty_amount, 0), 2),
      total_amount = ROUND(COALESCE(p_total_amount, 0), 2),
      due_date = COALESCE(p_due_date, due_date),
      payment_terms_days = COALESCE(p_payment_terms_days, payment_terms_days),
      po_number = NULLIF(BTRIM(COALESCE(p_po_number, '')), ''),
      notes = NULLIF(BTRIM(COALESCE(p_notes, '')), ''),
      payment_status = v_status,
      balance_amount = v_balance,
      updated_at = now()
  WHERE id = p_invoice_id;

  RETURN jsonb_build_object(
    'invoice_id', p_invoice_id,
    'invoice_number', v_inv.invoice_number,
    'total_amount', ROUND(COALESCE(p_total_amount, 0), 2),
    'paid_amount', v_paid,
    'balance_amount', v_balance,
    'payment_status', v_status,
    'qty_changed', v_qty_changed
  );
END;
$function$;

GRANT EXECUTE ON FUNCTION public.revise_posted_sales_invoice(
  uuid, jsonb, numeric, numeric, numeric, numeric, numeric, date, integer, text, text
) TO authenticated;
