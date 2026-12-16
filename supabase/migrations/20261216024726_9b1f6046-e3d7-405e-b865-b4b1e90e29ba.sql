DROP FUNCTION public.admin_review_campaign_consent(uuid, text, text);

CREATE FUNCTION public.admin_review_campaign_consent(
  p_attestation_id uuid,
  p_decision text,
  p_review_notes text,
  p_reviewed_by uuid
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
  IF auth.role() <> 'service_role' THEN
    RAISE EXCEPTION 'Server authorization required';
  END IF;
  IF p_reviewed_by IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.user_roles ur
    WHERE ur.user_id = p_reviewed_by AND ur.role IN ('admin', 'super_admin')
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
  IF v_owner_id = p_reviewed_by THEN
    RAISE EXCEPTION 'A different administrator must review this consent';
  END IF;

  UPDATE public.campaign_consent_attestations
  SET review_status = p_decision,
      reviewed_by = p_reviewed_by,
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
REVOKE EXECUTE ON FUNCTION public.admin_review_campaign_consent(uuid, text, text, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_review_campaign_consent(uuid, text, text, uuid) TO service_role;