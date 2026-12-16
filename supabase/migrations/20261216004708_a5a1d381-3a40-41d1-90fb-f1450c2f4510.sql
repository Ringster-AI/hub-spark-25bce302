ALTER TABLE public.campaign_consent_attestations
  ADD COLUMN review_status text NOT NULL DEFAULT 'pending',
  ADD COLUMN reviewed_by uuid,
  ADD COLUMN reviewed_at timestamptz,
  ADD COLUMN review_notes text;

CREATE INDEX campaign_consent_attestations_review_status_idx
  ON public.campaign_consent_attestations (review_status, campaign_id);

CREATE OR REPLACE FUNCTION public.guard_consent_attestation()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
BEGIN
  IF NEW.consent_source IS NULL OR NEW.consent_source NOT IN
     ('existing_customer', 'web_form', 'written_consent', 'inbound_request', 'other') THEN
    RAISE EXCEPTION 'Choose how consent was obtained';
  END IF;

  -- A fresh attestation always supersedes earlier approvals and needs a new review.
  NEW.review_status := 'pending';
  NEW.reviewed_by := NULL;
  NEW.reviewed_at := NULL;
  NEW.review_notes := NULL;
  UPDATE public.campaign_consent_attestations
  SET review_status = 'superseded'
  WHERE campaign_id = NEW.campaign_id
    AND review_status IN ('pending', 'approved');

  IF coalesce(auth.role(), '') IN ('anon', 'authenticated') THEN
    NEW.user_id := auth.uid();
    NEW.attested_by_email := auth.jwt() ->> 'email';
    NEW.attested_at := now();
    NEW.created_at := now();
    BEGIN
      NEW.ip_address := nullif(btrim(split_part(
        coalesce(current_setting('request.headers', true)::json ->> 'x-forwarded-for', ''), ',', 1)), '');
    EXCEPTION WHEN OTHERS THEN
      NEW.ip_address := NULL;
    END;
  END IF;
  RETURN NEW;
END;
$function$;
REVOKE EXECUTE ON FUNCTION public.guard_consent_attestation() FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.guard_campaign_consent_status()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO 'public'
AS $function$
BEGIN
  IF NEW.status IN ('running', 'scheduled')
     AND OLD.status IS DISTINCT FROM NEW.status
     AND NOT EXISTS (
       SELECT 1 FROM public.campaign_consent_attestations a
       WHERE a.campaign_id = NEW.id
         AND a.user_id = NEW.user_id
         AND a.review_status = 'approved'
         AND a.reviewed_by IS NOT NULL
         AND a.reviewed_at IS NOT NULL
     ) THEN
    RAISE EXCEPTION 'Campaign consent must be approved before calls can be scheduled or started';
  END IF;
  RETURN NEW;
END;
$function$;
REVOKE EXECUTE ON FUNCTION public.guard_campaign_consent_status() FROM PUBLIC, anon, authenticated;
CREATE TRIGGER guard_campaign_consent_status
  BEFORE UPDATE OF status ON public.campaigns
  FOR EACH ROW EXECUTE FUNCTION public.guard_campaign_consent_status();

CREATE OR REPLACE FUNCTION public.list_campaign_consent_reviews()
RETURNS TABLE (
  id uuid,
  campaign_id uuid,
  campaign_name text,
  user_id uuid,
  attested_by_email text,
  consent_source text,
  consent_notes text,
  contact_count integer,
  attested_at timestamptz,
  review_status text,
  reviewed_at timestamptz,
  review_notes text,
  requested_status text,
  scheduled_start timestamptz
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
BEGIN
  IF auth.role() <> 'service_role' AND NOT EXISTS (
    SELECT 1 FROM public.user_roles ur
    WHERE ur.user_id = auth.uid() AND ur.role IN ('admin', 'super_admin')
  ) THEN
    RAISE EXCEPTION 'Administrator access required';
  END IF;

  RETURN QUERY
  SELECT a.id, a.campaign_id, c.name, a.user_id, a.attested_by_email,
         a.consent_source, a.consent_notes, a.contact_count, a.attested_at,
         a.review_status, a.reviewed_at, a.review_notes,
         c.config ->> 'requestedStatus', c.scheduled_start
  FROM public.campaign_consent_attestations a
  JOIN public.campaigns c ON c.id = a.campaign_id
  ORDER BY (a.review_status = 'pending') DESC, a.attested_at DESC
  LIMIT 200;
END;
$function$;
REVOKE EXECUTE ON FUNCTION public.list_campaign_consent_reviews() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.list_campaign_consent_reviews() TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.admin_review_campaign_consent(
  p_attestation_id uuid,
  p_decision text,
  p_review_notes text
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_campaign_id uuid;
  v_owner_id uuid;
  v_requested_status text;
  v_scheduled_start timestamptz;
BEGIN
  IF auth.role() <> 'service_role' AND NOT EXISTS (
    SELECT 1 FROM public.user_roles ur
    WHERE ur.user_id = auth.uid() AND ur.role IN ('admin', 'super_admin')
  ) THEN
    RAISE EXCEPTION 'Administrator access required';
  END IF;
  IF p_decision NOT IN ('approved', 'rejected') THEN
    RAISE EXCEPTION 'Choose approval or rejection';
  END IF;
  IF p_review_notes IS NULL OR char_length(btrim(p_review_notes)) < 10
     OR char_length(p_review_notes) > 2000 THEN
    RAISE EXCEPTION 'Review notes must be between 10 and 2000 characters';
  END IF;

  SELECT a.campaign_id, a.user_id INTO v_campaign_id, v_owner_id
  FROM public.campaign_consent_attestations a
  WHERE a.id = p_attestation_id
    AND a.review_status IN ('pending', 'approved', 'rejected')
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Consent review is unavailable or superseded';
  END IF;
  IF auth.role() <> 'service_role' AND v_owner_id = auth.uid() THEN
    RAISE EXCEPTION 'A different administrator must review this consent';
  END IF;

  UPDATE public.campaign_consent_attestations
  SET review_status = p_decision,
      reviewed_by = auth.uid(),
      reviewed_at = now(),
      review_notes = btrim(p_review_notes)
  WHERE id = p_attestation_id;

  SELECT c.config ->> 'requestedStatus', c.scheduled_start
  INTO v_requested_status, v_scheduled_start
  FROM public.campaigns c WHERE c.id = v_campaign_id;

  IF p_decision = 'approved' THEN
    UPDATE public.campaigns c
    SET status = CASE
      WHEN v_requested_status = 'scheduled'
           AND v_scheduled_start IS NOT NULL
           AND v_scheduled_start > now() THEN 'scheduled'
      ELSE 'running'
    END
    WHERE c.id = v_campaign_id AND c.status = 'draft';
  ELSE
    UPDATE public.campaigns c SET status = 'paused'
    WHERE c.id = v_campaign_id AND c.status IN ('running', 'scheduled');
  END IF;
END;
$function$;
REVOKE EXECUTE ON FUNCTION public.admin_review_campaign_consent(uuid, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_review_campaign_consent(uuid, text, text) TO authenticated, service_role;

CREATE TABLE public.try_ringster_call_requests (
  id uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  phone_number text NOT NULL,
  contact_name text NOT NULL,
  company text,
  website text,
  verification_code_hash text NOT NULL,
  status text NOT NULL DEFAULT 'pending',
  attempts integer NOT NULL DEFAULT 0,
  ip_address text,
  expires_at timestamptz NOT NULL DEFAULT (now() + interval '10 minutes'),
  verified_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
GRANT ALL ON public.try_ringster_call_requests TO service_role;
ALTER TABLE public.try_ringster_call_requests ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Service role manages demo call requests"
  ON public.try_ringster_call_requests FOR ALL TO service_role
  USING (true) WITH CHECK (true);
CREATE INDEX try_ringster_call_requests_phone_created_idx
  ON public.try_ringster_call_requests (phone_number, created_at DESC);
CREATE TRIGGER update_try_ringster_call_requests_updated_at
  BEFORE UPDATE ON public.try_ringster_call_requests
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

CREATE OR REPLACE FUNCTION public.create_try_ringster_call_request(
  p_phone_number text,
  p_contact_name text,
  p_company text,
  p_website text,
  p_code text,
  p_ip_address text
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'extensions'
AS $function$
DECLARE
  v_id uuid;
BEGIN
  IF auth.role() <> 'service_role' THEN RAISE EXCEPTION 'Not authorized'; END IF;
  IF p_phone_number !~ '^\+[1-9][0-9]{7,14}$' THEN RAISE EXCEPTION 'Invalid phone number'; END IF;
  IF p_contact_name IS NULL OR char_length(btrim(p_contact_name)) NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION 'Invalid name';
  END IF;
  IF char_length(coalesce(p_company, '')) > 200 OR char_length(coalesce(p_website, '')) > 500
     OR char_length(coalesce(p_ip_address, '')) > 100 OR p_code !~ '^[0-9]{6}$' THEN
    RAISE EXCEPTION 'Invalid verification request';
  END IF;

  INSERT INTO public.try_ringster_call_requests (
    phone_number, contact_name, company, website, verification_code_hash, ip_address
  ) VALUES (
    p_phone_number, btrim(p_contact_name), nullif(btrim(coalesce(p_company, '')), ''),
    nullif(btrim(coalesce(p_website, '')), ''),
    extensions.crypt(p_code, extensions.gen_salt('bf', 10)), nullif(p_ip_address, '')
  ) RETURNING id INTO v_id;
  RETURN v_id;
END;
$function$;
REVOKE EXECUTE ON FUNCTION public.create_try_ringster_call_request(text, text, text, text, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_try_ringster_call_request(text, text, text, text, text, text) TO service_role;

CREATE OR REPLACE FUNCTION public.verify_try_ringster_call_request(
  p_request_id uuid,
  p_code text
)
RETURNS TABLE (
  status text,
  phone_number text,
  contact_name text,
  company text,
  website text
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'extensions'
AS $function$
DECLARE
  v_row public.try_ringster_call_requests%ROWTYPE;
BEGIN
  IF auth.role() <> 'service_role' THEN RAISE EXCEPTION 'Not authorized'; END IF;
  SELECT * INTO v_row FROM public.try_ringster_call_requests
  WHERE id = p_request_id FOR UPDATE;

  IF NOT FOUND OR v_row.status <> 'pending' THEN
    RETURN QUERY SELECT 'invalid'::text, NULL::text, NULL::text, NULL::text, NULL::text;
    RETURN;
  END IF;
  IF v_row.expires_at < now() THEN
    RETURN QUERY SELECT 'expired'::text, NULL::text, NULL::text, NULL::text, NULL::text;
    RETURN;
  END IF;
  IF v_row.attempts >= 5 THEN
    RETURN QUERY SELECT 'too_many_attempts'::text, NULL::text, NULL::text, NULL::text, NULL::text;
    RETURN;
  END IF;

  IF p_code IS NOT NULL AND v_row.verification_code_hash = extensions.crypt(p_code, v_row.verification_code_hash) THEN
    UPDATE public.try_ringster_call_requests
    SET status = 'verified', verified_at = now(), updated_at = now()
    WHERE id = v_row.id;
    RETURN QUERY SELECT 'verified'::text, v_row.phone_number, v_row.contact_name, v_row.company, v_row.website;
  ELSE
    UPDATE public.try_ringster_call_requests
    SET attempts = attempts + 1, updated_at = now() WHERE id = v_row.id;
    RETURN QUERY SELECT 'invalid'::text, NULL::text, NULL::text, NULL::text, NULL::text;
  END IF;
END;
$function$;
REVOKE EXECUTE ON FUNCTION public.verify_try_ringster_call_request(uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.verify_try_ringster_call_request(uuid, text) TO service_role;