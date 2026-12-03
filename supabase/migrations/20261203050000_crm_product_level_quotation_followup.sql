-- Additive migration: Product-level quotation follow-up & partial sales order linking
-- Safe to run without breaking existing queries, historical statuses, or accounting/inventory logic.

-- 1. Product-level quotation, follow-up, won, and lost tracking on crm_inquiry_items
ALTER TABLE public.crm_inquiry_items
  ADD COLUMN IF NOT EXISTS quote_sent_at timestamptz,
  ADD COLUMN IF NOT EXISTS quote_status text NOT NULL DEFAULT 'not_sent',
  ADD COLUMN IF NOT EXISTS won_at timestamptz,
  ADD COLUMN IF NOT EXISTS converted_to_order_id uuid REFERENCES public.sales_orders(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS lost_at timestamptz,
  ADD COLUMN IF NOT EXISTS lost_reason text,
  ADD COLUMN IF NOT EXISTS lost_reason_code text,
  ADD COLUMN IF NOT EXISTS next_follow_up timestamptz,
  ADD COLUMN IF NOT EXISTS last_contact_date timestamptz,
  ADD COLUMN IF NOT EXISTS last_reminder_sent_at timestamptz;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'crm_inquiry_items_quote_status_check'
      AND conrelid = 'public.crm_inquiry_items'::regclass
  ) THEN
    ALTER TABLE public.crm_inquiry_items
      ADD CONSTRAINT crm_inquiry_items_quote_status_check
      CHECK (quote_status IN ('not_sent', 'draft', 'sent', 'won', 'lost'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_crm_inquiry_items_parent_quote_status
  ON public.crm_inquiry_items(parent_inquiry_id, quote_status);

CREATE INDEX IF NOT EXISTS idx_crm_inquiry_items_quote_sent_at
  ON public.crm_inquiry_items(quote_sent_at)
  WHERE quote_sent_at IS NOT NULL;

-- 2. Product-level order linking on sales_order_items (supports partial & multiple orders per inquiry)
ALTER TABLE public.sales_order_items
  ADD COLUMN IF NOT EXISTS crm_inquiry_id uuid REFERENCES public.crm_inquiries(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS crm_inquiry_item_id uuid REFERENCES public.crm_inquiry_items(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_sales_order_items_crm_inquiry_id
  ON public.sales_order_items(crm_inquiry_id)
  WHERE crm_inquiry_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_sales_order_items_crm_inquiry_item_id
  ON public.sales_order_items(crm_inquiry_item_id)
  WHERE crm_inquiry_item_id IS NOT NULL;

-- 3. Conservative backfill: ONLY where quote_status = 'sent' is already established,
--    quote_sent_at is NULL, and price_sent_at holds the exact send timestamp.
UPDATE public.crm_inquiries
SET quote_sent_at = price_sent_at
WHERE quote_status = 'sent'
  AND quote_sent_at IS NULL
  AND price_sent_at IS NOT NULL;
