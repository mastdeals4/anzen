
DO $repair$
DECLARE
  v_definition text;
BEGIN
  SELECT pg_get_functiondef(
    'public.save_receipt_voucher_with_allocations(uuid,jsonb,jsonb)'::regprocedure
  ) INTO v_definition;

  IF (length(v_definition) - length(replace(
        v_definition,
        'settlement_amount = v_amount + v_settle_disc,',
        ''
      ))) / length('settlement_amount = v_amount + v_settle_disc,') <> 1
     OR
     (length(v_definition) - length(replace(
        v_definition,
        '      settlement_amount,',
        ''
      ))) / length('      settlement_amount,') <> 1
     OR
     (length(v_definition) - length(replace(
        v_definition,
        '      v_amount + v_settle_disc,',
        ''
      ))) / length('      v_amount + v_settle_disc,') <> 1
  THEN
    RAISE EXCEPTION 'Safety stop: receipt save function does not match the verified generated-column defect';
  END IF;

  v_definition := replace(
    v_definition,
    '        settlement_amount = v_amount + v_settle_disc,',
    ''
  );
  v_definition := replace(
    v_definition,
    '      settlement_amount,',
    ''
  );
  v_definition := replace(
    v_definition,
    '      v_amount + v_settle_disc,',
    ''
  );

  EXECUTE v_definition;
END
$repair$;
;
