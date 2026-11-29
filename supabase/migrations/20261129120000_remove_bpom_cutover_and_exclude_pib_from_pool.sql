-- Align PostgreSQL landed-cost functions with TypeScript:
-- 1. Remove the 2026-11-27 cutoff on bpom_ski_fees / bpom_ski / bpom in is_capitalizable_landed_cost_category.
-- 2. Exclude pib_import from calculate_expense_landed_cost_amount regardless of include_in_landed_cost (NULL/TRUE/FALSE).

CREATE OR REPLACE FUNCTION public.is_capitalizable_landed_cost_category(
  p_category text,
  p_effective_date date DEFAULT NULL::date
)
 RETURNS boolean
 LANGUAGE sql
 STABLE
 SET search_path TO 'public', 'pg_temp'
AS $function$
  SELECT lower(replace(COALESCE(p_category, ''), ' ', '_')) IN (
    'duty_customs', 'duty', 'duty_import',
    'freight_import', 'freight', 'clearing_forwarding',
    'container_handling', 'loading_import', 'port_charges',
    'transport_import', 'import_broker', 'other_import',
    'pib_import', 'bpom_ski_fees', 'bpom_ski', 'bpom'
  );
$function$;

CREATE OR REPLACE FUNCTION public.calculate_expense_landed_cost_amount(
  p_category text,
  p_amount numeric,
  p_ppn_amount numeric DEFAULT 0,
  p_stamp_duty_amount numeric DEFAULT 0,
  p_broker_items jsonb DEFAULT NULL::jsonb,
  p_pib_bm_amount numeric DEFAULT 0,
  p_include_in_landed_cost boolean DEFAULT false,
  p_approval_status text DEFAULT 'approved'::text,
  p_effective_date date DEFAULT CURRENT_DATE
)
 RETURNS numeric
 LANGUAGE sql
 STABLE
 SET search_path TO 'public', 'pg_temp'
AS $function$
  SELECT CASE
    WHEN COALESCE(p_approval_status, '') <> 'approved' THEN 0::numeric
    WHEN lower(replace(COALESCE(p_category, ''), ' ', '_')) = 'pib_import' THEN 0::numeric
    WHEN COALESCE(p_include_in_landed_cost, false) = false THEN 0::numeric
    WHEN NOT public.is_capitalizable_landed_cost_category(p_category, p_effective_date) THEN 0::numeric
    WHEN lower(replace(COALESCE(p_category, ''), ' ', '_')) = 'import_broker' THEN
      COALESCE(p_amount, 0)
      - COALESCE(p_ppn_amount, 0)
      + COALESCE((
          SELECT SUM(
            CASE WHEN (x->>'invoice_amount_authoritative')::boolean = true
                 THEN COALESCE((x->>'amount')::numeric, 0)
                 ELSE COALESCE(
                        NULLIF((x->>'amount')::numeric, 0),
                        COALESCE((x->>'dpp_amount')::numeric, 0) + COALESCE((x->>'ppn_amount')::numeric, 0)
                      )
            END
            - COALESCE((x->>'ppn_amount')::numeric, 0)
          )
          FROM jsonb_array_elements(COALESCE(p_broker_items, '[]'::jsonb)) x
        ), 0)
      + COALESCE(p_stamp_duty_amount, 0)
    ELSE COALESCE(p_amount, 0)
  END;
$function$;
