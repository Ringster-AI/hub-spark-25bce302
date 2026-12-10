CREATE TABLE public.scheduled_email_authorizations (
  token_hash text PRIMARY KEY,
  job_name text NOT NULL,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
GRANT ALL ON public.scheduled_email_authorizations TO service_role;
ALTER TABLE public.scheduled_email_authorizations ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Internal service manages scheduled email authorization" ON public.scheduled_email_authorizations TO service_role USING (true) WITH CHECK (true);

CREATE FUNCTION public.issue_scheduled_email_authorization(p_job_name text)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_token text;
BEGIN
  IF p_job_name NOT IN ('process-booking-reminders','email-lifecycle-cron') THEN RAISE EXCEPTION 'Unknown scheduled email job'; END IF;
  DELETE FROM public.scheduled_email_authorizations WHERE expires_at < now();
  v_token := gen_random_uuid()::text || gen_random_uuid()::text;
  INSERT INTO public.scheduled_email_authorizations(token_hash,job_name,expires_at)
  VALUES (encode(sha256(convert_to(v_token,'UTF8')),'hex'),p_job_name,now()+interval '5 minutes');
  RETURN v_token;
END;
$$;
REVOKE ALL ON FUNCTION public.issue_scheduled_email_authorization(text) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.consume_scheduled_email_authorization(p_job_name text, p_token text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_consumed boolean;
BEGIN
  DELETE FROM public.scheduled_email_authorizations
  WHERE token_hash=encode(sha256(convert_to(p_token,'UTF8')),'hex') AND job_name=p_job_name AND expires_at > now()
  RETURNING true INTO v_consumed;
  RETURN COALESCE(v_consumed,false);
END;
$$;
REVOKE ALL ON FUNCTION public.consume_scheduled_email_authorization(text,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.consume_scheduled_email_authorization(text,text) TO service_role;

DO $$
DECLARE j record; v_target text; v_command text;
BEGIN
  FOR j IN SELECT jobid, jobname, command FROM cron.job WHERE jobname IN ('process-booking-reminders-every-15min','email-lifecycle-cron-daily') LOOP
    v_target := CASE WHEN j.jobname='process-booking-reminders-every-15min' THEN 'process-booking-reminders' ELSE 'email-lifecycle-cron' END;
    v_command := replace(j.command, 'jsonb_build_object(''triggered_at'', now())',
      format('jsonb_build_object(''triggered_at'', now(), ''scheduler_authorization'', public.issue_scheduled_email_authorization(%L))',v_target));
    IF v_command=j.command THEN RAISE EXCEPTION 'Scheduled email request format changed'; END IF;
    PERFORM cron.alter_job(j.jobid,command := v_command);
  END LOOP;
END;
$$;