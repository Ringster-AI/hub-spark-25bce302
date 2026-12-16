import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';

let db: PGlite;
const owner = '00000000-0000-4000-8000-000000000001';
const admin = '00000000-0000-4000-8000-000000000002';
const campaign = '00000000-0000-4000-8000-000000000010';

beforeAll(async () => {
  db = new PGlite();
  await db.exec(`
    CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;
    CREATE SCHEMA auth; CREATE SCHEMA extensions;
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS 'SELECT nullif(current_setting(''request.jwt.claim.sub'',true),'''')::uuid';
    CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS 'SELECT nullif(current_setting(''request.jwt.claim.role'',true),'''')';
    CREATE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql STABLE AS 'SELECT jsonb_build_object(''email'', nullif(current_setting(''request.jwt.claim.email'',true),''''))';
    -- Deterministic stand-ins exercise the real verification logic without a crypto extension.
    CREATE FUNCTION extensions.gen_salt(text, integer) RETURNS text LANGUAGE sql AS 'SELECT ''fixture-salt''';
    CREATE FUNCTION extensions.crypt(text, text) RETURNS text LANGUAGE sql AS 'SELECT md5($1)';
    CREATE TYPE public.app_role AS ENUM ('user','admin','super_admin','partner');
    CREATE TABLE user_roles(user_id uuid, role app_role);
    CREATE TABLE campaigns(id uuid PRIMARY KEY, name text, status text, user_id uuid, config jsonb, scheduled_start timestamptz);
    CREATE TABLE campaign_consent_attestations(
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), campaign_id uuid NOT NULL, user_id uuid NOT NULL,
      attested_by_email text, consent_source text NOT NULL, consent_notes text, contact_count integer DEFAULT 0,
      attested_at timestamptz DEFAULT now(), ip_address text, user_agent text, created_at timestamptz DEFAULT now()
    );
    CREATE FUNCTION public.update_updated_at_column() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN NEW.updated_at=now(); RETURN NEW; END;';
    GRANT ALL ON campaigns, campaign_consent_attestations, user_roles TO authenticated, service_role;
    GRANT USAGE ON SCHEMA auth, extensions TO authenticated, service_role;
    GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA auth, extensions TO authenticated, service_role;
  `);
  for (const migration of [
    '20261216004708_a5a1d381-3a40-41d1-90fb-f1450c2f4510.sql',
    '20261216004907_04c26da5-2d2f-488d-9833-689e9abb07a1.sql',
    '20261216024726_9b1f6046-e3d7-405e-b865-b4b1e90e29ba.sql',
  ]) {
    await db.exec(readFileSync(new URL(`../../supabase/migrations/${migration}`, import.meta.url), 'utf8'));
  }
  // This trigger predates the new migration; recreate that existing baseline here.
  await db.exec(`CREATE TRIGGER guard_consent_attestation BEFORE INSERT ON campaign_consent_attestations
    FOR EACH ROW EXECUTE FUNCTION public.guard_consent_attestation();`);
}, 30000);

beforeEach(async () => {
  await db.exec(`RESET ROLE; RESET request.jwt.claim.sub; RESET request.jwt.claim.role; RESET request.jwt.claim.email;
    TRUNCATE campaigns, campaign_consent_attestations, user_roles, try_ringster_call_requests;`);
  await db.query("INSERT INTO user_roles VALUES ($1,'admin'),($2,'admin')", [owner, admin]);
  await db.query("INSERT INTO campaigns VALUES ($1,'Test campaign','draft',$2,'{\"requestedStatus\":\"running\"}',NULL)", [campaign, owner]);
});

afterAll(async () => { await db?.close(); });

async function as(role: 'authenticated' | 'service_role', id = '') {
  await db.exec('RESET ROLE');
  await db.query("SELECT set_config('request.jwt.claim.sub',$1,false), set_config('request.jwt.claim.role',$2,false), set_config('request.jwt.claim.email',$3,false)",
    [id, role, id ? `${role}@example.test` : '']);
  await db.exec(`SET ROLE ${role}`);
}

async function submitConsent() {
  await as('authenticated', owner);
  await db.query(`INSERT INTO campaign_consent_attestations(
    campaign_id,user_id,consent_source,consent_notes,review_status,reviewed_by,reviewed_at
  ) VALUES ($1,$2,'web_form','Signed opt-in forms attached','approved',$1,now())`, [campaign, owner]);
}

it('a self-approved consent claim cannot start calls; a different admin can approve it', async () => {
  await submitConsent();
  const pending = (await db.query<any>('SELECT review_status, reviewed_by FROM campaign_consent_attestations')).rows[0];
  expect(pending).toMatchObject({ review_status: 'pending', reviewed_by: null });
  await expect(db.query("UPDATE campaigns SET status='running' WHERE id=$1", [campaign])).rejects.toThrow('must be approved');

  await as('service_role');
  const attestation = (await db.query<any>('SELECT id FROM campaign_consent_attestations')).rows[0].id;
  await expect(db.query('SELECT admin_review_campaign_consent($1,$2,$3,$4)', [attestation, 'approved', 'Checked signed opt-in forms', owner]))
    .rejects.toThrow('different administrator');
  await db.query('SELECT admin_review_campaign_consent($1,$2,$3,$4)', [attestation, 'approved', 'Checked signed opt-in forms', admin]);

  const saved = (await db.query<any>('SELECT review_status, reviewed_by, review_notes FROM campaign_consent_attestations')).rows[0];
  expect(saved).toMatchObject({ review_status: 'approved', reviewed_by: admin, review_notes: 'Checked signed opt-in forms' });
  expect((await db.query<any>('SELECT status FROM campaigns')).rows[0].status).toBe('running');
});

it('a new consent submission supersedes the old approval and blocks resuming calls', async () => {
  await submitConsent();
  await as('service_role');
  const first = (await db.query<any>('SELECT id FROM campaign_consent_attestations')).rows[0].id;
  await db.query('SELECT admin_review_campaign_consent($1,$2,$3,$4)', [first, 'approved', 'Checked signed opt-in forms', admin]);

  await submitConsent();
  const rows = (await db.query<any>('SELECT review_status FROM campaign_consent_attestations ORDER BY created_at')).rows;
  expect(rows.map(row => row.review_status).sort()).toEqual(['pending', 'superseded']);
  await expect(db.query("UPDATE campaigns SET status='paused' WHERE id=$1", [campaign])).resolves.toBeDefined();
  await expect(db.query("UPDATE campaigns SET status='running' WHERE id=$1", [campaign])).rejects.toThrow('must be approved');
});

it('demo verification codes are private, single-use, and never stored in plaintext', async () => {
  await as('authenticated', owner);
  await expect(db.query(`SELECT create_try_ringster_call_request('+16475235895','Sam',NULL,NULL,'123456','127.0.0.1')`))
    .rejects.toThrow('permission denied');

  await as('service_role');
  const created = await db.query<any>(`SELECT create_try_ringster_call_request('+16475235895','Sam',NULL,NULL,'123456','127.0.0.1') AS id`);
  const id = created.rows[0].id;
  expect((await db.query<any>(`SELECT * FROM verify_try_ringster_call_request($1,'000000')`, [id])).rows[0].status).toBe('invalid');
  const verified = (await db.query<any>(`SELECT * FROM verify_try_ringster_call_request($1,'123456')`, [id])).rows[0];
  expect(verified).toMatchObject({ status: 'verified', phone_number: '+16475235895', contact_name: 'Sam' });
  expect((await db.query<any>(`SELECT * FROM verify_try_ringster_call_request($1,'123456')`, [id])).rows[0].status).toBe('invalid');

  const stored = (await db.query<any>('SELECT verification_code_hash FROM try_ringster_call_requests')).rows[0].verification_code_hash;
  expect(stored).not.toContain('123456');
});
