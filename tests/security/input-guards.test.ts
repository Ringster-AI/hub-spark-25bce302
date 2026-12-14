import { describe, expect, it, vi } from 'vitest';
import { approvedCheckoutMode, assistantBelongsToAgent, blogInput, callerSmsNumber, checkoutOrigin, contactInviteEmail, demoInviteDescription, escapeHtml, feedbackInput, transferDestinationAllowed, transferDirectoryNumbers, verificationCode } from '../../supabase/functions/_shared/security-inputs';
import { authorizeScheduledEmail } from '../../supabase/functions/_shared/scheduled-email-auth';
import { outboundAllowed } from '../../netlify/functions/utils/outbound-entitlement';
import { summarizeForLog } from '../../netlify/functions/utils/redact';

describe('selected security input protections', () => {
  it('feedback accepts content but never trusts a supplied identity', () => {
    expect(feedbackInput({ message: 'Help', userEmail: 'victim@example.com' })).toEqual({ message: 'Help' });
    expect(() => feedbackInput({ message: '' })).toThrow();
  });
  it('feedback HTML escapes injected tags and quoted attributes', () => {
    expect(escapeHtml('<a href="evil">&\'</a>')).toBe('&lt;a href=&quot;evil&quot;&gt;&amp;&#39;&lt;/a&gt;');
  });
  it('blog creation rejects protected fields and permits valid posts', () => {
    const valid = { title: 'Post', slug: 'new-post', content: 'Text', status: 'draft' };
    expect(blogInput(valid, true)).toEqual(valid);
    expect(() => blogInput({ ...valid, author_id: 'victim' }, true)).toThrow();
    expect(() => blogInput({ title: 'Only title' }, true)).toThrow();
  });
  it('blog updates reject mass assignment and invalid field types', () => {
    expect(blogInput({ title: 'Updated' }, false)).toEqual({ title: 'Updated' });
    expect(() => blogInput({ id: 'other', title: 'Updated' }, false)).toThrow();
    expect(() => blogInput({ status: 'administrator' }, false)).toThrow();
    expect(() => blogInput({ content: { malicious: true } }, false)).toThrow();
  });
  it('checkout retains Ringster and this project preview but rejects arbitrary origins', () => {
    const fallback = 'https://getringster.com';
    expect(checkoutOrigin('https://ringster.ai', fallback)).toBe('https://ringster.ai');
    expect(checkoutOrigin('https://id-preview--46d90097-1671-47d5-a634-9a428c1ea1eb.lovable.app', fallback)).toContain('46d90097');
    for (const origin of ['https://evil.example', 'https://getringster.com.evil.example', 'https://another.lovable.app', 'https://user:pass@getringster.com', 'javascript:alert(1)', null]) {
      expect(checkoutOrigin(origin, fallback)).toBe(fallback);
    }
  });
  it('booking codes use crypto and remain six digits at random range boundaries', () => {
    const spy = vi.spyOn(crypto, 'getRandomValues').mockImplementation(array => {
      (array as Uint32Array)[0] = 0; return array;
    });
    expect(verificationCode()).toBe('100000');
    spy.mockImplementation(array => { (array as Uint32Array)[0] = 899999; return array; });
    expect(verificationCode()).toBe('999999');
    spy.mockRestore();
  });
  it('caller texts reject alternate numbers and ambiguous or absent live calls', () => {
    const calls = [{ caller_number: '+16475235895' }];
    expect(callerSmsNumber(calls)).toBe('+16475235895');
    expect(callerSmsNumber(calls, '+16204458363')).toBeNull();
    expect(callerSmsNumber([])).toBeNull();
    expect(callerSmsNumber([...calls, ...calls])).toBeNull();
  });
  it('demo invitations contain only fixed content and escaped partner identity', () => {
    expect(demoInviteDescription('<script>')).not.toContain('<script>');
    expect(demoInviteDescription('Partner')).toBe('Ringster product demonstration. Booked by Partner.');
  });
  it('outbound calls require both active billing and a positive stored balance', () => {
    expect(outboundAllowed({ status: 'active' }, { plan_credits: 60, credits_used: 59 })).toBe(true);
    expect(outboundAllowed({ status: 'active' }, { plan_credits: 60, credits_used: 60 })).toBe(false);
    expect(outboundAllowed({ status: 'canceled' }, { plan_credits: 60 })).toBe(false);
    expect(outboundAllowed(null, { plan_credits: 60 })).toBe(false);
    expect(outboundAllowed({ status: 'trialing' }, { add_on_credits: 10, add_on_credits_used: 9 })).toBe(true);
  });
  it('phone logs never contain the complete submitted or purchased number', () => {
    const log = summarizeForLog({ phoneNumber: '+16475235895', fromNumber: '+16204458363' });
    expect(log).not.toContain('+16475235895');
    expect(log).not.toContain('+16204458363');
    expect(log).toContain('***5895');
  });
  it.each(['process-booking-reminders', 'email-lifecycle-cron'])('%s requires a valid single-use scheduler ticket', async job => {
    const rpc = vi.fn().mockResolvedValue({ data: true, error: null });
    const request = (token?: string) => new Request('https://example.test', { method: 'POST', body: JSON.stringify({ scheduler_authorization: token }) });
    expect(await authorizeScheduledEmail(request(), { rpc }, job)).toBe(false);
    expect(rpc).not.toHaveBeenCalled();
    expect(await authorizeScheduledEmail(request('t'.repeat(72)), { rpc }, job)).toBe(true);
    expect(rpc).toHaveBeenCalledWith('consume_scheduled_email_authorization', { p_job_name: job, p_token: 't'.repeat(72) });
    rpc.mockResolvedValue({ data: false, error: null });
    expect(await authorizeScheduledEmail(request('t'.repeat(72)), { rpc }, job)).toBe(false);
    rpc.mockResolvedValue({ data: true, error: 'failure' });
    expect(await authorizeScheduledEmail(request('t'.repeat(72)), { rpc }, job)).toBe(false);
  });
  it('transfers match saved numbers regardless of formatting and reject everything else', () => {
    const saved = [...transferDirectoryNumbers({ Marcel: { number: '(647) 523-5895' }, Broken: null }), null, '+16204458363'];
    expect(transferDestinationAllowed('+16475235895', saved)).toBe(true);
    expect(transferDestinationAllowed('+16204458363', saved)).toBe(true);
    expect(transferDestinationAllowed('+19005550100', saved)).toBe(false);
    expect(transferDestinationAllowed('+16475235895', [])).toBe(false);
  });
  it('checkout accepts only an active listed price', () => {
    expect(approvedCheckoutMode({ is_active: true, billing_interval: 'month', stripe_price_id: 'price_a' }, 'price_a')).toBe('subscription');
    expect(approvedCheckoutMode({ is_active: true, billing_interval: 'one_time', stripe_price_id: 'price_b' }, 'price_b')).toBe('payment');
    expect(approvedCheckoutMode({ is_active: false, billing_interval: 'month', stripe_price_id: 'price_a' }, 'price_a')).toBeNull();
    expect(approvedCheckoutMode({ is_active: true, billing_interval: 'month', stripe_price_id: 'price_a' }, 'price_other')).toBeNull();
    expect(approvedCheckoutMode(null, 'price_a')).toBeNull();
  });
  it('calendar invitations go only to the email saved on the contact', () => {
    expect(contactInviteEmail('Sam@Example.test', { email: 'sam@example.test' })).toBe('sam@example.test');
    expect(contactInviteEmail('stranger@example.test', { email: 'sam@example.test' })).toBeUndefined();
    expect(contactInviteEmail('stranger@example.test', {})).toBeUndefined();
    expect(contactInviteEmail(undefined, { email: 'sam@example.test' })).toBeUndefined();
  });
  it('an assistant is only changed when it is tagged for the same agent and owner', () => {
    const agent = { id: 'agent', user_id: 'owner' };
    expect(assistantBelongsToAgent({ metadata: { agent_id: 'agent', user_id: 'owner' } }, agent)).toBe(true);
    expect(assistantBelongsToAgent({ metadata: { agent_id: 'other', user_id: 'owner' } }, agent)).toBe(false);
    expect(assistantBelongsToAgent({}, agent)).toBe(false);
    expect(assistantBelongsToAgent(null, agent)).toBe(false);
  });
});