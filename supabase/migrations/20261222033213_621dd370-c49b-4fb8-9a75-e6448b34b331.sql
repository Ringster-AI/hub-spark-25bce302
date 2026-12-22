-- 1) Partner administration is super-admin only (matches the admin area).
CREATE OR REPLACE FUNCTION public.is_partner_admin(_uid uuid)
 RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'public'
AS $function$
  SELECT CASE
    WHEN auth.uid() IS NOT NULL AND _uid IS DISTINCT FROM auth.uid()
         AND NOT EXISTS (SELECT 1 FROM public.user_roles ur WHERE ur.user_id = auth.uid() AND ur.role = 'super_admin')
      THEN false
    ELSE EXISTS (SELECT 1 FROM public.user_roles ur WHERE ur.user_id = _uid AND ur.role = 'super_admin')
  END
$function$;

-- 2) An administrator may never act on a partner account that is their own.
CREATE OR REPLACE FUNCTION public.partner_is_callers_own(p_partner uuid)
 RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'public'
AS $function$
  SELECT auth.uid() IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.partners p
     WHERE p.id = p_partner
       AND (p.user_id = auth.uid()
            OR lower(p.invite_email) = (SELECT lower(u.email) FROM auth.users u WHERE u.id = auth.uid())))
$function$;
REVOKE ALL ON FUNCTION public.partner_is_callers_own(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.partner_is_callers_own(uuid) TO service_role;

CREATE OR REPLACE FUNCTION public.admin_invite_partner(p_email text, p_display_name text, p_assisted_rate numeric DEFAULT NULL::numeric, p_closed_rate numeric DEFAULT NULL::numeric)
 RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public'
AS $function$
DECLARE v_id uuid; v_code text; c public.partner_program_config; v_uid uuid;
BEGIN
  IF NOT public.is_partner_admin(auth.uid()) THEN RAISE EXCEPTION 'Admin only'; END IF;
  IF p_email IS NULL OR p_email !~* '^[^@\s]+@[^@\s]+\.[^@\s]+$' THEN RAISE EXCEPTION 'Valid email required'; END IF;
  SELECT id INTO v_uid FROM auth.users WHERE lower(email) = lower(trim(p_email)) LIMIT 1;
  IF v_uid = auth.uid() THEN RAISE EXCEPTION 'You cannot invite your own account as a partner'; END IF;
  SELECT * INTO c FROM public.partner_program_config LIMIT 1;
  LOOP
    v_code := upper(substr(regexp_replace(COALESCE(p_display_name, split_part(p_email,'@',1)), '[^A-Za-z]', '', 'g'), 1, 6)) || lpad((floor(random()*10000))::int::text, 4, '0');
    EXIT WHEN NOT EXISTS (SELECT 1 FROM public.partners WHERE referral_code = v_code);
  END LOOP;
  INSERT INTO public.partners(invite_email, display_name, referral_code, invited_by, user_id)
  VALUES (lower(trim(p_email)), p_display_name, v_code, auth.uid(), v_uid) RETURNING id INTO v_id;
  INSERT INTO public.partner_rate_versions(partner_id, commission_type, rate, months, holding_monthly_days, holding_annual_days, created_by, reason)
  VALUES (v_id, 'assisted', COALESCE(p_assisted_rate, c.default_assisted_rate), c.default_months, c.holding_monthly_days, c.holding_annual_days, auth.uid(), 'initial'),
         (v_id, 'closed', COALESCE(p_closed_rate, c.default_closed_rate), c.default_months, c.holding_monthly_days, c.holding_annual_days, auth.uid(), 'initial');
  RETURN v_id;
END $function$;

CREATE OR REPLACE FUNCTION public.admin_create_manual_attribution(p_account_email text, p_partner uuid, p_type text, p_reason text)
 RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public'
AS $function$
DECLARE acct uuid; self text;
BEGIN
  IF NOT public.is_partner_admin(auth.uid()) THEN RAISE EXCEPTION 'Admin only'; END IF;
  IF public.partner_is_callers_own(p_partner) THEN RAISE EXCEPTION 'You cannot credit customers to your own partner account'; END IF;
  IF coalesce(trim(p_reason),'') = '' THEN RAISE EXCEPTION 'Reason required'; END IF;
  IF p_type NOT IN ('assisted','closed','custom') THEN RAISE EXCEPTION 'Invalid commission type'; END IF;
  SELECT id INTO acct FROM public.profiles WHERE lower(email) = lower(trim(p_account_email));
  IF acct IS NULL THEN RAISE EXCEPTION 'No Ringster account with that email'; END IF;
  acct := public.partner_account_owner(acct);
  IF EXISTS (SELECT 1 FROM public.partner_attributions WHERE account_id = acct AND status IN ('pending_approval','active','ended')) THEN
    RAISE EXCEPTION 'This account is already credited to a partner. Revoke that first.';
  END IF;
  self := public.partner_is_self_referral(p_partner, acct, NULL);
  IF self IS NOT NULL THEN RAISE EXCEPTION 'Self-referral blocked (%)', self; END IF;
  RETURN public.partner_insert_attribution(acct, p_partner, NULL, 'manual', 'existing_free_account', p_type, 'active', NULL,
    jsonb_build_object('reason', p_reason), auth.uid());
END $function$;

CREATE OR REPLACE FUNCTION public.admin_add_commission_adjustment(p_attribution uuid, p_amount_cents integer, p_reason text)
 RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public'
AS $function$
DECLARE a record; new_id uuid; cur text;
BEGIN
  IF NOT public.is_partner_admin(auth.uid()) THEN RAISE EXCEPTION 'Admin only'; END IF;
  IF coalesce(trim(p_reason),'') = '' OR p_amount_cents = 0 THEN RAISE EXCEPTION 'Amount and reason required'; END IF;
  SELECT * INTO a FROM public.partner_attributions WHERE id = p_attribution;
  IF NOT FOUND THEN RAISE EXCEPTION 'Not found'; END IF;
  IF public.partner_is_callers_own(a.partner_id) THEN RAISE EXCEPTION 'You cannot adjust commissions for your own partner account'; END IF;
  SELECT coalesce(max(currency),'usd') INTO cur FROM public.partner_commissions WHERE attribution_id = a.id;
  INSERT INTO public.partner_commissions (ledger_key, partner_id, attribution_id, account_id, source_type, eligible_cents, rate, amount_cents,
    currency, occurred_at, earn_after, status, reason, created_by)
  VALUES ('adj:' || gen_random_uuid(), a.partner_id, a.id, a.account_id, 'rate_adjustment', 0, a.rate_snapshot, p_amount_cents,
    cur, now(), now(), 'earned', p_reason, auth.uid())
  RETURNING id INTO new_id;
  INSERT INTO public.partner_audit_log (actor_id, entity, entity_id, action, after, reason)
  VALUES (auth.uid(), 'partner_commissions', new_id, 'manual_adjustment', jsonb_build_object('amount_cents', p_amount_cents), p_reason);
  RETURN new_id;
END $function$;

CREATE OR REPLACE FUNCTION public.admin_review_attribution(p_id uuid, p_action text, p_type text, p_reason text)
 RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public'
AS $function$
DECLARE a record; rv public.partner_rate_versions; cfg record;
BEGIN
  IF NOT public.is_partner_admin(auth.uid()) THEN RAISE EXCEPTION 'Admin only'; END IF;
  IF coalesce(trim(p_reason),'') = '' THEN RAISE EXCEPTION 'Reason required'; END IF;
  SELECT * INTO a FROM public.partner_attributions WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Not found'; END IF;
  IF p_action IN ('approve','set_type') AND public.partner_is_callers_own(a.partner_id) THEN
    RAISE EXCEPTION 'You cannot approve or change credit for your own partner account';
  END IF;
  IF p_action = 'approve' THEN
    IF a.status <> 'pending_approval' THEN RAISE EXCEPTION 'Only pending credits can be approved'; END IF;
    UPDATE public.partner_attributions SET status = 'active', approved_by = auth.uid(), approved_at = now(), updated_at = now() WHERE id = p_id;
  ELSIF p_action IN ('reject','revoke') THEN
    UPDATE public.partner_attributions SET status = CASE WHEN p_action = 'reject' THEN 'rejected' ELSE 'revoked' END, updated_at = now() WHERE id = p_id;
  ELSIF p_action = 'set_type' THEN
    IF p_type NOT IN ('assisted','closed','custom') THEN RAISE EXCEPTION 'Invalid commission type'; END IF;
    IF EXISTS (SELECT 1 FROM public.partner_commissions WHERE attribution_id = p_id) THEN
      RAISE EXCEPTION 'Commissions already exist; changes must be made as adjustments';
    END IF;
    SELECT * INTO cfg FROM public.partner_program_config LIMIT 1;
    rv := public.partner_rate_for(a.partner_id, p_type);
    UPDATE public.partner_attributions SET commission_type = p_type, rate_version_id = rv.id,
      rate_snapshot = coalesce(rv.rate, CASE WHEN p_type = 'closed' THEN cfg.default_closed_rate ELSE cfg.default_assisted_rate END),
      updated_at = now() WHERE id = p_id;
  ELSE RAISE EXCEPTION 'Unknown action'; END IF;
  INSERT INTO public.partner_audit_log (actor_id, entity, entity_id, action, before, after, reason)
  SELECT auth.uid(), 'partner_attributions', p_id, 'attribution_' || p_action, to_jsonb(a), to_jsonb(n), p_reason
    FROM public.partner_attributions n WHERE n.id = p_id;
END $function$;

CREATE OR REPLACE FUNCTION public.admin_set_payout_status(p_payout uuid, p_status text, p_reference text)
 RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public'
AS $function$
DECLARE po record; m text;
BEGIN
  IF NOT public.is_partner_admin(auth.uid()) THEN RAISE EXCEPTION 'Admin only'; END IF;
  SELECT * INTO po FROM public.partner_payouts WHERE id = p_payout FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Not found'; END IF;
  IF public.partner_is_callers_own(po.partner_id) THEN RAISE EXCEPTION 'You cannot approve or pay your own partner payout'; END IF;
  IF p_status = 'approved' AND po.status = 'draft' THEN
    UPDATE public.partner_payouts SET status = 'approved', approved_by = auth.uid(), updated_at = now() WHERE id = p_payout;
    UPDATE public.partner_commissions SET status = 'approved' WHERE payout_id = p_payout AND status = 'earned';
  ELSIF p_status = 'paid' AND po.status = 'approved' THEN
    SELECT payout_method INTO m FROM public.partners WHERE id = po.partner_id;
    UPDATE public.partner_payouts SET status = 'paid', method = m, reference = p_reference, recorded_by = auth.uid(), updated_at = now() WHERE id = p_payout;
    UPDATE public.partner_commissions SET status = 'paid' WHERE payout_id = p_payout;
  ELSE RAISE EXCEPTION 'Cannot move payout from % to %', po.status, p_status; END IF;
  INSERT INTO public.partner_audit_log (actor_id, entity, entity_id, action, before, after, reason)
  VALUES (auth.uid(), 'partner_payouts', p_payout, 'payout_' || p_status, jsonb_build_object('status', po.status), jsonb_build_object('status', p_status), p_reference);
END $function$;

-- 3) A registered prospect alone no longer earns credit automatically.
CREATE OR REPLACE FUNCTION public.claim_partner_attribution(p_account uuid, p_stripe_customer text, p_paid_at timestamp with time zone, p_prior_paid boolean)
 RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public'
AS $function$
DECLARE
  cfg record; existing record; cand record; acct_created timestamptz; pr record;
  v_partner uuid; v_prospect uuid; v_method text; v_evidence jsonb := '{}'; self text; v_kind text; v_status text; new_id uuid;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('attr:' || p_account::text));
  SELECT * INTO existing FROM public.partner_attributions WHERE account_id = p_account AND status IN ('pending_approval','active','ended')
   ORDER BY created_at LIMIT 1;
  IF FOUND THEN
    IF existing.eligibility_starts_at IS NULL AND existing.status IN ('pending_approval','active') THEN
      UPDATE public.partner_attributions SET eligibility_starts_at = p_paid_at,
        eligibility_ends_at = p_paid_at + make_interval(months => months_snapshot), updated_at = now() WHERE id = existing.id;
      IF existing.prospect_id IS NOT NULL THEN
        UPDATE public.partner_prospects SET status = 'paying', updated_at = now() WHERE id = existing.prospect_id;
      END IF;
    END IF;
    RETURN jsonb_build_object('attribution_id', existing.id, 'status', existing.status, 'new', false);
  END IF;
  IF p_prior_paid THEN RETURN jsonb_build_object('status', 'none', 'reason', 'account_paid_before'); END IF;

  SELECT * INTO cfg FROM public.partner_program_config LIMIT 1;
  SELECT * INTO pr FROM public.profiles WHERE id = p_account;
  acct_created := pr.created_at;

  -- 1) registered prospect match
  SELECT x.id, x.partner_id, x.created_at INTO cand FROM public.partner_prospects x JOIN public.partners pa ON pa.id = x.partner_id AND pa.status = 'active'
   WHERE x.protection_status IN ('protected','review_needed') AND x.protected_until > now()
     AND ((x.norm_email IS NOT NULL AND x.norm_email = lower(pr.email))
       OR (x.norm_phone IS NOT NULL AND x.norm_phone = public.pn_phone(pr.phone))
       OR (x.norm_domain IS NOT NULL AND x.norm_domain = public.pn_domain(pr.website))
       OR (x.norm_domain IS NOT NULL AND x.norm_domain = split_part(lower(pr.email),'@',2)))
   ORDER BY x.created_at LIMIT 1;
  IF FOUND THEN
    v_partner := cand.partner_id; v_prospect := cand.id; v_method := 'prospect_match';
    v_evidence := jsonb_build_object('prospect_id', cand.id, 'registered_at', cand.created_at);
  ELSE
    -- 2) code, 3) link (earliest qualifying touch)
    SELECT t.* INTO cand FROM public.referral_touches t JOIN public.partners pa ON pa.id = t.partner_id AND pa.status = 'active'
     WHERE t.user_id = p_account AND t.source IN ('code','checkout')
     ORDER BY t.created_at LIMIT 1;
    IF FOUND THEN v_method := 'code';
    ELSE
      SELECT t.* INTO cand FROM public.referral_touches t JOIN public.partners pa ON pa.id = t.partner_id AND pa.status = 'active'
       WHERE t.user_id = p_account AND t.source = 'link' AND t.created_at > p_paid_at - make_interval(days => cfg.link_touch_days)
       ORDER BY t.created_at LIMIT 1;
      IF FOUND THEN v_method := 'link'; END IF;
    END IF;
    IF v_method IS NULL THEN RETURN jsonb_build_object('status', 'none'); END IF;
    v_partner := cand.partner_id;
    v_evidence := jsonb_build_object('touch_id', cand.id, 'touched_at', cand.created_at, 'source', cand.source);
  END IF;

  self := public.partner_is_self_referral(v_partner, p_account, p_stripe_customer);
  IF self IS NOT NULL THEN
    INSERT INTO public.partner_review_flags (partner_id, kind, subject_id, details)
    VALUES (v_partner, 'self_referral_suspect', p_account, v_evidence || jsonb_build_object('reason', self));
    RETURN jsonb_build_object('status', 'blocked', 'reason', self);
  END IF;

  -- existing (pre-touch) free accounts need admin approval
  IF acct_created < coalesce((v_evidence->>'registered_at')::timestamptz, (v_evidence->>'touched_at')::timestamptz) THEN
    v_kind := 'existing_free_account'; v_status := 'pending_approval';
  ELSE
    v_kind := 'new_signup'; v_status := 'active';
  END IF;

  -- A partner's own registration is only a claim. Credit is automatic only when the
  -- customer used that partner's link or code, or an admin recorded a completed demo.
  IF v_method = 'prospect_match' THEN
    IF EXISTS (SELECT 1 FROM public.referral_touches t WHERE t.user_id = p_account AND t.partner_id = v_partner) THEN
      v_evidence := v_evidence || jsonb_build_object('verified_by', 'referral_touch');
    ELSIF EXISTS (SELECT 1 FROM public.partner_demos d WHERE d.prospect_id = v_prospect AND d.partner_id = v_partner AND d.status = 'completed') THEN
      v_evidence := v_evidence || jsonb_build_object('verified_by', 'completed_demo');
    ELSE
      v_status := 'pending_approval';
      v_evidence := v_evidence || jsonb_build_object('needs_review', 'unverified_prospect_match');
    END IF;
  END IF;

  new_id := public.partner_insert_attribution(p_account, v_partner, v_prospect, v_method, v_kind, 'assisted', v_status, p_paid_at,
    v_evidence || jsonb_build_object('stripe_customer', p_stripe_customer), NULL);
  RETURN jsonb_build_object('attribution_id', new_id, 'status', v_status, 'new', true);
END $function$;

-- 4) Plan agent limit enforced where the agent is saved.
CREATE OR REPLACE FUNCTION public.enforce_agent_plan_limit()
 RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public'
AS $function$
DECLARE v_limit integer; v_count integer;
BEGIN
  -- Server-side code and super admins manage agents outside plan limits.
  IF auth.uid() IS NULL THEN RETURN NEW; END IF;
  IF EXISTS (SELECT 1 FROM public.user_roles WHERE user_id = auth.uid() AND role = 'super_admin') THEN RETURN NEW; END IF;
  PERFORM pg_advisory_xact_lock(hashtext('agents:' || NEW.user_id::text));
  SELECT sp.max_agents INTO v_limit FROM public.user_subscriptions us
    JOIN public.subscription_plans sp ON sp.id = us.plan_id
   WHERE us.user_id = NEW.user_id ORDER BY us.created_at DESC LIMIT 1;
  SELECT count(*) INTO v_count FROM public.agent_configs WHERE user_id = NEW.user_id;
  IF v_count >= coalesce(v_limit, 0) THEN
    RAISE EXCEPTION 'Agent limit reached for your plan. Upgrade your plan to create more agents.';
  END IF;
  RETURN NEW;
END $function$;
REVOKE ALL ON FUNCTION public.enforce_agent_plan_limit() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS enforce_agent_plan_limit ON public.agent_configs;
CREATE TRIGGER enforce_agent_plan_limit BEFORE INSERT ON public.agent_configs
  FOR EACH ROW EXECUTE FUNCTION public.enforce_agent_plan_limit();