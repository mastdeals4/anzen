BEGIN;

-- This specific invoice is already approved for inward and already has its
-- receiving batch identity persisted. The missing state is the canonical
-- purchase/inward inventory movement and the receiving allocation.
-- Repair only this verified case; do not touch unrelated inventory.

DO $$
DECLARE
  v_invoice public.purchase_invoices%ROWTYPE;
  v_item public.purchase_invoice_items%ROWTYPE;
  v_batch public.batches%ROWTYPE;
  v_operation uuid := public.uuid_from_text('inventory-v1:repair:purchase-invoice-receiving:bfabbf9b-8122-4e31-9556-33dc9065924a:7358cb82-08fe-4c04-b806-fdb33411f05c');
  v_tx_id uuid;
  v_alloc_id uuid;
  v_currency text;
  v_rate numeric;
  v_func_unit numeric;
BEGIN
  SELECT * INTO v_invoice
  FROM public.purchase_invoices
  WHERE id='bfabbf9b-8122-4e31-9556-33dc9065924a'::uuid
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Target purchase invoice not found';
  END IF;

  IF v_invoice.receiving_approval_status <> 'approved' THEN
    RAISE EXCEPTION 'Target purchase invoice is not approved for inward';
  END IF;

  SELECT * INTO v_item
  FROM public.purchase_invoice_items
  WHERE id='7358cb82-08fe-4c04-b806-fdb33411f05c'::uuid
    AND purchase_invoice_id=v_invoice.id
  FOR UPDATE;

  IF NOT FOUND OR v_item.item_type <> 'inventory' OR v_item.product_id IS NULL THEN
    RAISE EXCEPTION 'Target purchase invoice item is invalid';
  END IF;

  SELECT * INTO v_batch
  FROM public.batches
  WHERE id='21e0e286-5eb6-47a1-b955-c6a1a9d7e1c2'::uuid
    AND product_id=v_item.product_id
    AND batch_number=v_item.receiving_batch_number
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Target Paracetamol batch not found or identity mismatch';
  END IF;

  IF COALESCE(v_batch.import_quantity,0) <> v_item.quantity THEN
    RAISE EXCEPTION 'Target batch/import quantity mismatch: batch %, item %',
      v_batch.import_quantity, v_item.quantity;
  END IF;

  -- Repair only if the canonical inward posting is still absent.
  IF NOT EXISTS (
    SELECT 1
    FROM public.purchase_invoice_receiving_allocations
    WHERE purchase_invoice_id=v_invoice.id
      AND purchase_invoice_item_id=v_item.id
      AND batch_id=v_batch.id
      AND status='received'
  ) THEN
    v_currency := upper(coalesce(v_invoice.currency,'IDR'));
    v_rate := CASE WHEN v_currency='IDR' THEN 1 ELSE coalesce(v_invoice.exchange_rate,0) END;

    IF v_rate <= 0 THEN
      RAISE EXCEPTION 'Purchase invoice exchange rate is required for repair';
    END IF;

    v_func_unit := round(coalesce(v_item.unit_price,0) * v_rate, 2);

    -- If the batch has no canonical purchase movement yet, create the
    -- authoritative inward movement as a purchase (+500 kg).
    IF NOT EXISTS (
      SELECT 1
      FROM public.inventory_transactions
      WHERE operation_id=v_operation
         OR (
           batch_id=v_batch.id
           AND transaction_type='purchase'
         )
    ) THEN
      v_tx_id := public.post_inventory_movement(
        v_operation,
        v_batch.product_id,
        v_batch.id,
        'purchase',
        v_item.quantity,
        v_invoice.invoice_date,
        v_invoice.invoice_number,
        'purchase_invoice_receiving',
        v_invoice.id,
        'Repair: approved Purchase Invoice inward posting for Paracetamol USP batch ' || v_batch.batch_number,
        NULL,
        v_batch.current_stock,
        v_batch.current_stock + v_item.quantity
      );
    ELSE
      SELECT id INTO v_tx_id
      FROM public.inventory_transactions
      WHERE batch_id=v_batch.id
        AND transaction_type='purchase'
      ORDER BY created_at
      LIMIT 1;
    END IF;

    INSERT INTO public.purchase_invoice_receiving_allocations(
      purchase_invoice_id,
      purchase_invoice_item_id,
      batch_id,
      received_quantity,
      operation_id,
      received_by,
      currency,
      exchange_rate,
      functional_unit_cost,
      functional_total_cost,
      import_container_id,
      status,
      received_at
    )
    VALUES(
      v_invoice.id,
      v_item.id,
      v_batch.id,
      v_item.quantity,
      v_operation,
      v_invoice.receiving_approved_by,
      v_currency,
      v_rate,
      v_func_unit,
      round(v_func_unit * v_item.quantity, 2),
      v_item.receiving_import_container_id,
      'received',
      coalesce(v_invoice.receiving_approved_at, now())
    )
    RETURNING id INTO v_alloc_id;

    INSERT INTO public.purchase_batch_cost_layers(
      receiving_allocation_id,
      purchase_invoice_id,
      purchase_invoice_item_id,
      batch_id,
      import_container_id,
      quantity,
      currency,
      exchange_rate,
      transaction_unit_cost,
      functional_unit_cost,
      functional_total_cost,
      final_functional_unit_cost
    )
    VALUES(
      v_alloc_id,
      v_invoice.id,
      v_item.id,
      v_batch.id,
      v_item.receiving_import_container_id,
      v_item.quantity,
      v_currency,
      v_rate,
      coalesce(v_item.unit_price,0),
      v_func_unit,
      round(v_func_unit * v_item.quantity, 2),
      v_func_unit
    )
    ON CONFLICT DO NOTHING;

    UPDATE public.purchase_invoice_items
       SET batch_id = v_batch.id,
           receiving_batch_number = coalesce(receiving_batch_number, v_batch.batch_number)
     WHERE id=v_item.id;
  END IF;
END $$;

COMMIT;;
