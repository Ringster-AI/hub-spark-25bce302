export function outboundAllowed(subscription: { status?: string } | null, credits: {
  plan_credits?: number; add_on_credits?: number; credits_used?: number; add_on_credits_used?: number;
} | null): boolean {
  if (!subscription || !['active', 'trialing'].includes(subscription.status ?? '') || !credits) return false;
  const plan = Math.max(0, (credits.plan_credits ?? 0) - (credits.credits_used ?? 0));
  const addon = Math.max(0, (credits.add_on_credits ?? 0) - (credits.add_on_credits_used ?? 0));
  return Number.isFinite(plan + addon) && plan + addon > 0;
}