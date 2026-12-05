
-- pg_net 0.19.5 is non-relocatable, so ALTER EXTENSION SET SCHEMA is not supported.
-- Supabase's supported fix is drop/recreate with the registration schema set to extensions.
-- Preflight evidence: net.http_request_queue is empty; all dispatcher call sites are
-- PL/pgSQL source references (not catalog dependencies); the six cron jobs are preserved.
DROP EXTENSION pg_net;
CREATE EXTENSION pg_net WITH SCHEMA extensions;
;
