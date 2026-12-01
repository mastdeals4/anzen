-- Migration: Automatic Historical Month-End Inventory Recalculation on Source Changes
--
-- Scope:
--   * Adds month-end snapshot cache (public.inventory_month_end_snapshots)
--   * Adds transaction-safe, idempotent outbox queue (public.inventory_recalculation_queue)
--   * Adds non-blocking AFTER triggers across all procurement, landed-cost,
--     inventory, delivery, sales, credit-note, and journal source tables
--   * Adds worker processor (public.process_inventory_recalculation_queue) with
--     bulk coalescing, retry backoff, and error isolation
--   * Zero modifications to posted journals, source expenses, petty cash,
--     invoices, batches, or physical stock quantities.

CREATE TABLE IF NOT EXISTS public.inventory_month_end_snapshots (
  period_end date PRIMARY KEY,
  gl_1130_as_of numeric(18,2) NOT NULL DEFAULT 0,
  physical_batch_valuation_as_of numeric(18,2) NOT NULL DEFAULT 0,
  post_date_cost_adjustments numeric(18,2) NOT NULL DEFAULT 0,
  in_transit_valuation_as_of numeric(18,2) NOT NULL DEFAULT 0,
  new_arrival_pending_as_of numeric(18,2) NOT NULL DEFAULT 0,
  total_supported_valuation_as_of numeric(18,2) NOT NULL DEFAULT 0,
  invoices_posted_not_delivered_as_of numeric(18,2) NOT NULL DEFAULT 0,
  delivered_not_posted_as_of numeric(18,2) NOT NULL DEFAULT 0,
  delivery_invoice_timing_bridge_as_of numeric(18,2) NOT NULL DEFAULT 0,
  unneutralized_migration_bridge_as_of numeric(18,2) NOT NULL DEFAULT 0,
  invoice_vs_container_cogs_delta_as_of numeric(18,2) NOT NULL DEFAULT 0,
  reconciled_gl_benchmark_as_of numeric(18,2) NOT NULL DEFAULT 0,
  net_unexplained_variance numeric(18,2) NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'stale' CHECK (status IN ('fresh', 'stale', 'error')),
  last_recalculated_at timestamptz,
  last_error text,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.inventory_recalculation_queue (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  idempotency_key text UNIQUE,
  source_table text NOT NULL,
  source_id uuid,
  action text NOT NULL,
  old_effective_date date,
  new_effective_date date,
  earliest_affected_date date NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'completed', 'failed')),
  attempt_count integer NOT NULL DEFAULT 0,
  max_attempts integer NOT NULL DEFAULT 5,
  next_retry_at timestamptz NOT NULL DEFAULT now(),
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz
);

CREATE INDEX IF NOT EXISTS idx_inv_recalc_queue_pending
  ON public.inventory_recalculation_queue (status, next_retry_at, earliest_affected_date);

-- Helper: resolve month-end date for any date
CREATE OR REPLACE FUNCTION public.to_month_end(p_date date)
RETURNS date
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT (date_trunc('month', p_date) + interval '1 month - 1 day')::date;
$$;

-- Helper: enqueue a historical recalculation job & mark affected month-end snapshots stale
CREATE OR REPLACE FUNCTION public.enqueue_historical_inventory_recalc(
  p_source_table text,
  p_source_id uuid,
  p_action text,
  p_old_date date,
  p_new_date date,
  p_idempotency_key text DEFAULT NULL
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_earliest date;
  v_month_end date;
  v_job_id uuid;
  v_key text;
BEGIN
  v_earliest := LEAST(
    COALESCE(p_old_date, p_new_date, CURRENT_DATE),
    COALESCE(p_new_date, p_old_date, CURRENT_DATE)
  );
  v_month_end := public.to_month_end(v_earliest);

  -- Mark affected month-end snapshots stale immediately (non-blocking O(months))
  UPDATE public.inventory_month_end_snapshots
     SET status = 'stale',
         updated_at = now()
   WHERE period_end >= v_month_end
     AND status <> 'stale';

  -- Coalesce per-transaction / per-source-month when no explicit idempotency key is passed
  v_key := COALESCE(
    NULLIF(BTRIM(p_idempotency_key), ''),
    format('%s:%s:%s:%s', p_source_table, COALESCE(p_source_id::text, 'none'), v_month_end::text, txid_current()::text)
  );

  INSERT INTO public.inventory_recalculation_queue (
    idempotency_key,
    source_table,
    source_id,
    action,
    old_effective_date,
    new_effective_date,
    earliest_affected_date,
    status
  )
  VALUES (
    v_key,
    p_source_table,
    p_source_id,
    p_action,
    p_old_date,
    p_new_date,
    v_month_end,
    'pending'
  )
  ON CONFLICT (idempotency_key) DO UPDATE
    SET earliest_affected_date = LEAST(
          public.inventory_recalculation_queue.earliest_affected_date,
          EXCLUDED.earliest_affected_date
        ),
        old_effective_date = COALESCE(public.inventory_recalculation_queue.old_effective_date, EXCLUDED.old_effective_date),
        new_effective_date = COALESCE(EXCLUDED.new_effective_date, public.inventory_recalculation_queue.new_effective_date),
        status = CASE
          WHEN NULLIF(BTRIM(p_idempotency_key), '') IS NULL THEN 'pending'
          ELSE public.inventory_recalculation_queue.status
        END,
        processed_at = CASE
          WHEN NULLIF(BTRIM(p_idempotency_key), '') IS NULL THEN NULL
          ELSE public.inventory_recalculation_queue.processed_at
        END
  RETURNING id INTO v_job_id;

  RETURN v_job_id;
END;
$function$;

-- Refresh month-end snapshots from p_from_date through current month-end
CREATE OR REPLACE FUNCTION public.refresh_inventory_month_end_snapshots(
  p_from_date date DEFAULT '2025-01-31'::date
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_start_me date := public.to_month_end(COALESCE(p_from_date, '2025-01-31'::date));
  v_end_me date := GREATEST(public.to_month_end(CURRENT_DATE), '2026-11-30'::date);
  v_curr_me date;
  v_count integer := 0;
  v_rec record;
BEGIN
  v_curr_me := v_start_me;
  WHILE v_curr_me <= v_end_me LOOP
    SELECT * INTO v_rec
    FROM public.get_inventory_reconciliation_as_of(v_curr_me);

    INSERT INTO public.inventory_month_end_snapshots (
      period_end,
      gl_1130_as_of,
      physical_batch_valuation_as_of,
      post_date_cost_adjustments,
      in_transit_valuation_as_of,
      new_arrival_pending_as_of,
      total_supported_valuation_as_of,
      invoices_posted_not_delivered_as_of,
      delivered_not_posted_as_of,
      delivery_invoice_timing_bridge_as_of,
      unneutralized_migration_bridge_as_of,
      invoice_vs_container_cogs_delta_as_of,
      reconciled_gl_benchmark_as_of,
      net_unexplained_variance,
      status,
      last_recalculated_at,
      last_error,
      updated_at
    )
    VALUES (
      v_curr_me,
      COALESCE(v_rec.gl_1130_as_of, 0),
      COALESCE(v_rec.physical_batch_valuation_as_of, 0),
      COALESCE(v_rec.post_date_cost_adjustments, 0),
      COALESCE(v_rec.in_transit_valuation_as_of, 0),
      COALESCE(v_rec.new_arrival_pending_as_of, 0),
      COALESCE(v_rec.total_supported_valuation_as_of, 0),
      COALESCE(v_rec.invoices_posted_not_delivered_as_of, 0),
      COALESCE(v_rec.delivered_not_posted_as_of, 0),
      COALESCE(v_rec.delivery_invoice_timing_bridge_as_of, 0),
      COALESCE(v_rec.unneutralized_migration_bridge_as_of, 0),
      COALESCE(v_rec.invoice_vs_container_cogs_delta_as_of, 0),
      COALESCE(v_rec.reconciled_gl_benchmark_as_of, 0),
      COALESCE(v_rec.net_unexplained_variance, 0),
      'fresh',
      now(),
      NULL,
      now()
    )
    ON CONFLICT (period_end) DO UPDATE
      SET gl_1130_as_of = EXCLUDED.gl_1130_as_of,
          physical_batch_valuation_as_of = EXCLUDED.physical_batch_valuation_as_of,
          post_date_cost_adjustments = EXCLUDED.post_date_cost_adjustments,
          in_transit_valuation_as_of = EXCLUDED.in_transit_valuation_as_of,
          new_arrival_pending_as_of = EXCLUDED.new_arrival_pending_as_of,
          total_supported_valuation_as_of = EXCLUDED.total_supported_valuation_as_of,
          invoices_posted_not_delivered_as_of = EXCLUDED.invoices_posted_not_delivered_as_of,
          delivered_not_posted_as_of = EXCLUDED.delivered_not_posted_as_of,
          delivery_invoice_timing_bridge_as_of = EXCLUDED.delivery_invoice_timing_bridge_as_of,
          unneutralized_migration_bridge_as_of = EXCLUDED.unneutralized_migration_bridge_as_of,
          invoice_vs_container_cogs_delta_as_of = EXCLUDED.invoice_vs_container_cogs_delta_as_of,
          reconciled_gl_benchmark_as_of = EXCLUDED.reconciled_gl_benchmark_as_of,
          net_unexplained_variance = EXCLUDED.net_unexplained_variance,
          status = 'fresh',
          last_recalculated_at = now(),
          last_error = NULL,
          updated_at = now();

    v_count := v_count + 1;
    v_curr_me := public.to_month_end((v_curr_me + interval '1 day')::date);
  END LOOP;

  RETURN v_count;
END;
$function$;

-- Idempotent worker: coalesces pending/retryable jobs, refreshes from MIN(earliest_affected_date)
CREATE OR REPLACE FUNCTION public.process_inventory_recalculation_queue(p_max_jobs integer DEFAULT 50)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_job_ids uuid[];
  v_min_date date;
  v_refreshed integer := 0;
  v_err text;
BEGIN
  SELECT array_agg(id), MIN(earliest_affected_date)
    INTO v_job_ids, v_min_date
  FROM (
    SELECT id, earliest_affected_date
    FROM public.inventory_recalculation_queue
    WHERE (status = 'pending' OR (status = 'failed' AND attempt_count < max_attempts AND next_retry_at <= now()))
    ORDER BY earliest_affected_date ASC, created_at ASC
    LIMIT GREATEST(COALESCE(p_max_jobs, 50), 1)
    FOR UPDATE SKIP LOCKED
  ) q;

  IF v_job_ids IS NULL OR array_length(v_job_ids, 1) IS NULL THEN
    RETURN jsonb_build_object('claimed_jobs', 0, 'refreshed_months', 0, 'status', 'idle');
  END IF;

  UPDATE public.inventory_recalculation_queue
     SET status = 'processing'
   WHERE id = ANY(v_job_ids);

  BEGIN
    v_refreshed := public.refresh_inventory_month_end_snapshots(v_min_date);

    UPDATE public.inventory_recalculation_queue
       SET status = 'completed',
           processed_at = now(),
           last_error = NULL
     WHERE id = ANY(v_job_ids);

    RETURN jsonb_build_object(
      'claimed_jobs', array_length(v_job_ids, 1),
      'min_affected_date', v_min_date,
      'refreshed_months', v_refreshed,
      'status', 'completed'
    );
  EXCEPTION WHEN OTHERS THEN
    v_err := SQLERRM;
    UPDATE public.inventory_recalculation_queue
       SET status = 'failed',
           attempt_count = attempt_count + 1,
           next_retry_at = now() + (interval '1 minute' * power(2, LEAST(attempt_count + 1, 6))),
           last_error = v_err
     WHERE id = ANY(v_job_ids);

    UPDATE public.inventory_month_end_snapshots
       SET status = 'error',
           last_error = v_err,
           updated_at = now()
     WHERE period_end >= v_min_date;

    RETURN jsonb_build_object(
      'claimed_jobs', array_length(v_job_ids, 1),
      'min_affected_date', v_min_date,
      'status', 'failed',
      'error', v_err
    );
  END;
END;
$function$;

-- Status & observability RPC
CREATE OR REPLACE FUNCTION public.get_inventory_recalculation_status()
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
  SELECT jsonb_build_object(
    'pending_jobs', (SELECT COUNT(*) FROM public.inventory_recalculation_queue WHERE status = 'pending'),
    'failed_jobs', (SELECT COUNT(*) FROM public.inventory_recalculation_queue WHERE status = 'failed'),
    'stale_months', (SELECT COUNT(*) FROM public.inventory_month_end_snapshots WHERE status = 'stale'),
    'error_months', (SELECT COUNT(*) FROM public.inventory_month_end_snapshots WHERE status = 'error'),
    'fresh_months', (SELECT COUNT(*) FROM public.inventory_month_end_snapshots WHERE status = 'fresh'),
    'last_recalculated_at', (SELECT MAX(last_recalculated_at) FROM public.inventory_month_end_snapshots)
  );
$function$;

-- Generic trigger function resolving old & new effective dates for every source table
CREATE OR REPLACE FUNCTION public.trg_enqueue_historical_inventory_recalc()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_old_dt date;
  v_new_dt date;
  v_src_id uuid;
  v_rec jsonb;
  v_old jsonb;
BEGIN
  IF pg_trigger_depth() > 3 THEN
    RETURN COALESCE(NEW, OLD);
  END IF;

  v_rec := CASE WHEN TG_OP IN ('INSERT', 'UPDATE') THEN to_jsonb(NEW) ELSE NULL END;
  v_old := CASE WHEN TG_OP IN ('UPDATE', 'DELETE') THEN to_jsonb(OLD) ELSE NULL END;
  v_src_id := COALESCE((v_rec->>'id')::uuid, (v_old->>'id')::uuid);

  IF TG_TABLE_NAME = 'purchase_invoices' THEN
    v_old_dt := (v_old->>'invoice_date')::date;
    v_new_dt := (v_rec->>'invoice_date')::date;

  ELSIF TG_TABLE_NAME = 'purchase_invoice_items' THEN
    SELECT pi.invoice_date INTO v_new_dt
    FROM public.purchase_invoices pi
    WHERE pi.id = COALESCE((v_rec->>'purchase_invoice_id')::uuid, (v_old->>'purchase_invoice_id')::uuid);
    v_old_dt := v_new_dt;

  ELSIF TG_TABLE_NAME = 'purchase_invoice_receiving_allocations' THEN
    v_old_dt := (v_old->>'received_at')::date;
    v_new_dt := (v_rec->>'received_at')::date;
    IF v_old_dt IS NULL OR v_new_dt IS NULL THEN
      SELECT pi.invoice_date INTO v_old_dt
      FROM public.purchase_invoices pi
      WHERE pi.id = COALESCE((v_rec->>'purchase_invoice_id')::uuid, (v_old->>'purchase_invoice_id')::uuid);
      v_new_dt := COALESCE(v_new_dt, v_old_dt);
    END IF;

  ELSIF TG_TABLE_NAME = 'import_containers' THEN
    v_old_dt := (v_old->>'import_date')::date;
    v_new_dt := (v_rec->>'import_date')::date;
    SELECT LEAST(v_old_dt, MIN(COALESCE(pira.received_at::date, b.import_date)))
      INTO v_old_dt
    FROM public.batches b
    LEFT JOIN public.purchase_invoice_receiving_allocations pira
      ON pira.batch_id = b.id AND pira.status = 'received'
    WHERE b.import_container_id = v_src_id;
    v_new_dt := COALESCE(v_new_dt, v_old_dt);

  ELSIF TG_TABLE_NAME = 'finance_expenses' THEN
    v_old_dt := (v_old->>'expense_date')::date;
    v_new_dt := (v_rec->>'expense_date')::date;
    SELECT LEAST(
      COALESCE(v_old_dt, v_new_dt),
      MIN(COALESCE(pira.received_at::date, b.import_date))
    )
      INTO v_old_dt
    FROM public.batches b
    LEFT JOIN public.purchase_invoice_receiving_allocations pira
      ON pira.batch_id = b.id AND pira.status = 'received'
    WHERE b.id = COALESCE((v_rec->>'batch_id')::uuid, (v_old->>'batch_id')::uuid)
       OR b.import_container_id = COALESCE((v_rec->>'import_container_id')::uuid, (v_old->>'import_container_id')::uuid);

  ELSIF TG_TABLE_NAME = 'petty_cash_transactions' THEN
    v_old_dt := (v_old->>'transaction_date')::date;
    v_new_dt := (v_rec->>'transaction_date')::date;
    SELECT LEAST(
      COALESCE(v_old_dt, v_new_dt),
      MIN(COALESCE(pira.received_at::date, b.import_date))
    )
      INTO v_old_dt
    FROM public.batches b
    LEFT JOIN public.purchase_invoice_receiving_allocations pira
      ON pira.batch_id = b.id AND pira.status = 'received'
    WHERE b.import_container_id = COALESCE((v_rec->>'import_container_id')::uuid, (v_old->>'import_container_id')::uuid);

  ELSIF TG_TABLE_NAME = 'batches' THEN
    v_old_dt := (v_old->>'import_date')::date;
    v_new_dt := (v_rec->>'import_date')::date;

  ELSIF TG_TABLE_NAME = 'inventory_transactions' THEN
    v_old_dt := (v_old->>'transaction_date')::date;
    v_new_dt := (v_rec->>'transaction_date')::date;

  ELSIF TG_TABLE_NAME = 'delivery_challans' THEN
    v_old_dt := (v_old->>'challan_date')::date;
    v_new_dt := (v_rec->>'challan_date')::date;

  ELSIF TG_TABLE_NAME IN ('delivery_challan_items', 'dc_batch_allocations') THEN
    SELECT dc.challan_date INTO v_new_dt
    FROM public.delivery_challans dc
    LEFT JOIN public.delivery_challan_items dci
      ON dci.id = COALESCE((v_rec->>'delivery_challan_item_id')::uuid, (v_old->>'delivery_challan_item_id')::uuid)
    WHERE dc.id = COALESCE(
      (v_rec->>'challan_id')::uuid,
      (v_old->>'challan_id')::uuid,
      dci.challan_id
    );
    v_old_dt := v_new_dt;

  ELSIF TG_TABLE_NAME = 'sales_invoices' THEN
    v_old_dt := (v_old->>'invoice_date')::date;
    v_new_dt := (v_rec->>'invoice_date')::date;
    SELECT LEAST(COALESCE(v_old_dt, v_new_dt), MIN(dc.challan_date))
      INTO v_old_dt
    FROM public.sales_invoice_items sii
    JOIN public.delivery_challan_items dci ON dci.id = sii.delivery_challan_item_id
    JOIN public.delivery_challans dc ON dc.id = dci.challan_id
    WHERE sii.invoice_id = v_src_id;

  ELSIF TG_TABLE_NAME = 'sales_invoice_items' THEN
    SELECT LEAST(si.invoice_date, dc.challan_date)
      INTO v_new_dt
    FROM public.sales_invoices si
    LEFT JOIN public.delivery_challan_items dci
      ON dci.id = COALESCE((v_rec->>'delivery_challan_item_id')::uuid, (v_old->>'delivery_challan_item_id')::uuid)
    LEFT JOIN public.delivery_challans dc ON dc.id = dci.challan_id
    WHERE si.id = COALESCE((v_rec->>'invoice_id')::uuid, (v_old->>'invoice_id')::uuid);
    v_old_dt := v_new_dt;

  ELSIF TG_TABLE_NAME = 'credit_notes' THEN
    v_old_dt := (v_old->>'credit_note_date')::date;
    v_new_dt := (v_rec->>'credit_note_date')::date;

  ELSIF TG_TABLE_NAME = 'credit_note_items' THEN
    SELECT cn.credit_note_date INTO v_new_dt
    FROM public.credit_notes cn
    WHERE cn.id = COALESCE((v_rec->>'credit_note_id')::uuid, (v_old->>'credit_note_id')::uuid);
    v_old_dt := v_new_dt;

  ELSIF TG_TABLE_NAME = 'journal_entries' THEN
    v_old_dt := (v_old->>'entry_date')::date;
    v_new_dt := (v_rec->>'entry_date')::date;
  END IF;

  PERFORM public.enqueue_historical_inventory_recalc(
    TG_TABLE_NAME,
    v_src_id,
    TG_OP,
    v_old_dt,
    v_new_dt,
    NULL
  );

  RETURN COALESCE(NEW, OLD);
END;
$function$;

-- Attach non-blocking AFTER triggers to all relevant source tables
DO $$
DECLARE
  v_tbl text;
  v_tables text[] := ARRAY[
    'purchase_invoices',
    'purchase_invoice_items',
    'purchase_invoice_receiving_allocations',
    'import_containers',
    'finance_expenses',
    'petty_cash_transactions',
    'batches',
    'inventory_transactions',
    'delivery_challans',
    'delivery_challan_items',
    'dc_batch_allocations',
    'sales_invoices',
    'sales_invoice_items',
    'credit_notes',
    'credit_note_items',
    'journal_entries'
  ];
BEGIN
  FOREACH v_tbl IN ARRAY v_tables LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS trg_hist_inv_recalc ON public.%I', v_tbl);
    EXECUTE format(
      'CREATE TRIGGER trg_hist_inv_recalc AFTER INSERT OR UPDATE OR DELETE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.trg_enqueue_historical_inventory_recalc()',
      v_tbl
    );
  END LOOP;
END $$;
