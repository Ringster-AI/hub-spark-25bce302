REVOKE ALL ON TABLE public.try_ringster_call_requests FROM PUBLIC, anon, authenticated;

REVOKE EXECUTE ON FUNCTION public.list_campaign_consent_reviews() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.list_campaign_consent_reviews() TO service_role;

REVOKE EXECUTE ON FUNCTION public.admin_review_campaign_consent(uuid, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_review_campaign_consent(uuid, text, text) TO service_role;