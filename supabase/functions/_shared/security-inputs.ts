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