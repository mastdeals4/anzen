DO $$
DECLARE
  v_period_id uuid := '5c1b1471-143c-4e6c-af68-cde40571639f';
  v_period_status text;
  v_updated integer;
BEGIN
  SELECT status INTO v_period_status
  FROM public.accounting_periods
  WHERE id=v_period_id
    AND start_date=DATE '2026-11-01'
    AND end_date=DATE '2026-11-30'
  FOR UPDATE;

  IF v_period_status IS DISTINCT FROM 'open' THEN
    RAISE EXCEPTION 'November 2026 accounting period is not open';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.journal_entries
    WHERE entry_number IN ('JE2611-0508','JE2611-0509')
      AND (entry_date<>DATE '2026-11-26' OR is_posted IS DISTINCT FROM true
           OR COALESCE(is_reversed,false) OR COALESCE(is_cancelled,false))
  ) THEN
    RAISE EXCEPTION 'JE2611-0508/0509 no longer match the verified active-posted 26 Nov state';
  END IF;

  UPDATE public.journal_entries
     SET period_id=v_period_id
   WHERE entry_number IN ('JE2611-0508','JE2611-0509')
     AND entry_date=DATE '2026-11-26'
     AND period_id IS NULL;

  GET DIAGNOSTICS v_updated = ROW_COUNT;

  IF v_updated<>2 THEN
    RAISE EXCEPTION 'Expected to link exactly two journals to November period; updated %',v_updated;
  END IF;
END $$;;
