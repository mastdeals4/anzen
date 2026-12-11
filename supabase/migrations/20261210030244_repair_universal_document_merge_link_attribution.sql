-- Restore audit and relationship metadata on PEG links copied by the
-- 20261208100000 Universal Document Bank redesign migration.
-- Source rows remain in the private pre-migration snapshot.
UPDATE public.universal_document_links AS target
SET
  product_id = source.product_id,
  product_source_id = source.product_source_id,
  batch_id = source.batch_id,
  batch_number = source.batch_number,
  notes = source.notes,
  is_primary = source.is_primary,
  created_by = source.created_by,
  created_at = source.created_at
FROM private.universal_document_links_backup_20261208 AS source
WHERE source.document_id IN (
  'c0342373-0ee5-44c1-a787-c2ffae228ee6',
  'ed911ec0-aacb-4310-9fbf-c458bcc8ab22',
  '3cc4ab69-29c1-4ae9-9ec3-1e1e55f70553',
  '8f25ced7-1f73-4e0d-9a75-9db519095e37',
  '949df5e3-7d42-48a9-a9e5-9e6e498001db',
  '97ec7b7b-b6f7-4821-ae00-36bf95874804'
)
AND target.document_id = CASE
  WHEN source.document_id IN (
    'c0342373-0ee5-44c1-a787-c2ffae228ee6',
    'ed911ec0-aacb-4310-9fbf-c458bcc8ab22'
  ) THEN '3f5e2e81-271a-4a12-baf7-b2f93c6b7dd5'::uuid
  WHEN source.document_id IN (
    '3cc4ab69-29c1-4ae9-9ec3-1e1e55f70553',
    '8f25ced7-1f73-4e0d-9a75-9db519095e37'
  ) THEN '0ed74408-a18d-4c62-922f-a5ad61157e57'::uuid
  ELSE '5b361259-5bd8-4678-911c-74dd39d2cdf3'::uuid
END
AND target.entity_type = source.entity_type
AND target.entity_id = source.entity_id;
