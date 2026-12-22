import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import { expect, it, vi } from 'vitest';
import * as inputs from '../../supabase/functions/_shared/security-inputs';
import { z } from 'zod';
import { outboundAllowed } from '../../netlify/functions/utils/outbound-entitlement';

// Execute the real handler bodies with fake auth/providers, never deployment credentials.
function handler(file: string, dependencies: Record<string, unknown>) {
  const source = readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8').replace(/^import .*;?\r?\n/gm, '');
  const emitted = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
  let callback: (request: Request) => Promise<Response>;
  const exports: Record<string, unknown> = {};
  const serve = (fn: typeof callback) => { callback = fn; };
  vm.runInNewContext(emitted, {
    ...inputs, outboundAllowed, serve, exports,
    Deno: { env: { get: () => 'fixture-value' }, serve },
    process: { env: { SUPABASE_URL: 'https://fixture.invalid', SUPABASE_SERVICE_ROLE_KEY: 'fixture-only', OUTBOUND_CALL_WEBHOOK: 'https://provider.invalid' } },
    Request, Response, URL, URLSearchParams, Headers, Date, btoa, console: { log() {}, error() {}, warn() {} },
    ...dependencies,
  });
  return { request: (req: Request) => callback(req), exported: exports };
}
const request = (body: unknown, authenticated = true) => new Request('https://fixture.invalid', {
  method: 'POST', headers: authenticated ? { Authorization: 'Bearer fixture-only', 'x-vapi-secret': 'fixture-value' } : {}, body: JSON.stringify(body),
});

it('feedback rejects signed-out requests and uses the verified identity, not a submitted email', async () => {
  const eq = vi.fn().mockReturnThis();
  const send = vi.fn().mockResolvedValue({ data: { id: 'email' } });
  const db = {
    auth: { getUser: vi.fn().mockResolvedValue({ data: { user: { id: 'verified-owner', email: 'owner@example.test' } }, error: null }) },
    from: vi.fn(() => ({ select: () => ({ eq, maybeSingle: async () => ({ data: { full_name: '<b>Owner</b>' } }) }) })),
  };
  const app = handler('supabase/functions/send-feedback/index.ts', {
    createClient: () => db, Resend: class { emails = { send }; },
  });
  expect((await app.request(request({ message: 'Text' }, false))).status).toBe(401);
  expect(db.from).not.toHaveBeenCalled();
  expect((await app.request(request({ userEmail: 'victim@example.test', message: '<a href="evil">click</a>' }))).status).toBe(200);
  expect(eq).toHaveBeenCalledWith('id', 'verified-owner');
  const email = send.mock.calls[0][0];
  expect(email.html).toContain('owner@example.test');
  expect(email.html).not.toContain('victim@example.test');
  expect(email.html).toContain('&lt;a href=&quot;evil&quot;&gt;');
  expect(email.html).toContain('&lt;b&gt;Owner&lt;/b&gt;');
});

it.each(['create', 'update'])('blog %s rejects forged fields before any privileged write', async operation => {
  const write = vi.fn().mockReturnValue({ select: () => ({ single: async () => ({ data: { id: 'post' }, error: null }) }) });
  const db = {
    auth: { getUser: async () => ({ data: { user: { id: 'verified-admin' } }, error: null }) },
    rpc: async () => ({ data: true, error: null }),
    from: vi.fn(() => ({ insert: write, update: write })),
  };
  const app = handler('supabase/functions/blog-operations/index.ts', { createClient: () => db });
  const result = await app.request(request({ operation, postId: 'post', postData: { title: 'Post', slug: 'post', content: 'Text', author_id: 'other' } }));
  expect(result.status).toBe(400);
  expect(write).not.toHaveBeenCalled();
  if (operation === 'create') {
    expect((await app.request(request({ operation, postData: { title: 'Post', slug: 'post', content: 'Text' } }))).status).toBe(200);
    expect(write).toHaveBeenCalledWith({ title: 'Post', slug: 'post', content: 'Text', author_id: 'verified-admin' });
  }
});

it('device registration refuses existing tokens owned by another user', async () => {
  const insert = vi.fn(), update = vi.fn();
  const db = {
    auth: { getUser: async () => ({ data: { user: { id: 'caller' } } }) },
    from: (table: string) => {
      const query: any = { select: () => query, eq: () => query, maybeSingle: async () => ({ data: table === 'user_subscriptions' ? { plan: { max_mobile_devices: 1 } } : { id: 'device', user_id: 'other' } }),
        then: (resolve: (data: unknown) => void) => resolve({ count: 0 }), insert, update };
      return query;
    },
  };
  const app = handler('supabase/functions/register-push-device/index.ts', { createClient: () => db, corsHeaders: {} });
  expect((await app.request(request({ device_token: 'existing-token', platform: 'ios' }))).status).toBe(403);
  expect(insert).not.toHaveBeenCalled();
  expect(update).not.toHaveBeenCalled();
});

it('racing device registration never uses an ownership-transferring upsert', async () => {
  const insert = vi.fn().mockResolvedValue({ error: { message: 'duplicate key' } });
  const upsert = vi.fn();
  const db = {
    auth: { getUser: async () => ({ data: { user: { id: 'caller' } } }) },
    from: (table: string) => {
      const query: any = { select: () => query, eq: () => query, maybeSingle: async () => ({ data: table === 'user_subscriptions' ? { plan: { max_mobile_devices: 1 } } : null }),
        then: (resolve: (data: unknown) => void) => resolve({ count: 0 }), insert, upsert };
      return query;
    },
  };
  const app = handler('supabase/functions/register-push-device/index.ts', { createClient: () => db, corsHeaders: {} });
  expect((await app.request(request({ device_token: 'racing-token', platform: 'ios' }))).status).toBe(500);
  expect(insert).toHaveBeenCalled();
  expect(upsert).not.toHaveBeenCalled();
});

it('existing owners can refresh their device without changing ownership', async () => {
  const eq = vi.fn();
  const update = vi.fn();
  const db = {
    auth: { getUser: async () => ({ data: { user: { id: 'caller' } } }) },
    from: (table: string) => {
      const query: any = { select: () => query,
        eq: (...args: unknown[]) => { eq(...args); return query; },
        update: (value: unknown) => { update(value); return query; },
        maybeSingle: async () => ({ data: table === 'user_subscriptions' ? { plan: { max_mobile_devices: 1 } } : { id: 'device', user_id: 'caller' } }),
        then: (resolve: (data: unknown) => void) => resolve({ count: 1, error: null }),
      };
      return query;
    },
  };
  const app = handler('supabase/functions/register-push-device/index.ts', { createClient: () => db, corsHeaders: {} });
  expect((await app.request(request({ device_token: 'own-token', platform: 'ios' }))).status).toBe(200);
  expect(update).toHaveBeenCalledWith(expect.objectContaining({ user_id: 'caller', device_token: 'own-token' }));
  expect(eq).toHaveBeenCalledWith('id', 'device');
  expect(eq).toHaveBeenCalledWith('user_id', 'caller');
});

it('SMS handler rejects third-party destinations before calling Twilio, and sends to a single live caller', async () => {
  const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ sid: 'message' }) });
  const db = {
    from: (table: string) => {
      const query: any = { select: () => query, eq: () => query, in: () => query, order: () => query,
        limit: () => query, gte: () => query,
        maybeSingle: async () => ({ data: { id: 'agent', user_id: 'owner', name: 'Agent' } }),
        insert: async () => ({ error: null }),
        then: (resolve: (data: unknown) => void) => resolve({ data: table === 'active_calls' ? [{ id: 'call', caller_number: '+16475235895', vapi_call_id: 'provider-call' }] : [], count: 0 }),
      };
      return query;
    },
  };
  const app = handler('supabase/functions/vapi-sms-tool/index.ts', { createClient: () => db, fetch });
  const result = await app.request(request({ assistant_id: 'assistant', message: 'Here is our address', to_number: '+16204458363' }));
  expect((await result.json()).error).toBe(true);
  expect(fetch).not.toHaveBeenCalled();
  const sent = await app.request(request({ assistant_id: 'assistant', message: 'Here is our address' }));
  expect((await sent.json()).success).toBe(true);
  expect(fetch.mock.calls[0][1].body.get('To')).toBe('+16475235895');
});

// Chainable stand-in for the database client: each table answers with a fixed result.
function fakeDb(tables: Record<string, unknown>, user: unknown = { id: 'caller', email: 'caller@example.test' }) {
  const calls: unknown[][] = [];
  const from = (table: string) => {
    const query: any = {};
    for (const method of ['select', 'eq', 'neq', 'not', 'gt', 'gte', 'limit', 'order', 'insert', 'update', 'upsert']) {
      query[method] = (...args: unknown[]) => { calls.push([table, method, ...args]); return query; };
    }
    const result = () => { const t = tables[table]; return typeof t === 'function' ? (t as () => unknown)() : t ?? null; };
    query.maybeSingle = async () => ({ data: result(), error: null });
    query.single = query.maybeSingle;
    query.then = (resolve: (v: unknown) => unknown) => resolve({ data: result(), error: null, count: Array.isArray(result()) ? (result() as unknown[]).length : 0 });
    return query;
  };
  return { db: { auth: { getUser: async () => ({ data: { user }, error: null }) }, from, rpc: async () => ({ data: false, error: null }) }, calls };
}
const outboundEvent = (body: unknown) => ({ httpMethod: 'POST', headers: { authorization: 'fixture-only' }, body: JSON.stringify(body) });
function outbound(tables: Record<string, unknown>) {
  const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ id: 'call' }) });
  const app = handler('netlify/functions/make-outbound-call.ts', {
    createClient: () => fakeDb(tables).db, fetch, authenticateRequest: async () => ({ user: { id: 'caller' } }),
    forbiddenResponse: (error: string) => ({ statusCode: 403, body: error }), corsHeaders: {},
    createVapiAssistantConfig: () => ({}),
  });
  return { fetch, run: app.exported.handler as (event: unknown) => Promise<{ statusCode: number }> };
}
const ownContact = { id: 'contact', campaign_id: 'campaign', phone_number: '+16475235895', first_name: 'Sam', last_name: 'Lee', metadata: {} };

it('outbound handler denies depleted accounts and dispatches only after verifying available credits', async () => {
  let creditsUsed = 60;
  const { fetch, run } = outbound({
    agent_configs: { id: 'agent', user_id: 'caller' }, user_subscriptions: { status: 'active' },
    user_credits: () => ({ plan_credits: 60, credits_used: creditsUsed }),
    campaign_contacts: ownContact, campaigns: { id: 'campaign', user_id: 'caller' },
    campaign_consent_attestations: [{ id: 'approved-consent' }], do_not_call_entries: [],
  });
  expect((await run(outboundEvent({ assistant: { name: 'Agent' }, contactId: 'contact' }))).statusCode).toBe(403);
  expect(fetch).not.toHaveBeenCalled();
  creditsUsed = 59;
  expect((await run(outboundEvent({ assistant: { name: 'Agent' }, contactId: 'contact' }))).statusCode).toBe(200);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('outbound calls dial only a saved contact from the callers own campaign, never a number from the request', async () => {
  const base = { agent_configs: { id: 'agent', user_id: 'caller' }, user_subscriptions: { status: 'active' }, user_credits: { plan_credits: 60, credits_used: 0 } };
  const noContact = outbound({ ...base });
  expect((await noContact.run(outboundEvent({ assistant: { name: 'Agent' }, user: { phoneNumber: '+19005550100' } }))).statusCode).toBe(400);
  const foreign = outbound({ ...base, campaign_contacts: ownContact, campaigns: { id: 'campaign', user_id: 'someone-else' }, do_not_call_entries: [] });
  expect((await foreign.run(outboundEvent({ assistant: { name: 'Agent' }, contactId: 'contact' }))).statusCode).toBe(403);
  const blocked = outbound({ ...base, campaign_contacts: ownContact, campaigns: { id: 'campaign', user_id: 'caller' }, campaign_consent_attestations: [{ id: 'approved-consent' }], do_not_call_entries: [{ phone_number: '(647) 523-5895' }] });
  expect((await blocked.run(outboundEvent({ assistant: { name: 'Agent' }, contactId: 'contact' }))).statusCode).toBe(403);
  for (const attempt of [noContact, foreign, blocked]) expect(attempt.fetch).not.toHaveBeenCalled();
  const own = outbound({ ...base, campaign_contacts: ownContact, campaigns: { id: 'campaign', user_id: 'caller' }, campaign_consent_attestations: [{ id: 'approved-consent' }], do_not_call_entries: [] });
  expect((await own.run(outboundEvent({ assistant: { name: 'Agent' }, contactId: 'contact', user: { phoneNumber: '+19005550100', metadata: { number: '+19005550100' } } }))).statusCode).toBe(200);
  expect(JSON.parse(own.fetch.mock.calls[0][1].body).customer.number).toBe('+16475235895');
});

it('outbound calls refuse an owners unreviewed consent claim', async () => {
  const app = outbound({
    agent_configs: { id: 'agent', user_id: 'caller' }, user_subscriptions: { status: 'active' },
    user_credits: { plan_credits: 60, credits_used: 0 }, campaign_contacts: ownContact,
    campaigns: { id: 'campaign', user_id: 'caller' }, campaign_consent_attestations: [], do_not_call_entries: [],
  });
  expect((await app.run(outboundEvent({ assistant: { name: 'Agent' }, contactId: 'contact' }))).statusCode).toBe(403);
  expect(app.fetch).not.toHaveBeenCalled();
});

it('demo calls require a verified code and use only the stored verified destination', async () => {
  let verification: Record<string, unknown> = { status: 'invalid' };
  const rpc = vi.fn(async (name: string) => name === 'create_try_ringster_call_request'
    ? { data: '8c5b6e6a-e50b-45c6-a77f-cdf6a644c4ad', error: null }
    : { data: [verification], error: null });
  const from = () => {
    const query: any = { select: () => query, eq: () => query, gte: () => query,
      insert: async () => ({ error: null }),
      then: (resolve: (value: unknown) => void) => resolve({ count: 0, error: null }) };
    return query;
  };
  const fetch = vi.fn().mockResolvedValue({ ok: true });
  const app = handler('supabase/functions/try-ringster-call/index.ts', {
    createClient: () => ({ rpc, from }), fetch, z, corsHeaders: {},
  });
  const started = await app.request(request({
    action: 'start', name: 'Sam', phone_number: '+16475235895', company: 'Acme',
  }));
  expect(started.status).toBe(200);
  expect(fetch.mock.calls[0][0]).toContain('api.twilio.com');
  expect(fetch.mock.calls[0][1].body.get('To')).toBe('+16475235895');

  fetch.mockClear();
  expect((await app.request(request({ action: 'verify', request_id: '8c5b6e6a-e50b-45c6-a77f-cdf6a644c4ad', verification_code: '111111' }))).status).toBe(400);
  expect(fetch).not.toHaveBeenCalled();

  verification = {
    status: 'verified', phone_number: '+16475235895', contact_name: 'Sam', company: 'Acme', website: null,
  };
  const verified = await app.request(request({ action: 'verify', request_id: '8c5b6e6a-e50b-45c6-a77f-cdf6a644c4ad', verification_code: '123456' }));
  expect(verified.status).toBe(200);
  expect(JSON.parse(fetch.mock.calls[0][1].body)).toMatchObject({ name: 'Sam', phone_number: '+16475235895', company: 'Acme' });
});

it('campaign consent review is admin-only and records the verified reviewer', async () => {
  const rpc = vi.fn().mockResolvedValue({ data: null, error: null });
  const db = {
    auth: { getUser: async () => ({ data: { user: { id: 'verified-admin' } } }) },
    from: () => {
      const query: any = { select: () => query, eq: () => query, in: () => query,
        limit: async () => ({ data: [{ role: 'admin' }], error: null }) };
      return query;
    }, rpc,
  };
  const app = handler('supabase/functions/review-campaign-consent/index.ts', { createClient: () => db, z, corsHeaders: {} });
  expect((await app.request(request({ action: 'list' }, false))).status).toBe(401);
  const result = await app.request(request({
    action: 'review', attestation_id: '8c5b6e6a-e50b-45c6-a77f-cdf6a644c4ad', decision: 'approved', review_notes: 'Checked signed opt-in forms',
  }));
  expect(result.status).toBe(200);
  expect(rpc).toHaveBeenCalledWith('admin_review_campaign_consent', expect.objectContaining({ p_reviewed_by: 'verified-admin' }));
});

it('live calls transfer only to numbers the owner saved', async () => {
  const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) });
  const { db } = fakeDb({
    active_calls: { id: 'call', user_id: 'caller', vapi_call_id: 'vapi', status: 'in-progress' },
    agent_configs: [{ transfer_directory: { Marcel: { number: '6475235895' } } }], team_members: [], profiles: { phone: null },
  });
  const app = handler('supabase/functions/mobile-transfer-call/index.ts', { createClient: () => db, fetch, corsHeaders: {} });
  expect((await app.request(request({ active_call_id: 'call', destination: '+19005550100' }))).status).toBe(403);
  expect(fetch).not.toHaveBeenCalled();
  expect((await app.request(request({ active_call_id: 'call', destination: '+16475235895' }))).status).toBe(200);
  expect(JSON.parse(fetch.mock.calls[0][1].body).destination.number).toBe('+16475235895');
});

it('live calls can transfer to the owner phone without a directory or teammate entry', async () => {
  const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) });
  const { db, calls } = fakeDb({
    active_calls: { id: 'call', user_id: 'caller', vapi_call_id: 'vapi', status: 'in-progress' },
    agent_configs: [], team_members: [], profiles: { phone: '6475235895' },
  });
  const app = handler('supabase/functions/mobile-transfer-call/index.ts', { createClient: () => db, fetch, corsHeaders: {} });
  expect((await app.request(request({ active_call_id: 'call', destination: '+16475235895' }))).status).toBe(200);
  expect(calls).toContainEqual(['profiles', 'select', 'phone']);
  expect(calls).toContainEqual(['profiles', 'eq', 'id', 'caller']);
  expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({ type: 'transfer', destination: { type: 'number', number: '+16475235895' } });
  fetch.mockClear();
  expect((await app.request(request({ active_call_id: 'call', destination: '+19005550100' }))).status).toBe(403);
  expect(fetch).not.toHaveBeenCalled();
});

it.each([null, ''])('a missing owner phone (%s) does not allow arbitrary transfers', async phone => {
  const fetch = vi.fn();
  const { db } = fakeDb({
    active_calls: { id: 'call', user_id: 'caller', vapi_call_id: 'vapi', status: 'in-progress' },
    agent_configs: [], team_members: [], profiles: { phone },
  });
  const app = handler('supabase/functions/mobile-transfer-call/index.ts', { createClient: () => db, fetch, corsHeaders: {} });
  expect((await app.request(request({ active_call_id: 'call', destination: '+16475235895' }))).status).toBe(403);
  expect(fetch).not.toHaveBeenCalled();
});

it('checkout sells only listed active plans and lets the plan, not the request, pick the mode', async () => {
  const create = vi.fn().mockResolvedValue({ url: 'https://checkout.invalid' });
  let plan: unknown = null;
  const { db } = fakeDb({ subscription_plans: () => plan });
  const app = handler('supabase/functions/create-checkout/index.ts', {
    createClient: () => db,
    Stripe: class { customers = { list: async () => ({ data: [{ id: 'cus' }] }) }; checkout = { sessions: { create } }; },
    Deno: { env: { get: (key: string) => key === 'APP_URL' ? 'https://getringster.com' : 'fixture-value' } },
  });
  expect((await app.request(request({ priceId: 'price_one_cent', mode: 'payment' }))).status).toBe(400);
  expect(create).not.toHaveBeenCalled();
  plan = { is_active: true, billing_interval: 'one_time', stripe_price_id: 'price_addon' };
  expect((await app.request(request({ priceId: 'price_addon', mode: 'subscription' }))).status).toBe(200);
  expect(create.mock.calls[0][0]).toMatchObject({ mode: 'payment', line_items: [{ price: 'price_addon', quantity: 1 }] });
});

it('a revoked teammate cannot rejoin with an old invite', async () => {
  let activated: unknown[] = [];
  const { db } = fakeDb({
    team_invites: { id: 'invite', team_member_id: 'member', owner_user_id: 'owner', email: 'caller@example.test', accepted_at: null, expires_at: '2999-01-01' },
    team_members: () => activated,
  });
  const app = handler('supabase/functions/accept-team-invite/index.ts', { createClient: () => db, corsHeaders: {}, crypto, TextEncoder, Uint8Array });
  expect((await app.request(request({ token: 'token' }))).status).toBe(410);
  activated = [{ id: 'member' }];
  expect((await app.request(request({ token: 'token' }))).status).toBe(200);
});

it.each(['vapi-calendar-tool', 'verify-phone'])('%s refuses callers without the voice provider secret', async name => {
  const { db, calls } = fakeDb({});
  const app = handler(`supabase/functions/${name}/index.ts`, { createClient: () => db });
  expect((await app.request(request({ type: 'function_call', phone_number: '+16475235895', verification_code: '000000' }, false))).status).toBe(401);
  expect(calls).toHaveLength(0);
});

it('team invitations come only from confirmed accounts, carry no markup, and skip people already on the team', async () => {
  const fetch = vi.fn().mockResolvedValue({ ok: true });
  const invite = (user: Record<string, unknown>, member: Record<string, unknown>) => {
    const { db } = fakeDb({ user_subscriptions: { plan: { max_team_members: 3 } }, team_members: member }, user);
    const app = handler('supabase/functions/invite-team-member/index.ts', { createClient: () => db, fetch, corsHeaders: {}, crypto, TextEncoder, Uint8Array });
    return app.request(request({ email: 'mate@example.test', role: 'viewer' }));
  };
  const confirmed = { id: 'caller', email: 'caller@example.test', email_confirmed_at: '2026-01-01', user_metadata: { full_name: '<img src=x onerror=alert(1)> visit evil.com' } };
  expect((await invite({ ...confirmed, email_confirmed_at: null }, { id: 'member' })).status).toBe(403);
  expect((await invite(confirmed, { id: 'member', status: 'active' })).status).toBe(409);
  expect(fetch).not.toHaveBeenCalled();
  expect((await invite(confirmed, { id: 'member', status: 'pending' })).status).toBe(200);
  const sent = JSON.parse(fetch.mock.calls[0][1].body);
  expect(sent.html).not.toContain('<img');
  expect(sent.html + sent.subject).not.toContain('evil.com');
  expect(sent.to).toEqual(['mate@example.test']);
});
