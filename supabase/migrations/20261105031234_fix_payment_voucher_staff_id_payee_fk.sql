
DO $repair$
DECLARE
  v_definition text;
  v_column_occurrences integer;
  v_value_occurrences integer;
BEGIN
  SELECT pg_get_functiondef('public.post_payment_voucher(uuid,uuid)'::regprocedure)
    INTO v_definition;

  v_column_occurrences :=
    (length(v_definition) - length(replace(v_definition,
      'supplier_id, customer_id, payee_id', '')))
    / length('supplier_id, customer_id, payee_id');

  v_value_occurrences :=
    (length(v_definition) - length(replace(v_definition,
      'v_pv.supplier_id, v_pv.customer_id, v_pv.staff_id', '')))
    / length('v_pv.supplier_id, v_pv.customer_id, v_pv.staff_id');

  IF v_column_occurrences <> 6 OR v_value_occurrences <> 6 THEN
    RAISE EXCEPTION
      'Safety stop: expected 6 payment voucher payee mappings, found columns %, values %',
      v_column_occurrences, v_value_occurrences;
  END IF;

  v_definition := replace(
    v_definition,
    'supplier_id, customer_id, payee_id',
    'supplier_id, customer_id'
  );

  v_definition := replace(
    v_definition,
    'v_pv.supplier_id, v_pv.customer_id, v_pv.staff_id',
    'v_pv.supplier_id, v_pv.customer_id'
  );

  EXECUTE v_definition;
END
$repair$;
;
