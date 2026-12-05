
CREATE OR REPLACE FUNCTION public.reconcile_so_product_reservation_v2(
  p_sales_order_item_id uuid,
  p_reason text DEFAULT 'SO state reconciliation'::text
)
RETURNS numeric
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_item record;
  v_res public.so_product_reservations%ROWTYPE;
  v_delivered numeric;
  v_required numeric;
  v_delta numeric;
  v_atp numeric;
  v_grant numeric;
  v_has_reservation boolean := false;
BEGIN
  SELECT soi.*, so.status::text AS so_status
  INTO v_item
  FROM public.sales_order_items soi
  JOIN public.sales_orders so ON so.id = soi.sales_order_id
  WHERE soi.id = p_sales_order_item_id
  FOR UPDATE OF soi, so;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Sales Order item not found';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(v_item.product_id::text, 0));

  SELECT COALESCE(sum(dci.quantity), 0)
  INTO v_delivered
  FROM public.delivery_challan_items dci
  JOIN public.delivery_challans dc ON dc.id = dci.challan_id
  WHERE dci.sales_order_item_id = v_item.id
    AND dc.approval_status = 'approved';

  IF v_delivered > v_item.quantity THEN
    RAISE EXCEPTION 'Delivered quantity exceeds ordered quantity';
  END IF;

  v_required := CASE
    WHEN v_item.so_status IN ('pending_approval', 'approved', 'stock_reserved', 'shortage', 'pending_delivery', 'partially_delivered')
      THEN v_item.quantity - v_delivered
    ELSE 0
  END;

  SELECT *
  INTO v_res
  FROM public.so_product_reservations
  WHERE sales_order_item_id = v_item.id
    AND status = 'active'
  FOR UPDATE;

  v_has_reservation := FOUND;

  IF v_required = 0 THEN
    IF v_has_reservation THEN
      UPDATE public.so_product_reservations
      SET reserved_quantity = 0,
          status = 'released',
          closed_at = now(),
          updated_at = now(),
          close_reason = p_reason
      WHERE id = v_res.id;

      INSERT INTO public.so_product_reservation_events(
        reservation_id, sales_order_id, sales_order_item_id, event_type,
        quantity_delta, quantity_after, reason, actor_id
      ) VALUES (
        v_res.id, v_item.sales_order_id, v_item.id, 'released',
        -v_res.reserved_quantity, 0, p_reason, auth.uid()
      );
    END IF;
    RETURN 0;
  END IF;

  v_atp := public.product_available_to_promise(
    v_item.product_id,
    CASE WHEN v_has_reservation THEN v_item.id ELSE NULL END
  );

  v_grant := LEAST(v_required, GREATEST(COALESCE(v_atp, 0), 0));

  IF NOT v_has_reservation THEN
    IF v_grant > 0 THEN
      INSERT INTO public.so_product_reservations(
        sales_order_id, sales_order_item_id, product_id, reserved_quantity, created_by
      ) VALUES (
        v_item.sales_order_id, v_item.id, v_item.product_id, v_grant, auth.uid()
      ) RETURNING * INTO v_res;

      INSERT INTO public.so_product_reservation_events(
        reservation_id, sales_order_id, sales_order_item_id, event_type,
        quantity_delta, quantity_after, reason, actor_id
      ) VALUES (
        v_res.id, v_item.sales_order_id, v_item.id, 'created',
        v_grant, v_grant, p_reason, auth.uid()
      );
    END IF;
  ELSE
    IF v_res.product_id <> v_item.product_id THEN
      RAISE EXCEPTION 'Cannot change product on an actively reserved SO item';
    END IF;

    IF v_grant = 0 THEN
      UPDATE public.so_product_reservations
      SET reserved_quantity = 0,
          status = 'released',
          closed_at = now(),
          updated_at = now(),
          close_reason = p_reason
      WHERE id = v_res.id;

      INSERT INTO public.so_product_reservation_events(
        reservation_id, sales_order_id, sales_order_item_id, event_type,
        quantity_delta, quantity_after, reason, actor_id
      ) VALUES (
        v_res.id, v_item.sales_order_id, v_item.id, 'released',
        -v_res.reserved_quantity, 0, p_reason, auth.uid()
      );
    ELSE
      v_delta := v_grant - v_res.reserved_quantity;
      IF v_delta <> 0 THEN
        UPDATE public.so_product_reservations
        SET reserved_quantity = v_grant,
            updated_at = now()
        WHERE id = v_res.id;

        INSERT INTO public.so_product_reservation_events(
          reservation_id, sales_order_id, sales_order_item_id, event_type,
          quantity_delta, quantity_after, reason, actor_id
        ) VALUES (
          v_res.id, v_item.sales_order_id, v_item.id,
          CASE WHEN v_delta > 0 THEN 'increased' ELSE 'decreased' END,
          v_delta, v_grant, p_reason, auth.uid()
        );
      END IF;
    END IF;
  END IF;

  RETURN v_grant;
END;
$function$;

SET LOCAL app.canonical_reservation_engine = 'on';

DO $$
DECLARE
  v_so_id uuid;
  v_item_id uuid;
  v_result record;
BEGIN
  SELECT so.id, soi.id
  INTO v_so_id, v_item_id
  FROM public.sales_orders so
  JOIN public.sales_order_items soi ON soi.sales_order_id = so.id
  JOIN public.products p ON p.id = soi.product_id
  WHERE so.so_number = 'SO-2026-0027'
    AND p.product_name = 'Ferrous Fumarate USP'
  LIMIT 1;

  IF v_so_id IS NULL OR v_item_id IS NULL THEN
    RAISE EXCEPTION 'Ferrous Fumarate SO-2026-0027 item not found';
  END IF;

  SELECT *
  INTO v_result
  FROM public.approve_sales_order_product_reservation_v2(v_so_id, NULL);

  IF COALESCE(v_result.success, true) THEN
    RAISE EXCEPTION 'Expected SO-2026-0027 reservation to become shortage, but result was success';
  END IF;
END
$$;

DO $$
DECLARE
  v_current numeric;
  v_reserved numeric;
  v_available numeric;
  v_so26 numeric;
  v_so27 numeric;
  v_so27_status text;
BEGIN
  SELECT COALESCE(sum(b.current_stock) FILTER (
    WHERE b.is_active
      AND (b.expiry_date IS NULL OR b.expiry_date > CURRENT_DATE)
  ),0)
  INTO v_current
  FROM public.batches b
  WHERE b.product_id = (SELECT id FROM public.products WHERE product_name='Ferrous Fumarate USP' LIMIT 1);

  SELECT COALESCE(sum(r.reserved_quantity),0)
  INTO v_reserved
  FROM public.so_product_reservations r
  WHERE r.product_id = (SELECT id FROM public.products WHERE product_name='Ferrous Fumarate USP' LIMIT 1)
    AND r.status='active';

  SELECT COALESCE(sum(r.reserved_quantity),0)
  INTO v_so26
  FROM public.so_product_reservations r
  WHERE r.product_id = (SELECT id FROM public.products WHERE product_name='Ferrous Fumarate USP' LIMIT 1)
    AND r.status='active'
    AND r.sales_order_id = (SELECT id FROM public.sales_orders WHERE so_number='SO-2026-0026');

  SELECT COALESCE(sum(r.reserved_quantity),0)
  INTO v_so27
  FROM public.so_product_reservations r
  WHERE r.product_id = (SELECT id FROM public.products WHERE product_name='Ferrous Fumarate USP' LIMIT 1)
    AND r.status='active'
    AND r.sales_order_id = (SELECT id FROM public.sales_orders WHERE so_number='SO-2026-0027');

  SELECT status::text INTO v_so27_status
  FROM public.sales_orders
  WHERE so_number='SO-2026-0027';

  v_available := GREATEST(v_current - v_reserved, 0);

  IF v_current <> 5000 OR v_reserved <> 5000 OR v_so26 <> 5000 OR v_so27 <> 0
     OR v_available <> 0 OR v_so27_status <> 'shortage' THEN
    RAISE EXCEPTION
      'Ferrous Fumarate reservation repair failed: current %, reserved %, SO26 %, SO27 %, available %, SO27 status %',
      v_current, v_reserved, v_so26, v_so27, v_available, v_so27_status;
  END IF;
END
$$;
;
