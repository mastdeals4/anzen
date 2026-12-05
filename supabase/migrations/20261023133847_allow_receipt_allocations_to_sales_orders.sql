ALTER TABLE public.voucher_allocations
  DROP CONSTRAINT voucher_allocations_check;

ALTER TABLE public.voucher_allocations
  ADD CONSTRAINT voucher_allocations_check
  CHECK (
    (
      voucher_type = 'receipt'
      AND receipt_voucher_id IS NOT NULL
      AND (
        sales_invoice_id IS NOT NULL
        OR sales_order_id IS NOT NULL
      )
    )
    OR (
      voucher_type = 'payment'
      AND payment_voucher_id IS NOT NULL
      AND purchase_invoice_id IS NOT NULL
    )
    OR (
      voucher_type = 'payment'
      AND payment_voucher_id IS NOT NULL
      AND finance_expense_id IS NOT NULL
    )
  );;
