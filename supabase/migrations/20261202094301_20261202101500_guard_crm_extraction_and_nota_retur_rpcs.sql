
DO $security_hardening$
DECLARE
  item record;
  v_oid oid;
  v_src text;
  v_new_src text;
  v_def text;
  v_guard text;
  v_pos integer;
BEGIN
  FOR item IN
    SELECT * FROM (VALUES
      ('public.accept_document_extraction_atomic(uuid,uuid,uuid)', 'IF NOT public.inventory_v1_actor_allowed(ARRAY[''admin'',''manager'']::text[]) THEN RAISE EXCEPTION ''Permission denied to review product document extraction'' USING ERRCODE = ''42501''; END IF;'),
      ('public.dismiss_document_extraction_atomic(uuid,uuid)', 'IF NOT public.inventory_v1_actor_allowed(ARRAY[''admin'',''manager'']::text[]) THEN RAISE EXCEPTION ''Permission denied to review product document extraction'' USING ERRCODE = ''42501''; END IF;'),
      ('public.edit_document_extraction_atomic(uuid,uuid,jsonb)', 'IF NOT public.inventory_v1_actor_allowed(ARRAY[''admin'',''manager'']::text[]) THEN RAISE EXCEPTION ''Permission denied to review product document extraction'' USING ERRCODE = ''42501''; END IF;'),
      ('public.link_or_generate_nota_retur_for_credit_note(uuid,text,date,uuid)', 'IF auth.uid() IS NOT NULL THEN PERFORM public._sec_check_finance_role(); END IF;')
    ) AS entries(signature, guard)
  LOOP
    v_oid := to_regprocedure(item.signature);
    IF v_oid IS NULL THEN
      RAISE EXCEPTION 'Expected security RPC was not found: %', item.signature;
    END IF;

    SELECT p.prosrc INTO v_src FROM pg_proc p WHERE p.oid = v_oid;
    v_guard := item.guard;

    IF position(v_guard in v_src) > 0 THEN
      CONTINUE;
    END IF;

    v_pos := position('BEGIN' in upper(v_src));
    IF v_pos < 1 THEN
      RAISE EXCEPTION 'Could not locate outer BEGIN in %', item.signature;
    END IF;

    v_new_src :=
      substr(v_src, 1, v_pos + 4) ||
      E'\n  ' || v_guard || E'\n' ||
      substr(v_src, v_pos + 5);

    SELECT pg_get_functiondef(v_oid) INTO v_def;
    IF position(v_src in v_def) = 0 THEN
      RAISE EXCEPTION 'Could not safely locate full definition for %', item.signature;
    END IF;

    v_def := replace(v_def, v_src, v_new_src);
    EXECUTE v_def;
  END LOOP;
END
$security_hardening$;
;
