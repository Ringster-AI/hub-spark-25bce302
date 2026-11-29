CREATE OR REPLACE FUNCTION public.is_admin(user_id uuid)
 RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public'
AS $function$
BEGIN
  IF auth.uid() IS NOT NULL AND $1 IS DISTINCT FROM auth.uid()
     AND NOT EXISTS (SELECT 1 FROM user_roles ur WHERE ur.user_id = auth.uid() AND ur.role IN ('admin','super_admin')) THEN
    RETURN false;
  END IF;
  RETURN EXISTS (SELECT 1 FROM user_roles ur WHERE ur.user_id = $1 AND ur.role = 'admin');
END;
$function$;

CREATE OR REPLACE FUNCTION public.is_partner_admin(_uid uuid)
 RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'public'
AS $function$
  SELECT CASE
    WHEN auth.uid() IS NOT NULL AND _uid IS DISTINCT FROM auth.uid()
         AND NOT EXISTS (SELECT 1 FROM user_roles ur WHERE ur.user_id = auth.uid() AND ur.role IN ('admin','super_admin'))
      THEN false
    ELSE COALESCE(public.is_super_admin(_uid), false) OR COALESCE(public.has_role(_uid, 'admin'), false)
  END
$function$;

CREATE OR REPLACE FUNCTION public.has_unused_addon_credits(p_user_id uuid)
 RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'public'
AS $function$
  SELECT CASE WHEN auth.uid() IS NOT NULL AND p_user_id IS DISTINCT FROM auth.uid() THEN false
  ELSE COALESCE((SELECT (add_on_credits - add_on_credits_used) > 0 FROM user_credits WHERE user_id = p_user_id), false) END;
$function$;

CREATE OR REPLACE FUNCTION public.has_live_coach_access(p_user_id uuid)
 RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO 'public'
AS $function$
DECLARE v_plan_name TEXT; v_limit INT; v_used INT; v_allowed BOOLEAN;
BEGIN
  IF auth.uid() IS NOT NULL AND p_user_id IS DISTINCT FROM auth.uid() THEN
    RAISE EXCEPTION 'Not allowed';
  END IF;
  SELECT sp.name INTO v_plan_name FROM public.user_subscriptions us
  JOIN public.subscription_plans sp ON sp.id = us.plan_id
  WHERE us.user_id = p_user_id AND us.status IN ('active','trialing')
  ORDER BY us.created_at DESC LIMIT 1;
  IF v_plan_name IS NULL THEN v_plan_name := 'Free'; END IF;
  v_limit := CASE WHEN v_plan_name ILIKE 'enterprise%' THEN NULL WHEN v_plan_name ILIKE 'professional%' THEN 5
                  WHEN v_plan_name ILIKE 'starter%' THEN 1 ELSE 0 END;
  SELECT COUNT(*)::INT INTO v_used FROM public.live_coach_sessions
  WHERE user_id = p_user_id AND started_at >= date_trunc('month', now());
  v_allowed := (v_limit IS NULL) OR (v_used < v_limit);
  RETURN jsonb_build_object('allowed', v_allowed, 'sessions_used', v_used, 'limit', v_limit, 'plan_name', v_plan_name);
END;
$function$;

CREATE OR REPLACE FUNCTION public.my_partner_access()
 RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO 'public'
AS $function$
DECLARE v_email text; v_partner public.partners; v_latest public.partner_agreements; v_ok boolean;
BEGIN
  IF auth.uid() IS NULL THEN RETURN jsonb_build_object('state','none'); END IF;
  SELECT lower(email) INTO v_email FROM auth.users WHERE id = auth.uid() AND email_confirmed_at IS NOT NULL;
  SELECT * INTO v_partner FROM public.partners
   WHERE user_id = auth.uid() OR (v_email IS NOT NULL AND user_id IS NULL AND lower(invite_email) = v_email) LIMIT 1;
  IF v_partner.id IS NULL THEN RETURN jsonb_build_object('state','none'); END IF;
  IF v_partner.status = 'suspended' THEN RETURN jsonb_build_object('state','suspended'); END IF;
  SELECT * INTO v_latest FROM public.partner_agreements WHERE published_at IS NOT NULL ORDER BY published_at DESC LIMIT 1;
  SELECT EXISTS (SELECT 1 FROM public.partner_agreement_acceptances WHERE partner_id = v_partner.id AND agreement_id = v_latest.id) INTO v_ok;
  RETURN jsonb_build_object(
    'state', CASE WHEN v_partner.status = 'active' AND v_ok THEN 'active' ELSE 'needs_agreement' END,
    'partner_id', v_partner.id, 'referral_code', v_partner.referral_code, 'display_name', v_partner.display_name,
    'agreement', CASE WHEN v_latest.id IS NULL THEN NULL ELSE jsonb_build_object('id', v_latest.id, 'version', v_latest.version, 'title', v_latest.title, 'body', v_latest.body) END);
END $function$;

CREATE OR REPLACE FUNCTION public.accept_partner_agreement(p_agreement_id uuid, p_user_agent text DEFAULT NULL::text)
 RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public'
AS $function$
DECLARE v_partner public.partners; v_ag public.partner_agreements; v_email text;
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Not signed in'; END IF;
  SELECT lower(email) INTO v_email FROM auth.users WHERE id = auth.uid() AND email_confirmed_at IS NOT NULL;
  SELECT * INTO v_partner FROM public.partners
   WHERE user_id = auth.uid() OR (v_email IS NOT NULL AND user_id IS NULL AND lower(invite_email) = v_email)
   ORDER BY (user_id = auth.uid()) DESC NULLS LAST LIMIT 1;
  IF v_partner.id IS NULL THEN RAISE EXCEPTION 'No partner invitation for this account'; END IF;
  IF v_partner.status = 'suspended' THEN RAISE EXCEPTION 'Partner account suspended'; END IF;
  SELECT * INTO v_ag FROM public.partner_agreements WHERE id = p_agreement_id AND published_at IS NOT NULL;
  IF v_ag.id IS NULL THEN RAISE EXCEPTION 'Agreement not found'; END IF;
  INSERT INTO public.partner_agreement_acceptances(partner_id, agreement_id, version, user_agent)
  VALUES (v_partner.id, v_ag.id, v_ag.version, left(p_user_agent, 500))
  ON CONFLICT (partner_id, agreement_id) DO NOTHING;
  UPDATE public.partners SET user_id = auth.uid(), status = 'active', activated_at = COALESCE(activated_at, now())
   WHERE id = v_partner.id;
  INSERT INTO public.user_roles(user_id, role) SELECT auth.uid(), 'partner'::public.app_role
   WHERE NOT EXISTS (SELECT 1 FROM public.user_roles WHERE user_id = auth.uid() AND role::text = 'partner');
  RETURN v_partner.id;
END $function$;