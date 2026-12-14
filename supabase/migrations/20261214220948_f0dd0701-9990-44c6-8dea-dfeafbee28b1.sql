-- 1. Credits ---------------------------------------------------------------
REVOKE EXECUTE ON FUNCTION public.reset_monthly_credits(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reset_monthly_credits(uuid) TO service_role;

CREATE OR REPLACE FUNCTION public.deduct_credits(p_user_id uuid, p_credits_amount integer, p_description text DEFAULT NULL::text, p_call_log_id uuid DEFAULT NULL::uuid)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_plan_remaining INTEGER;
  v_addon_remaining INTEGER;
  v_total_remaining INTEGER;
  v_from_plan INTEGER;
  v_from_addon INTEGER;
BEGIN
  -- SECURITY: caller must be self OR service_role
  IF auth.uid() IS NOT NULL AND p_user_id IS DISTINCT FROM auth.uid() THEN
    RAISE EXCEPTION 'Cannot modify credits for another user';
  END IF;

  -- SECURITY: a deduction can never add credits back
  IF p_credits_amount IS NULL OR p_credits_amount < 0 THEN
    RAISE EXCEPTION 'Credit amount must not be negative';
  END IF;

  SELECT
    GREATEST(plan_credits - credits_used, 0),
    GREATEST(add_on_credits - add_on_credits_used, 0)
  INTO v_plan_remaining, v_addon_remaining
  FROM user_credits
  WHERE user_id = p_user_id
  FOR UPDATE;

  IF v_plan_remaining IS NULL THEN
    RETURN FALSE;
  END IF;

  v_total_remaining := v_plan_remaining + v_addon_remaining;
  IF v_total_remaining < p_credits_amount THEN
    RETURN FALSE;
  END IF;

  v_from_plan := LEAST(v_plan_remaining, p_credits_amount);
  v_from_addon := p_credits_amount - v_from_plan;

  UPDATE user_credits
  SET credits_used = credits_used + v_from_plan,
      add_on_credits_used = add_on_credits_used + v_from_addon,
      updated_at = now()
  WHERE user_id = p_user_id;

  INSERT INTO credit_transactions (
    user_id, transaction_type, credits_amount, description, call_log_id
  ) VALUES (
    p_user_id, 'deduction', p_credits_amount, p_description, p_call_log_id
  );

  RETURN TRUE;
END;
$function$;

-- 2. Role lookups only answer about the caller (admins and server code excepted)
CREATE OR REPLACE FUNCTION public.has_role(user_id uuid, role_name text)
 RETURNS boolean
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
BEGIN
  IF coalesce(auth.role(), '') IN ('anon', 'authenticated')
     AND $1 IS DISTINCT FROM auth.uid()
     AND NOT EXISTS (SELECT 1 FROM public.user_roles ur WHERE ur.user_id = auth.uid() AND ur.role IN ('admin', 'super_admin')) THEN
    RETURN false;
  END IF;
  RETURN EXISTS (SELECT 1 FROM public.user_roles ur WHERE ur.user_id = $1 AND ur.role::text = $2);
END;
$function$;

CREATE OR REPLACE FUNCTION public.is_super_admin(_user_id uuid)
 RETURNS boolean
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
BEGIN
  IF coalesce(auth.role(), '') IN ('anon', 'authenticated')
     AND _user_id IS DISTINCT FROM auth.uid()
     AND NOT EXISTS (SELECT 1 FROM public.user_roles ur WHERE ur.user_id = auth.uid() AND ur.role IN ('admin', 'super_admin')) THEN
    RETURN false;
  END IF;
  RETURN EXISTS (SELECT 1 FROM public.user_roles ur WHERE ur.user_id = _user_id AND ur.role = 'super_admin'::public.app_role);
END;
$function$;

-- 3. Team members: no direct inserts, no direct re-activation ----------------
DROP POLICY IF EXISTS "Owners manage their team members" ON public.team_members;
CREATE POLICY "Owners view their team members" ON public.team_members
  FOR SELECT TO authenticated USING (auth.uid() = owner_user_id);
CREATE POLICY "Owners update their team members" ON public.team_members
  FOR UPDATE TO authenticated USING (auth.uid() = owner_user_id) WITH CHECK (auth.uid() = owner_user_id);
CREATE POLICY "Owners delete their team members" ON public.team_members
  FOR DELETE TO authenticated USING (auth.uid() = owner_user_id);
REVOKE INSERT ON public.team_members FROM anon, authenticated;

CREATE OR REPLACE FUNCTION public.guard_team_member_update()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
BEGIN
  IF coalesce(auth.role(), '') NOT IN ('anon', 'authenticated') THEN
    RETURN NEW;
  END IF;
  IF NEW.owner_user_id IS DISTINCT FROM OLD.owner_user_id
     OR NEW.member_user_id IS DISTINCT FROM OLD.member_user_id
     OR NEW.email IS DISTINCT FROM OLD.email
     OR NEW.accepted_at IS DISTINCT FROM OLD.accepted_at THEN
    RAISE EXCEPTION 'Team membership can only be changed by sending an invite';
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status AND NEW.status <> 'revoked' THEN
    RAISE EXCEPTION 'Send a new invite to restore a team member';
  END IF;
  RETURN NEW;
END;
$function$;
REVOKE EXECUTE ON FUNCTION public.guard_team_member_update() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS guard_team_member_update ON public.team_members;
CREATE TRIGGER guard_team_member_update BEFORE UPDATE ON public.team_members
  FOR EACH ROW EXECUTE FUNCTION public.guard_team_member_update();

-- 4. Agents: provider resource ids are server-owned ---------------------------
CREATE OR REPLACE FUNCTION public.guard_agent_provider_ids()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
DECLARE
  protected text[] := ARRAY['vapi_assistant_id', 'transfer_tool_id', 'calendar_tool_ids'];
  k text;
  cfg jsonb;
BEGIN
  IF coalesce(auth.role(), '') NOT IN ('anon', 'authenticated') THEN
    RETURN NEW;
  END IF;
  cfg := CASE WHEN jsonb_typeof(NEW.config) = 'object' THEN NEW.config ELSE '{}'::jsonb END;
  IF TG_OP = 'INSERT' THEN
    NEW.vapi_assistant_id := NULL;
    FOREACH k IN ARRAY protected LOOP
      cfg := cfg - k;
    END LOOP;
  ELSE
    NEW.vapi_assistant_id := OLD.vapi_assistant_id;
    FOREACH k IN ARRAY protected LOOP
      cfg := cfg - k;
      IF jsonb_typeof(OLD.config) = 'object' AND OLD.config ? k THEN
        cfg := cfg || jsonb_build_object(k, OLD.config -> k);
      END IF;
    END LOOP;
  END IF;
  NEW.config := cfg;
  RETURN NEW;
END;
$function$;
REVOKE EXECUTE ON FUNCTION public.guard_agent_provider_ids() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS guard_agent_provider_ids ON public.agent_configs;
CREATE TRIGGER guard_agent_provider_ids BEFORE INSERT OR UPDATE ON public.agent_configs
  FOR EACH ROW EXECUTE FUNCTION public.guard_agent_provider_ids();

-- 5. Consent attestations: identity, time and address are server-stamped -----
CREATE OR REPLACE FUNCTION public.guard_consent_attestation()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
BEGIN
  IF NEW.consent_source IS NULL OR NEW.consent_source NOT IN
     ('existing_customer', 'web_form', 'written_consent', 'inbound_request', 'other') THEN
    RAISE EXCEPTION 'Choose how consent was obtained';
  END IF;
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

DROP TRIGGER IF EXISTS guard_consent_attestation ON public.campaign_consent_attestations;
CREATE TRIGGER guard_consent_attestation BEFORE INSERT ON public.campaign_consent_attestations
  FOR EACH ROW EXECUTE FUNCTION public.guard_consent_attestation();

-- 6. Blog images: public links keep working, listing is admin-only ------------
DROP POLICY IF EXISTS "Allow public to view images" ON storage.objects;
CREATE POLICY "Admins can view blog images" ON storage.objects
  FOR SELECT TO authenticated
  USING (bucket_id = 'blog-images' AND public.has_role(auth.uid(), 'admin'));