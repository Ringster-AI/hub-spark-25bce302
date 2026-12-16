import { corsHeaders } from 'npm:@supabase/supabase-js@2/cors';
import { createClient } from 'npm:@supabase/supabase-js@2';
import { z } from 'npm:zod@^3.25.76';

const inputSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('list') }).strict(),
  z.object({
    action: z.literal('review'),
    attestation_id: z.string().uuid(),
    decision: z.enum(['approved', 'rejected']),
    review_notes: z.string().trim().min(10).max(2000),
  }).strict(),
]);

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405);

  const authHeader = req.headers.get('Authorization');
  if (!authHeader?.startsWith('Bearer ')) return json({ error: 'Unauthorized' }, 401);

  const admin = createClient(
    Deno.env.get('SUPABASE_URL')!,
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
  );
  const { data: { user } } = await admin.auth.getUser(authHeader.slice(7));
  if (!user) return json({ error: 'Unauthorized' }, 401);

  const { data: roles, error: roleError } = await admin.from('user_roles')
    .select('role').eq('user_id', user.id).in('role', ['admin', 'super_admin']).limit(1);
  if (roleError || !roles?.length) return json({ error: 'Forbidden' }, 403);

  const parsed = inputSchema.safeParse(await req.json().catch(() => ({})));
  if (!parsed.success) return json({ error: 'Invalid review request' }, 400);

  if (parsed.data.action === 'list') {
    const { data, error } = await admin.rpc('list_campaign_consent_reviews');
    if (error) {
      console.error('Campaign consent review list failed');
      return json({ error: 'Could not load consent reviews' }, 500);
    }
    return json({ reviews: data ?? [] });
  }

  const { error } = await admin.rpc('admin_review_campaign_consent', {
    p_attestation_id: parsed.data.attestation_id,
    p_decision: parsed.data.decision,
    p_review_notes: parsed.data.review_notes,
    p_reviewed_by: user.id,
  });
  if (error) {
    console.error('Campaign consent review save failed');
    const known = [
      'A different administrator must review this consent',
      'Consent review is unavailable or superseded',
    ];
    const message = known.find(text => error.message.includes(text));
    return json({ error: message ?? 'The review could not be saved' }, 400);
  }

  return json({ ok: true });
});
