
DO $repair$
DECLARE
  v_def text;
  v_old constant text := 'v_alloc_settle_idr := (v_gross * v_rate);';
  v_new constant text := 'v_alloc_settle_idr := COALESCE(v_pv.converted_amount, round(v_gross * v_rate, 0));';
  v_occurrences integer;
BEGIN
  SELECT pg_get_functiondef('public.post_payment_voucher(uuid,uuid)'::regprocedure)
    INTO v_def;

  v_occurrences := (
    length(v_def) - length(replace(v_def, v_old, ''))
  ) / length(v_old);

  IF v_occurrences <> 1 THEN
    RAISE EXCEPTION 'Safety stop: expected exactly one settlement conversion expression in post_payment_voucher; found %', v_occurrences;
  END IF;

  EXECUTE replace(v_def, v_old, v_new);
END
$repair$;
;
