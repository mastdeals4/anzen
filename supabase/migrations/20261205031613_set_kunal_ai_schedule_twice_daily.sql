DO $$
DECLARE
  v_job_id bigint;
BEGIN
  FOR v_job_id IN
    SELECT jobid
    FROM cron.job
    WHERE jobname = 'sapj-gmail-agent-1300'
  LOOP
    PERFORM cron.unschedule(v_job_id);
  END LOOP;

  IF NOT EXISTS (
    SELECT 1 FROM cron.job
    WHERE jobname = 'sapj-gmail-agent-0800'
      AND schedule = '0 1 * * *'
      AND active = true
  ) THEN
    RAISE EXCEPTION 'Expected active 08:00 Jakarta Kunal AI job was not found';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM cron.job
    WHERE jobname = 'sapj-gmail-agent-1800'
      AND schedule = '0 11 * * *'
      AND active = true
  ) THEN
    RAISE EXCEPTION 'Expected active 18:00 Jakarta Kunal AI job was not found';
  END IF;
END
$$;;
