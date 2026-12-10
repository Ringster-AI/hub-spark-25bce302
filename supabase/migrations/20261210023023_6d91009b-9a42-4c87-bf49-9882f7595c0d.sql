REVOKE ALL ON public.scheduled_email_authorizations FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.scheduled_email_authorizations TO service_role;