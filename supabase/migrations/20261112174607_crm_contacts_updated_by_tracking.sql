
ALTER TABLE public.crm_contacts
  ADD COLUMN IF NOT EXISTS updated_by uuid
  REFERENCES public.user_profiles(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_crm_contacts_updated_by
  ON public.crm_contacts(updated_by);

CREATE OR REPLACE FUNCTION public.set_crm_contacts_updated_metadata()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  NEW.updated_at := now();
  IF auth.uid() IS NOT NULL THEN
    NEW.updated_by := auth.uid();
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS set_crm_contacts_updated_metadata ON public.crm_contacts;
CREATE TRIGGER set_crm_contacts_updated_metadata
BEFORE UPDATE ON public.crm_contacts
FOR EACH ROW
EXECUTE FUNCTION public.set_crm_contacts_updated_metadata();
;
