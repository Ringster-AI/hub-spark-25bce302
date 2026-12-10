type SchedulerClient = {
  rpc: (name: string, args: { p_job_name: string; p_token: string }) => PromiseLike<{ data: unknown; error: unknown }>;
};

export async function authorizeScheduledEmail(req: Request, client: SchedulerClient, job: string): Promise<boolean> {
  if (req.method !== 'POST') return false;
  try {
    const body = await req.json();
    const token = body?.scheduler_authorization;
    if (typeof token !== 'string' || token.length !== 72) return false;
    const { data, error } = await client.rpc('consume_scheduled_email_authorization', { p_job_name: job, p_token: token });
    return !error && data === true;
  } catch { return false; }
}