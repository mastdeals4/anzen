-- Migration: Persist FX metadata & transaction-currency journal fields through canonical save_purchase_invoice()
-- Forward-only migration to be applied after 20261130050000_fx_posting_and_duty_adjustment_reconciliation.sql.
-- Authoritative posting architecture:
--   * save_purchase_invoice() is the single authoritative PI save + journal creation/update path for UI & PO flows.
--   * trg_post_purchase_invoice (post_purchase_invoice_journal()) remains a fallback ONLY for direct table inserts
--     where NEW.journal_entry_id IS NULL, preventing any double-posting.

CREATE OR REPLACE FUNCTION public.save_purchase_invoice(p_invoice_id uuid, p_invoice_data jsonb, p_items jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
  DECLARE
    v_invoice_id        UUID;
    v_existing_pi       public.purchase_invoices%ROWTYPE;
    v_je_id             UUID;
    v_je_number         TEXT;
    v_existing_je       public.journal_entries%ROWTYPE;
    v_period_status     TEXT;
    v_ap_account_id     UUID;
    v_ppn_account_id    UUID;
    v_bm_account_id     UUID;
    v_account_id        UUID;
    v_item              JSONB;
    v_line_number       INTEGER;
    v_invoice_date      DATE;
    v_invoice_number    TEXT;
    v_supplier_id       UUID;
    v_total_amount      NUMERIC(15,2);
    v_tax_amount        NUMERIC(15,2);
    v_stamp_duty_amount NUMERIC(15,2);
    v_created_by        UUID;
    v_item_type         TEXT;
    v_line_total        NUMERIC(15,2);
    v_item_id           UUID;
    v_po_id             UUID;
    v_currency          TEXT;
    v_rate              NUMERIC;
    v_fx_rate_id        UUID;
    v_fx_rate_source    TEXT;
    v_fx_rate_date      DATE;
    v_fx_rec            RECORD;
    v_rate_unchanged    BOOLEAN := FALSE;
    v_financial_changed BOOLEAN := TRUE;
    v_total_idr         NUMERIC(18,2);
    v_sum_debit_idr     NUMERIC(18,2);

    -- Batch resolution variables
    v_product_id        UUID;
    v_make_id           UUID;
    v_batch_number      TEXT;
    v_container_id      UUID;
    v_expiry_date       DATE;
    v_quantity          NUMERIC;
    v_unit_price        NUMERIC;
    v_unit              TEXT;
    v_batch_id          UUID;
    v_resolved_batch_id UUID;
  BEGIN
    v_created_by        := auth.uid();
    v_invoice_date      := (p_invoice_data->>'invoice_date')::DATE;
    v_invoice_number    := p_invoice_data->>'invoice_number';
    v_total_amount      := (p_invoice_data->>'total_amount')::NUMERIC(15,2);
    v_tax_amount        := COALESCE((p_invoice_data->>'tax_amount')::NUMERIC(15,2), 0);
    v_stamp_duty_amount := COALESCE((p_invoice_data->>'stamp_duty_amount')::NUMERIC(15,2), 0);
    v_supplier_id       := (p_invoice_data->>'supplier_id')::UUID;
    v_po_id             := NULLIF(p_invoice_data->>'purchase_order_id', '')::UUID;
    v_currency          := upper(coalesce(NULLIF(btrim(p_invoice_data->>'currency'), ''), 'IDR'));

    v_fx_rate_id        := NULLIF(btrim(COALESCE(p_invoice_data->>'fx_rate_id', '')), '')::UUID;
    v_fx_rate_source    := NULLIF(btrim(COALESCE(p_invoice_data->>'fx_rate_source', '')), '');
    v_fx_rate_date      := NULLIF(btrim(COALESCE(p_invoice_data->>'fx_rate_date', '')), '')::DATE;

    IF p_invoice_id IS NOT NULL THEN
      SELECT * INTO v_existing_pi FROM public.purchase_invoices WHERE id = p_invoice_id FOR UPDATE;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'Purchase invoice % not found', p_invoice_id;
      END IF;
    END IF;

    -- ── FX validation & metadata resolution ────────────────────────────────────
    IF v_currency = 'IDR' THEN
      v_rate := 1;
      v_fx_rate_id := NULL;
      v_fx_rate_date := COALESCE(v_fx_rate_date, v_invoice_date, CURRENT_DATE);
      v_fx_rate_source := COALESCE(v_fx_rate_source, 'Functional Currency (IDR)');
    ELSE
      v_rate := NULLIF((p_invoice_data->>'exchange_rate')::NUMERIC, 0);

      -- On EDIT, if the rate is unchanged and caller omitted source/date/id, preserve existing metadata
      IF p_invoice_id IS NOT NULL
         AND upper(coalesce(v_existing_pi.currency, 'IDR')) = v_currency
         AND v_rate IS NOT NULL
         AND ABS(v_rate - COALESCE(v_existing_pi.exchange_rate, 0)) <= 0.0001
         AND (v_fx_rate_id IS NULL OR v_fx_rate_id = v_existing_pi.fx_rate_id) THEN
        v_rate_unchanged := TRUE;
        v_fx_rate_id     := COALESCE(v_fx_rate_id, v_existing_pi.fx_rate_id);
        v_fx_rate_source := COALESCE(v_fx_rate_source, v_existing_pi.fx_rate_source, 'User-Confirmed Transaction Rate');
        v_fx_rate_date   := COALESCE(v_fx_rate_date, v_existing_pi.fx_rate_date, v_invoice_date);
      END IF;

      IF NOT v_rate_unchanged THEN
        IF v_fx_rate_id IS NOT NULL THEN
          SELECT id, rate, effective_date, rate_source, rate_type, approval_status, approved_by, created_by
            INTO v_fx_rec
            FROM public.fx_exchange_rates
           WHERE id = v_fx_rate_id
             AND UPPER(from_currency) = v_currency
             AND UPPER(to_currency) = 'IDR'
             AND approval_status IN ('approved', 'confirmed')
             AND rate > 0;

          IF v_fx_rec.id IS NULL THEN
            RAISE EXCEPTION 'Selected fx_rate_id % is missing, unapproved/unconfirmed, or invalid for %/IDR',
              v_fx_rate_id, v_currency
              USING ERRCODE = 'P0001';
          END IF;

          IF v_fx_rec.approved_by IS NULL THEN
            RAISE EXCEPTION 'Selected FX rate % lacks authorized approver/confirmer metadata',
              v_fx_rate_id
              USING ERRCODE = 'P0001';
          END IF;

          IF v_fx_rec.approval_status = 'approved'
             AND v_fx_rec.created_by IS NOT NULL
             AND v_fx_rec.approved_by = v_fx_rec.created_by THEN
            RAISE EXCEPTION 'Maker-checker violation: approved FX rate % cannot be approved by its creator',
              v_fx_rate_id
              USING ERRCODE = 'P0001';
          END IF;

          IF v_fx_rec.effective_date > COALESCE(v_invoice_date, CURRENT_DATE) THEN
            RAISE EXCEPTION 'Selected FX rate % is effective on %, which is future-dated relative to invoice date %',
              v_fx_rate_id, v_fx_rec.effective_date, COALESCE(v_invoice_date, CURRENT_DATE)
              USING ERRCODE = 'P0001';
          END IF;

          IF v_rate IS NOT NULL AND ABS(v_rate - v_fx_rec.rate) > 0.0001 THEN
            RAISE EXCEPTION 'Purchase invoice % exchange rate (%) does not match selected authorized FX rate (%)',
              v_invoice_number, v_rate, v_fx_rec.rate
              USING ERRCODE = 'P0001';
          END IF;

          v_rate           := v_fx_rec.rate;
          v_fx_rate_date   := COALESCE(v_fx_rate_date, v_fx_rec.effective_date);
          v_fx_rate_source := COALESCE(
            v_fx_rate_source,
            COALESCE(v_fx_rec.rate_source, 'FX Registry') || ' (' || COALESCE(v_fx_rec.rate_type, v_fx_rec.approval_status) || ')'
          );
        ELSE
          IF v_rate IS NULL OR v_rate <= 1 THEN
            RAISE EXCEPTION 'Purchase invoice % requires a valid positive transaction-date exchange rate greater than 1 for %',
              v_invoice_number, v_currency
              USING ERRCODE = 'P0001';
          END IF;

          v_fx_rate_date := COALESCE(v_fx_rate_date, v_invoice_date, CURRENT_DATE);
          IF v_fx_rate_date > COALESCE(v_invoice_date, CURRENT_DATE) THEN
            RAISE EXCEPTION 'Transaction exchange rate date (%) cannot be future-dated relative to invoice date (%)',
              v_fx_rate_date, COALESCE(v_invoice_date, CURRENT_DATE)
              USING ERRCODE = 'P0001';
          END IF;

          v_fx_rate_source := COALESCE(v_fx_rate_source, 'User-Confirmed Transaction Rate');

          -- Link fx_rate_id only if an exact authorized registry entry exists for this date and rate
          SELECT id INTO v_fx_rec
            FROM public.fx_exchange_rates
           WHERE UPPER(from_currency) = v_currency
             AND UPPER(to_currency) = 'IDR'
             AND approval_status IN ('approved', 'confirmed')
             AND approved_by IS NOT NULL
             AND NOT (approval_status = 'approved' AND created_by IS NOT NULL AND approved_by = created_by)
             AND effective_date = v_fx_rate_date
             AND effective_date <= COALESCE(v_invoice_date, CURRENT_DATE)
             AND ABS(rate - v_rate) <= 0.0001
           ORDER BY approved_at DESC NULLS LAST, created_at DESC
           LIMIT 1;

          IF v_fx_rec.id IS NOT NULL THEN
            v_fx_rate_id := v_fx_rec.id;
          END IF;
        END IF;
      ELSE
        -- Even when rate is unchanged, validate explicit rate date is not future-dated
        IF v_fx_rate_date > COALESCE(v_invoice_date, CURRENT_DATE) THEN
          RAISE EXCEPTION 'Transaction exchange rate date (%) cannot be future-dated relative to invoice date (%)',
            v_fx_rate_date, COALESCE(v_invoice_date, CURRENT_DATE)
            USING ERRCODE = 'P0001';
        END IF;
      END IF;
    END IF;

    v_total_idr := ROUND(v_total_amount * v_rate, 2);

    SELECT id INTO v_ap_account_id  FROM chart_of_accounts WHERE code = '2110' LIMIT 1;
    SELECT id INTO v_ppn_account_id FROM chart_of_accounts WHERE code = '1150' LIMIT 1;
    SELECT id INTO v_bm_account_id  FROM chart_of_accounts WHERE code = '6950' LIMIT 1;

    IF v_ap_account_id IS NULL THEN
      RAISE EXCEPTION 'A/P account (code 2110) not found in chart of accounts';
    END IF;

    PERFORM pg_advisory_xact_lock(hashtext('je_number_' || TO_CHAR(v_invoice_date, 'YYMM')));

    IF p_invoice_id IS NULL THEN
      -- ── CREATE path ──────────────────────────────────────────────────────────

      v_je_number := 'JE-' || TO_CHAR(v_invoice_date, 'YYMM') || '-' || LPAD((
        SELECT COALESCE(MAX(CAST(SUBSTRING(entry_number FROM '(\d+)$') AS INTEGER)), 0) + 1
        FROM journal_entries
        WHERE entry_number LIKE 'JE-' || TO_CHAR(v_invoice_date, 'YYMM') || '-%'
      )::TEXT, 4, '0');

      INSERT INTO journal_entries (
        entry_number, entry_date, source_module, reference_id, reference_number,
        description, total_debit, total_credit, is_posted, posted_by, created_by,
        transaction_currency, functional_currency, exchange_rate, amounts_are_functional
      ) VALUES (
        v_je_number, v_invoice_date, 'purchase_invoice', gen_random_uuid(), v_invoice_number,
        'Purchase Invoice: ' || v_invoice_number,
        0, v_total_idr, TRUE, v_created_by, v_created_by,
        v_currency, 'IDR', v_rate, TRUE
      ) RETURNING id INTO v_je_id;

      INSERT INTO purchase_invoices (
        invoice_number, supplier_id, invoice_date, due_date,
        currency, exchange_rate, fx_rate_id, fx_rate_source, fx_rate_date,
        subtotal, tax_amount, stamp_duty_amount, total_amount,
        paid_amount, status,
        faktur_pajak_number, notes, document_urls,
        requires_faktur_pajak, purchase_type,
        purchase_order_id,
        journal_entry_id, created_by
      ) VALUES (
        v_invoice_number,
        v_supplier_id,
        v_invoice_date,
        NULLIF(p_invoice_data->>'due_date', '')::DATE,
        v_currency,
        v_rate,
        v_fx_rate_id,
        v_fx_rate_source,
        v_fx_rate_date,
        COALESCE((p_invoice_data->>'subtotal')::NUMERIC, 0),
        v_tax_amount,
        v_stamp_duty_amount,
        v_total_amount,
        0,
        'unpaid',
        NULLIF(p_invoice_data->>'faktur_pajak_number', ''),
        NULLIF(p_invoice_data->>'notes', ''),
        CASE
          WHEN p_invoice_data -> 'document_urls' IS NOT NULL
            AND jsonb_array_length(p_invoice_data -> 'document_urls') > 0
          THEN ARRAY(SELECT jsonb_array_elements_text(p_invoice_data -> 'document_urls'))
          ELSE NULL
        END,
        COALESCE((p_invoice_data->>'requires_faktur_pajak')::BOOLEAN, FALSE),
        COALESCE(p_invoice_data->>'purchase_type', 'inventory'),
        v_po_id,
        v_je_id,
        v_created_by
      ) RETURNING id INTO v_invoice_id;

      UPDATE journal_entries SET reference_id = v_invoice_id WHERE id = v_je_id;

    ELSE
      -- ── EDIT path ──────────────────────────────────────────────────────────

      v_invoice_id := p_invoice_id;
      v_je_id := v_existing_pi.journal_entry_id;

      -- Detect whether this is a pure metadata-only header edit (no financial/item/date/FX changes)
      v_financial_changed := (
        v_existing_pi.invoice_date IS DISTINCT FROM v_invoice_date
        OR v_existing_pi.invoice_number IS DISTINCT FROM v_invoice_number
        OR v_existing_pi.supplier_id IS DISTINCT FROM v_supplier_id
        OR upper(coalesce(v_existing_pi.currency, 'IDR')) IS DISTINCT FROM v_currency
        OR ABS(COALESCE(v_existing_pi.exchange_rate, 1) - v_rate) > 0.0001
        OR COALESCE(v_existing_pi.total_amount, 0) IS DISTINCT FROM v_total_amount
        OR COALESCE(v_existing_pi.tax_amount, 0) IS DISTINCT FROM v_tax_amount
        OR COALESCE(v_existing_pi.stamp_duty_amount, 0) IS DISTINCT FROM v_stamp_duty_amount
        OR v_je_id IS NULL
      );

      IF NOT v_financial_changed THEN
        -- Check if item lines changed relative to existing items
        SELECT EXISTS (
          SELECT 1
            FROM jsonb_array_elements(COALESCE(p_items, '[]'::jsonb)) x
            LEFT JOIN public.purchase_invoice_items pii ON pii.id = NULLIF(x->>'id', '')::UUID
           WHERE pii.id IS NULL
              OR pii.item_type IS DISTINCT FROM (x->>'item_type')
              OR pii.line_total IS DISTINCT FROM COALESCE((x->>'line_total')::NUMERIC(15,2), 0)
              OR pii.expense_account_id IS DISTINCT FROM NULLIF(x->>'expense_account_id', '')::UUID
              OR pii.asset_account_id IS DISTINCT FROM NULLIF(x->>'asset_account_id', '')::UUID
        ) OR (
          (SELECT count(*) FROM public.purchase_invoice_items WHERE purchase_invoice_id = v_invoice_id)
          <> jsonb_array_length(COALESCE(p_items, '[]'::jsonb))
        ) INTO v_financial_changed;
      END IF;

      IF v_financial_changed AND v_je_id IS NOT NULL THEN
        SELECT * INTO v_existing_je FROM public.journal_entries WHERE id = v_je_id FOR UPDATE;
        IF FOUND THEN
          SELECT status INTO v_period_status
            FROM public.accounting_periods
           WHERE v_existing_je.entry_date BETWEEN start_date AND end_date
           ORDER BY start_date DESC LIMIT 1;
          IF v_period_status IS NOT NULL AND v_period_status <> 'open' THEN
            RAISE EXCEPTION 'Cannot modify Purchase Invoice % journal in a closed/locked accounting period (%)',
              v_invoice_number, v_period_status;
          END IF;
        END IF;

        IF v_invoice_date IS DISTINCT FROM v_existing_je.entry_date THEN
          SELECT status INTO v_period_status
            FROM public.accounting_periods
           WHERE v_invoice_date BETWEEN start_date AND end_date
           ORDER BY start_date DESC LIMIT 1;
          IF v_period_status IS NOT NULL AND v_period_status <> 'open' THEN
            RAISE EXCEPTION 'Cannot move Purchase Invoice % journal into a closed/locked accounting period (%)',
              v_invoice_number, v_period_status;
          END IF;
        END IF;
      END IF;

      UPDATE public.purchase_invoices SET
        invoice_number        = v_invoice_number,
        supplier_id           = v_supplier_id,
        invoice_date          = v_invoice_date,
        due_date              = NULLIF(p_invoice_data->>'due_date', '')::DATE,
        currency              = v_currency,
        exchange_rate         = v_rate,
        fx_rate_id            = v_fx_rate_id,
        fx_rate_source        = v_fx_rate_source,
        fx_rate_date          = v_fx_rate_date,
        subtotal              = COALESCE((p_invoice_data->>'subtotal')::NUMERIC, 0),
        tax_amount            = v_tax_amount,
        stamp_duty_amount     = v_stamp_duty_amount,
        total_amount          = v_total_amount,
        faktur_pajak_number   = NULLIF(p_invoice_data->>'faktur_pajak_number', ''),
        notes                 = NULLIF(p_invoice_data->>'notes', ''),
        document_urls         = CASE
                                  WHEN p_invoice_data -> 'document_urls' IS NOT NULL
                                    AND jsonb_array_length(p_invoice_data -> 'document_urls') > 0
                                  THEN ARRAY(SELECT jsonb_array_elements_text(p_invoice_data -> 'document_urls'))
                                  ELSE NULL
                                END,
        requires_faktur_pajak = COALESCE((p_invoice_data->>'requires_faktur_pajak')::BOOLEAN, FALSE),
        purchase_type         = COALESCE(p_invoice_data->>'purchase_type', 'inventory'),
        purchase_order_id     = v_po_id,
        updated_at            = NOW()
      WHERE id = v_invoice_id;

      IF EXISTS (
        SELECT 1 FROM purchase_invoice_items i
        WHERE i.purchase_invoice_id = v_invoice_id
          AND NOT EXISTS (
            SELECT 1 FROM jsonb_array_elements(COALESCE(p_items,'[]'::jsonb)) x
            WHERE NULLIF(x->>'id','')::uuid = i.id
          )
          AND (
            EXISTS (SELECT 1 FROM purchase_invoice_receiving_allocations a WHERE a.purchase_invoice_item_id = i.id)
            OR i.batch_id IS NOT NULL
          )
      ) THEN
        RAISE EXCEPTION 'Cannot remove invoice line with receiving or inventory history';
      END IF;

      DELETE FROM purchase_invoice_items i
      WHERE i.purchase_invoice_id = v_invoice_id
        AND NOT EXISTS (
          SELECT 1 FROM jsonb_array_elements(COALESCE(p_items,'[]'::jsonb)) x
          WHERE NULLIF(x->>'id','')::uuid = i.id
        );

      IF v_financial_changed THEN
        IF v_je_id IS NOT NULL THEN
          DELETE FROM journal_entry_lines WHERE journal_entry_id = v_je_id;
          UPDATE journal_entries SET
            entry_date             = v_invoice_date,
            reference_number       = v_invoice_number,
            description            = 'Purchase Invoice: ' || v_invoice_number,
            total_debit            = 0,
            total_credit           = v_total_idr,
            transaction_currency   = v_currency,
            functional_currency    = 'IDR',
            exchange_rate          = v_rate,
            amounts_are_functional = TRUE
          WHERE id = v_je_id;
        ELSE
          v_je_number := 'JE-' || TO_CHAR(v_invoice_date, 'YYMM') || '-' || LPAD((
            SELECT COALESCE(MAX(CAST(SUBSTRING(entry_number FROM '(\d+)$') AS INTEGER)), 0) + 1
            FROM journal_entries
            WHERE entry_number LIKE 'JE-' || TO_CHAR(v_invoice_date, 'YYMM') || '-%'
          )::TEXT, 4, '0');

          INSERT INTO journal_entries (
            entry_number, entry_date, source_module, reference_id, reference_number,
            description, total_debit, total_credit, is_posted, posted_by, created_by,
            transaction_currency, functional_currency, exchange_rate, amounts_are_functional
          ) VALUES (
            v_je_number, v_invoice_date, 'purchase_invoice', v_invoice_id, v_invoice_number,
            'Purchase Invoice: ' || v_invoice_number,
            0, v_total_idr, TRUE, v_created_by, v_created_by,
            v_currency, 'IDR', v_rate, TRUE
          ) RETURNING id INTO v_je_id;

          UPDATE purchase_invoices SET journal_entry_id = v_je_id WHERE id = v_invoice_id;
        END IF;
      END IF;
    END IF;

    -- ── Insert/Update items and build JE debit lines ───────────────────────────
    v_line_number := 1;

    FOR v_item IN SELECT * FROM jsonb_array_elements(COALESCE(p_items, '[]'::jsonb))
    LOOP
      v_item_type    := v_item->>'item_type';
      v_line_total   := COALESCE((v_item->>'line_total')::NUMERIC(15,2), 0);
      v_item_id      := NULLIF(v_item->>'id', '')::UUID;
      v_product_id   := NULLIF(v_item->>'product_id', '')::UUID;
      v_make_id      := NULLIF(v_item->>'receiving_make_id', '')::UUID;
      v_batch_number := NULLIF(TRIM(v_item->>'receiving_batch_number'), '');
      v_container_id := NULLIF(v_item->>'receiving_import_container_id', '')::UUID;
      v_expiry_date  := NULLIF(v_item->>'receiving_expiry_date', '')::DATE;
      v_quantity     := COALESCE((v_item->>'quantity')::NUMERIC, 1);
      v_unit_price   := COALESCE((v_item->>'unit_price')::NUMERIC, 0);
      v_unit         := v_item->>'unit';
      v_batch_id     := NULLIF(v_item->>'batch_id', '')::UUID;
      v_resolved_batch_id := NULL;

      IF v_item_type = 'inventory' AND v_product_id IS NOT NULL AND v_batch_number IS NOT NULL THEN
        IF v_batch_id IS NOT NULL THEN
          SELECT id INTO v_resolved_batch_id
            FROM public.batches
           WHERE id = v_batch_id
             AND product_id = v_product_id
             AND (v_batch_number IS NULL OR batch_number = v_batch_number)
             AND coalesce(is_active, true);
        END IF;

        IF v_resolved_batch_id IS NULL THEN
          SELECT id INTO v_resolved_batch_id
            FROM public.batches
           WHERE product_id = v_product_id
             AND batch_number = v_batch_number
             AND (make_id = v_make_id OR v_make_id IS NULL OR make_id IS NULL)
             AND coalesce(is_active, true)
           ORDER BY (make_id = v_make_id) DESC, created_at DESC
           LIMIT 1;
        END IF;

        IF v_resolved_batch_id IS NULL THEN
          SELECT id INTO v_resolved_batch_id
            FROM public.batches
           WHERE product_id = v_product_id
             AND batch_number = v_batch_number
             AND coalesce(is_active, true)
           ORDER BY created_at DESC
           LIMIT 1;
        END IF;

        IF v_resolved_batch_id IS NULL THEN
          PERFORM set_config('app.canonical_stock_engine', 'on', true);
          INSERT INTO public.batches (
            batch_number, product_id, make_id, import_container_id,
            import_date, import_quantity, current_stock,
            import_price, import_price_usd, exchange_rate_usd_to_idr,
            cost_per_unit, landed_cost_per_unit, final_landed_cost, import_price_per_unit,
            is_active, created_by, purchase_invoice_id, supplier_id, packaging_details, expiry_date
          ) VALUES (
            v_batch_number, v_product_id, v_make_id, v_container_id,
            v_invoice_date, v_quantity, 0,
            v_unit_price, CASE WHEN v_currency = 'USD' THEN v_unit_price ELSE NULL END,
            CASE WHEN v_currency = 'USD' THEN v_rate ELSE NULL END,
            v_unit_price * v_rate,
            CASE WHEN v_container_id IS NULL THEN v_unit_price * v_rate ELSE 0 END,
            CASE WHEN v_container_id IS NULL THEN v_unit_price * v_rate * v_quantity ELSE 0 END,
            v_unit_price * v_rate,
            true, v_created_by, v_invoice_id, v_supplier_id, v_unit, v_expiry_date
          ) RETURNING id INTO v_resolved_batch_id;
        END IF;
      END IF;

      IF v_item_id IS NOT NULL AND EXISTS (SELECT 1 FROM purchase_invoice_items WHERE id = v_item_id AND purchase_invoice_id = v_invoice_id) THEN
        UPDATE purchase_invoice_items SET
          item_type                     = v_item_type,
          product_id                    = v_product_id,
          batch_id                      = COALESCE(v_resolved_batch_id, v_batch_id),
          description                   = v_item->>'description',
          quantity                      = v_quantity,
          unit                          = v_unit,
          unit_price                    = v_unit_price,
          discount_percent              = (v_item->>'discount_percent')::NUMERIC,
          line_total                    = v_line_total,
          tax_amount                    = (v_item->>'tax_amount')::NUMERIC,
          expense_account_id            = NULLIF(v_item->>'expense_account_id','')::UUID,
          asset_account_id              = NULLIF(v_item->>'asset_account_id','')::UUID,
          purchase_order_item_id        = NULLIF(v_item->>'purchase_order_item_id','')::UUID,
          receiving_make_id             = v_make_id,
          receiving_batch_number        = v_batch_number,
          receiving_expiry_date         = v_expiry_date,
          receiving_import_container_id = v_container_id,
          receiving_notes               = NULLIF(v_item->>'receiving_notes','')
        WHERE id = v_item_id;
      ELSE
        INSERT INTO purchase_invoice_items (
          purchase_invoice_id, item_type, product_id, batch_id, description,
          quantity, unit, unit_price, discount_percent, line_total,
          tax_amount, expense_account_id, asset_account_id,
          purchase_order_item_id, receiving_make_id, receiving_batch_number,
          receiving_expiry_date, receiving_import_container_id, receiving_notes
        ) VALUES (
          v_invoice_id,
          v_item_type,
          v_product_id,
          COALESCE(v_resolved_batch_id, v_batch_id),
          v_item->>'description',
          v_quantity,
          v_unit,
          v_unit_price,
          (v_item->>'discount_percent')::NUMERIC,
          v_line_total,
          (v_item->>'tax_amount')::NUMERIC,
          NULLIF(v_item->>'expense_account_id', '')::UUID,
          NULLIF(v_item->>'asset_account_id',   '')::UUID,
          NULLIF(v_item->>'purchase_order_item_id', '')::UUID,
          v_make_id,
          v_batch_number,
          v_expiry_date,
          v_container_id,
          NULLIF(v_item->>'receiving_notes', '')
        );
      END IF;

      IF v_financial_changed THEN
        IF v_item_type = 'inventory' THEN
          SELECT id INTO v_account_id FROM chart_of_accounts WHERE code = '1130' LIMIT 1;
        ELSIF v_item_type = 'fixed_asset' THEN
          v_account_id := NULLIF(v_item->>'asset_account_id', '')::UUID;
          IF v_account_id IS NULL THEN
            SELECT id INTO v_account_id FROM chart_of_accounts WHERE code = '1200' LIMIT 1;
          END IF;
        ELSE
          v_account_id := NULLIF(v_item->>'expense_account_id', '')::UUID;
          IF v_account_id IS NULL THEN
            SELECT id INTO v_account_id FROM chart_of_accounts WHERE code = '5100' LIMIT 1;
          END IF;
        END IF;

        IF v_account_id IS NOT NULL AND v_line_total <> 0 THEN
          INSERT INTO journal_entry_lines (
            journal_entry_id, line_number, account_id, description,
            debit, credit, supplier_id, batch_id,
            transaction_currency, transaction_debit, transaction_credit,
            functional_currency, exchange_rate
          ) VALUES (
            v_je_id, v_line_number, v_account_id,
            COALESCE(LEFT(v_item->>'description', 100), 'Purchase Item'),
            ROUND(v_line_total * v_rate, 2), 0, v_supplier_id, COALESCE(v_resolved_batch_id, v_batch_id),
            v_currency, v_line_total, 0,
            'IDR', v_rate
          );
          v_line_number := v_line_number + 1;
        END IF;
      END IF;
    END LOOP;

    -- Synchronize batch aggregates only for unreceived batches with zero physical stock
    UPDATE public.batches b
       SET import_quantity = agg.total_quantity,
           final_landed_cost = CASE
             WHEN b.import_container_id IS NULL THEN agg.total_cost_idr
             ELSE b.final_landed_cost
           END,
           updated_at = NOW()
      FROM (
        SELECT
          pii.batch_id,
          SUM(pii.quantity) AS total_quantity,
          SUM(COALESCE(pii.line_total, pii.quantity * pii.unit_price) * CASE WHEN pi.currency = 'IDR' THEN 1 ELSE COALESCE(pi.exchange_rate, 1) END) AS total_cost_idr
        FROM public.purchase_invoice_items pii
        JOIN public.purchase_invoices pi ON pi.id = pii.purchase_invoice_id
        WHERE pii.batch_id IN (
          SELECT DISTINCT item_sub.batch_id
          FROM public.purchase_invoice_items item_sub
          WHERE item_sub.purchase_invoice_id = v_invoice_id AND item_sub.batch_id IS NOT NULL
        )
        GROUP BY pii.batch_id
      ) agg
     WHERE b.id = agg.batch_id
       AND COALESCE(b.current_stock, 0) = 0
       AND NOT EXISTS (
         SELECT 1 FROM public.purchase_invoice_receiving_allocations pira WHERE pira.batch_id = b.id
       );

    IF v_financial_changed THEN
      -- PPN Input debit line (DR 1150)
      IF v_tax_amount > 0 AND v_ppn_account_id IS NOT NULL THEN
        INSERT INTO journal_entry_lines (
          journal_entry_id, line_number, account_id, description,
          debit, credit, supplier_id,
          transaction_currency, transaction_debit, transaction_credit,
          functional_currency, exchange_rate
        ) VALUES (
          v_je_id, v_line_number, v_ppn_account_id,
          'PPN Masukan - ' || v_invoice_number,
          ROUND(v_tax_amount * v_rate, 2), 0, v_supplier_id,
          v_currency, v_tax_amount, 0,
          'IDR', v_rate
        );
        v_line_number := v_line_number + 1;
      END IF;

      -- Stamp duty debit line (DR 6950)
      IF v_stamp_duty_amount > 0 AND v_bm_account_id IS NOT NULL THEN
        INSERT INTO journal_entry_lines (
          journal_entry_id, line_number, account_id, description,
          debit, credit, supplier_id,
          transaction_currency, transaction_debit, transaction_credit,
          functional_currency, exchange_rate
        ) VALUES (
          v_je_id, v_line_number, v_bm_account_id,
          'Bea Meterai - ' || v_invoice_number,
          ROUND(v_stamp_duty_amount * v_rate, 2), 0, v_supplier_id,
          v_currency, v_stamp_duty_amount, 0,
          'IDR', v_rate
        );
        v_line_number := v_line_number + 1;
      END IF;

      SELECT COALESCE(SUM(debit), 0) INTO v_sum_debit_idr
        FROM journal_entry_lines
       WHERE journal_entry_id = v_je_id;

      -- A/P credit line (CR 2110), balanced to exact IDR debits
      INSERT INTO journal_entry_lines (
        journal_entry_id, line_number, account_id, description,
        debit, credit, supplier_id,
        transaction_currency, transaction_debit, transaction_credit,
        functional_currency, exchange_rate
      ) VALUES (
        v_je_id, v_line_number, v_ap_account_id,
        'A/P - ' || v_invoice_number,
        0, COALESCE(NULLIF(v_sum_debit_idr, 0), v_total_idr), v_supplier_id,
        v_currency, 0, v_total_amount,
        'IDR', v_rate
      );

      UPDATE journal_entries
         SET total_debit  = (SELECT COALESCE(SUM(debit), 0) FROM journal_entry_lines WHERE journal_entry_id = v_je_id),
             total_credit = (SELECT COALESCE(SUM(credit), 0) FROM journal_entry_lines WHERE journal_entry_id = v_je_id)
       WHERE id = v_je_id;
    END IF;

    RETURN jsonb_build_object(
      'success',        TRUE,
      'invoice_id',     v_invoice_id,
      'invoice_number', v_invoice_number,
      'total_amount',   v_total_amount,
      'fx_rate_id',     v_fx_rate_id,
      'fx_rate_source', v_fx_rate_source,
      'fx_rate_date',   v_fx_rate_date
    );
  END;
$function$;
