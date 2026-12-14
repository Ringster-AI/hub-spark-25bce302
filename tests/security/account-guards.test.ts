import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';

// Runs the real hardening migration against stand-in tables.
let db: PGlite;
const owner = '00000000-0000-4000-8000-000000000001';
const admin = '00000000-0000-4000-8000-000000000002';
const member = '00000000-0000-4000-8000-000000000003';
const row = '00000000-0000-4000-8000-000000000009';

beforeAll(async () => {
  db = new PGlite();
  await db.exec(`
    CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;
    CREATE SCHEMA auth; CREATE SCHEMA storage;
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS 'SELECT nullif(current_setting(''request.jwt.claim.sub'',true),'''')::uuid';
    CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS 'SELECT nullif(current_setting(''request.jwt.claim.role'',true),'''')';
    CREATE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql STABLE AS 'SELECT jsonb_build_object(''email'', nullif(current_setting(''request.jwt.claim.email'',true),''''))';
    GRANT USAGE ON SCHEMA auth, storage TO anon, authenticated, service_role;
    CREATE TYPE public.app_role AS ENUM ('user','admin','super_admin','partner');
    CREATE TABLE user_roles(user_id uuid, role app_role);
    CREATE FUNCTION public.has_role(user_id uuid, role_name text) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER AS 'SELECT EXISTS(SELECT 1 FROM user_roles WHERE user_id=$1 AND role::text=$2)';
    CREATE FUNCTION public.is_super_admin(_user_id uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER AS 'SELECT EXISTS(SELECT 1 FROM user_roles WHERE user_id=_user_id AND role=''super_admin'')';
    CREATE TABLE user_credits(user_id uuid, plan_credits int, credits_used int, add_on_credits int, add_on_credits_used int, updated_at timestamptz);
    CREATE TABLE credit_transactions(user_id uuid, transaction_type text, credits_amount int, description text, call_log_id uuid);
    CREATE FUNCTION public.reset_monthly_credits(p_user_id uuid) RETURNS boolean LANGUAGE sql SECURITY DEFINER AS 'UPDATE user_credits SET credits_used=0 WHERE user_id=p_user_id RETURNING true';
    CREATE TABLE team_members(id uuid PRIMARY KEY, owner_user_id uuid, member_user_id uuid, email text, status text, accepted_at timestamptz, can_listen boolean DEFAULT false);
    ALTER TABLE team_members ENABLE ROW LEVEL SECURITY;
    CREATE POLICY "Owners manage their team members" ON team_members FOR ALL TO authenticated USING (auth.uid()=owner_user_id) WITH CHECK (auth.uid()=owner_user_id);
    CREATE TABLE agent_configs(id uuid PRIMARY KEY, user_id uuid, vapi_assistant_id text, config jsonb);
    CREATE TABLE campaign_consent_attestations(campaign_id uuid, user_id uuid, attested_by_email text, consent_source text, attested_at timestamptz, ip_address text, created_at timestamptz);
    CREATE TABLE storage.objects(bucket_id text, name text);
    ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY;
    CREATE POLICY "Allow public to view images" ON storage.objects FOR SELECT USING (bucket_id='blog-images');
    GRANT ALL ON ALL TABLES IN SCHEMA public TO authenticated, service_role;
    GRANT SELECT ON storage.objects TO anon, authenticated;
  `);
  await db.exec(readFileSync(new URL('../../supabase/migrations/20261214220948_f0dd0701-9990-44c6-8dea-dfeafbee28b1.sql', import.meta.url), 'utf8'));
}, 30000);

beforeEach(async () => {
  await db.exec(`RESET ROLE; RESET request.jwt.claim.sub; RESET request.jwt.claim.role; RESET request.jwt.claim.email;
    TRUNCATE user_roles, user_credits, credit_transactions, team_members, agent_configs, campaign_consent_attestations, storage.objects;`);
  await db.query("INSERT INTO user_roles VALUES ($1,'admin'),($1,'super_admin')", [admin]);
  await db.query('INSERT INTO user_credits VALUES ($1,60,50,0,0,now())', [owner]);
  await db.query("INSERT INTO team_members VALUES ($1,$2,$3,'mate@example.test','active',now(),false)", [row, owner, member]);
  await db.query(`INSERT INTO agent_configs VALUES ($1,$2,'asst-real','{"vapi_assistant_id":"asst-real","transfer_tool_id":"tool-real","calendar_booking":{"enabled":false}}')`, [row, owner]);
  await db.exec("INSERT INTO storage.objects VALUES ('blog-images','cover.png')");
});
afterAll(async () => { await db?.close(); });

async function as(role: 'authenticated' | 'anon' | 'service_role', id = '') {
  await db.exec('RESET ROLE');
  await db.query("SELECT set_config('request.jwt.claim.sub',$1,false), set_config('request.jwt.claim.role',$2,false), set_config('request.jwt.claim.email',$3,false)",
    [id, role, id ? 'real@example.test' : '']);
  await db.exec(`SET ROLE ${role}`);
}
const value = async (query: string, args: unknown[] = []) => (await db.query<{ value: unknown }>(query, args)).rows[0]?.value;

it('a deduction can never add credits, and only the payment system resets the monthly allowance', async () => {
  await as('authenticated', owner);
  await expect(value('SELECT deduct_credits($1,-1000) AS value', [owner])).rejects.toThrow('must not be negative');
  await expect(value('SELECT reset_monthly_credits($1) AS value', [owner])).rejects.toThrow('permission denied');
  expect(await value('SELECT deduct_credits($1,5) AS value', [owner])).toBe(true);
  expect(await value('SELECT credits_used AS value FROM user_credits')).toBe(55);
  await as('service_role');
  expect(await value('SELECT reset_monthly_credits($1) AS value', [owner])).toBe(true);
});

it('role lookups answer only about the caller, except for admins and server code', async () => {
  await as('authenticated', owner);
  expect(await value("SELECT has_role($1,'admin') AS value", [admin])).toBe(false);
  expect(await value('SELECT is_super_admin($1) AS value', [admin])).toBe(false);
  await as('anon');
  expect(await value('SELECT is_super_admin($1) AS value', [admin])).toBe(false);
  await as('authenticated', admin);
  expect(await value("SELECT has_role($1,'admin') AS value", [admin])).toBe(true);
  expect(await value('SELECT is_super_admin($1) AS value', [admin])).toBe(true);
  await as('service_role');
  expect(await value('SELECT is_super_admin($1) AS value', [admin])).toBe(true);
});

it('owners cannot add or re-activate teammates outside the invite flow, but can revoke and edit permissions', async () => {
  await as('authenticated', owner);
  await expect(db.query("INSERT INTO team_members VALUES (gen_random_uuid(),$1,$2,'extra@example.test','active',now(),true)", [owner, member])).rejects.toThrow('permission denied');
  await db.query('UPDATE team_members SET can_listen=true WHERE id=$1', [row]);
  await db.query("UPDATE team_members SET status='revoked' WHERE id=$1", [row]);
  await expect(db.query("UPDATE team_members SET status='active' WHERE id=$1", [row])).rejects.toThrow('Send a new invite');
  await expect(db.query('UPDATE team_members SET member_user_id=$2 WHERE id=$1', [row, owner])).rejects.toThrow('sending an invite');
  await as('service_role');
  await db.query("UPDATE team_members SET status='pending' WHERE id=$1", [row]);
  expect(await value('SELECT status AS value FROM team_members')).toBe('pending');
});

it('customers cannot repoint an agent at another assistant or tool; the server can', async () => {
  await as('authenticated', owner);
  await db.query(`UPDATE agent_configs SET vapi_assistant_id='asst-victim', config='{"vapi_assistant_id":"asst-victim","transfer_tool_id":"tool-victim","calendar_tool_ids":{"send_sms_id":"x"},"calendar_booking":{"enabled":true}}' WHERE id=$1`, [row]);
  expect(await value('SELECT vapi_assistant_id AS value FROM agent_configs')).toBe('asst-real');
  expect(await value('SELECT config AS value FROM agent_configs')).toEqual({ vapi_assistant_id: 'asst-real', transfer_tool_id: 'tool-real', calendar_booking: { enabled: true } });
  await db.query(`INSERT INTO agent_configs VALUES (gen_random_uuid(),$1,'asst-victim','{"transfer_tool_id":"tool-victim","keep":1}')`, [owner]);
  expect(await value("SELECT count(*)::int AS value FROM agent_configs WHERE vapi_assistant_id='asst-victim' OR config ? 'transfer_tool_id' AND config->>'transfer_tool_id'='tool-victim'")).toBe(0);
  await as('service_role');
  await db.query("UPDATE agent_configs SET vapi_assistant_id='asst-new' WHERE id=$1", [row]);
  expect(await value('SELECT vapi_assistant_id AS value FROM agent_configs WHERE id=$1', [row])).toBe('asst-new');
});

it('consent attestations are stamped with the real signed-in person and a listed consent source', async () => {
  await as('authenticated', owner);
  await expect(db.query("INSERT INTO campaign_consent_attestations(campaign_id,user_id,consent_source) VALUES (gen_random_uuid(),$1,'made_up')", [owner])).rejects.toThrow('Choose how consent');
  await db.query("INSERT INTO campaign_consent_attestations(campaign_id,user_id,attested_by_email,consent_source,attested_at) VALUES (gen_random_uuid(),$1,'forged@example.test','web_form','2001-01-01')", [admin]);
  await db.exec('RESET ROLE');
  const saved = (await db.query<any>('SELECT * FROM campaign_consent_attestations')).rows[0];
  expect(saved.user_id).toBe(owner);
  expect(saved.attested_by_email).toBe('real@example.test');
  expect(new Date(saved.attested_at).getFullYear()).toBeGreaterThan(2020);
});

it('visitors can no longer list the blog image files', async () => {
  await as('anon');
  expect(await value('SELECT count(*)::int AS value FROM storage.objects')).toBe(0);
  await as('authenticated', admin);
  expect(await value('SELECT count(*)::int AS value FROM storage.objects')).toBe(1);
});
