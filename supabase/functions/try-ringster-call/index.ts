import { corsHeaders } from 'npm:@supabase/supabase-js@2/cors';
import { createClient } from 'npm:@supabase/supabase-js@2';
import { z } from 'npm:zod@^3.25.76';
import { verificationCode } from '../_shared/security-inputs.ts';

const IP_LIMIT_PER_HOUR = 5;
const PHONE_LIMIT_PER_HOUR = 2;
const WINDOW_MS = 60 * 60 * 1000;
const OUTBOUND_NUMBER = '+16204458363';

const startSchema = z.object({
  action: z.literal('start'),
  name: z.string().trim().min(1).max(100),
  phone_number: z.string().trim().regex(/^\+[1-9]\d{7,14}$/),
  company: z.string().trim().max(200).optional(),
  website: z.string().trim().max(500).optional(),
}).strict();

const verifySchema = z.object({
  action: z.literal('verify'),
  request_id: z.string().uuid(),
  verification_code: z.string().regex(/^\d{6}$/),
}).strict();

const requestSchema = z.discriminatedUnion('action', [startSchema, verifySchema]);

// Module-scoped service client — reused across requests in the same isolate.
const supabase = createClient(
  Deno.env.get('SUPABASE_URL')!,
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
);

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405);

  try {
    const parsed = requestSchema.safeParse(await req.json().catch(() => ({})));
    if (!parsed.success) return json({ error: 'Invalid request' }, 400);

    if (parsed.data.action === 'start') {
      const { name, phone_number: phoneNumber, company, website } = parsed.data;
      const ip = req.headers.get('cf-connecting-ip') ||
        req.headers.get('x-real-ip') ||
        (req.headers.get('x-forwarded-for') || '').split(',')[0].trim() ||
        'unknown';
      const sinceIso = new Date(Date.now() - WINDOW_MS).toISOString();

      const [{ count: ipCount, error: ipError }, { count: phoneCount, error: phoneError }] = await Promise.all([
        supabase.from('try_ringster_call_rate_limits')
          .select('id', { count: 'exact', head: true }).eq('ip_address', ip).gte('created_at', sinceIso),
        supabase.from('try_ringster_call_rate_limits')
          .select('id', { count: 'exact', head: true }).eq('phone_number', phoneNumber).gte('created_at', sinceIso),
      ]);
      if (ipError || phoneError) {
        console.error('Demo verification limit lookup failed');
        return json({ error: 'Verification is temporarily unavailable' }, 500);
      }
      if ((ipCount ?? 0) >= IP_LIMIT_PER_HOUR) {
        return json({ error: 'Too many requests. Please try again later.' }, 429);
      }
      if ((phoneCount ?? 0) >= PHONE_LIMIT_PER_HOUR) {
        // Do not reveal whether a particular phone number was recently used.
        return json({ ok: true });
      }

      const code = verificationCode();
      const { data: requestId, error: createError } = await supabase.rpc('create_try_ringster_call_request', {
        p_phone_number: phoneNumber,
        p_contact_name: name,
        p_company: company ?? null,
        p_website: website ?? null,
        p_code: code,
        p_ip_address: ip,
      });
      if (createError || !requestId) {
        console.error('Demo verification request could not be created');
        return json({ error: 'Verification is temporarily unavailable' }, 500);
      }

      const { error: limitError } = await supabase.from('try_ringster_call_rate_limits')
        .insert({ ip_address: ip, phone_number: phoneNumber });
      if (limitError) {
        console.error('Demo verification limit could not be recorded');
        return json({ error: 'Verification is temporarily unavailable' }, 500);
      }

      const sid = Deno.env.get('TWILIO_ACCOUNT_SID');
      const token = Deno.env.get('TWILIO_AUTH_TOKEN');
      if (!sid || !token) {
        console.error('Twilio credentials are not configured');
        return json({ error: 'Verification is temporarily unavailable' }, 500);
      }
      const sms = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
        method: 'POST',
        headers: {
          Authorization: `Basic ${btoa(`${sid}:${token}`)}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({
          To: phoneNumber,
          From: OUTBOUND_NUMBER,
          Body: `Your Ringster verification code is ${code}. Enter it to authorize your demo call. It expires in 10 minutes.`,
        }),
      });
      if (!sms.ok) {
        console.error('Demo verification SMS failed', sms.status);
        return json({ error: 'Could not send the verification code. Please try again.' }, 502);
      }

      return json({ ok: true, request_id: requestId });
    }

    const { request_id: requestId, verification_code: code } = parsed.data;
    const { data: verification, error: verifyError } = await supabase.rpc('verify_try_ringster_call_request', {
      p_request_id: requestId,
      p_code: code,
    });
    const result = Array.isArray(verification) ? verification[0] : verification;
    if (verifyError || !result || result.status !== 'verified') {
      const message = result?.status === 'expired'
        ? 'This code has expired. Please request a new one.'
        : result?.status === 'too_many_attempts'
          ? 'Too many incorrect attempts. Please request a new code.'
          : 'Invalid or expired verification code.';
      return json({ error: message }, 400);
    }

    const webhookUrl = Deno.env.get('TRY_RINGSTER_WEBHOOK');
    if (!webhookUrl) {
      console.error('TRY_RINGSTER_WEBHOOK is not configured');
      return json({ error: 'Server configuration error' }, 500);
    }

    // Every destination and detail comes from the verified server-side request,
    // never from fields submitted with the verification code.
    const upstream = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: result.contact_name,
        phone_number: result.phone_number,
        company: result.company ?? undefined,
        website: result.website ?? undefined,
      }),
    });
    if (!upstream.ok) {
      console.error('Demo call webhook failed', upstream.status);
      return json({ error: 'Failed to initiate call' }, 502);
    }

    return json({ ok: true });
  } catch {
    console.error('try-ringster-call request failed');
    return json({ error: 'Unexpected error' }, 500);
  }
});
