CREATE OR REPLACE VIEW public.dc_item_invoice_status AS
SELECT
  dci.id AS dc_item_id,
  dci.challan_id,
  dc.challan_number,
  dc.challan_date,
  dc.customer_id,
  c.company_name AS customer_name,
  dci.product_id,
  p.product_name,
  dci.batch_id,
  b.batch_number,
  dci.quantity AS original_quantity,
  p.unit,
  dci.pack_size,
  dci.pack_type,
  dci.number_of_packs,
  COALESCE(sum(sii.quantity), 0::numeric) AS invoiced_quantity,
  dci.quantity - COALESCE(sum(sii.quantity), 0::numeric) AS remaining_quantity,
  CASE
    WHEN COALESCE(sum(sii.quantity), 0::numeric) = 0::numeric THEN 'not_invoiced'::text
    WHEN COALESCE(sum(sii.quantity), 0::numeric) >= dci.quantity THEN 'fully_invoiced'::text
    ELSE 'partially_invoiced'::text
  END AS status,
  array_agg(DISTINCT si.invoice_number ORDER BY si.invoice_number) FILTER (WHERE si.invoice_number IS NOT NULL) AS invoice_numbers,
  count(DISTINCT sii.invoice_id) AS invoice_count
FROM delivery_challan_items dci
JOIN delivery_challans dc ON dci.challan_id = dc.id
LEFT JOIN customers c ON dc.customer_id = c.id
LEFT JOIN products p ON dci.product_id = p.id
LEFT JOIN batches b ON dci.batch_id = b.id
LEFT JOIN sales_invoice_items sii ON dci.id = sii.delivery_challan_item_id
LEFT JOIN sales_invoices si ON sii.invoice_id = si.id
WHERE dc.approval_status = 'approved'::dc_approval_status
GROUP BY dci.id, dci.challan_id, dc.challan_number, dc.challan_date, dc.customer_id, c.company_name, dci.product_id, p.product_name, p.unit, dci.batch_id, b.batch_number, dci.quantity, dci.pack_size, dci.pack_type, dci.number_of_packs;;
