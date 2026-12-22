import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { PREVIEW_VOICE_IDS, inviteSenderName, previewVoiceAllowed } from '../../supabase/functions/_shared/security-inputs';
import { PREVIEW_VOICE_IDS as NETLIFY_VOICE_IDS, previewVoiceAllowed as netlifyVoiceAllowed } from '../../netlify/functions/utils/voice-allowlist';

let db: PGlite;
const id = (n: number) => `00000000-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`;
const superAdmin = id(1), otherSuper = id(2), plainAdmin = id(3), customer = id(4), customer2 = id(5);
const ownPartner = id(10), otherPartner = id(11), ownAttribution = id(20), otherAttribution = id(21), prospect = id(30), plan = id(40);

beforeAll(async () => {
  db = new PGlite();
  await db.exec(`
    CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;
    CREATE SCHEMA auth;
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS 'SELECT nullif(current_setting(''request.jwt.claim.sub'',true),'''')::uuid';
    CREATE TABLE auth.users(id uuid PRIMARY KEY,email text);
    CREATE TYPE public.app_role AS ENUM ('user','admin','super_admin','partner');
    CREATE TABLE user_roles(user_id uuid,role app_role);
    CREATE TABLE profiles(id uuid PRIMARY KEY,email text,phone text,website text,created_at timestamptz DEFAULT now());
    CREATE TABLE partners(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),user_id uuid,invite_email text,display_name text,referral_code text,invited_by uuid,status text DEFAULT 'active',payout_method text);
    CREATE TABLE partner_program_config(default_assisted_rate numeric,default_closed_rate numeric,default_months int,holding_monthly_days int,holding_annual_days int,link_touch_days int);
    INSERT INTO partner_program_config VALUES (0.1,0.2,12,30,45,90);
    CREATE TABLE partner_rate_versions(id uuid DEFAULT gen_random_uuid(),partner_id uuid,commission_type text,rate numeric,months int,holding_monthly_days int,holding_annual_days int,created_by uuid,reason text);
    CREATE TABLE partner_attributions(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),account_id uuid,partner_id uuid,prospect_id uuid,method text,status text,rate_snapshot numeric DEFAULT 0.1,months_snapshot int DEFAULT 12,
      eligibility_starts_at timestamptz,eligibility_ends_at timestamptz,match_evidence jsonb,approved_by uuid,approved_at timestamptz,created_at timestamptz DEFAULT now(),updated_at timestamptz);
    CREATE TABLE partner_commissions(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),ledger_key text,partner_id uuid,attribution_id uuid,account_id uuid,source_type text,eligible_cents int,rate numeric,amount_cents int,
      currency text,occurred_at timestamptz,earn_after timestamptz,status text,reason text,created_by uuid,payout_id uuid);
    CREATE TABLE partner_payouts(id uuid PRIMARY KEY,partner_id uuid,status text,approved_by uuid,method text,reference text,recorded_by uuid,updated_at timestamptz);
    CREATE TABLE partner_audit_log(actor_id uuid,entity text,entity_id uuid,action text,before jsonb,after jsonb,reason text);
    CREATE TABLE partner_prospects(id uuid PRIMARY KEY,partner_id uuid,protection_status text,protected_until timestamptz,norm_email text,norm_phone text,norm_domain text,status text,created_at timestamptz DEFAULT now(),updated_at timestamptz);
    CREATE TABLE referral_touches(id uuid DEFAULT gen_random_uuid(),partner_id uuid,user_id uuid,source text,created_at timestamptz DEFAULT now());
    CREATE TABLE partner_demos(prospect_id uuid,partner_id uuid,status text);
    CREATE TABLE partner_review_flags(partner_id uuid,kind text,subject_id uuid,details jsonb);
    CREATE TABLE subscription_plans(id uuid PRIMARY KEY,max_agents int);
    CREATE TABLE user_subscriptions(user_id uuid,plan_id uuid,created_at timestamptz DEFAULT now());
    CREATE TABLE agent_configs(id uuid DEFAULT gen_random_uuid(),user_id uuid,name text);
    CREATE FUNCTION partner_account_owner(uuid) RETURNS uuid LANGUAGE sql AS 'SELECT $1';
    CREATE FUNCTION partner_is_self_referral(uuid,uuid,text) RETURNS text LANGUAGE sql AS 'SELECT NULL::text';
    CREATE FUNCTION pn_phone(text) RETURNS text LANGUAGE sql AS 'SELECT $1';
    CREATE FUNCTION pn_domain(text) RETURNS text LANGUAGE sql AS 'SELECT $1';
    CREATE FUNCTION partner_rate_for(uuid,text) RETURNS partner_rate_versions LANGUAGE sql AS 'SELECT * FROM partner_rate_versions LIMIT 0';
    CREATE FUNCTION partner_insert_attribution(p_account uuid,p_partner uuid,p_prospect uuid,p_method text,p_kind text,p_type text,p_status text,p_paid_at timestamptz,p_evidence jsonb,p_approved_by uuid)
      RETURNS uuid LANGUAGE sql AS 'INSERT INTO partner_attributions(account_id,partner_id,prospect_id,method,status,match_evidence) VALUES ($1,$2,$3,$4,$7,$9) RETURNING id';
  `);
  const file = '20261222033213_621dd370-c49b-4fb8-9a75-e6448b34b331.sql';
  await db.exec(readFileSync(new URL(`../../supabase/migrations/${file}`, import.meta.url), 'utf8'));
  await db.exec('GRANT ALL ON ALL TABLES IN SCHEMA public TO authenticated; GRANT USAGE ON SCHEMA auth TO authenticated;');
}, 30000);

beforeEach(async () => {
  await db.exec(`RESET ROLE; RESET request.jwt.claim.sub;
    TRUNCATE auth.users,user_roles,profiles,partners,partner_rate_versions,partner_attributions,partner_commissions,partner_payouts,partner_audit_log,partner_prospects,referral_touches,partner_demos,subscription_plans,user_subscriptions,agent_configs;`);
  await db.query('INSERT INTO auth.users VALUES ($1,$2),($3,$4),($5,$6)', [superAdmin, 'boss@example.test', otherSuper, 'second@example.test', plainAdmin, 'admin@example.test']);
  await db.query("INSERT INTO user_roles VALUES ($1,'super_admin'),($2,'super_admin'),($3,'admin')", [superAdmin, otherSuper, plainAdmin]);
  await db.query("INSERT INTO partners(id,user_id,invite_email) VALUES ($1,$2,'boss@example.test'),($3,NULL,'rep@example.test')", [ownPartner, superAdmin, otherPartner]);
  await db.query("INSERT INTO profiles(id,email) VALUES ($1,'buyer@shop.test'),($2,'second@shop.test')", [customer, customer2]);
  await db.query("INSERT INTO partner_attributions(id,account_id,partner_id,status) VALUES ($1,$2,$3,'pending_approval'),($4,$5,$6,'active')",
    [ownAttribution, customer, ownPartner, otherAttribution, customer2, otherPartner]);
});
afterAll(async () => { await db?.close(); });

async function signIn(user: string) {
  await db.exec('RESET ROLE');
  await db.query("SELECT set_config('request.jwt.claim.sub',$1,false)", [user]);
  await db.exec('SET ROLE authenticated');
}
async function server() { await db.exec('RESET ROLE; RESET request.jwt.claim.sub;'); }

it('only super admins manage the partner program', async () => {
  await signIn(plainAdmin);
  await expect(db.query("SELECT admin_invite_partner('new@example.test','New')")).rejects.toThrow('Admin only');
  await expect(db.query("SELECT admin_add_commission_adjustment($1,5000,'bonus')", [otherAttribution])).rejects.toThrow('Admin only');
  await signIn(superAdmin);
  await db.query("SELECT admin_invite_partner('new@example.test','New')");
  await server();
  expect((await db.query("SELECT 1 FROM partners WHERE invite_email='new@example.test'")).rows).toHaveLength(1);
});

it('an administrator cannot invite, credit, approve, adjust or pay their own partner account', async () => {
  await db.query("INSERT INTO partner_payouts(id,partner_id,status) VALUES ($1,$2,'draft')", [id(50), ownPartner]);
  await signIn(superAdmin);
  await expect(db.query("SELECT admin_invite_partner('BOSS@example.test','Me')")).rejects.toThrow('your own account');
  await expect(db.query("SELECT admin_create_manual_attribution('second@shop.test',$1,'assisted','mine')", [ownPartner])).rejects.toThrow('your own partner account');
  await expect(db.query("SELECT admin_add_commission_adjustment($1,5000,'bonus')", [ownAttribution])).rejects.toThrow('your own partner account');
  await expect(db.query("SELECT admin_review_attribution($1,'approve',NULL,'ok')", [ownAttribution])).rejects.toThrow('your own partner account');
  await expect(db.query("SELECT admin_set_payout_status($1,'approved',NULL)", [id(50)])).rejects.toThrow('your own partner payout');
  await server();
  expect((await db.query('SELECT 1 FROM partner_commissions')).rows).toHaveLength(0);
});

it('a different super admin can still adjust and approve that partner', async () => {
  await signIn(otherSuper);
  await db.query("SELECT admin_add_commission_adjustment($1,5000,'bonus')", [ownAttribution]);
  await db.query("SELECT admin_review_attribution($1,'approve',NULL,'verified')", [ownAttribution]);
  await server();
  expect((await db.query<{ amount_cents: number }>('SELECT amount_cents FROM partner_commissions')).rows[0].amount_cents).toBe(5000);
  expect((await db.query<{ status: string }>('SELECT status FROM partner_attributions WHERE id=$1', [ownAttribution])).rows[0].status).toBe('active');
});

async function claimForNewBuyer() {
  const buyer = id(60);
  await db.query("INSERT INTO partner_prospects(id,partner_id,protection_status,protected_until,norm_email,created_at) VALUES ($1,$2,'protected',now()+interval '30 days','lead@shop.test',now()-interval '2 days')", [prospect, otherPartner]);
  await db.query("INSERT INTO profiles(id,email) VALUES ($1,'lead@shop.test')", [buyer]);
  return { buyer, run: async () => (await db.query<{ r: { status: string } }>('SELECT claim_partner_attribution($1,NULL,now(),false) AS r', [buyer])).rows[0].r.status };
}

it('a registered prospect alone waits for approval instead of earning credit', async () => {
  const { run } = await claimForNewBuyer();
  expect(await run()).toBe('pending_approval');
  expect((await db.query<{ e: Record<string, string> }>('SELECT match_evidence AS e FROM partner_attributions WHERE prospect_id=$1', [prospect])).rows[0].e.needs_review).toBe('unverified_prospect_match');
});

it('a registered prospect is credited automatically once the customer used that partner link', async () => {
  const { buyer, run } = await claimForNewBuyer();
  await db.query("INSERT INTO referral_touches(partner_id,user_id,source) VALUES ($1,$2,'link')", [otherPartner, buyer]);
  expect(await run()).toBe('active');
});

it('another partner link or an unfinished demo does not verify the prospect; a completed demo does', async () => {
  const { buyer, run } = await claimForNewBuyer();
  await db.query("INSERT INTO referral_touches(partner_id,user_id,source) VALUES ($1,$2,'link')", [ownPartner, buyer]);
  await db.query("INSERT INTO partner_demos VALUES ($1,$2,'booked')", [prospect, otherPartner]);
  expect(await run()).toBe('pending_approval');
  await db.query('DELETE FROM partner_attributions WHERE prospect_id=$1', [prospect]);
  await db.query("UPDATE partner_demos SET status='completed'");
  expect(await run()).toBe('active');
});

it('the plan agent limit is enforced when an agent is saved, not just on screen', async () => {
  await db.query('INSERT INTO subscription_plans VALUES ($1,1)', [plan]);
  await db.query('INSERT INTO user_subscriptions(user_id,plan_id) VALUES ($1,$2)', [customer, plan]);
  await signIn(customer);
  await db.query("INSERT INTO agent_configs(user_id,name) VALUES ($1,'First')", [customer]);
  await expect(db.query("INSERT INTO agent_configs(user_id,name) VALUES ($1,'Second')", [customer])).rejects.toThrow('Agent limit reached');
  await signIn(customer2); // no plan at all
  await expect(db.query("INSERT INTO agent_configs(user_id,name) VALUES ($1,'None')", [customer2])).rejects.toThrow('Agent limit reached');
  await server();
  expect((await db.query('SELECT 1 FROM agent_configs')).rows).toHaveLength(1);
});

it('speech previews only use offered voices or ones the caller saved', () => {
  expect([...PREVIEW_VOICE_IDS]).toEqual(NETLIFY_VOICE_IDS);
  for (const allowed of [previewVoiceAllowed, netlifyVoiceAllowed]) {
    expect(allowed('9BWtsMINqrJLrRacOk9x')).toBe(true);
    expect(allowed('SomeoneElsesVoice123')).toBe(false);
    expect(allowed('SomeoneElsesVoice123', ['SomeoneElsesVoice123'])).toBe(true);
    expect(allowed('../voices', ['../voices'])).toBe(false);
    expect(allowed(undefined)).toBe(false);
  }
});

it('invitation emails never carry links or markup in the sender name', () => {
  expect(inviteSenderName('Marcel Tremblay')).toBe('Marcel Tremblay');
  expect(inviteSenderName('Claim prize at evil.com')).toBe('A Ringster user');
  expect(inviteSenderName('<a href="https://evil.test">Bank</a>')).toBe('A Ringster user');
  expect(inviteSenderName('Sam\r\nBcc: x@y.z')).not.toMatch(/[\r\n@:]/);
  expect(inviteSenderName(undefined)).toBe('A Ringster user');
});
