
BEGIN;
DROP POLICY IF EXISTS "Users can view all credit notes" ON public.credit_notes;
DROP POLICY IF EXISTS "Users can view all credit note items" ON public.credit_note_items;
COMMIT;
;
