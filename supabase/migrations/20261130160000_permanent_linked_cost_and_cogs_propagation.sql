-- Migration: Permanent Linked Cost, Locked-Batch Propagation & Sales Expense Isolation
--
-- 1. Unify calculate_container_landed_cost_pool() to use calculate_expense_landed_cost_amount()
--    for both finance_expenses and petty_cash_transactions (preventing double-counting).
-- 2. Allow authorized recalculation of cost_locked batches in reallocate_container_costs()
--    while keeping cost_locked = true and logging an audit entry in public.audit_logs.
-- 3. Fix get_sales_profitability_line_expenses() so import expenses included in landed cost
--    (e.g. PC-202607-043 on DO-26-0033 / E0000085/2627) are never double-counted as sales expenses.
-- 4. Update get_sales_profitability_summary() landed_cost_reclass_5100 so reconciled_invoice_cogs
--    allocations already reflected in sales_invoice_items.cogs_total_cost are included in
--    comparable_gl_5100_cogs without double-counting.

CREATE OR REPLACE FUNCTION public.validate_petty_cash_chain_integrity()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_ft public.fund_transfers%ROWTYPE;
  v_je public.journal_entries%ROWTYPE;
  v_pv public.payment_vouchers%ROWTYPE;
  v_pc_account uuid;
  v_pc_debit numeric := 0;
  v_pc_credit numeric := 0;
  v_pc_transaction_credit numeric := 0;
  v_expense_account uuid;
  v_inv_account uuid;
BEGIN
  IF NEW.payment_voucher_id IS NOT NULL THEN
    SELECT * INTO v_pv
    FROM public.payment_vouchers
    WHERE id = NEW.payment_voucher_id
    FOR SHARE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Petty Cash % references missing Payment Voucher %', NEW.id, NEW.payment_voucher_id;
    END IF;

    IF NEW.transaction_type <> 'expense'
       OR NEW.approval_status <> 'approved'
       OR v_pv.is_posted IS DISTINCT FROM true
       OR v_pv.status <> 'approved'
       OR v_pv.petty_cash_book_id IS DISTINCT FROM NEW.petty_cash_book_id
       OR abs(COALESCE(v_pv.amount, 0) - NEW.amount) > 0.01 THEN
      RAISE EXCEPTION 'Petty Cash transaction % does not match its approved/posted Payment Voucher %',
        NEW.id, v_pv.voucher_number USING ERRCODE = 'check_violation';
    END IF;

    IF v_pv.payment_method NOT IN ('cash', 'petty_cash') THEN
      RAISE EXCEPTION 'Payment Voucher % is not a cash/Petty Cash disbursement',
        v_pv.voucher_number USING ERRCODE = 'check_violation';
    END IF;

    SELECT * INTO v_je
    FROM public.journal_entries
    WHERE id = v_pv.journal_entry_id
      AND source_module = 'payment'
      AND reference_id = v_pv.id
      AND is_posted = true
      AND NOT COALESCE(is_reversed, false);

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Payment Voucher % has no active canonical payment journal', v_pv.voucher_number;
    END IF;

    SELECT id INTO v_pc_account
    FROM public.chart_of_accounts
    WHERE code = '1102' AND is_header = false AND is_active = true
    LIMIT 1;

    IF v_pc_account IS NULL THEN
      RAISE EXCEPTION 'Active Petty Cash GL account 1102 is missing';
    END IF;

    SELECT
      COALESCE(sum(l.debit), 0),
      COALESCE(sum(l.credit), 0),
      COALESCE(sum(l.transaction_credit), 0)
    INTO v_pc_debit, v_pc_credit, v_pc_transaction_credit
    FROM public.journal_entry_lines l
    WHERE l.journal_entry_id = v_je.id
      AND l.account_id = v_pc_account;

    IF v_pc_debit > 0.01
       OR abs(v_pc_credit - round(NEW.amount * COALESCE(NULLIF(v_pv.exchange_rate, 0), 1), 2)) > 0.01
       OR abs(v_pc_transaction_credit - NEW.amount) > 0.01 THEN
      RAISE EXCEPTION 'Payment Voucher % journal does not credit Petty Cash GL 1102 for the transaction amount',
        v_pv.voucher_number USING ERRCODE = 'check_violation';
    END IF;

    RETURN NEW;
  END IF;

  IF NEW.fund_transfer_id IS NOT NULL THEN
    SELECT * INTO v_ft FROM public.fund_transfers WHERE id=NEW.fund_transfer_id FOR SHARE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Petty Cash % references missing fund transfer',NEW.id; END IF;
    IF NEW.transaction_type <> 'withdraw' OR v_ft.to_account_type <> 'petty_cash'
       OR abs(NEW.amount-COALESCE(v_ft.to_amount,v_ft.amount)) > 0.01 THEN
      RAISE EXCEPTION 'Petty Cash % amount/direction does not match Fund Transfer %',NEW.id,v_ft.transfer_number USING ERRCODE='check_violation';
    END IF;
  END IF;

  SELECT id INTO v_pc_account FROM public.chart_of_accounts WHERE code='1102' AND is_header=false AND is_active=true LIMIT 1;
  SELECT id INTO v_inv_account FROM public.chart_of_accounts WHERE code='1130' AND is_header=false AND is_active=true LIMIT 1;

  IF NEW.approval_status='approved' AND COALESCE(NEW.source,'') NOT LIKE 'historical_expense:%'
     AND NEW.transaction_type='expense' THEN
    SELECT je.* INTO v_je FROM public.journal_entries je
     WHERE je.source_module='petty_cash' AND je.reference_id=NEW.id AND je.is_posted AND NOT COALESCE(je.is_reversed,false);
    IF NOT FOUND THEN RAISE EXCEPTION 'Approved Petty Cash expense % has no active canonical journal',NEW.transaction_number; END IF;
    SELECT COALESCE(sum(l.debit),0),COALESCE(sum(l.credit),0) INTO v_pc_debit,v_pc_credit
      FROM public.journal_entry_lines l WHERE l.journal_entry_id=v_je.id AND l.account_id=v_pc_account;
    IF abs(v_pc_credit-NEW.amount)>0.01 OR v_pc_debit>0.01 THEN
      RAISE EXCEPTION 'Petty Cash expense % journal amount/direction mismatch',NEW.transaction_number USING ERRCODE='check_violation';
    END IF;
    v_expense_account:=public.get_expense_account_id(NEW.expense_category);
    IF NOT EXISTS (
      SELECT 1 FROM public.journal_entry_lines l
      WHERE l.journal_entry_id=v_je.id
        AND l.account_id=v_expense_account
        AND abs(l.debit-NEW.amount)<=0.01
        AND l.credit=0
    ) AND NOT EXISTS (
      SELECT 1
      FROM public.journal_entries rj
      JOIN public.journal_entry_lines rl ON rl.journal_entry_id = rj.id
      WHERE rj.source_module = 'petty_cash_landed_cost_reclass'
        AND rj.reference_id = NEW.id
        AND rj.is_posted = true
        AND NOT COALESCE(rj.is_reversed, false)
        AND NOT COALESCE(rj.is_cancelled, false)
        AND rl.account_id IN (v_expense_account, v_inv_account)
        AND abs(rl.debit - NEW.amount) <= 0.01
        AND rl.credit = 0
    ) THEN
      RAISE EXCEPTION 'Petty Cash expense % journal account/category mismatch',NEW.transaction_number USING ERRCODE='check_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$function$;

CREATE TABLE IF NOT EXISTS public.historical_layer_cogs_reconciliations (
  sales_invoice_item_id uuid PRIMARY KEY REFERENCES public.sales_invoice_items(id) ON DELETE CASCADE,
  sales_invoice_id uuid NOT NULL REFERENCES public.sales_invoices(id) ON DELETE CASCADE,
  batch_id uuid NOT NULL REFERENCES public.batches(id) ON DELETE CASCADE,
  journal_entry_id uuid NOT NULL REFERENCES public.journal_entries(id) ON DELETE CASCADE,
  old_cogs numeric(18,2) NOT NULL,
  new_cogs numeric(18,2) NOT NULL,
  delta numeric(18,2) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE OR REPLACE FUNCTION public.calculate_container_landed_cost_pool(p_container_id uuid)
 RETURNS numeric
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_expenses numeric := 0;
  v_petty    numeric := 0;
  v_legacy   numeric := 0;
BEGIN
  -- Shared expenses linked to this container (excluding pib_import, which is allocated
  -- directly to duty-bearing batches).
  SELECT COALESCE(SUM(
    public.calculate_expense_landed_cost_amount(
      fe.expense_category,
      fe.amount,
      fe.ppn_amount,
      fe.stamp_duty_amount,
      fe.broker_items,
      fe.pib_bm_amount,
      fe.include_in_landed_cost,
      fe.approval_status,
      COALESCE(fe.expense_date, fe.created_at::date, CURRENT_DATE)
    )
  ), 0)
  INTO v_expenses
  FROM public.finance_expenses fe
  WHERE fe.import_container_id = p_container_id
    AND fe.expense_category <> 'pib_import'
    AND fe.include_in_landed_cost = true
    AND fe.approval_status = 'approved';

  -- Petty-cash expense transactions linked to this container using the same authoritative
  -- landed-cost calculator (never double-counted if linked to an approved, included FE).
  SELECT COALESCE(SUM(
    public.calculate_expense_landed_cost_amount(
      COALESCE(pct.expense_category, pct.transaction_type),
      pct.amount,
      0,
      0,
      NULL,
      0,
      pct.include_in_landed_cost,
      pct.approval_status,
      COALESCE(pct.transaction_date, pct.created_at::date, CURRENT_DATE)
    )
  ), 0)
  INTO v_petty
  FROM public.petty_cash_transactions pct
  WHERE pct.import_container_id = p_container_id
    AND pct.transaction_type = 'expense'
    AND pct.include_in_landed_cost = true
    AND pct.approval_status = 'approved'
    AND (
      pct.finance_expense_id IS NULL
      OR NOT EXISTS (
        SELECT 1
        FROM public.finance_expenses fe2
        WHERE fe2.id = pct.finance_expense_id
          AND fe2.import_container_id = p_container_id
          AND fe2.include_in_landed_cost = true
          AND fe2.approval_status = 'approved'
      )
    );

  -- Legacy other_import_costs: only for pre-cutover containers (< 2026-11-27)
  SELECT CASE
           WHEN COALESCE(ic.import_date, ic.created_at::date, CURRENT_DATE) < DATE '2026-11-27'
           THEN COALESCE(ic.other_import_costs, 0)
           ELSE 0
         END
  INTO v_legacy
  FROM public.import_containers ic
  WHERE ic.id = p_container_id;

  RETURN COALESCE(v_expenses, 0) + COALESCE(v_petty, 0) + COALESCE(v_legacy, 0);
END;
$function$;

CREATE OR REPLACE FUNCTION public.reallocate_container_costs(p_container_id uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_container record;
  v_shared_pool numeric;
  v_total_alloc_basis numeric := 0;
  v_method text;
  l record;
  v_batch_id uuid;
  v_batch_rec record;
  v_batch_cost numeric;
  v_batch_duty_total numeric;
  v_batch_layer_qty_sum numeric;
  v_batch_duty_alloc_sum numeric := 0;
  v_curr_batch_id uuid := NULL;
  v_last_layer_in_batch uuid;
  v_layer_duty numeric;
  v_layer_shared numeric;
  v_total_landed numeric;
  v_affected_batches uuid[] := ARRAY[]::uuid[];
  v_pre_unit_costs jsonb := '{}'::jsonb;
  total_val numeric;
  batch_cost numeric;
  v_new_unit_cost numeric;
  v_new_landed_unit_cost numeric;
  v_new_alloc numeric;
  v_old_unit_cost numeric;
  v_authorized_locked_recalc boolean := false;
BEGIN
  IF auth.role() = 'anon' THEN
    RAISE EXCEPTION 'Not authenticated' USING ERRCODE = '42501';
  ELSIF auth.role() = 'authenticated'
    AND NOT public.inventory_v1_actor_allowed(ARRAY['admin', 'accounts', 'warehouse']::text[]) THEN
    RAISE EXCEPTION 'Permission denied: role cannot reallocate container costs' USING ERRCODE = '42501';
  END IF;

  -- Authorized callers (admin/accounts/warehouse, service/postgres, or explicit session flag)
  -- may recalculate locked batches while keeping cost_locked = true and logging to audit_logs.
  v_authorized_locked_recalc := (
    COALESCE(current_setting('app.allow_locked_cost_recalc', true), 'off') = 'on'
    OR auth.role() IS NULL
    OR auth.role() IN ('service_role', 'postgres')
    OR public.inventory_v1_actor_allowed(ARRAY['admin', 'accounts', 'warehouse']::text[])
  );

  PERFORM pg_advisory_xact_lock(hashtext('reallocate_container:' || p_container_id::text));

  SELECT id, allocation_method, import_date, created_at INTO v_container
    FROM public.import_containers
   WHERE id = p_container_id;

  IF NOT FOUND THEN RETURN; END IF;

  v_shared_pool := public.calculate_container_landed_cost_pool(p_container_id);
  v_method := COALESCE(v_container.allocation_method, 'invoice_value');

  UPDATE public.purchase_batch_cost_layers cl
     SET import_container_id = p_container_id
   WHERE cl.import_container_id IS NULL
     AND cl.batch_id IN (
       SELECT b.id FROM public.batches b WHERE b.import_container_id = p_container_id
     );

  IF EXISTS (SELECT 1 FROM public.purchase_batch_cost_layers WHERE import_container_id = p_container_id) THEN
    SELECT COALESCE(jsonb_object_agg(b.id::text, ROUND(COALESCE(b.cost_per_unit, b.landed_cost_per_unit, 0), 8)), '{}'::jsonb)
      INTO v_pre_unit_costs
      FROM public.batches b
     WHERE b.id IN (
       SELECT DISTINCT cl.batch_id FROM public.purchase_batch_cost_layers cl WHERE cl.import_container_id = p_container_id
     );

    PERFORM set_config('app.defer_cogs_propagation', 'on', true);
    BEGIN
      IF v_method = 'quantity' THEN
        SELECT COALESCE(SUM(quantity), 0) INTO v_total_alloc_basis
          FROM public.purchase_batch_cost_layers
         WHERE import_container_id = p_container_id;
      ELSE
        SELECT COALESCE(SUM(
          COALESCE(NULLIF(cl.functional_unit_cost, 0), b.import_price, 0) * cl.quantity
        ), 0) INTO v_total_alloc_basis
          FROM public.purchase_batch_cost_layers cl
          JOIN public.batches b ON b.id = cl.batch_id
         WHERE cl.import_container_id = p_container_id;
      END IF;

      FOR l IN
        SELECT cl.id, cl.batch_id, cl.quantity, cl.landed_cost_amount AS existing_landed_cost_amount,
               COALESCE(NULLIF(cl.functional_unit_cost, 0), b.import_price, 0) AS functional_unit_cost,
               COALESCE(NULLIF(b.actual_duty_charges, 0), COALESCE(b.duty_charges, 0) * COALESCE(b.import_quantity, 0), 0) AS batch_total_duty,
               b.exchange_rate_usd_to_idr AS batch_fx,
               COALESCE(b.cost_locked, false) AS cost_locked,
               b.batch_number
          FROM public.purchase_batch_cost_layers cl
          JOIN public.batches b ON b.id = cl.batch_id
         WHERE cl.import_container_id = p_container_id
         ORDER BY cl.batch_id, cl.created_at, cl.id
         FOR UPDATE OF cl
      LOOP
        IF v_curr_batch_id IS DISTINCT FROM l.batch_id THEN
          v_curr_batch_id := l.batch_id;
          v_batch_duty_alloc_sum := 0;
          SELECT COALESCE(SUM(quantity), 0) INTO v_batch_layer_qty_sum
            FROM public.purchase_batch_cost_layers
           WHERE batch_id = l.batch_id AND import_container_id = p_container_id;
          SELECT id INTO v_last_layer_in_batch
            FROM public.purchase_batch_cost_layers
           WHERE batch_id = l.batch_id AND import_container_id = p_container_id
           ORDER BY created_at DESC, id DESC
           LIMIT 1;
        END IF;

        IF v_total_alloc_basis > 0 THEN
          IF v_method = 'quantity' THEN
            v_layer_shared := ROUND(v_shared_pool * (l.quantity / v_total_alloc_basis), 2);
          ELSE
            v_layer_shared := ROUND(v_shared_pool * ((l.functional_unit_cost * l.quantity) / v_total_alloc_basis), 2);
          END IF;
        ELSE
          v_layer_shared := 0;
        END IF;

        v_batch_duty_total := COALESCE(l.batch_total_duty, 0);
        IF v_batch_duty_total > 0 AND v_batch_layer_qty_sum > 0 THEN
          IF l.id = v_last_layer_in_batch THEN
            v_layer_duty := ROUND(GREATEST(v_batch_duty_total - v_batch_duty_alloc_sum, 0), 2);
          ELSE
            v_layer_duty := ROUND(v_batch_duty_total * (l.quantity / v_batch_layer_qty_sum), 2);
            v_batch_duty_alloc_sum := v_batch_duty_alloc_sum + v_layer_duty;
          END IF;
        ELSE
          v_layer_duty := 0;
        END IF;

        v_total_landed := v_layer_duty + v_layer_shared;

        IF l.cost_locked THEN
          IF COALESCE(current_setting('app.allow_locked_cost_skip', true), 'off') = 'on' THEN
            CONTINUE;
          ELSIF NOT v_authorized_locked_recalc
                AND ABS(COALESCE(l.existing_landed_cost_amount, 0) - v_total_landed) > 0.01 THEN
            RAISE EXCEPTION 'Batch % is cost-locked (locked landed cost % vs recalculated %); unlock or use a controlled cost-adjustment workflow before changing linked landed-cost expenses.',
              COALESCE(l.batch_number, l.batch_id::text),
              COALESCE(l.existing_landed_cost_amount, 0),
              v_total_landed
              USING ERRCODE = 'check_violation';
          END IF;
        END IF;

        UPDATE public.purchase_batch_cost_layers
           SET functional_unit_cost = l.functional_unit_cost,
               functional_total_cost = ROUND(l.functional_unit_cost * l.quantity, 2),
               exchange_rate = COALESCE(NULLIF(l.batch_fx, 0), exchange_rate),
               landed_cost_amount = v_total_landed,
               final_functional_unit_cost = ROUND(l.functional_unit_cost + (v_total_landed / NULLIF(l.quantity, 0)), 8)
         WHERE id = l.id;
      END LOOP;

      FOR v_batch_id IN
        SELECT DISTINCT cl.batch_id
          FROM public.purchase_batch_cost_layers cl
         WHERE cl.import_container_id = p_container_id
      LOOP
        SELECT * INTO v_batch_rec FROM public.batches WHERE id = v_batch_id FOR UPDATE;
        IF NOT FOUND THEN CONTINUE; END IF;
        IF COALESCE(v_batch_rec.cost_locked, false)
           AND COALESCE(current_setting('app.allow_locked_cost_skip', true), 'off') = 'on' THEN
          CONTINUE;
        END IF;

        SELECT COALESCE(SUM(quantity * final_functional_unit_cost) / NULLIF(SUM(quantity), 0), 0)
          INTO v_batch_cost
          FROM public.purchase_batch_cost_layers
         WHERE batch_id = v_batch_id;

        v_new_unit_cost := ROUND(v_batch_cost, 8);
        v_new_landed_unit_cost := ROUND(v_batch_cost, 8);
        v_old_unit_cost := COALESCE((v_pre_unit_costs ->> v_batch_id::text)::numeric, 0);

        SELECT COALESCE(SUM(landed_cost_amount), 0) INTO v_new_alloc
          FROM public.purchase_batch_cost_layers
         WHERE batch_id = v_batch_id;

        -- Update costs while preserving cost_locked = true on locked batches.
        UPDATE public.batches b
           SET cost_per_unit = v_new_unit_cost,
               landed_cost_per_unit = v_new_landed_unit_cost,
               final_landed_cost = ROUND(v_batch_cost * COALESCE(import_quantity, 1), 2),
               import_cost_allocated = ROUND(v_new_alloc - COALESCE(NULLIF(b.actual_duty_charges, 0), COALESCE(b.duty_charges, 0) * COALESCE(b.import_quantity, 0), 0), 2),
               updated_at = now()
         WHERE id = v_batch_id;

        IF v_new_unit_cost IS DISTINCT FROM v_old_unit_cost THEN
          v_affected_batches := array_append(v_affected_batches, v_batch_id);
        END IF;
      END LOOP;
    EXCEPTION WHEN OTHERS THEN
      PERFORM set_config('app.defer_cogs_propagation', 'off', true);
      RAISE;
    END;
    PERFORM set_config('app.defer_cogs_propagation', 'off', true);

    FOREACH v_batch_id IN ARRAY v_affected_batches LOOP
      PERFORM public.propagate_batch_cost_change(v_batch_id);
    END LOOP;

    RETURN;
  END IF;

  IF v_method = 'quantity' THEN
    SELECT COALESCE(SUM(COALESCE(import_quantity, 0)), 0)
      INTO total_val
      FROM public.batches
     WHERE import_container_id = p_container_id;
  ELSE
    SELECT COALESCE(SUM(COALESCE(import_price, 0) * COALESCE(import_quantity, 0)), 0)
      INTO total_val
      FROM public.batches
     WHERE import_container_id = p_container_id;
  END IF;

  IF total_val <= 0 THEN RETURN; END IF;

  FOR l IN
    SELECT id, batch_number, import_price, import_quantity, duty_charges, actual_duty_charges,
           freight_charges, other_charges, landed_cost_per_unit, cost_per_unit,
           import_cost_allocated, COALESCE(cost_locked, false) AS cost_locked
      FROM public.batches
     WHERE import_container_id = p_container_id
     FOR UPDATE
  LOOP
    IF v_method = 'quantity' THEN
      batch_cost := v_shared_pool * COALESCE(l.import_quantity, 0) / total_val;
    ELSE
      batch_cost := v_shared_pool * (COALESCE(l.import_price, 0) * COALESCE(l.import_quantity, 0)) / total_val;
    END IF;

    v_new_alloc := ROUND(batch_cost, 2);

    IF l.cost_locked THEN
      IF COALESCE(current_setting('app.allow_locked_cost_skip', true), 'off') = 'on' THEN
        CONTINUE;
      ELSIF NOT v_authorized_locked_recalc
            AND ABS(COALESCE(l.import_cost_allocated, 0) - v_new_alloc) > 0.01 THEN
        RAISE EXCEPTION 'Batch % is cost-locked (locked allocated cost % vs recalculated %); unlock or use a controlled cost-adjustment workflow before changing linked landed-cost expenses.',
          COALESCE(l.batch_number, l.id::text),
          COALESCE(l.import_cost_allocated, 0),
          v_new_alloc
          USING ERRCODE = 'check_violation';
      END IF;
    END IF;

    v_new_unit_cost := ROUND(
      COALESCE(l.import_price, 0)
      + COALESCE(l.duty_charges, 0)
      + COALESCE(l.freight_charges, 0) / NULLIF(l.import_quantity, 0)
      + COALESCE(l.other_charges, 0) / NULLIF(l.import_quantity, 0)
      + batch_cost / NULLIF(l.import_quantity, 0),
      8
    );
    v_new_landed_unit_cost := v_new_unit_cost;
    v_old_unit_cost := ROUND(COALESCE(l.cost_per_unit, l.landed_cost_per_unit, 0), 8);

    UPDATE public.batches
       SET import_cost_allocated = v_new_alloc,
           final_landed_cost = ROUND((COALESCE(l.import_price, 0) + COALESCE(l.duty_charges, 0)) * COALESCE(l.import_quantity, 0) + COALESCE(l.freight_charges, 0) + COALESCE(l.other_charges, 0) + batch_cost, 2),
           landed_cost_per_unit = v_new_unit_cost,
           cost_per_unit = v_new_unit_cost,
           updated_at = now()
     WHERE id = l.id;

    IF v_new_unit_cost IS DISTINCT FROM v_old_unit_cost THEN
      v_affected_batches := array_append(v_affected_batches, l.id);
    END IF;
  END LOOP;

  FOREACH v_batch_id IN ARRAY v_affected_batches LOOP
    PERFORM public.propagate_batch_cost_change(v_batch_id);
  END LOOP;
END;
$function$;

CREATE OR REPLACE FUNCTION public.get_sales_profitability_line_expenses(p_start_date date, p_end_date date)
 RETURNS TABLE(line_id uuid, sales_expense numeric)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
WITH scoped AS MATERIALIZED (
  SELECT sii.id AS line_id,
         sii.delivery_challan_item_id AS dci_id,
         dci.challan_id AS dc_id,
         si.sales_order_id AS so_id,
         ROUND(sii.quantity * sii.unit_price, 2) AS line_sales,
         sii.quantity,
         COALESCE(dci.quantity, 0) AS dci_quantity
  FROM public.sales_invoice_items sii
  JOIN public.sales_invoices si ON si.id = sii.invoice_id
  LEFT JOIN public.delivery_challan_items dci ON dci.id = sii.delivery_challan_item_id
  WHERE si.invoice_date BETWEEN p_start_date AND p_end_date
    AND NOT COALESCE(si.is_draft, false)
    AND COALESCE(si.document_status, 'posted') = 'posted'
    AND NOT (COALESCE(si.notes, '') LIKE '[CANCELLED%' OR LOWER(COALESCE(si.notes, '')) LIKE 'cancelled%')
),
target_dc AS MATERIALIZED (
  SELECT DISTINCT dc_id FROM scoped WHERE dc_id IS NOT NULL
),
target_so AS MATERIALIZED (
  SELECT DISTINCT so_id FROM scoped WHERE so_id IS NOT NULL
),
target_dci AS MATERIALIZED (
  SELECT DISTINCT dci_id FROM scoped WHERE dci_id IS NOT NULL
),
sales_category_keys AS MATERIALIZED (
  SELECT 'delivery_sales' AS category_key
  UNION SELECT 'loading_sales'
  UNION SELECT 'marketing_advertising'
  UNION SELECT 'other_sales'
  UNION SELECT category_key FROM public.expense_categories WHERE category_type = 'sales'
),
eligible_sales_expenses AS MATERIALIZED (
  SELECT fe.id,
         fe.amount,
         fe.delivery_challan_id,
         fe.sales_order_id,
         fe.sales_order_allocations
  FROM public.finance_expenses fe
  JOIN sales_category_keys sck ON sck.category_key = fe.expense_category
  WHERE fe.approval_status = 'approved'
    AND NOT COALESCE(fe.include_in_landed_cost, false)
    AND NOT (
      fe.import_container_id IS NOT NULL
      AND public.is_capitalizable_landed_cost_category(
            fe.expense_category,
            COALESCE(fe.expense_date, fe.created_at::date, CURRENT_DATE)
          )
    )

  UNION ALL

  -- Approved Petty Cash expense records linked to a DO or explicit sales_order_allocations,
  -- excluding FE mirrors AND excluding any import/landed-cost vouchers (e.g. PC-202607-043).
  SELECT pct.id,
         pct.amount,
         pct.delivery_challan_id,
         NULL::uuid AS sales_order_id,
         pct.sales_order_allocations
  FROM public.petty_cash_transactions pct
  WHERE pct.approval_status = 'approved'
    AND pct.transaction_type = 'expense'
    AND pct.finance_expense_id IS NULL
    AND NOT COALESCE(pct.include_in_landed_cost, false)
    AND NOT (
      pct.import_container_id IS NOT NULL
      AND public.is_capitalizable_landed_cost_category(
            COALESCE(pct.expense_category, pct.transaction_type),
            COALESCE(pct.transaction_date, pct.created_at::date, CURRENT_DATE)
          )
    )
    AND NOT EXISTS (
      SELECT 1
      FROM public.finance_expenses fe_pc
      WHERE fe_pc.petty_cash_transaction_id = pct.id
    )
    AND (
      pct.delivery_challan_id IS NOT NULL
      OR (
        pct.sales_order_allocations IS NOT NULL
        AND jsonb_typeof(pct.sales_order_allocations) = 'array'
        AND jsonb_array_length(pct.sales_order_allocations) > 0
      )
    )
),
dci_allocated_expenses AS MATERIALIZED (
  SELECT
    tdci.dci_id,
    SUM(COALESCE((alloc.elem->>'allocated_amount')::numeric, 0)) AS total_allocated_expense
  FROM (
    SELECT sales_order_allocations
    FROM eligible_sales_expenses
    WHERE sales_order_allocations IS NOT NULL
      AND jsonb_typeof(sales_order_allocations) = 'array'
      AND jsonb_array_length(sales_order_allocations) > 0
  ) ee,
  LATERAL jsonb_array_elements(ee.sales_order_allocations) AS alloc(elem)
  JOIN target_dci tdci ON tdci.dci_id = CASE
    WHEN (alloc.elem->>'delivery_challan_item_id') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    THEN (alloc.elem->>'delivery_challan_item_id')::uuid
    ELSE NULL
  END
  GROUP BY tdci.dci_id
),
dc_totals AS MATERIALIZED (
  SELECT dci.challan_id AS dc_id,
         SUM(ROUND(sii.quantity * sii.unit_price, 2)) AS total_sales,
         SUM(sii.quantity) AS total_qty
  FROM target_dc tdc
  JOIN public.delivery_challan_items dci ON dci.challan_id = tdc.dc_id
  JOIN public.sales_invoice_items sii ON sii.delivery_challan_item_id = dci.id
  JOIN public.sales_invoices si ON si.id = sii.invoice_id
  WHERE NOT COALESCE(si.is_draft, false)
    AND COALESCE(si.document_status, 'posted') = 'posted'
    AND NOT (COALESCE(si.notes, '') LIKE '[CANCELLED%' OR LOWER(COALESCE(si.notes, '')) LIKE 'cancelled%')
  GROUP BY dci.challan_id
),
dc_expenses AS MATERIALIZED (
  SELECT ee.delivery_challan_id AS dc_id,
         SUM(ee.amount) AS total_expense
  FROM target_dc tdc
  JOIN eligible_sales_expenses ee ON ee.delivery_challan_id = tdc.dc_id
  WHERE (
    ee.sales_order_allocations IS NULL
    OR ee.sales_order_allocations = '[]'::jsonb
    OR jsonb_typeof(ee.sales_order_allocations) != 'array'
    OR jsonb_array_length(ee.sales_order_allocations) = 0
  )
  GROUP BY ee.delivery_challan_id
),
so_totals AS MATERIALIZED (
  SELECT si.sales_order_id AS so_id,
         SUM(ROUND(sii.quantity * sii.unit_price, 2)) AS total_sales,
         SUM(sii.quantity) AS total_qty
  FROM target_so tso
  JOIN public.sales_invoices si ON si.sales_order_id = tso.so_id
  JOIN public.sales_invoice_items sii ON sii.invoice_id = si.id
  WHERE NOT COALESCE(si.is_draft, false)
    AND COALESCE(si.document_status, 'posted') = 'posted'
    AND NOT (COALESCE(si.notes, '') LIKE '[CANCELLED%' OR LOWER(COALESCE(si.notes, '')) LIKE 'cancelled%')
  GROUP BY si.sales_order_id
),
so_allocated_expenses AS MATERIALIZED (
  SELECT
    tso.so_id,
    SUM(COALESCE((alloc.elem->>'allocated_amount')::numeric, 0)) AS total_allocated_expense
  FROM (
    SELECT sales_order_allocations
    FROM eligible_sales_expenses
    WHERE sales_order_allocations IS NOT NULL
      AND jsonb_typeof(sales_order_allocations) = 'array'
      AND jsonb_array_length(sales_order_allocations) > 0
  ) ee,
  LATERAL jsonb_array_elements(ee.sales_order_allocations) AS alloc(elem)
  JOIN target_so tso ON tso.so_id = CASE
    WHEN COALESCE(alloc.elem->>'delivery_challan_item_id', '') = ''
     AND (alloc.elem->>'sales_order_id') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    THEN (alloc.elem->>'sales_order_id')::uuid
    ELSE NULL
  END
  GROUP BY tso.so_id
),
so_direct_expenses AS MATERIALIZED (
  SELECT ee.sales_order_id AS so_id,
         SUM(ee.amount) AS total_expense
  FROM target_so tso
  JOIN eligible_sales_expenses ee ON ee.sales_order_id = tso.so_id
  WHERE ee.delivery_challan_id IS NULL
    AND (
      ee.sales_order_allocations IS NULL
      OR ee.sales_order_allocations = '[]'::jsonb
      OR jsonb_typeof(ee.sales_order_allocations) != 'array'
      OR jsonb_array_length(ee.sales_order_allocations) = 0
    )
  GROUP BY ee.sales_order_id
)
SELECT
  s.line_id,
  ROUND(
    COALESCE(
      CASE WHEN s.dci_quantity > 0 AND dcia.total_allocated_expense IS NOT NULL
           THEN (s.quantity / s.dci_quantity) * dcia.total_allocated_expense
           ELSE 0 END, 0
    ) +
    COALESCE(
      CASE WHEN COALESCE(dct.total_sales, 0) > 0 THEN (s.line_sales / dct.total_sales) * dce.total_expense
           WHEN COALESCE(dct.total_qty, 0) > 0 THEN (s.quantity / dct.total_qty) * dce.total_expense
           ELSE 0 END, 0
    ) +
    COALESCE(
      CASE WHEN COALESCE(sot.total_sales, 0) > 0 THEN (s.line_sales / sot.total_sales) * soa.total_allocated_expense
           WHEN COALESCE(sot.total_qty, 0) > 0 THEN (s.quantity / sot.total_qty) * soa.total_allocated_expense
           ELSE 0 END, 0
    ) +
    COALESCE(
      CASE WHEN COALESCE(sot.total_sales, 0) > 0 THEN (s.line_sales / sot.total_sales) * sod.total_expense
           WHEN COALESCE(sot.total_qty, 0) > 0 THEN (s.quantity / sot.total_qty) * sod.total_expense
           ELSE 0 END, 0
    ),
    2
  ) AS sales_expense
FROM scoped s
LEFT JOIN dci_allocated_expenses dcia ON dcia.dci_id = s.dci_id
LEFT JOIN dc_totals dct ON dct.dc_id = s.dc_id
LEFT JOIN dc_expenses dce ON dce.dc_id = s.dc_id
LEFT JOIN so_totals sot ON sot.so_id = s.so_id
LEFT JOIN so_allocated_expenses soa ON soa.so_id = s.so_id
LEFT JOIN so_direct_expenses sod ON sod.so_id = s.so_id;
$function$;

CREATE OR REPLACE FUNCTION public.propagate_batch_cost_change(p_batch_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_batch public.batches%ROWTYPE;
  v_layer_count integer;
  v_inv record;
  v_item record;
  v_layer record;
  v_target_item_cogs numeric;
  v_batch_posted_gl numeric;
  v_inv_delta numeric;
  v_je_id uuid;
  v_cogs_je_line_id uuid;
  v_je_number text;
  v_entry_date date;
  v_period_id uuid;
  v_period_status text;
  v_source_module text;
  v_description text;
  v_base_ref_num text;
  v_ref_num text;
  v_counter integer;
  v_cogs_account_id uuid;
  v_inventory_account_id uuid;
  v_line_number integer;
  v_adjusted_invoices_count integer := 0;
  v_adjusted_items_count integer := 0;
  v_total_delta_posted numeric := 0;
  v_rem_to_consume numeric;
  v_layer_consume numeric;
  v_item_fifo_cogs numeric;
  v_item_layer_alloc jsonb;
  v_inv_item_changes jsonb;
  v_chg jsonb;
BEGIN
  IF current_setting('app.in_cogs_propagation', true) = 'on' THEN
    RETURN jsonb_build_object('success', true, 'message', 'Propagation already active in current session');
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('propagate_batch_cost:' || p_batch_id::text));
  PERFORM set_config('app.in_cogs_propagation', 'on', true);

  SELECT * INTO v_batch FROM public.batches WHERE id = p_batch_id FOR UPDATE;
  IF NOT FOUND THEN
    PERFORM set_config('app.in_cogs_propagation', 'off', true);
    RETURN jsonb_build_object('success', false, 'error', 'Batch not found');
  END IF;

  -- This replay is receipt-layer FIFO. Until returned stock is reintroduced at its
  -- return date, refuse any batch with a physical return followed by another sale.
  IF EXISTS (
    SELECT 1
    FROM public.credit_notes cn
    JOIN public.credit_note_items cni ON cni.credit_note_id = cn.id
    JOIN public.sales_invoice_items later_sii ON later_sii.batch_id = cni.batch_id
    JOIN public.sales_invoices later_si ON later_si.id = later_sii.invoice_id
    WHERE cni.batch_id = p_batch_id
      AND cn.status = 'approved'
      AND COALESCE(cn.credit_note_type, 'physical_return') = 'physical_return'
      AND later_si.invoice_date >= cn.credit_note_date
      AND NOT COALESCE(later_si.is_draft, false)
      AND public.is_reportable_sales_invoice(later_si.document_status, later_si.is_draft, later_si.notes)
  ) THEN
    PERFORM set_config('app.in_cogs_propagation', 'off', true);
    RAISE EXCEPTION 'FIFO propagation blocked for batch %: approved physical return precedes a later sale; return-aware FIFO allocation is required',
      v_batch.batch_number
      USING ERRCODE = 'P0001';
  END IF;

  SELECT id INTO v_cogs_account_id FROM public.chart_of_accounts WHERE code = '5100' LIMIT 1;
  SELECT id INTO v_inventory_account_id FROM public.chart_of_accounts WHERE code = '1130' LIMIT 1;
  IF v_cogs_account_id IS NULL OR v_inventory_account_id IS NULL THEN
    PERFORM set_config('app.in_cogs_propagation', 'off', true);
    RAISE EXCEPTION 'Missing COGS (5100) or Inventory (1130) account in chart_of_accounts';
  END IF;

  DROP TABLE IF EXISTS tmp_batch_fifo_layers;
  CREATE TEMP TABLE tmp_batch_fifo_layers ON COMMIT DROP AS
    SELECT
      pbcl.id AS layer_id,
      pbcl.quantity AS original_qty,
      pbcl.quantity AS remaining_qty,
      COALESCE(pbcl.final_functional_unit_cost, pbcl.functional_unit_cost) AS unit_cost,
      pbcl.import_container_id,
      pi.invoice_number AS pi_number,
      COALESCE(pira.received_at, pi.invoice_date::timestamp, pbcl.created_at) AS receipt_date
    FROM public.purchase_batch_cost_layers pbcl
    LEFT JOIN public.purchase_invoices pi ON pi.id = pbcl.purchase_invoice_id
    LEFT JOIN public.purchase_invoice_receiving_allocations pira ON pira.id = pbcl.receiving_allocation_id
    WHERE pbcl.batch_id = p_batch_id
    ORDER BY receipt_date ASC, pbcl.id ASC;

  SELECT COUNT(*) INTO v_layer_count FROM tmp_batch_fifo_layers;

  FOR v_inv IN
    SELECT DISTINCT si.id, si.invoice_number, si.invoice_date, si.customer_id, si.created_by
      FROM public.sales_invoices si
     WHERE NOT COALESCE(si.is_draft, false)
       AND public.is_reportable_sales_invoice(si.document_status, si.is_draft, si.notes)
       AND (
         EXISTS (
           SELECT 1 FROM public.sales_invoice_items sii
            WHERE sii.invoice_id = si.id AND sii.batch_id = p_batch_id
         )
         OR EXISTS (
           SELECT 1
             FROM public.journal_entries je
             JOIN public.journal_entry_lines jel ON jel.journal_entry_id = je.id
             JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
            WHERE je.reference_id = si.id
              AND jel.batch_id = p_batch_id
              AND coa.code = '5100'
              AND je.is_posted = true
              AND NOT COALESCE(je.is_reversed, false)
              AND NOT COALESCE(je.is_cancelled, false)
         )
       )
     ORDER BY si.invoice_date ASC, si.id ASC
  LOOP
    PERFORM pg_advisory_xact_lock(hashtext('propagate_invoice_cogs:' || v_inv.id::text));
    PERFORM 1 FROM public.sales_invoices WHERE id = v_inv.id FOR UPDATE;
    v_inv_item_changes := '[]'::jsonb;

    FOR v_item IN
      SELECT sii.id, sii.product_id, sii.quantity,
             COALESCE(sii.cogs_total_cost, 0) AS old_cogs,
             COALESCE(sii.cogs_unit_cost, 0) AS old_cogs_unit_cost
        FROM public.sales_invoice_items sii
       WHERE sii.invoice_id = v_inv.id
         AND sii.batch_id = p_batch_id
       ORDER BY sii.id
    LOOP
      v_rem_to_consume := COALESCE(v_item.quantity, 0);
      v_item_fifo_cogs := 0;
      v_item_layer_alloc := '[]'::jsonb;

      IF v_layer_count > 0 THEN
        FOR v_layer IN
          SELECT * FROM tmp_batch_fifo_layers
           WHERE remaining_qty > 0.00001
           ORDER BY receipt_date ASC, layer_id ASC
        LOOP
          EXIT WHEN v_rem_to_consume <= 0.00001;
          v_layer_consume := LEAST(v_layer.remaining_qty, v_rem_to_consume);
          v_item_fifo_cogs := v_item_fifo_cogs + (v_layer_consume * v_layer.unit_cost);

          UPDATE tmp_batch_fifo_layers
             SET remaining_qty = remaining_qty - v_layer_consume
           WHERE layer_id = v_layer.layer_id;

          v_item_layer_alloc := v_item_layer_alloc || jsonb_build_object(
            'layer_id', v_layer.layer_id,
            'pi_number', v_layer.pi_number,
            'receipt_date', v_layer.receipt_date,
            'consumed_qty', v_layer_consume,
            'unit_cost', v_layer.unit_cost,
            'cost', ROUND(v_layer_consume * v_layer.unit_cost, 2)
          );

          v_rem_to_consume := v_rem_to_consume - v_layer_consume;
        END LOOP;

        IF v_rem_to_consume > 0.00001 THEN
          RAISE EXCEPTION 'Insufficient FIFO layer quantity for batch % on invoice % (shortage: %)',
            v_batch.batch_number, v_inv.invoice_number, ROUND(v_rem_to_consume, 4)
            USING ERRCODE = 'P0001';
        END IF;
      ELSE
        v_item_fifo_cogs := v_rem_to_consume * COALESCE(v_batch.landed_cost_per_unit, v_batch.cost_per_unit, 0);
      END IF;

      v_target_item_cogs := ROUND(v_item_fifo_cogs, 2);

      -- Preserve an audited recovery: when this line's original cost, quantity,
      -- and recalculated layer target have not changed, do not re-create a cancelled
      -- 2026-11-30 propagation entry.
      IF COALESCE(v_item.quantity, 0) > 0 AND EXISTS (
        SELECT 1
        FROM public.cogs_trueup_allocations cta
        JOIN public.journal_entries prior_je ON prior_je.id = cta.journal_entry_id
        WHERE cta.sales_invoice_item_id = v_item.id
          AND cta.batch_id = p_batch_id
          AND prior_je.source_module = 'sales_invoice_cogs_adjustment'
          AND prior_je.is_posted = true
          AND (COALESCE(prior_je.is_cancelled, false) OR COALESCE(prior_je.is_reversed, false))
          AND prior_je.cancellation_reason LIKE 'Audited rollback of the 2026-11-30 bulk FIFO propagation.%'
          AND ROUND(COALESCE(cta.original_unit_cost, 0), 2) = ROUND(COALESCE(v_item.old_cogs_unit_cost, 0), 2)
          AND ABS(COALESCE(cta.quantity_sold, 0) - COALESCE(v_item.quantity, 0)) <= 0.00001
          AND ROUND(COALESCE(cta.corrected_unit_cost, 0), 4) =
              ROUND(v_target_item_cogs / NULLIF(v_item.quantity, 0), 4)
      ) THEN
        v_target_item_cogs := ROUND(v_item.old_cogs, 2);
      END IF;

      IF v_target_item_cogs IS DISTINCT FROM ROUND(v_item.old_cogs, 2) THEN
        UPDATE public.sales_invoice_items
           SET cogs_unit_cost = CASE WHEN v_item.quantity > 0 THEN ROUND(v_target_item_cogs / v_item.quantity, 4) ELSE 0 END,
               cogs_total_cost = v_target_item_cogs,
               cogs_layer_allocations = v_item_layer_alloc
         WHERE id = v_item.id;
        v_adjusted_items_count := v_adjusted_items_count + 1;

        v_inv_item_changes := v_inv_item_changes || jsonb_build_object(
          'sales_invoice_item_id', v_item.id,
          'product_id', v_item.product_id,
          'quantity', v_item.quantity,
          'old_cogs', ROUND(v_item.old_cogs, 2),
          'new_cogs', v_target_item_cogs,
          'delta', ROUND(v_target_item_cogs - v_item.old_cogs, 2),
          'layer_allocations', v_item_layer_alloc
        );
      END IF;
    END LOOP;

    IF jsonb_array_length(v_inv_item_changes) > 0 THEN
      SELECT ROUND(COALESCE(SUM((elem->>'delta')::numeric), 0), 2)
        INTO v_inv_delta
        FROM jsonb_array_elements(v_inv_item_changes) elem;
    ELSIF NOT EXISTS (
      SELECT 1 FROM public.sales_invoice_items sii_rem
       WHERE sii_rem.invoice_id = v_inv.id AND sii_rem.batch_id = p_batch_id
    ) THEN
      SELECT COALESCE(SUM(jel.debit - jel.credit), 0)
        INTO v_batch_posted_gl
        FROM public.journal_entries je
        JOIN public.journal_entry_lines jel ON jel.journal_entry_id = je.id
        JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
       WHERE je.reference_id = v_inv.id
         AND jel.batch_id = p_batch_id
         AND coa.code = '5100'
         AND je.is_posted = true
         AND NOT COALESCE(je.is_reversed, false)
         AND NOT COALESCE(je.is_cancelled, false);

      v_batch_posted_gl := v_batch_posted_gl + COALESCE((
        SELECT SUM(cta.allocated_amount)
          FROM public.cogs_trueup_allocations cta
          JOIN public.journal_entries je ON je.id = cta.journal_entry_id
         WHERE cta.sales_invoice_id = v_inv.id
           AND cta.batch_id = p_batch_id
           AND je.source_module = 'cogs_landed_cost_trueup'
           AND je.is_posted = true
           AND NOT COALESCE(je.is_reversed, false)
           AND NOT COALESCE(je.is_cancelled, false)
      ), 0);

      v_inv_delta := ROUND(0 - v_batch_posted_gl, 2);
    ELSE
      -- No line cost changed in this batch. Do not reconcile the whole invoice
      -- from a batch-scoped trigger or post a duplicate invoice-wide adjustment.
      v_inv_delta := 0;
    END IF;

    IF ABS(v_inv_delta) >= 0.01 THEN
      SELECT ap.id, ap.status INTO v_period_id, v_period_status
        FROM public.accounting_periods ap
       WHERE ap.start_date <= v_inv.invoice_date AND ap.end_date >= v_inv.invoice_date
       ORDER BY ap.start_date DESC LIMIT 1;

      IF v_period_status = 'open' AND v_period_id IS NOT NULL THEN
        v_entry_date := v_inv.invoice_date;
      ELSE
        v_entry_date := CURRENT_DATE;
        SELECT ap.id INTO v_period_id
          FROM public.accounting_periods ap
         WHERE ap.status = 'open'
           AND ap.start_date <= v_entry_date
           AND ap.end_date >= v_entry_date
         ORDER BY ap.start_date DESC LIMIT 1;

        IF v_period_id IS NULL THEN
          RAISE EXCEPTION 'Cannot post COGS adjustment for closed-period invoice %: no open accounting period exists for %',
            v_inv.invoice_number, v_entry_date
            USING ERRCODE = 'P0001';
        END IF;
      END IF;

      v_source_module := 'sales_invoice_cogs_adjustment';
      v_description := 'FIFO COGS True-Up: ' || v_inv.invoice_number || ' (Batch ' || v_batch.batch_number || ')';
      v_base_ref_num := v_inv.invoice_number || '-FIFO-ADJ';
      v_ref_num := v_base_ref_num;
      v_counter := 2;
      WHILE EXISTS (
        SELECT 1 FROM public.journal_entries
         WHERE source_module = v_source_module
           AND reference_number = v_ref_num
      ) LOOP
        v_ref_num := v_base_ref_num || '-' || v_counter;
        v_counter := v_counter + 1;
      END LOOP;

      v_je_number := public.next_journal_entry_number();

      INSERT INTO public.journal_entries (
        entry_number, entry_date, period_id, source_module, reference_id, reference_number,
        description, total_debit, total_credit, is_posted, posted_by, created_by
      ) VALUES (
        v_je_number, v_entry_date, v_period_id, v_source_module, v_inv.id, v_ref_num,
        v_description, ABS(v_inv_delta), ABS(v_inv_delta),
        true, COALESCE(auth.uid(), v_inv.created_by), COALESCE(auth.uid(), v_inv.created_by)
      ) RETURNING id INTO v_je_id;

      v_line_number := 1;
      IF v_inv_delta > 0 THEN
        INSERT INTO public.journal_entry_lines (
          journal_entry_id, line_number, account_id, description, debit, credit,
          customer_id, batch_id
        ) VALUES (
          v_je_id, v_line_number, v_cogs_account_id,
          'FIFO COGS adjustment - ' || v_inv.invoice_number, v_inv_delta, 0,
          v_inv.customer_id, p_batch_id
        ) RETURNING id INTO v_cogs_je_line_id;
        v_line_number := v_line_number + 1;

        INSERT INTO public.journal_entry_lines (
          journal_entry_id, line_number, account_id, description, debit, credit,
          customer_id, batch_id
        ) VALUES (
          v_je_id, v_line_number, v_inventory_account_id,
          'FIFO Inventory revaluation - ' || v_inv.invoice_number, 0, v_inv_delta,
          v_inv.customer_id, p_batch_id
        );
      ELSE
        INSERT INTO public.journal_entry_lines (
          journal_entry_id, line_number, account_id, description, debit, credit,
          customer_id, batch_id
        ) VALUES (
          v_je_id, v_line_number, v_inventory_account_id,
          'FIFO Inventory revaluation (downward) - ' || v_inv.invoice_number, ABS(v_inv_delta), 0,
          v_inv.customer_id, p_batch_id
        );
        v_line_number := v_line_number + 1;

        INSERT INTO public.journal_entry_lines (
          journal_entry_id, line_number, account_id, description, debit, credit,
          customer_id, batch_id
        ) VALUES (
          v_je_id, v_line_number, v_cogs_account_id,
          'FIFO COGS adjustment (downward) - ' || v_inv.invoice_number, 0, ABS(v_inv_delta),
          v_inv.customer_id, p_batch_id
        ) RETURNING id INTO v_cogs_je_line_id;
      END IF;

      -- Record item- and batch-level true-up allocation linked to this journal
      FOR v_chg IN SELECT * FROM jsonb_array_elements(v_inv_item_changes) LOOP
        INSERT INTO public.cogs_trueup_allocations (
          journal_entry_id, journal_entry_line_id, import_container_id,
          batch_id, sales_invoice_item_id, sales_invoice_id, product_id,
          allocated_amount, allocation_basis, original_unit_cost, corrected_unit_cost,
          quantity_sold, layer_allocations
        ) VALUES (
          v_je_id,
          v_cogs_je_line_id,
          v_batch.import_container_id,
          p_batch_id,
          (v_chg->>'sales_invoice_item_id')::uuid,
          v_inv.id,
          (v_chg->>'product_id')::uuid,
          (v_chg->>'delta')::numeric,
          'fifo_layer_propagation',
          CASE WHEN COALESCE((v_chg->>'quantity')::numeric, 0) > 0
            THEN ROUND((v_chg->>'old_cogs')::numeric / (v_chg->>'quantity')::numeric, 4)
            ELSE 0 END,
          CASE WHEN COALESCE((v_chg->>'quantity')::numeric, 0) > 0
            THEN ROUND((v_chg->>'new_cogs')::numeric / (v_chg->>'quantity')::numeric, 4)
            ELSE 0 END,
          (v_chg->>'quantity')::numeric,
          COALESCE(v_chg->'layer_allocations', '[]'::jsonb)
        );
      END LOOP;

      v_adjusted_invoices_count := v_adjusted_invoices_count + 1;
      v_total_delta_posted := v_total_delta_posted + v_inv_delta;
    END IF;
  END LOOP;

  PERFORM set_config('app.in_cogs_propagation', 'off', true);

  RETURN jsonb_build_object(
    'success', true,
    'batch_id', p_batch_id,
    'batch_number', v_batch.batch_number,
    'adjusted_invoices_count', v_adjusted_invoices_count,
    'adjusted_items_count', v_adjusted_items_count,
    'total_delta_posted', v_total_delta_posted
  );
EXCEPTION WHEN OTHERS THEN
  PERFORM set_config('app.in_cogs_propagation', 'off', true);
  RAISE;
END;
$function$;

CREATE OR REPLACE FUNCTION public.get_sales_profitability_summary(p_start_date date, p_end_date date)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_result jsonb;
BEGIN
  IF auth.role() <> 'service_role'
     AND current_user <> 'service_role'
     AND session_user <> 'postgres'
     AND NOT (SELECT rolsuper FROM pg_roles WHERE rolname = session_user) THEN
    IF auth.uid() IS NULL THEN
      RAISE EXCEPTION 'Not authenticated';
    END IF;
    IF NOT EXISTS (
      SELECT 1
      FROM public.user_profiles
      WHERE id = auth.uid()
        AND is_active = true
        AND role IN ('admin', 'accounts', 'auditor_ca', 'manager')
    ) THEN
      RAISE EXCEPTION 'Permission denied: unauthorized to access sales profitability reports';
    END IF;
  END IF;

  WITH lines AS (
    SELECT ar.*,
           si.invoice_date,
           si.invoice_number,
           si.customer_id,
           COALESCE(c.company_name, 'Unknown Customer') AS customer_name,
           si.sales_order_id,
           so.so_number,
           sii.unit_price,
           ROUND(sii.quantity * sii.unit_price, 2) AS line_gross_sales,
           p.product_name,
           COALESCE(p.product_code, '') AS product_code,
           COALESCE(p.unit, 'kg') AS product_unit,
           b.batch_number,
           COALESCE(le.sales_expense, 0) AS line_sales_expense,
           dci.challan_id AS dc_id,
           dc.challan_number AS dc_number
    FROM public.get_authoritative_sales_line_cogs(p_start_date, p_end_date) ar
    JOIN public.sales_invoice_items sii ON sii.id = ar.line_id
    JOIN public.sales_invoices si ON si.id = ar.invoice_id
    JOIN public.products p ON p.id = ar.product_id
    LEFT JOIN public.customers c ON c.id = si.customer_id
    LEFT JOIN public.sales_orders so ON so.id = si.sales_order_id
    LEFT JOIN public.batches b ON b.id = ar.batch_id
    LEFT JOIN public.delivery_challan_items dci ON dci.id = sii.delivery_challan_item_id
    LEFT JOIN public.delivery_challans dc ON dc.id = dci.challan_id
    LEFT JOIN public.get_sales_profitability_line_expenses(p_start_date, p_end_date) le
      ON le.line_id = ar.line_id
    WHERE public.is_reportable_sales_invoice(si.document_status, si.is_draft, si.notes)
  ),
  cn_headers AS (
    SELECT cn.id,
           cn.credit_note_date,
           cn.credit_note_number,
           COALESCE(cn.credit_note_type, 'physical_return') AS credit_note_type,
           COALESCE(cn.subtotal, 0) AS subtotal,
           cn.original_invoice_id,
           cn.customer_id
    FROM public.credit_notes cn
    WHERE cn.status = 'approved'
      AND cn.credit_note_date BETWEEN p_start_date AND p_end_date
  ),
  cn_items AS (
    SELECT ch.id AS credit_note_id,
           ch.credit_note_date,
           ch.credit_note_number,
           ch.credit_note_type,
           cni.id AS credit_note_item_id,
           cni.product_id,
           cni.batch_id,
           COALESCE(cni.quantity, 0) AS quantity,
           COALESCE(cni.total_price, 0) AS return_revenue,
           CASE WHEN ch.credit_note_type = 'commercial_credit' THEN 0::numeric
                ELSE COALESCE(cni.quantity, 0) END AS return_qty,
           CASE WHEN ch.credit_note_type = 'commercial_credit' THEN 0::numeric
                ELSE public.get_credit_note_item_fifo_cogs(cni.id) END AS return_cogs
    FROM cn_headers ch
    JOIN public.credit_note_items cni ON cni.credit_note_id = ch.id
  ),
  cn_item_totals AS (
    SELECT credit_note_id,
           SUM(return_revenue) AS item_return_revenue,
           SUM(return_qty) AS return_qty,
           SUM(COALESCE(return_cogs, 0)) AS resolved_return_cogs,
           COUNT(*) FILTER (
             WHERE credit_note_type <> 'commercial_credit' AND return_cogs IS NULL
           ) AS unresolved_return_cogs_count
    FROM cn_items
    GROUP BY credit_note_id
  ),
  cn_gl AS (
    SELECT ch.id AS credit_note_id,
           COALESCE((
             SELECT SUM(jel.credit - jel.debit)
             FROM public.journal_entries je
             JOIN public.journal_entry_lines jel ON jel.journal_entry_id = je.id
             JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
             WHERE je.reference_id = ch.id
               AND je.source_module = 'credit_note_cogs'
               AND je.is_posted = true
               AND NOT COALESCE(je.is_reversed, false)
               AND NOT COALESCE(je.is_cancelled, false)
               AND coa.code = '5100'
           ), 0) AS posted_return_cogs
    FROM cn_headers ch
    WHERE ch.credit_note_type <> 'commercial_credit'
  ),
  cn_quality AS (
    SELECT ch.id,
           ch.credit_note_date,
           ch.credit_note_type,
           ch.subtotal,
           COALESCE(it.item_return_revenue, 0) AS item_return_revenue,
           COALESCE(it.return_qty, 0) AS return_qty,
           COALESCE(it.resolved_return_cogs, 0) AS resolved_return_cogs,
           COALESCE(it.unresolved_return_cogs_count, 0) AS unresolved_return_cogs_count,
           COALESCE(gl.posted_return_cogs, 0) AS posted_return_cogs,
           (it.credit_note_id IS NULL OR ABS(ch.subtotal - COALESCE(it.item_return_revenue, 0)) > 0.01)
             AS item_subtotal_mismatch
    FROM cn_headers ch
    LEFT JOIN cn_item_totals it ON it.credit_note_id = ch.id
    LEFT JOIN cn_gl gl ON gl.credit_note_id = ch.id
  ),
  returns AS (
    SELECT COALESCE(SUM(subtotal), 0) AS total_return_revenue,
           COALESCE(SUM(return_qty), 0) AS total_return_qty,
           COALESCE(SUM(posted_return_cogs), 0) AS total_return_cogs,
           COALESCE(SUM(resolved_return_cogs), 0) AS resolved_item_return_cogs,
           COALESCE(SUM(unresolved_return_cogs_count), 0)::int AS unresolved_return_cogs_count,
           COUNT(*) FILTER (WHERE item_subtotal_mismatch)::int AS item_subtotal_mismatch_count,
           COUNT(*) FILTER (
             WHERE credit_note_type <> 'commercial_credit'
               AND ABS(posted_return_cogs - resolved_return_cogs) > 0.05
           )::int AS return_cogs_allocation_mismatch_count
    FROM cn_quality
  ),
  prod_returns AS (
    SELECT product_id,
           COALESCE(SUM(return_revenue), 0) AS return_revenue,
           COALESCE(SUM(return_qty), 0) AS return_qty,
           COALESCE(SUM(CASE WHEN return_cogs IS NULL THEN 0 ELSE return_cogs END), 0) AS return_cogs,
           COUNT(*) FILTER (
             WHERE credit_note_type <> 'commercial_credit' AND return_cogs IS NULL
           ) AS unresolved_return_cogs_count
    FROM cn_items
    GROUP BY product_id
  ),
  product_keys AS (
    SELECT product_id FROM lines
    UNION
    SELECT product_id FROM cn_items
  ),
  product_sales AS (
    SELECT l.product_id,
           MAX(l.product_name) AS product_name,
           MAX(l.product_code) AS product_code,
           MAX(l.product_unit) AS product_unit,
           SUM(l.quantity) AS sold_qty,
           SUM(l.line_gross_sales) AS gross_sales,
           SUM(l.authoritative_cogs) AS product_cost,
           SUM(l.line_gross_sales) FILTER (WHERE l.authoritative_cogs IS NOT NULL) AS costed_revenue,
           SUM(l.line_sales_expense) AS sales_expenses,
           COUNT(l.authoritative_cogs) AS costed_lines,
           COUNT(*) AS total_lines,
           COUNT(*) FILTER (WHERE l.authoritative_cogs IS NULL) AS unresolved_sales_cogs_count,
           COUNT(DISTINCT l.invoice_id) AS order_count
    FROM lines l
    GROUP BY l.product_id
  ),
  products_report AS (
    SELECT pk.product_id,
           COALESCE(ps.product_name, p.product_name, 'Unknown Product') AS product_name,
           COALESCE(ps.product_code, p.product_code, '') AS product_code,
           COALESCE(ps.product_unit, p.unit, 'kg') AS product_unit,
           COALESCE(ps.sold_qty, 0) - COALESCE(pr.return_qty, 0) AS total_qty_sold,
           COALESCE(ps.gross_sales, 0) - COALESCE(pr.return_revenue, 0) AS total_revenue,
           COALESCE(ps.costed_revenue, 0) - COALESCE(pr.return_revenue, 0) AS costed_revenue,
           CASE
             WHEN COALESCE(ps.unresolved_sales_cogs_count, 0) > 0
               OR COALESCE(pr.unresolved_return_cogs_count, 0) > 0 THEN NULL
             ELSE COALESCE(ps.product_cost, 0) - COALESCE(pr.return_cogs, 0)
           END AS total_cogs,
           CASE
             WHEN COALESCE(ps.unresolved_sales_cogs_count, 0) > 0
               OR COALESCE(pr.unresolved_return_cogs_count, 0) > 0 THEN NULL
             ELSE (COALESCE(ps.gross_sales, 0) - COALESCE(pr.return_revenue, 0))
                  - (COALESCE(ps.product_cost, 0) - COALESCE(pr.return_cogs, 0))
           END AS gross_profit,
           COALESCE(ps.sales_expenses, 0) AS total_sales_expenses,
           CASE
             WHEN COALESCE(ps.unresolved_sales_cogs_count, 0) > 0
               OR COALESCE(pr.unresolved_return_cogs_count, 0) > 0 THEN NULL
             ELSE (COALESCE(ps.gross_sales, 0) - COALESCE(pr.return_revenue, 0))
                  - (COALESCE(ps.product_cost, 0) - COALESCE(pr.return_cogs, 0))
                  - COALESCE(ps.sales_expenses, 0)
           END AS profit_after_sales_expenses,
           COALESCE(ps.costed_lines, 0) AS costed_lines,
           COALESCE(ps.total_lines, 0) AS total_lines,
           COALESCE(ps.order_count, 0) AS order_count,
           COALESCE(pr.return_revenue, 0) AS return_revenue,
           COALESCE(pr.return_qty, 0) AS return_qty,
           COALESCE(pr.return_cogs, 0) AS resolved_return_cogs,
           COALESCE(pr.unresolved_return_cogs_count, 0) AS unresolved_return_cogs_count,
           (COALESCE(ps.unresolved_sales_cogs_count, 0) > 0
             OR COALESCE(pr.unresolved_return_cogs_count, 0) > 0) AS has_unreported_cost,
           CASE
             WHEN COALESCE(ps.unresolved_sales_cogs_count, 0) > 0
               OR COALESCE(pr.unresolved_return_cogs_count, 0) > 0 THEN NULL
             ELSE ROUND(
               (COALESCE(ps.product_cost, 0) - COALESCE(pr.return_cogs, 0))
               / NULLIF(COALESCE(ps.sold_qty, 0) - COALESCE(pr.return_qty, 0), 0), 2
             )
           END AS avg_landed_cost,
           ROUND(
             (COALESCE(ps.gross_sales, 0) - COALESCE(pr.return_revenue, 0))
             / NULLIF(COALESCE(ps.sold_qty, 0) - COALESCE(pr.return_qty, 0), 0), 2
           ) AS avg_selling_price,
           ROUND(
             COALESCE(ps.sales_expenses, 0)
             / NULLIF(COALESCE(ps.sold_qty, 0) - COALESCE(pr.return_qty, 0), 0), 2
           ) AS sales_expense_per_unit,
           ROUND(
             ((COALESCE(ps.gross_sales, 0) - COALESCE(pr.return_revenue, 0)) - COALESCE(ps.sales_expenses, 0))
             / NULLIF(COALESCE(ps.sold_qty, 0) - COALESCE(pr.return_qty, 0), 0), 2
           ) AS net_selling_price_per_unit,
           CASE
             WHEN COALESCE(ps.unresolved_sales_cogs_count, 0) > 0
               OR COALESCE(pr.unresolved_return_cogs_count, 0) > 0 THEN NULL
             ELSE ROUND(
               ((COALESCE(ps.gross_sales, 0) - COALESCE(pr.return_revenue, 0))
                - (COALESCE(ps.product_cost, 0) - COALESCE(pr.return_cogs, 0))
                - COALESCE(ps.sales_expenses, 0))
               / NULLIF(COALESCE(ps.sold_qty, 0) - COALESCE(pr.return_qty, 0), 0), 2
             )
           END AS profit_per_unit,
           CASE
             WHEN COALESCE(ps.unresolved_sales_cogs_count, 0) > 0
               OR COALESCE(pr.unresolved_return_cogs_count, 0) > 0 THEN NULL
             WHEN (COALESCE(ps.gross_sales, 0) - COALESCE(pr.return_revenue, 0)) = 0 THEN NULL
             ELSE ROUND(
               (
                 (COALESCE(ps.gross_sales, 0) - COALESCE(pr.return_revenue, 0))
                 - (COALESCE(ps.product_cost, 0) - COALESCE(pr.return_cogs, 0))
                 - COALESCE(ps.sales_expenses, 0)
               )
               / (COALESCE(ps.gross_sales, 0) - COALESCE(pr.return_revenue, 0)) * 100, 2
             )
           END AS profit_margin_pct
    FROM product_keys pk
    JOIN public.products p ON p.id = pk.product_id
    LEFT JOIN product_sales ps ON ps.product_id = pk.product_id
    LEFT JOIN prod_returns pr ON pr.product_id = pk.product_id
  ),
  cancelled_headers AS (
    SELECT id,
           COALESCE(total_amount, 0) AS total_amount,
           COALESCE(subtotal, 0) AS subtotal
    FROM public.sales_invoices
    WHERE invoice_date BETWEEN p_start_date AND p_end_date
      AND NOT public.is_reportable_sales_invoice(document_status, is_draft, notes)
      AND (
        document_status = 'cancelled'
        OR COALESCE(notes, '') LIKE '[CANCELLED%'
        OR LOWER(COALESCE(notes, '')) LIKE 'cancelled%'
      )
  ),
  cancelled_invoices_data AS (
    SELECT COUNT(ch.id)::int AS cancelled_count,
           COALESCE(SUM(ch.total_amount), 0)::numeric AS cancelled_total_amount,
           COALESCE(SUM(ch.subtotal), 0)::numeric AS cancelled_subtotal,
           COALESCE((
             SELECT SUM(sii.quantity)
             FROM public.sales_invoice_items sii
             WHERE sii.invoice_id IN (SELECT id FROM cancelled_headers)
           ), 0)::numeric AS cancelled_total_qty
    FROM cancelled_headers ch
  ),
  inv AS (
    SELECT invoice_id,
           MAX(invoice_date) AS invoice_date,
           MAX(posted_invoice_cogs) AS posted_invoice_cogs,
           SUM(line_gross_sales) AS gross_sales,
           SUM(authoritative_cogs) AS item_cogs_sum,
           COUNT(*) FILTER (WHERE authoritative_cogs IS NULL) AS unresolved_cogs_lines,
           SUM(line_sales_expense) AS sales_expenses,
           SUM(quantity) AS total_qty_sold
    FROM lines
    GROUP BY invoice_id
  ),
  invoice_totals AS (
    SELECT invoice_id,
           invoice_date,
           gross_sales,
           CASE WHEN unresolved_cogs_lines > 0 THEN 0::numeric
                ELSE COALESCE(item_cogs_sum, posted_invoice_cogs, 0::numeric) END AS report_product_cost,
           sales_expenses,
           total_qty_sold,
           unresolved_cogs_lines
    FROM inv
  ),
  unallocated_rows AS (
    SELECT DATE_TRUNC('month', fe.expense_date)::date AS month_start,
           COALESCE(fe.amount, 0) AS amount,
           'finance_expense'::text AS source_type,
           COALESCE(fe.voucher_number, fe.id::text) AS reference_number,
           fe.expense_date::text AS expense_date,
           fe.expense_category AS expense_category,
           COALESCE(fe.description, '') AS description
    FROM public.finance_expenses fe
    WHERE fe.expense_date BETWEEN p_start_date AND p_end_date
      AND (
        fe.expense_category IN (
          'delivery_sales', 'loading_sales', 'marketing_advertising', 'other_sales',
          'sales_distribution', 'freight_outward', 'delivery_expense',
          'sales_commission', 'travel_sales'
        )
        OR EXISTS (
          SELECT 1
          FROM public.expense_categories ec
          WHERE ec.category_key = fe.expense_category
            AND ec.category_type = 'sales'
        )
      )
      AND fe.approval_status = 'approved'
      AND fe.batch_id IS NULL
      AND fe.import_container_id IS NULL
      AND fe.delivery_challan_id IS NULL
      AND fe.sales_order_id IS NULL
      AND fe.linked_sales_invoice_id IS NULL
      AND CASE
            WHEN fe.sales_order_allocations IS NULL THEN true
            WHEN jsonb_typeof(fe.sales_order_allocations) = 'array'
              THEN jsonb_array_length(fe.sales_order_allocations) = 0
            ELSE false
          END
    UNION ALL
    SELECT DATE_TRUNC('month', pct.transaction_date)::date AS month_start,
           GREATEST(COALESCE(pct.amount, 0) - COALESCE(alloc.allocated_amount, 0), 0)::numeric AS amount,
           'petty_cash'::text AS source_type,
           COALESCE(pct.transaction_number, pct.id::text) AS reference_number,
           pct.transaction_date::text AS expense_date,
           pct.expense_category AS expense_category,
           COALESCE(pct.description, '') AS description
    FROM public.petty_cash_transactions pct
    CROSS JOIN LATERAL (
      SELECT COALESCE(SUM(COALESCE((a.elem->>'allocated_amount')::numeric, 0)), 0) AS allocated_amount
      FROM jsonb_array_elements(
        CASE
          WHEN pct.sales_order_allocations IS NOT NULL AND jsonb_typeof(pct.sales_order_allocations) = 'array'
            THEN pct.sales_order_allocations
          ELSE '[]'::jsonb
        END
      ) AS a(elem)
    ) alloc
    WHERE pct.transaction_date BETWEEN p_start_date AND p_end_date
      AND pct.transaction_type = 'expense'
      AND pct.approval_status = 'approved'
      AND (
        pct.expense_category IN (
          'delivery_sales', 'loading_sales', 'marketing_advertising', 'other_sales',
          'sales_distribution', 'freight_outward', 'delivery_expense',
          'sales_commission', 'travel_sales'
        )
        OR EXISTS (
          SELECT 1 FROM public.expense_categories ec
          WHERE ec.category_key = pct.expense_category
            AND ec.category_type = 'sales'
        )
      )
      AND (
        (
          pct.sales_order_allocations IS NOT NULL
          AND jsonb_typeof(pct.sales_order_allocations) = 'array'
          AND jsonb_array_length(pct.sales_order_allocations) > 0
        )
        OR (
          pct.delivery_challan_id IS NULL
          AND (
            pct.sales_order_allocations IS NULL
            OR jsonb_typeof(pct.sales_order_allocations) != 'array'
            OR jsonb_array_length(pct.sales_order_allocations) = 0
          )
        )
      )
      AND pct.finance_expense_id IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM public.finance_expenses fe_pc
        WHERE fe_pc.petty_cash_transaction_id = pct.id
      )
      AND COALESCE(pct.amount, 0) - COALESCE(alloc.allocated_amount, 0) > 0.01
  ),
  unallocated AS (
    SELECT COALESCE(SUM(amount), 0) AS amount FROM unallocated_rows
  ),
  monthly_unallocated AS (
    SELECT month_start, SUM(amount) AS amount
    FROM unallocated_rows
    GROUP BY month_start
  ),
  monthly_sales AS (
    SELECT DATE_TRUNC('month', invoice_date)::date AS month_start,
           SUM(gross_sales) AS gross_sales,
           SUM(report_product_cost) AS product_cost,
           SUM(sales_expenses) AS sales_expenses,
           SUM(total_qty_sold) AS total_qty_sold,
           COUNT(*) AS order_count,
           BOOL_OR(unresolved_cogs_lines > 0) AS has_unreported_cost
    FROM invoice_totals
    GROUP BY 1
  ),
  monthly_returns AS (
    SELECT DATE_TRUNC('month', credit_note_date)::date AS month_start,
           SUM(subtotal) AS return_revenue,
           SUM(return_qty) AS return_qty,
           SUM(posted_return_cogs) AS return_cogs,
           SUM(unresolved_return_cogs_count) AS unresolved_return_cogs_count
    FROM cn_quality
    GROUP BY 1
  ),
  months AS (
    SELECT COALESCE(ms.month_start, mr.month_start, mu.month_start) AS month_start,
           TO_CHAR(COALESCE(ms.month_start, mr.month_start, mu.month_start), 'Mon YYYY') AS month_label,
           COALESCE(ms.gross_sales, 0) AS gross_sales_before_returns,
           COALESCE(mr.return_revenue, 0) AS sales_returns,
           COALESCE(ms.gross_sales, 0) - COALESCE(mr.return_revenue, 0) AS net_sales,
           COALESCE(ms.product_cost, 0) - COALESCE(mr.return_cogs, 0) AS net_product_cost,
           COALESCE(ms.sales_expenses, 0) + COALESCE(mu.amount, 0) AS sales_expenses,
           COALESCE(ms.total_qty_sold, 0) - COALESCE(mr.return_qty, 0) AS total_qty_sold,
           COALESCE(ms.order_count, 0) AS order_count,
           COALESCE(ms.has_unreported_cost, false) AS has_unreported_cost,
           COALESCE(mr.unresolved_return_cogs_count, 0) AS unresolved_return_cogs_count
    FROM monthly_sales ms
    FULL OUTER JOIN monthly_returns mr ON mr.month_start = ms.month_start
    FULL OUTER JOIN monthly_unallocated mu
      ON mu.month_start = COALESCE(ms.month_start, mr.month_start)
  ),
  company AS (
    SELECT COALESCE(SUM(gross_sales), 0) AS gross_sales,
           COALESCE(SUM(report_product_cost), 0) AS product_cost,
           COALESCE(SUM(sales_expenses), 0) + (SELECT amount FROM unallocated) AS sales_expenses,
           (SELECT amount FROM unallocated) AS unallocated_sales_expenses,
           COALESCE((SELECT SUM(total_qty_sold) FROM products_report), 0) AS total_qty_sold,
           COUNT(*) AS order_count,
           (SELECT COUNT(*) FROM products_report) AS product_count,
           COALESCE((SELECT total_return_revenue FROM returns), 0) AS sales_returns,
           COALESCE((SELECT total_return_cogs FROM returns), 0) AS return_cogs,
           COALESCE(BOOL_OR(unresolved_cogs_lines > 0), false) AS has_unreported_cost
    FROM invoice_totals
  ),
  gl_5100 AS (
    SELECT COALESCE(SUM(jel.debit - jel.credit), 0) AS gl_net_cogs
    FROM public.journal_entry_lines jel
    JOIN public.journal_entries je ON je.id = jel.journal_entry_id
    JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
    WHERE coa.code = '5100'
      AND je.is_posted = true
      AND NOT COALESCE(je.is_reversed, false)
      AND NOT COALESCE(je.is_cancelled, false)
      AND je.entry_date BETWEEN p_start_date AND p_end_date
  ),
  landed_cost_reclass_5100 AS (
    SELECT (
      COALESCE(SUM(jel.debit - jel.credit), 0)
      - COALESCE((
          SELECT SUM(hlcr.delta)
          FROM public.historical_layer_cogs_reconciliations hlcr
          JOIN public.sales_invoices si ON si.id = hlcr.sales_invoice_id
          JOIN public.journal_entries je2 ON je2.id = hlcr.journal_entry_id
          WHERE si.invoice_date BETWEEN p_start_date AND p_end_date
            AND je2.source_module = 'landed_cost_inventory_reclass'
            AND je2.is_posted = true
            AND NOT COALESCE(je2.is_reversed, false)
            AND NOT COALESCE(je2.is_cancelled, false)
            AND je2.entry_date BETWEEN p_start_date AND p_end_date
        ), 0)
    ) AS reclass_amount
    FROM public.journal_entry_lines jel
    JOIN public.journal_entries je ON je.id = jel.journal_entry_id
    JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
    WHERE coa.code = '5100'
      AND je.source_module = 'landed_cost_inventory_reclass'
      AND je.is_posted = true
      AND NOT COALESCE(je.is_reversed, false)
      AND NOT COALESCE(je.is_cancelled, false)
      AND je.entry_date BETWEEN p_start_date AND p_end_date
  ),
  reclass_5100_lines AS (
    SELECT je.id AS journal_id,
           je.entry_number,
           je.entry_date,
           je.reference_id,
           je.description AS journal_description,
           jel.id AS journal_entry_line_id,
           (jel.debit - jel.credit) AS line_amount,
           (
             COALESCE((
               SELECT SUM(cta.allocated_amount)
               FROM public.cogs_trueup_allocations cta
               JOIN public.journal_entries allocation_je ON allocation_je.id = cta.journal_entry_id
               WHERE cta.journal_entry_line_id = jel.id
                 AND allocation_je.is_posted = true
                 AND NOT COALESCE(allocation_je.is_reversed, false)
                 AND NOT COALESCE(allocation_je.is_cancelled, false)
             ), 0)
             +
             COALESCE((
               SELECT SUM(lcra.reconciled_amount)
               FROM public.landed_cost_reclass_allocations lcra
               WHERE lcra.journal_entry_line_id = jel.id
                 AND lcra.allocation_type IN ('already_in_invoice_cogs', 'inventory_fx_alignment', 'inventory_gl_prior_offset')
             ), 0)
           ) AS allocated_amount
    FROM public.journal_entries je
    JOIN public.journal_entry_lines jel ON jel.journal_entry_id = je.id
    JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
    WHERE coa.code = '5100'
      AND je.source_module = 'landed_cost_inventory_reclass'
      AND je.is_posted = true
      AND NOT COALESCE(je.is_reversed, false)
      AND NOT COALESCE(je.is_cancelled, false)
  ),
  landed_cost_reclass_sources AS (
    -- Expense vouchers named in the original source journal description.
    SELECT DISTINCT r.journal_id, fe.import_container_id
    FROM reclass_5100_lines r
    CROSS JOIN LATERAL regexp_matches(
      COALESCE(r.journal_description, ''),
      '(EXP/[0-9]{2}-[0-9]{2}/[0-9]+|EXP/[0-9]{2}/[0-9]+)',
      'g'
    ) AS m(voucher_parts)
    JOIN public.finance_expenses fe
      ON fe.voucher_number = m.voucher_parts[1]
    WHERE fe.import_container_id IS NOT NULL

    UNION

    -- Historical petty-cash import loading is linked only when its source pool
    -- exactly reconciles to the clearing credit in the same journal.
    SELECT DISTINCT r.journal_id, pct.import_container_id
    FROM reclass_5100_lines r
    JOIN LATERAL (
      SELECT COALESCE(SUM(src_pct.amount), 0) AS source_amount
      FROM public.petty_cash_transactions src_pct
      WHERE src_pct.transaction_type = 'expense'
        AND src_pct.expense_category = 'loading_import'
        AND src_pct.import_container_id IS NOT NULL
        AND src_pct.description ILIKE 'Historical cash loading/unloading charges%'
    ) source_pool ON true
    JOIN LATERAL (
      SELECT COALESCE(SUM(clear_line.credit - clear_line.debit), 0) AS cleared_amount
      FROM public.journal_entry_lines clear_line
      JOIN public.chart_of_accounts clear_coa ON clear_coa.id = clear_line.account_id
      WHERE clear_line.journal_entry_id = r.journal_id
        AND clear_coa.code = '5300'
    ) clearing_pool ON true
    JOIN public.petty_cash_transactions pct
      ON pct.transaction_type = 'expense'
     AND pct.expense_category = 'loading_import'
     AND pct.import_container_id IS NOT NULL
     AND pct.description ILIKE 'Historical cash loading/unloading charges%'
    WHERE r.journal_description ILIKE '%historical company petty cash loading%'
      AND ABS(source_pool.source_amount - clearing_pool.cleared_amount) <= 0.01

    UNION

    -- FX/inventory alignment journals carry their source import-container ID.
    SELECT DISTINCT r.journal_id, ic.id AS import_container_id
    FROM reclass_5100_lines r
    JOIN public.import_containers ic ON ic.id = r.reference_id
  ),
  unallocated_landed_cost_reclass_scope AS (
    SELECT COALESCE(SUM(r.line_amount - r.allocated_amount), 0) AS unallocated_amount
    FROM reclass_5100_lines r
    WHERE ABS(r.line_amount - r.allocated_amount) > 5.00
      AND (
        -- Unknown lineage must remain unresolved, never silently pass.
        NOT EXISTS (
          SELECT 1
          FROM landed_cost_reclass_sources unlinked
          WHERE unlinked.journal_id = r.journal_id
        )
        -- For traced entries, flag invoice-date ranges containing a sale
        -- from a source-linked batch or purchase cost layer.
        OR EXISTS (
          SELECT 1
          FROM landed_cost_reclass_sources src
          JOIN public.sales_invoice_items sii
            ON (
              EXISTS (
                SELECT 1
                FROM public.batches b
                WHERE b.id = sii.batch_id
                  AND b.import_container_id = src.import_container_id
              )
              OR EXISTS (
                SELECT 1
                FROM jsonb_array_elements(
                  CASE
                    WHEN sii.cogs_layer_allocations IS NOT NULL
                     AND jsonb_typeof(sii.cogs_layer_allocations) = 'array'
                    THEN sii.cogs_layer_allocations
                    ELSE '[]'::jsonb
                  END
                ) AS layer(elem)
                JOIN public.purchase_batch_cost_layers pbl
                  ON pbl.id::text = layer.elem->>'layer_id'
                WHERE pbl.import_container_id = src.import_container_id
              )
            )
          JOIN public.sales_invoices si ON si.id = sii.invoice_id
          WHERE src.journal_id = r.journal_id
            AND si.invoice_date BETWEEN p_start_date AND p_end_date
            AND public.is_reportable_sales_invoice(si.document_status, si.is_draft, si.notes)
        )
      )
  ),
  unallocated_trueups AS (
    SELECT COUNT(*)::int AS unallocated_trueup_count,
           COALESCE(SUM(ABS(jel_sum - alloc_sum)), 0) AS unallocated_trueup_amount
    FROM (
      SELECT je.id,
             COALESCE(SUM(jel.debit - jel.credit), 0) AS jel_sum,
             COALESCE((
               SELECT SUM(cta.allocated_amount)
               FROM public.cogs_trueup_allocations cta
               WHERE cta.journal_entry_id = je.id
             ), 0) AS alloc_sum
      FROM public.journal_entries je
      JOIN public.journal_entry_lines jel ON jel.journal_entry_id = je.id
      JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
      WHERE coa.code = '5100'
        AND je.source_module = 'cogs_landed_cost_trueup'
        AND je.is_posted = true
        AND NOT COALESCE(je.is_reversed, false)
        AND NOT COALESCE(je.is_cancelled, false)
        AND je.entry_date BETWEEN p_start_date AND p_end_date
      GROUP BY je.id
    ) t
    WHERE ABS(jel_sum - alloc_sum) > 5.00
  ),
  post_cutoff_trueup_alloc AS (
    SELECT COALESCE(SUM(cta.allocated_amount), 0) AS post_cutoff_amount
    FROM public.cogs_trueup_allocations cta
    JOIN public.journal_entries je ON je.id = cta.journal_entry_id
    JOIN public.sales_invoices si ON si.id = cta.sales_invoice_id
    WHERE si.invoice_date BETWEEN p_start_date AND p_end_date
      AND je.is_posted = true
      AND NOT COALESCE(je.is_reversed, false)
      AND NOT COALESCE(je.is_cancelled, false)
      AND je.entry_date > p_end_date
  ),
  prior_period_trueup_in_gl AS (
    SELECT COALESCE(SUM(cta.allocated_amount), 0) AS prior_period_amount
    FROM public.cogs_trueup_allocations cta
    JOIN public.journal_entries je ON je.id = cta.journal_entry_id
    JOIN public.sales_invoices si ON si.id = cta.sales_invoice_id
    WHERE si.invoice_date < p_start_date
      AND je.is_posted = true
      AND NOT COALESCE(je.is_reversed, false)
      AND NOT COALESCE(je.is_cancelled, false)
      AND je.entry_date BETWEEN p_start_date AND p_end_date
  ),
  approved_5100 AS (
    SELECT COALESCE(SUM(rra.residual_amount), 0) AS approved_amount
    FROM public.reconciliation_residual_approvals rra
    WHERE rra.reconciliation_type = 'gl_5100_cogs'
      AND rra.is_active = true
      AND rra.journal_entry_number IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM public.journal_entries je
        WHERE je.entry_number = rra.journal_entry_number
          AND je.is_posted = true
          AND NOT COALESCE(je.is_reversed, false)
          AND NOT COALESCE(je.is_cancelled, false)
          AND je.entry_date BETWEEN p_start_date AND p_end_date
      )
  ),
  approved_1130 AS (
    SELECT COALESCE((
      SELECT rra.residual_amount
      FROM public.reconciliation_residual_approvals rra
      WHERE rra.reconciliation_type = 'gl_1130_inventory'
        AND rra.is_active = true
        AND (rra.period_end IS NULL OR rra.period_end::date <= p_end_date)
        AND NULLIF(TRIM(COALESCE(rra.reason, '')), '') IS NOT NULL
      ORDER BY (rra.period_end = p_end_date) DESC, rra.approved_at DESC
      LIMIT 1
    ), 0) AS approved_amount
  ),
  inv_1130 AS (
    SELECT COALESCE(gl_1130_as_of, 0) AS inventory_gl_1130,
           COALESCE(total_supported_valuation_as_of, 0) AS inventory_supported_valuation,
           COALESCE(as_of_variance, 0) AS inventory_1130_variance
    FROM public.get_inventory_valuation_as_of(p_end_date)
    LIMIT 1
  ),
  detail_rollup_check AS (
    SELECT COALESCE((SELECT SUM(p.total_cogs) FROM products_report p), 0) AS product_total_cogs,
           COALESCE((SELECT SUM(p.gross_profit) FROM products_report p), 0) AS product_total_gross_profit,
           COALESCE((SELECT SUM(p.profit_after_sales_expenses) FROM products_report p), 0) AS product_total_net_profit,
           COALESCE((SELECT SUM(m.net_product_cost) FROM months m), 0) AS monthly_total_cogs,
           COALESCE((SELECT SUM(m.net_sales - m.net_product_cost) FROM months m), 0) AS monthly_total_gross_profit,
           COALESCE((SELECT SUM(m.net_sales - m.net_product_cost - m.sales_expenses) FROM months m), 0) AS monthly_total_net_profit
  ),
  gl_check AS (
    SELECT (SELECT gl_net_cogs FROM gl_5100) AS gl_5100_cogs,
           (SELECT post_cutoff_amount FROM post_cutoff_trueup_alloc) AS post_cutoff_trueup_cogs,
           (SELECT prior_period_amount FROM prior_period_trueup_in_gl) AS prior_period_trueup_in_gl,
           ((SELECT gl_net_cogs FROM gl_5100) - (SELECT reclass_amount FROM landed_cost_reclass_5100) + (SELECT post_cutoff_amount FROM post_cutoff_trueup_alloc) - (SELECT prior_period_amount FROM prior_period_trueup_in_gl)) AS comparable_gl_5100_cogs,
           (SELECT reclass_amount FROM landed_cost_reclass_5100) AS current_period_landed_cost_reclass,
           (SELECT unallocated_trueup_count FROM unallocated_trueups) AS unallocated_trueup_count,
           (
             ABS(((c.product_cost - c.return_cogs) - ((SELECT gl_net_cogs FROM gl_5100) - (SELECT reclass_amount FROM landed_cost_reclass_5100) + (SELECT post_cutoff_amount FROM post_cutoff_trueup_alloc) - (SELECT prior_period_amount FROM prior_period_trueup_in_gl))) - (SELECT approved_amount FROM approved_5100)) > 5.00
           ) AS has_gl_cogs_mismatch,
           COALESCE((SELECT unallocated_amount FROM unallocated_landed_cost_reclass_scope), 0) AS unallocated_landed_cost_reclass,
           ABS(COALESCE((SELECT unallocated_amount FROM unallocated_landed_cost_reclass_scope), 0)) > 5.00 AS has_unallocated_landed_cost_reclass,
           (
             ABS((c.product_cost - c.return_cogs) - drc.product_total_cogs) > 5.00
             OR ABS((c.product_cost - c.return_cogs) - drc.monthly_total_cogs) > 5.00
             OR ABS(((c.gross_sales - c.sales_returns) - (c.product_cost - c.return_cogs)) - drc.product_total_gross_profit) > 5.00
             OR ABS(((c.gross_sales - c.sales_returns) - (c.product_cost - c.return_cogs)) - drc.monthly_total_gross_profit) > 5.00
             OR ABS(((c.gross_sales - c.sales_returns) - (c.product_cost - c.return_cogs) - c.sales_expenses) - (drc.product_total_net_profit - c.unallocated_sales_expenses)) > 5.00
             OR ABS(((c.gross_sales - c.sales_returns) - (c.product_cost - c.return_cogs) - c.sales_expenses) - drc.monthly_total_net_profit) > 5.00
           ) AS has_detail_rollup_mismatch,
           (SELECT inventory_gl_1130 FROM inv_1130) AS inventory_gl_1130,
           (SELECT inventory_supported_valuation FROM inv_1130) AS inventory_supported_valuation,
           (SELECT inventory_1130_variance FROM inv_1130) AS inventory_1130_variance,
           ABS(COALESCE((SELECT inventory_1130_variance FROM inv_1130), 0) - (SELECT approved_amount FROM approved_1130)) > 5.00 AS has_inventory_1130_mismatch
    FROM company c
    CROSS JOIN detail_rollup_check drc
  )
  SELECT jsonb_build_object(
    'company', jsonb_build_object(
      'gross_sales', c.gross_sales,
      'sales_returns', c.sales_returns,
      'net_sales', c.gross_sales - c.sales_returns,
      'product_cost', c.product_cost,
      'return_cogs', c.return_cogs,
      'net_product_cost', c.product_cost - c.return_cogs,
      'current_period_landed_cost_reclass', gc.current_period_landed_cost_reclass,
      'unallocated_landed_cost_reclass', gc.unallocated_landed_cost_reclass,
      'reconciled_product_cogs', (c.product_cost - c.return_cogs),
      'gl_5100_cogs', gc.gl_5100_cogs,
      'post_cutoff_trueup_cogs', gc.post_cutoff_trueup_cogs,
      'prior_period_trueup_in_gl', gc.prior_period_trueup_in_gl,
      'comparable_gl_5100_cogs', gc.comparable_gl_5100_cogs,
      'gl_cogs_variance', (c.product_cost - c.return_cogs) - gc.comparable_gl_5100_cogs,
      'has_unallocated_landed_cost_reclass', gc.has_unallocated_landed_cost_reclass,
      'has_detail_rollup_mismatch', gc.has_detail_rollup_mismatch,
      'unallocated_trueup_count', gc.unallocated_trueup_count,
      'has_gl_cogs_mismatch', gc.has_gl_cogs_mismatch,
      'inventory_gl_1130', gc.inventory_gl_1130,
      'inventory_supported_valuation', gc.inventory_supported_valuation,
      'inventory_1130_variance', gc.inventory_1130_variance,
      'has_inventory_1130_mismatch', gc.has_inventory_1130_mismatch,
      'sales_expenses', c.sales_expenses,
      'unallocated_sales_expenses', c.unallocated_sales_expenses,
      'unallocated_sales_expense_items', COALESCE((
        SELECT jsonb_agg(
          jsonb_build_object(
            'source_type', ur.source_type,
            'reference_number', ur.reference_number,
            'expense_date', ur.expense_date,
            'expense_category', ur.expense_category,
            'description', ur.description,
            'amount', ur.amount
          )
          ORDER BY ur.expense_date, ur.reference_number
        )
        FROM unallocated_rows ur
      ), '[]'::jsonb),
      'gross_profit', (c.gross_sales - c.sales_returns) - (c.product_cost - c.return_cogs),
      'profit_after_sales_expenses', (c.gross_sales - c.sales_returns) - (c.product_cost - c.return_cogs) - c.sales_expenses,
      'profit_margin_pct', CASE
        WHEN (c.gross_sales - c.sales_returns) = 0 THEN NULL
        ELSE ROUND(
          ((c.gross_sales - c.sales_returns) - (c.product_cost - c.return_cogs) - c.sales_expenses)
          / (c.gross_sales - c.sales_returns) * 100, 2
        )
      END,
      'total_qty_sold', c.total_qty_sold,
      'order_count', c.order_count,
      'product_count', c.product_count,
      'has_unreported_cost', c.has_unreported_cost,
      'unresolved_return_cogs_count', (SELECT unresolved_return_cogs_count FROM returns),
      'return_cogs_allocation_mismatch_count', (SELECT return_cogs_allocation_mismatch_count FROM returns),
      'credit_note_item_subtotal_mismatch_count', (SELECT item_subtotal_mismatch_count FROM returns),
      'has_unresolved_return_cogs', (
        (SELECT unresolved_return_cogs_count FROM returns) > 0
        OR (SELECT return_cogs_allocation_mismatch_count FROM returns) > 0
      ),
      'has_credit_note_item_subtotal_mismatch', (SELECT item_subtotal_mismatch_count FROM returns) > 0,
      'has_unallocated_return_revenue', (SELECT item_subtotal_mismatch_count FROM returns) > 0,
      'profitability_certified', NOT (
        c.has_unreported_cost
        OR gc.has_gl_cogs_mismatch
        OR gc.has_inventory_1130_mismatch
        OR gc.has_unallocated_landed_cost_reclass
        OR gc.has_detail_rollup_mismatch
        OR gc.unallocated_trueup_count > 0
        OR (SELECT unresolved_return_cogs_count FROM returns) > 0
        OR (SELECT return_cogs_allocation_mismatch_count FROM returns) > 0
        OR (SELECT item_subtotal_mismatch_count FROM returns) > 0
      ),
      'certification_status', CASE WHEN NOT (
        c.has_unreported_cost
        OR gc.has_gl_cogs_mismatch
        OR gc.has_inventory_1130_mismatch
        OR gc.has_unallocated_landed_cost_reclass
        OR gc.has_detail_rollup_mismatch
        OR gc.unallocated_trueup_count > 0
        OR (SELECT unresolved_return_cogs_count FROM returns) > 0
        OR (SELECT return_cogs_allocation_mismatch_count FROM returns) > 0
        OR (SELECT item_subtotal_mismatch_count FROM returns) > 0
      ) THEN 'RECONCILED' ELSE 'UNRESOLVED' END,
      'cancelled_invoices', jsonb_build_object(
        'count', cid.cancelled_count,
        'total_amount', cid.cancelled_total_amount,
        'subtotal', cid.cancelled_subtotal,
        'total_qty', cid.cancelled_total_qty
      )
    ),
    'cancelled_invoices', jsonb_build_object(
      'count', cid.cancelled_count,
      'total_amount', cid.cancelled_total_amount,
      'subtotal', cid.cancelled_subtotal,
      'total_qty', cid.cancelled_total_qty
    ),
    'products', COALESCE((
      SELECT jsonb_agg(to_jsonb(p) ORDER BY p.product_name)
      FROM products_report p
    ), '[]'::jsonb),
    'monthly', COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'month_label', m.month_label,
          'month_start', m.month_start,
          'gross_sales', m.gross_sales_before_returns,
          'gross_sales_before_returns', m.gross_sales_before_returns,
          'net_sales', m.net_sales,
          'sales_returns', m.sales_returns,
          'product_cost', m.net_product_cost,
          'sales_expenses', m.sales_expenses,
          'gross_profit', m.net_sales - m.net_product_cost,
          'profit_after_sales_expenses', m.net_sales - m.net_product_cost - m.sales_expenses,
          'profit_margin_pct', CASE
            WHEN m.net_sales = 0 THEN NULL
            ELSE ROUND((m.net_sales - m.net_product_cost - m.sales_expenses) / m.net_sales * 100, 2)
          END,
          'total_qty_sold', m.total_qty_sold,
          'order_count', m.order_count,
          'has_unreported_cost', m.has_unreported_cost,
          'unresolved_return_cogs_count', m.unresolved_return_cogs_count
        ) ORDER BY m.month_start
      ) FROM months m
    ), '[]'::jsonb)
  ) INTO v_result
  FROM company c
  CROSS JOIN gl_check gc
  CROSS JOIN cancelled_invoices_data cid;

  RETURN v_result;
END;
$function$;
