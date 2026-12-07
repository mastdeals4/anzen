-- ==============================================================================
-- Migration: Credit Notes must honour Permission Toolbox grants
--
-- Root causes fixed:
-- 1. Creating/updating a Credit Note fires trg_recompute_from_credit_note() ->
--    recompute_periods_for_date() -> private.compute_period_ppn_impl_175445() ->
--    public.fn_pph_authoritative_source_total() -> public.expense_explicit_replacement_journals()
--    which calls private.assert_active_user_roles(ARRAY['admin','accounts','auditor_ca'], true)
--    and raises "Permission denied for active role warehouse" even when the user
--    has explicit Credit Notes permission.
-- 2. private.create_credit_note_atomic_impl_205751() and credit_notes/credit_note_items
--    RLS policies checked hardcoded role lists instead of
--    public.user_has_permission('module.credit-notes', ...).
-- ==============================================================================

-- 1. Private internal helper for tax-period recomputation (never exposed to PostgREST)
CREATE OR REPLACE FUNCTION private.fn_pph_authoritative_source_total_internal(p_period_id uuid)
RETURNS numeric
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
  WITH period AS (
    SELECT id, fiscal_year, period_month, tax_type
      FROM public.tax_periods
     WHERE id = p_period_id AND tax_type <> 'PPN'
  ),
  pph_expenses AS (
    SELECT fe.id, fe.pph_amount, fe.pph_code_id, fe.pph_tax_period_id, fe.paid_amount
      FROM public.finance_expenses fe
     WHERE fe.approval_status = 'approved'
       AND fe.pph_amount > 0
       AND COALESCE(fe.expense_category, '') NOT IN ('pib_import', 'pph_import')
       AND (
         EXISTS (
           SELECT 1 FROM public.journal_entries je
            WHERE je.is_posted = true
              AND NOT COALESCE(je.is_reversed, false)
              AND (
                (je.source_module IN ('expense', 'expenses')
                 AND (je.reference_id = fe.id OR (je.reference_id IS NULL AND je.reference_number = 'EXP-' || fe.id::text)))
                OR (je.reference_id = fe.id AND (je.source_module = 'historical_salary_advance_repair' OR (je.source_module = 'historical_repair' AND je.reference_number LIKE 'HR-AP-%')))
                OR je.id IN (SELECT erj.journal_id FROM private.expense_explicit_replacement_journals_impl_181250() erj WHERE erj.expense_id = fe.id)
              )
         )
       )
  )
  SELECT COALESCE((
    SELECT SUM(fepa.recognized_pph_amount)
      FROM period p
      JOIN public.finance_expense_pph_allocations fepa ON fepa.tax_period_id = p.id
      JOIN pph_expenses fe ON fe.id = fepa.expense_id
      LEFT JOIN public.tax_codes tc ON tc.id = fe.pph_code_id
     WHERE NOT fepa.is_reversed
       AND (p.tax_type = 'PPh_Unifikasi' OR tc.tax_type = p.tax_type)
  ), 0)
  + COALESCE((
    SELECT SUM(fe.pph_amount)
      FROM period p
      JOIN pph_expenses fe
        ON (
          fe.pph_tax_period_id = p.id
          OR (
            p.tax_type = 'PPh_Unifikasi' AND EXISTS (
              SELECT 1 FROM public.tax_periods p_sub
               WHERE p_sub.id = fe.pph_tax_period_id
                 AND p_sub.fiscal_year = p.fiscal_year
                 AND p_sub.period_month = p.period_month
            )
          )
        )
      LEFT JOIN public.tax_codes tc ON tc.id = fe.pph_code_id
     WHERE (p.tax_type = 'PPh_Unifikasi' OR tc.tax_type = p.tax_type)
       AND NOT EXISTS (
         SELECT 1 FROM public.finance_expense_pph_allocations fepa
          WHERE fepa.expense_id = fe.id
       )
       AND COALESCE(fe.paid_amount, 0) > 0.01
  ), 0)
  + COALESCE((
    SELECT SUM(pv.pph_amount)
      FROM period p
      JOIN public.payment_vouchers pv ON (
        pv.tax_period_id = p.id
        OR (p.tax_type = 'PPh_Unifikasi' AND EXISTS (
          SELECT 1 FROM public.tax_periods p_sub
           WHERE p_sub.id = pv.tax_period_id
             AND p_sub.fiscal_year = p.fiscal_year
             AND p_sub.period_month = p.period_month
        ))
      )
      LEFT JOIN public.tax_codes tc ON tc.id = pv.pph_code_id
     WHERE COALESCE(pv.is_posted, false) AND pv.pph_amount > 0
       AND (p.tax_type = 'PPh_Unifikasi' OR tc.tax_type = p.tax_type)
  ), 0)
  + COALESCE((
    SELECT SUM(tp.amount)
      FROM period p
      JOIN public.tax_payments tp ON tp.tax_period_id = p.id
     WHERE (p.tax_type = 'PPh_Unifikasi' OR tp.tax_type = p.tax_type)
       AND tp.historical_source_status = 'missing_source_verified'
  ), 0);
$function$;

REVOKE ALL ON FUNCTION private.fn_pph_authoritative_source_total_internal(uuid) FROM PUBLIC, anon, authenticated;

-- 2. Update private.compute_period_ppn_impl_175445 to allow internal trigger execution
--    and use the private PPh authoritative total helper.
CREATE OR REPLACE FUNCTION private.compute_period_ppn_impl_175445(p_period_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_period public.tax_periods%rowtype;
  v_pph_total numeric(18,2);
BEGIN
  IF auth.uid() IS NOT NULL
     AND NOT (pg_trigger_depth() > 0)
     AND NOT (current_setting('app.internal_tax_period_recompute', true) = 'purchase_invoice') THEN
    IF NOT EXISTS (
      SELECT 1
      FROM public.user_profiles
      WHERE id = auth.uid()
        AND role IN ('admin', 'accounts', 'auditor_ca')
        AND is_active = true
    ) AND NOT public.user_has_permission('finance.tax', auth.uid()) THEN
      RAISE EXCEPTION 'Access denied: tax period calculation requires finance or tax administrative privileges'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  SELECT * INTO v_period
    FROM public.tax_periods
   WHERE id = p_period_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Tax period % not found', p_period_id;
  END IF;

  IF v_period.tax_type = 'PPN' THEN
    PERFORM public.compute_period_ppn_pre_posted_register(p_period_id);
    RETURN;
  END IF;

  IF v_period.filing_status = 'filed' OR v_period.status = 'closed' THEN
    RETURN;
  END IF;

  PERFORM public.compute_period_ppn_pre_posted_register(p_period_id);

  SELECT COALESCE(private.fn_pph_authoritative_source_total_internal(p_period_id), 0)
    INTO v_pph_total;

  UPDATE public.tax_periods
     SET pph_total = v_pph_total,
         updated_at = now()
   WHERE id = p_period_id;
END;
$function$;

-- 3. Update private.create_credit_note_atomic_impl_205751 to enforce Permission Toolbox
--    ('module.credit-notes') instead of hardcoded role allowlist.
DO $patch_create_cn$
DECLARE
  v_oid oid;
  v_src text;
  v_def text;
  v_old text;
  v_new text;
BEGIN
  v_oid := to_regprocedure('private.create_credit_note_atomic_impl_205751(jsonb,jsonb,uuid)');
  IF v_oid IS NULL THEN
    RAISE EXCEPTION 'private.create_credit_note_atomic_impl_205751(jsonb,jsonb,uuid) not found';
  END IF;

  SELECT prosrc INTO v_src FROM pg_proc WHERE oid = v_oid;

  v_old := E'  SELECT role INTO v_role FROM public.user_profiles WHERE id = v_caller;\n' ||
           E'  IF v_role IS NULL OR v_role NOT IN (''admin'', ''accounts'', ''sales'', ''warehouse'', ''manager'') THEN\n' ||
           E'    RAISE EXCEPTION ''Permission denied: role % cannot create credit notes'', COALESCE(v_role, ''none'');\n' ||
           E'  END IF;';

  v_new := E'  IF NOT public.user_has_permission(''module.credit-notes'', v_caller) THEN\n' ||
           E'    RAISE EXCEPTION ''Permission denied: user does not have Credit Notes permission''\n' ||
           E'      USING ERRCODE = ''42501'';\n' ||
           E'  END IF;';

  IF position(v_new in v_src) > 0 THEN
    NULL;
  ELSIF position(v_old in v_src) = 0 THEN
    RAISE EXCEPTION 'Expected role guard snippet not found in create_credit_note_atomic_impl_205751';
  ELSE
    SELECT pg_get_functiondef(v_oid) INTO v_def;
    v_def := replace(v_def, v_old, v_new);
    EXECUTE v_def;
  END IF;
END
$patch_create_cn$;

-- 4. Align credit_notes & credit_note_items RLS policies with Permission Toolbox ('module.credit-notes')
DROP POLICY IF EXISTS "credit_notes_select_active_operational_roles" ON public.credit_notes;
CREATE POLICY "credit_notes_select_active_operational_roles"
  ON public.credit_notes FOR SELECT TO authenticated
  USING (
    public.user_has_permission('module.credit-notes', (SELECT auth.uid()))
    OR EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.is_active = true
        AND up.role = ANY (ARRAY['admin'::text, 'manager'::text, 'accounts'::text, 'auditor_ca'::text])
    )
  );

DROP POLICY IF EXISTS "Admin, sales, and warehouse can insert credit_notes" ON public.credit_notes;
CREATE POLICY "Admin, sales, and warehouse can insert credit_notes"
  ON public.credit_notes FOR INSERT TO authenticated
  WITH CHECK (
    public.user_has_permission('module.credit-notes', (SELECT auth.uid()))
  );

DROP POLICY IF EXISTS "Active users can update authorized credit notes" ON public.credit_notes;
CREATE POLICY "Active users can update authorized credit notes"
  ON public.credit_notes FOR UPDATE TO authenticated
  USING (
    public.user_has_permission('module.credit-notes', (SELECT auth.uid()))
    OR EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.is_active = true
        AND up.role = ANY (ARRAY['admin'::text, 'manager'::text, 'accounts'::text])
    )
  )
  WITH CHECK (
    public.user_has_permission('module.credit-notes', (SELECT auth.uid()))
    OR EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.is_active = true
        AND up.role = ANY (ARRAY['admin'::text, 'manager'::text, 'accounts'::text])
    )
  );

DROP POLICY IF EXISTS "Users can delete own credit notes" ON public.credit_notes;
CREATE POLICY "Users can delete own credit notes"
  ON public.credit_notes FOR DELETE TO authenticated
  USING (
    public.user_has_permission('module.credit-notes', (SELECT auth.uid()))
    AND (
      (created_by = (SELECT auth.uid()) AND status = 'draft'::text)
      OR EXISTS (
        SELECT 1 FROM public.user_profiles up
        WHERE up.id = (SELECT auth.uid())
          AND up.is_active = true
          AND up.role = 'admin'::text
      )
    )
  );

DROP POLICY IF EXISTS "credit_note_items_select_active_operational_roles" ON public.credit_note_items;
CREATE POLICY "credit_note_items_select_active_operational_roles"
  ON public.credit_note_items FOR SELECT TO authenticated
  USING (
    public.user_has_permission('module.credit-notes', (SELECT auth.uid()))
    OR EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.is_active = true
        AND up.role = ANY (ARRAY['admin'::text, 'manager'::text, 'accounts'::text, 'auditor_ca'::text])
    )
  );

DROP POLICY IF EXISTS "Admin, sales, and warehouse can insert credit_note_items" ON public.credit_note_items;
CREATE POLICY "Admin, sales, and warehouse can insert credit_note_items"
  ON public.credit_note_items FOR INSERT TO authenticated
  WITH CHECK (
    public.user_has_permission('module.credit-notes', (SELECT auth.uid()))
  );

DROP POLICY IF EXISTS "Admin, sales, and warehouse can update credit_note_items" ON public.credit_note_items;
CREATE POLICY "Admin, sales, and warehouse can update credit_note_items"
  ON public.credit_note_items FOR UPDATE TO authenticated
  USING (
    public.user_has_permission('module.credit-notes', (SELECT auth.uid()))
  )
  WITH CHECK (
    public.user_has_permission('module.credit-notes', (SELECT auth.uid()))
  );

DROP POLICY IF EXISTS "Admin, sales, and warehouse can delete credit_note_items" ON public.credit_note_items;
CREATE POLICY "Admin, sales, and warehouse can delete credit_note_items"
  ON public.credit_note_items FOR DELETE TO authenticated
  USING (
    public.user_has_permission('module.credit-notes', (SELECT auth.uid()))
  );

-- 5. Fix internal trigger helper recalculate_sales_invoice_payment_state() so
--    trg_sync_credit_note_invoice_payment() calls private.* impls instead of
--    end-user-guarded public.* wrappers that reject warehouse/credit-notes users.
CREATE OR REPLACE FUNCTION public.recalculate_sales_invoice_payment_state(p_invoice_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
DECLARE
  v_invoice record;
  v_allocated numeric(18,2);
  v_adjustment numeric(18,2);
  v_credit_note numeric(18,2);
  v_paid numeric(18,2);
BEGIN
  SELECT id, total_amount
  INTO v_invoice
  FROM public.sales_invoices
  WHERE id = p_invoice_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN;
  END IF;

  v_allocated := private.get_invoice_allocation_amount_impl_168989(p_invoice_id, NULL);
  v_adjustment := private.get_invoice_rounding_adjustment_amount_impl_168990(p_invoice_id);
  v_credit_note := public.get_invoice_credit_note_amount(p_invoice_id);

  v_paid := LEAST(
    GREATEST(COALESCE(v_allocated, 0) + COALESCE(v_adjustment, 0) + COALESCE(v_credit_note, 0), 0),
    COALESCE(v_invoice.total_amount, 0)
  );

  UPDATE public.sales_invoices
  SET
    paid_amount = v_paid,
    balance_amount = GREATEST(COALESCE(v_invoice.total_amount, 0) - v_paid, 0),
    payment_status = CASE
      WHEN v_paid <= 0 THEN 'pending'
      WHEN v_paid >= v_invoice.total_amount THEN 'paid'
      ELSE 'partial'
    END
  WHERE id = p_invoice_id;
END;
$function$;

NOTIFY pgrst, 'reload schema';
