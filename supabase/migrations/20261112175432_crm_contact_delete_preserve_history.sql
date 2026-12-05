
ALTER TABLE public.crm_email_activities
  DROP CONSTRAINT IF EXISTS crm_email_activities_contact_id_fkey;
ALTER TABLE public.crm_email_activities
  ADD CONSTRAINT crm_email_activities_contact_id_fkey
  FOREIGN KEY (contact_id) REFERENCES public.crm_contacts(id) ON DELETE SET NULL;

ALTER TABLE public.crm_company_domain_mapping
  DROP CONSTRAINT IF EXISTS crm_company_domain_mapping_primary_contact_id_fkey;
ALTER TABLE public.crm_company_domain_mapping
  ADD CONSTRAINT crm_company_domain_mapping_primary_contact_id_fkey
  FOREIGN KEY (primary_contact_id) REFERENCES public.crm_contacts(id) ON DELETE SET NULL;

ALTER TABLE public.crm_quick_actions_log
  DROP CONSTRAINT IF EXISTS crm_quick_actions_log_contact_id_fkey;
ALTER TABLE public.crm_quick_actions_log
  ADD CONSTRAINT crm_quick_actions_log_contact_id_fkey
  FOREIGN KEY (contact_id) REFERENCES public.crm_contacts(id) ON DELETE SET NULL;

ALTER TABLE public.crm_activity_logs
  DROP CONSTRAINT IF EXISTS crm_activity_logs_contact_id_fkey;
ALTER TABLE public.crm_activity_logs
  ADD CONSTRAINT crm_activity_logs_contact_id_fkey
  FOREIGN KEY (contact_id) REFERENCES public.crm_contacts(id) ON DELETE SET NULL;

UPDATE public.crm_contacts c
SET total_inquiries = (SELECT count(*)::integer FROM public.crm_inquiries i WHERE i.crm_contact_id=c.id),
    updated_at = now(),
    updated_by = '1075a773-bb55-4296-bc71-af2eab9a0780'
WHERE c.id='b668e821-d94a-4362-a7fb-c9402eb1352c';
;
