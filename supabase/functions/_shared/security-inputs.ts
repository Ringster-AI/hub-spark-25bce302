// Dependency-free validators shared by handlers and permission-free tests.
export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c);
}

export function feedbackInput(body: unknown): { message: string } {
  if (!body || typeof body !== 'object') throw new Error('Invalid feedback');
  const message = (body as Record<string, unknown>).message;
  if (typeof message !== 'string' || !message.trim() || message.length > 10000) throw new Error('Invalid feedback');
  return { message: message.trim() };
}

export function blogInput(input: unknown, create: boolean): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid post');
  const source = input as Record<string, unknown>;
  const allowed = new Set(['title', 'slug', 'content', 'featured_image', 'excerpt', 'published_at', 'status']);
  if (Object.keys(source).some(key => !allowed.has(key))) throw new Error('Unexpected post field');
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(source)) {
    if (['featured_image', 'excerpt', 'published_at'].includes(key) && value === null) {
      result[key] = null;
      continue;
    }
    if (typeof value !== 'string') throw new Error('Invalid post field');
    const max = key === 'content' ? 200000 : key === 'excerpt' ? 5000 : 2000;
    if (value.length > max) throw new Error('Post field too long');
    if (['title', 'content'].includes(key) && !value.trim()) throw new Error('Required post field');
    if (key === 'slug' && !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value)) throw new Error('Invalid slug');
    if (key === 'status' && !['draft', 'published'].includes(value)) throw new Error('Invalid status');
    if (key === 'published_at' && !Number.isFinite(Date.parse(value))) throw new Error('Invalid publication date');
    if (key === 'featured_image' && value) {
      const url = new URL(value);
      if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) throw new Error('Invalid image');
    }
    result[key] = value;
  }
  if (create && ['title', 'slug', 'content'].some(key => !(key in result))) throw new Error('Missing post fields');
  if (!Object.keys(result).length) throw new Error('Empty post');
  return result;
}

export function checkoutOrigin(candidate: unknown, appUrl?: string): string {
  const fallback = appUrl ? new URL(appUrl).origin : 'https://getringster.com';
  const allowed = new Set([
    'https://getringster.com', 'https://www.getringster.com',
    'https://ringster.ai', 'https://www.ringster.ai', 'https://dev.ringster.ai',
    'https://ringster-hub-spark.lovable.app',
    'https://id-preview--46d90097-1671-47d5-a634-9a428c1ea1eb.lovable.app',
    fallback,
  ]);
  if (typeof candidate !== 'string') return fallback;
  try {
    const url = new URL(candidate);
    if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) return fallback;
    if (allowed.has(url.origin)) return url.origin;
    if (url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname)) return url.origin;
  } catch { /* Invalid origins use the trusted application URL. */ }
  return fallback;
}

export function verificationCode(): string {
  // Rejection sampling avoids modulo bias and uses cryptographic randomness.
  const range = 900000;
  const ceiling = Math.floor(2 ** 32 / range) * range;
  const bytes = new Uint32Array(1);
  do { crypto.getRandomValues(bytes); } while (bytes[0] >= ceiling);
  return String(100000 + bytes[0] % range);
}

export function callerSmsNumber(calls: Array<{ caller_number?: string | null }>, override?: unknown): string | null {
  if (calls.length !== 1 || override != null) return null;
  const raw = calls[0].caller_number;
  if (typeof raw !== 'string') return null;
  const digits = raw.replace(/\D/g, '');
  const number = raw.startsWith('+') ? `+${digits}` : digits.length === 10 ? `+1${digits}` : `+${digits}`;
  return /^\+[1-9]\d{9,14}$/.test(number) ? number : null;
}

export function demoInviteDescription(partnerName: string): string {
  // Prospect details and free-form partner notes stay internal, not in invitations.
  return `Ringster product demonstration. Booked by ${escapeHtml(partnerName.slice(0, 200))}.`;
}

/** Digits only, without the North American leading 1, so equal numbers compare equal. */
export function dialDigits(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const digits = raw.replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');
  return digits.length >= 7 && digits.length <= 15 ? digits : null;
}

/** Phone numbers saved in an agent's transfer directory ({ name: { number } }). */
export function transferDirectoryNumbers(directory: unknown): string[] {
  if (!directory || typeof directory !== 'object' || Array.isArray(directory)) return [];
  return Object.values(directory as Record<string, unknown>)
    .map(entry => (entry && typeof entry === 'object' ? (entry as Record<string, unknown>).number : null))
    .filter((n): n is string => typeof n === 'string');
}

/** A live call may only be transferred to a number the account owner already saved. */
export function transferDestinationAllowed(destination: unknown, saved: unknown[]): boolean {
  const target = dialDigits(destination);
  if (!target) return false;
  return saved.some(n => dialDigits(n) === target);
}

/** Checkout only sells an active plan from the price list; the plan decides the mode. */
export function approvedCheckoutMode(
  plan: { is_active?: boolean | null; billing_interval?: string | null; stripe_price_id?: string | null } | null,
  priceId: unknown,
): 'subscription' | 'payment' | null {
  if (typeof priceId !== 'string' || !priceId || !plan || plan.is_active !== true || plan.stripe_price_id !== priceId) return null;
  return plan.billing_interval === 'one_time' ? 'payment' : 'subscription';
}

/** Calendar invitations go only to the email already saved on the campaign contact. */
export function contactInviteEmail(requested: unknown, contactMetadata: unknown): string | undefined {
  if (typeof requested !== 'string' || !contactMetadata || typeof contactMetadata !== 'object') return undefined;
  const saved = (contactMetadata as Record<string, unknown>).email;
  if (typeof saved !== 'string' || !saved.trim()) return undefined;
  return saved.trim().toLowerCase() === requested.trim().toLowerCase() ? saved.trim() : undefined;
}

/** A Vapi assistant may be changed only when it is tagged as this agent's. */
export function assistantBelongsToAgent(assistant: unknown, agent: { id: string; user_id: string }): boolean {
  const metadata = (assistant as { metadata?: Record<string, unknown> } | null)?.metadata;
  return !!metadata && metadata.agent_id === agent.id && metadata.user_id === agent.user_id;
}

/** Voices Ringster offers for previews. Keep in sync with netlify/functions/utils/voice-allowlist.ts. */
export const PREVIEW_VOICE_IDS = ['9BWtsMINqrJLrRacOk9x', 'CwhRBWXzGAHq8TQ4Fs17', 'EXAVITQu4vr4xnSDxMaL', '21m00Tcm4TlvDq8ikWAM'] as const;

/** Speech is generated only with a voice Ringster offers or one the caller has saved. */
export function previewVoiceAllowed(voiceId: unknown, savedVoiceIds: unknown[] = []): boolean {
  if (typeof voiceId !== 'string' || !/^[A-Za-z0-9]{1,64}$/.test(voiceId)) return false;
  return (PREVIEW_VOICE_IDS as readonly string[]).includes(voiceId) || savedVoiceIds.includes(voiceId);
}

/** A sender's display name inside an invitation: plain words only, no links or markup. */
export function inviteSenderName(name: unknown, fallback = 'A Ringster user'): string {
  const cleaned = typeof name === 'string'
    ? name.replace(/[\r\n\t]+/g, ' ').replace(/[^\p{L}\p{N} .,'-]/gu, '').replace(/\s+/g, ' ').trim().slice(0, 60)
    : '';
  // Anything shaped like a web address is dropped rather than delivered to a stranger's inbox.
  if (!cleaned || /\b(?:https?|www)\b/i.test(cleaned) || /\p{L}\.\p{L}{2,}/u.test(cleaned)) return fallback;
  return cleaned;
}
