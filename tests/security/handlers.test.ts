import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import { expect, it, vi } from 'vitest';
import * as inputs from '../../supabase/functions/_shared/security-inputs';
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

it('outbound handler denies depleted accounts and dispatches only after verifying available credits', async () => {
  const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ id: 'call' }) });
  let creditsUsed = 60;
  const db = {
    from: (table: string) => {
      const query: any = { select: () => query, eq: () => query,
        single: async () => ({ data: { id: 'agent', user_id: 'caller' }, error: null }),
        maybeSingle: async () => ({ data: table === 'user_subscriptions' ? { status: 'active' } : { plan_credits: 60, credits_used: creditsUsed }, error: null }) };
      return query;
    },
  };
  const app = handler('netlify/functions/make-outbound-call.ts', {
    createClient: () => db, fetch, authenticateRequest: async () => ({ user: { id: 'caller' } }),
    forbiddenResponse: (error: string) => ({ statusCode: 403, body: error }), corsHeaders: {},
    createVapiAssistantConfig: () => ({}), summarizeForLog: () => 'redacted',
  });
  const run = app.exported.handler as (event: unknown) => Promise<{ statusCode: number }>;
  const result = await run({ httpMethod: 'POST', headers: { authorization: 'fixture-only' }, body: JSON.stringify({ assistant: { name: 'Agent' }, user: { phoneNumber: '+16475235895' } }) });
  expect(result.statusCode).toBe(403);
  expect(fetch).not.toHaveBeenCalled();
  creditsUsed = 59;
  const allowed = await run({ httpMethod: 'POST', headers: { authorization: 'fixture-only' }, body: JSON.stringify({ assistant: { name: 'Agent' }, user: { phoneNumber: '+16475235895' } }) });
  expect(allowed.statusCode).toBe(200);
  expect(fetch).toHaveBeenCalledTimes(1);
});