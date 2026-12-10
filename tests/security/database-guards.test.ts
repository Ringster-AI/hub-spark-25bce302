import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';

let db: PGlite;
const owner = '00000000-0000-4000-8000-000000000001';
const admin = '00000000-0000-4000-8000-000000000002';
const partner = '00000000-0000-4000-8000-000000000003';
const agreement = '00000000-0000-4000-8000-000000000004';
const sql = (name: string) => readFileSync(new URL(`../../supabase/migrations/${name}`, import.meta.url), 'utf8');

beforeAll(async () => {
  db = new PGlite();
  await db.exec(`
    CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;
    CREATE SCHEMA auth;
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS 'SELECT nullif(current_setting(''request.jwt.claim.sub'',true),'''')::uuid';
    GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;
    CREATE TABLE auth.users(id uuid PRIMARY KEY,email text,email_confirmed_at timestamptz);
    CREATE TYPE public.app_role AS ENUM ('user','admin','super_admin','partner');
    CREATE TABLE user_roles(user_id uuid,role app_role);
    CREATE FUNCTION public.has_role(_uid uuid,_role app_role) RETURNS boolean LANGUAGE sql AS 'SELECT EXISTS(SELECT 1 FROM user_roles WHERE user_id=_uid AND role=_role)';
    CREATE FUNCTION public.is_super_admin(_uid uuid) RETURNS boolean LANGUAGE sql AS 'SELECT public.has_role(_uid,''super_admin'')';
    CREATE TABLE user_credits(user_id uuid,plan_credits int,credits_used int,add_on_credits int,add_on_credits_used int);
    CREATE TABLE subscription_plans(id uuid PRIMARY KEY,name text);
    CREATE TABLE user_subscriptions(user_id uuid,plan_id uuid,status text,created_at timestamptz DEFAULT now());
    CREATE TABLE live_coach_sessions(user_id uuid,started_at timestamptz DEFAULT now());
    CREATE TABLE partners(id uuid PRIMARY KEY,user_id uuid,invite_email text,status text,referral_code text,display_name text,activated_at timestamptz);
    CREATE TABLE partner_agreements(id uuid PRIMARY KEY,version text,title text,body text,published_at timestamptz);
    CREATE TABLE partner_agreement_acceptances(partner_id uuid,agreement_id uuid,version text,user_agent text,UNIQUE(partner_id,agreement_id));
    CREATE FUNCTION public.add_credits(uuid,integer,text,text) RETURNS boolean LANGUAGE sql AS 'SELECT true';
  `);
  await db.exec(sql('20261129045804_df886682-a3bd-4a4f-a11d-01d8b322e988.sql'));
  await db.exec(sql('20261129020614_4dc1c3f4-d888-4cd0-b12e-d9296494e49f.sql'));
  // Cron is Supabase-specific; test its issuance/consumption functions unchanged.
  await db.exec(sql('20261210022917_ed486eaf-53e7-4589-bdf2-5d1baf915e59.sql').split('DO $$')[0]);
  await db.exec(sql('20261210023023_6d91009b-9a42-4c87-bf49-9882f7595c0d.sql'));
  await db.exec('REVOKE ALL ON FUNCTION is_admin(uuid),is_partner_admin(uuid),has_unused_addon_credits(uuid),has_live_coach_access(uuid),my_partner_access(),accept_partner_agreement(uuid,text) FROM PUBLIC; GRANT EXECUTE ON FUNCTION is_admin(uuid),is_partner_admin(uuid),has_unused_addon_credits(uuid),has_live_coach_access(uuid),my_partner_access(),accept_partner_agreement(uuid,text) TO authenticated,service_role;');
}, 30000);

beforeEach(async () => {
  await db.exec('RESET ROLE; RESET request.jwt.claim.sub; TRUNCATE auth.users,user_roles,user_credits,partners,partner_agreements,partner_agreement_acceptances,scheduled_email_authorizations;');
  await db.query('INSERT INTO auth.users VALUES ($1,$2,NULL),($3,$4,now())', [owner, 'invite@example.test', admin, 'admin@example.test']);
  await db.query("INSERT INTO user_roles VALUES ($1,'admin')", [admin]);
  await db.query('INSERT INTO user_credits VALUES ($1,60,0,10,0)', [owner]);
  await db.query("INSERT INTO partners VALUES ($1,NULL,'invite@example.test','invited','CODE','Partner',NULL)", [partner]);
  await db.query("INSERT INTO partner_agreements VALUES ($1,'1.1','Agreement','Terms',now())", [agreement]);
});
afterAll(async () => { await db?.close(); });
async function signIn(id: string) {
  await db.query("SELECT set_config('request.jwt.claim.sub',$1,false)", [id]);
  await db.exec('SET ROLE authenticated');
}
async function value(query: string, args: unknown[] = []) {
  return (await db.query<{ value: unknown }>(query, args)).rows[0].value;
}

it('ordinary users cannot enumerate admin or partner-admin roles', async () => {
  await signIn(owner);
  expect(await value('SELECT is_admin($1) AS value', [admin])).toBe(false);
  expect(await value('SELECT is_partner_admin($1) AS value', [admin])).toBe(false);
  await db.exec('RESET ROLE');
  await signIn(admin);
  expect(await value('SELECT is_admin($1) AS value', [admin])).toBe(true);
  expect(await value('SELECT is_partner_admin($1) AS value', [admin])).toBe(true);
});
it('users only read their own add-on credit balance', async () => {
  await signIn(admin);
  expect(await value('SELECT has_unused_addon_credits($1) AS value', [owner])).toBe(false);
  await db.exec('RESET ROLE');
  await signIn(owner);
  expect(await value('SELECT has_unused_addon_credits($1) AS value', [owner])).toBe(true);
});
it('users cannot read another accounts live coach usage', async () => {
  await signIn(owner);
  await expect(value('SELECT has_live_coach_access($1) AS value', [admin])).rejects.toThrow('Not allowed');
  expect(await value('SELECT has_live_coach_access($1) AS value', [owner])).toMatchObject({ plan_name: 'Free', sessions_used: 0, allowed: false });
});
it('unconfirmed email cannot reveal or claim invitations; confirmation enables the complete agreement flow', async () => {
  await signIn(owner);
  expect(await value('SELECT my_partner_access() AS value')).toEqual({ state: 'none' });
  await expect(value('SELECT accept_partner_agreement($1,NULL) AS value', [agreement])).rejects.toThrow('No partner invitation');
  await db.exec('RESET ROLE');
  expect(await value('SELECT user_id AS value FROM partners')).toBeNull();
  await db.query('UPDATE auth.users SET email_confirmed_at=now() WHERE id=$1', [owner]);
  await signIn(owner);
  expect(await value('SELECT my_partner_access() AS value')).toMatchObject({ state: 'needs_agreement', referral_code: 'CODE' });
  expect(await value('SELECT accept_partner_agreement($1,NULL) AS value', [agreement])).toBe(partner);
  expect(await value('SELECT my_partner_access() AS value')).toMatchObject({ state: 'active', partner_id: partner });
  await db.exec('RESET ROLE');
  expect(await value("SELECT EXISTS(SELECT 1 FROM user_roles WHERE user_id=$1 AND role='partner') AS value", [owner])).toBe(true);
});
it('client roles cannot add free credits, but payment service can execute the RPC', async () => {
  await signIn(owner);
  await expect(value("SELECT add_credits($1,10000,'add_on','fake') AS value", [owner])).rejects.toThrow('permission denied');
  await db.exec('RESET ROLE; SET ROLE anon');
  await expect(value("SELECT add_credits($1,10000,'add_on','fake') AS value", [owner])).rejects.toThrow('permission denied');
  await db.exec('RESET ROLE; RESET request.jwt.claim.sub; SET ROLE service_role');
  expect(await value("SELECT add_credits($1,10,'add_on','payment') AS value", [owner])).toBe(true);
});
it('scheduler tickets are purpose-bound, single-use, short-lived, and not client-accessible', async () => {
  const token = await value("SELECT issue_scheduled_email_authorization('process-booking-reminders') AS value") as string;
  expect(token).toHaveLength(72);
  await signIn(owner);
  await expect(value("SELECT issue_scheduled_email_authorization('process-booking-reminders') AS value")).rejects.toThrow('permission denied');
  await expect(value("SELECT consume_scheduled_email_authorization('process-booking-reminders',$1) AS value", [token])).rejects.toThrow('permission denied');
  await expect(db.query('SELECT * FROM scheduled_email_authorizations')).rejects.toThrow('permission denied');
  await db.exec('RESET ROLE; RESET request.jwt.claim.sub; SET ROLE service_role');
  expect(await value("SELECT consume_scheduled_email_authorization('email-lifecycle-cron',$1) AS value", [token])).toBe(false);
  expect(await value("SELECT consume_scheduled_email_authorization('process-booking-reminders',$1) AS value", [token])).toBe(true);
  expect(await value("SELECT consume_scheduled_email_authorization('process-booking-reminders',$1) AS value", [token])).toBe(false);
  await db.exec('RESET ROLE');
  const expired = await value("SELECT issue_scheduled_email_authorization('email-lifecycle-cron') AS value");
  await db.exec("UPDATE scheduled_email_authorizations SET expires_at=now()-interval '1 minute'");
  await db.exec('SET ROLE service_role');
  expect(await value("SELECT consume_scheduled_email_authorization('email-lifecycle-cron',$1) AS value", [expired])).toBe(false);
});