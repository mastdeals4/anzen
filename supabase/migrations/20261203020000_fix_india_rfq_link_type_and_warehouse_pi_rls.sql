-- 1. Allow 'india_rfq' in email_inquiry_links_type_chk alongside all existing link types.
ALTER TABLE public.email_inquiry_links
  DROP CONSTRAINT IF EXISTS email_inquiry_links_type_chk;

ALTER TABLE public.email_inquiry_links
  ADD CONSTRAINT email_inquiry_links_type_chk
  CHECK (
    link_type = ANY (
      ARRAY[
        'customer_inquiry'::text,
        'source_reply'::text,
        'customer_quote'::text,
        'reminder'::text,
        'generic'::text,
        'india_rfq'::text
      ]
    )
  );

-- 2. Restore narrowly scoped Purchase Invoice RLS (SELECT / INSERT / UPDATE, NO DELETE)
--    for active warehouse users while preserving existing Admin & Accounts policies.
DROP POLICY IF EXISTS warehouse_select_purchase_invoices ON public.purchase_invoices;
CREATE POLICY warehouse_select_purchase_invoices
  ON public.purchase_invoices
  FOR SELECT
  TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.role = 'warehouse'
        AND up.is_active = true
    )
  );

-- 3. Allow warehouse PI draft/receiving writes without failing on admin/accounts-only
--    tax period recomputation trigger (Admin/Accounts writes still recompute normally).
CREATE OR REPLACE FUNCTION public.trg_recompute_from_purchase_invoice()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_previous_context text;
  v_actor_role text;
BEGIN
  IF auth.uid() IS NOT NULL THEN
    SELECT up.role INTO v_actor_role
    FROM public.user_profiles up
    WHERE up.id = auth.uid()
      AND up.is_active = true;
    IF v_actor_role = 'warehouse' THEN
      RETURN NULL;
    END IF;
  END IF;

  v_previous_context := current_setting('app.internal_tax_period_recompute', true);
  PERFORM set_config('app.internal_tax_period_recompute', 'purchase_invoice', true);

  IF TG_OP = 'DELETE' THEN
    PERFORM public.recompute_periods_for_date(OLD.invoice_date);
  ELSE
    PERFORM public.recompute_periods_for_date(NEW.invoice_date);
    IF TG_OP = 'UPDATE'
       AND NEW.invoice_date IS DISTINCT FROM OLD.invoice_date THEN
      PERFORM public.recompute_periods_for_date(OLD.invoice_date);
    END IF;
  END IF;

  PERFORM set_config(
    'app.internal_tax_period_recompute',
    COALESCE(v_previous_context, ''),
    true
  );

  RETURN NULL;
END;
$function$;

DROP POLICY IF EXISTS warehouse_insert_purchase_invoices ON public.purchase_invoices;
CREATE POLICY warehouse_insert_purchase_invoices
  ON public.purchase_invoices
  FOR INSERT
  TO authenticated
  WITH CHECK (
    EXISTS (
      SELECT 1
      FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.role = 'warehouse'
        AND up.is_active = true
    )
  );

-- 3. Allow warehouse PI draft/receiving writes without failing on admin/accounts-only
--    tax period recomputation trigger (Admin/Accounts writes still recompute normally).
CREATE OR REPLACE FUNCTION public.trg_recompute_from_purchase_invoice()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_previous_context text;
  v_actor_role text;
BEGIN
  IF auth.uid() IS NOT NULL THEN
    SELECT up.role INTO v_actor_role
    FROM public.user_profiles up
    WHERE up.id = auth.uid()
      AND up.is_active = true;
    IF v_actor_role = 'warehouse' THEN
      RETURN NULL;
    END IF;
  END IF;

  v_previous_context := current_setting('app.internal_tax_period_recompute', true);
  PERFORM set_config('app.internal_tax_period_recompute', 'purchase_invoice', true);

  IF TG_OP = 'DELETE' THEN
    PERFORM public.recompute_periods_for_date(OLD.invoice_date);
  ELSE
    PERFORM public.recompute_periods_for_date(NEW.invoice_date);
    IF TG_OP = 'UPDATE'
       AND NEW.invoice_date IS DISTINCT FROM OLD.invoice_date THEN
      PERFORM public.recompute_periods_for_date(OLD.invoice_date);
    END IF;
  END IF;

  PERFORM set_config(
    'app.internal_tax_period_recompute',
    COALESCE(v_previous_context, ''),
    true
  );

  RETURN NULL;
END;
$function$;

DROP POLICY IF EXISTS warehouse_update_purchase_invoices ON public.purchase_invoices;
CREATE POLICY warehouse_update_purchase_invoices
  ON public.purchase_invoices
  FOR UPDATE
  TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.role = 'warehouse'
        AND up.is_active = true
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1
      FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.role = 'warehouse'
        AND up.is_active = true
    )
  );

-- 3. Allow warehouse PI draft/receiving writes without failing on admin/accounts-only
--    tax period recomputation trigger (Admin/Accounts writes still recompute normally).
CREATE OR REPLACE FUNCTION public.trg_recompute_from_purchase_invoice()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_previous_context text;
  v_actor_role text;
BEGIN
  IF auth.uid() IS NOT NULL THEN
    SELECT up.role INTO v_actor_role
    FROM public.user_profiles up
    WHERE up.id = auth.uid()
      AND up.is_active = true;
    IF v_actor_role = 'warehouse' THEN
      RETURN NULL;
    END IF;
  END IF;

  v_previous_context := current_setting('app.internal_tax_period_recompute', true);
  PERFORM set_config('app.internal_tax_period_recompute', 'purchase_invoice', true);

  IF TG_OP = 'DELETE' THEN
    PERFORM public.recompute_periods_for_date(OLD.invoice_date);
  ELSE
    PERFORM public.recompute_periods_for_date(NEW.invoice_date);
    IF TG_OP = 'UPDATE'
       AND NEW.invoice_date IS DISTINCT FROM OLD.invoice_date THEN
      PERFORM public.recompute_periods_for_date(OLD.invoice_date);
    END IF;
  END IF;

  PERFORM set_config(
    'app.internal_tax_period_recompute',
    COALESCE(v_previous_context, ''),
    true
  );

  RETURN NULL;
END;
$function$;

DROP POLICY IF EXISTS warehouse_select_purchase_invoice_items ON public.purchase_invoice_items;
CREATE POLICY warehouse_select_purchase_invoice_items
  ON public.purchase_invoice_items
  FOR SELECT
  TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.role = 'warehouse'
        AND up.is_active = true
    )
  );

-- 3. Allow warehouse PI draft/receiving writes without failing on admin/accounts-only
--    tax period recomputation trigger (Admin/Accounts writes still recompute normally).
CREATE OR REPLACE FUNCTION public.trg_recompute_from_purchase_invoice()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_previous_context text;
  v_actor_role text;
BEGIN
  IF auth.uid() IS NOT NULL THEN
    SELECT up.role INTO v_actor_role
    FROM public.user_profiles up
    WHERE up.id = auth.uid()
      AND up.is_active = true;
    IF v_actor_role = 'warehouse' THEN
      RETURN NULL;
    END IF;
  END IF;

  v_previous_context := current_setting('app.internal_tax_period_recompute', true);
  PERFORM set_config('app.internal_tax_period_recompute', 'purchase_invoice', true);

  IF TG_OP = 'DELETE' THEN
    PERFORM public.recompute_periods_for_date(OLD.invoice_date);
  ELSE
    PERFORM public.recompute_periods_for_date(NEW.invoice_date);
    IF TG_OP = 'UPDATE'
       AND NEW.invoice_date IS DISTINCT FROM OLD.invoice_date THEN
      PERFORM public.recompute_periods_for_date(OLD.invoice_date);
    END IF;
  END IF;

  PERFORM set_config(
    'app.internal_tax_period_recompute',
    COALESCE(v_previous_context, ''),
    true
  );

  RETURN NULL;
END;
$function$;

DROP POLICY IF EXISTS warehouse_insert_purchase_invoice_items ON public.purchase_invoice_items;
CREATE POLICY warehouse_insert_purchase_invoice_items
  ON public.purchase_invoice_items
  FOR INSERT
  TO authenticated
  WITH CHECK (
    EXISTS (
      SELECT 1
      FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.role = 'warehouse'
        AND up.is_active = true
    )
  );

-- 3. Allow warehouse PI draft/receiving writes without failing on admin/accounts-only
--    tax period recomputation trigger (Admin/Accounts writes still recompute normally).
CREATE OR REPLACE FUNCTION public.trg_recompute_from_purchase_invoice()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_previous_context text;
  v_actor_role text;
BEGIN
  IF auth.uid() IS NOT NULL THEN
    SELECT up.role INTO v_actor_role
    FROM public.user_profiles up
    WHERE up.id = auth.uid()
      AND up.is_active = true;
    IF v_actor_role = 'warehouse' THEN
      RETURN NULL;
    END IF;
  END IF;

  v_previous_context := current_setting('app.internal_tax_period_recompute', true);
  PERFORM set_config('app.internal_tax_period_recompute', 'purchase_invoice', true);

  IF TG_OP = 'DELETE' THEN
    PERFORM public.recompute_periods_for_date(OLD.invoice_date);
  ELSE
    PERFORM public.recompute_periods_for_date(NEW.invoice_date);
    IF TG_OP = 'UPDATE'
       AND NEW.invoice_date IS DISTINCT FROM OLD.invoice_date THEN
      PERFORM public.recompute_periods_for_date(OLD.invoice_date);
    END IF;
  END IF;

  PERFORM set_config(
    'app.internal_tax_period_recompute',
    COALESCE(v_previous_context, ''),
    true
  );

  RETURN NULL;
END;
$function$;

DROP POLICY IF EXISTS warehouse_update_purchase_invoice_items ON public.purchase_invoice_items;
CREATE POLICY warehouse_update_purchase_invoice_items
  ON public.purchase_invoice_items
  FOR UPDATE
  TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.role = 'warehouse'
        AND up.is_active = true
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1
      FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.role = 'warehouse'
        AND up.is_active = true
    )
  );

-- 3. Allow warehouse PI draft/receiving writes without failing on admin/accounts-only
--    tax period recomputation trigger (Admin/Accounts writes still recompute normally).
CREATE OR REPLACE FUNCTION public.trg_recompute_from_purchase_invoice()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_previous_context text;
  v_actor_role text;
BEGIN
  IF auth.uid() IS NOT NULL THEN
    SELECT up.role INTO v_actor_role
    FROM public.user_profiles up
    WHERE up.id = auth.uid()
      AND up.is_active = true;
    IF v_actor_role = 'warehouse' THEN
      RETURN NULL;
    END IF;
  END IF;

  v_previous_context := current_setting('app.internal_tax_period_recompute', true);
  PERFORM set_config('app.internal_tax_period_recompute', 'purchase_invoice', true);

  IF TG_OP = 'DELETE' THEN
    PERFORM public.recompute_periods_for_date(OLD.invoice_date);
  ELSE
    PERFORM public.recompute_periods_for_date(NEW.invoice_date);
    IF TG_OP = 'UPDATE'
       AND NEW.invoice_date IS DISTINCT FROM OLD.invoice_date THEN
      PERFORM public.recompute_periods_for_date(OLD.invoice_date);
    END IF;
  END IF;

  PERFORM set_config(
    'app.internal_tax_period_recompute',
    COALESCE(v_previous_context, ''),
    true
  );

  RETURN NULL;
END;
$function$;
