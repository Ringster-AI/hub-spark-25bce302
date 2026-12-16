
import { Handler } from '@netlify/functions';
import { createClient } from '@supabase/supabase-js';
import { createVapiAssistantConfig } from './services/vapi-config';
import { authenticateRequest, corsHeaders, unauthorizedResponse, forbiddenResponse } from './utils/auth';
import { outboundAllowed } from './utils/outbound-entitlement';

const supabaseUrl = process.env.SUPABASE_URL!;
const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY!;
const twilioAccountSid = process.env.TWILIO_ACCOUNT_SID!;
const twilioAuthToken = (process.env["TWILIO_AUTH_TOKEN"] ?? process.env["TWILIO_AUTH _TOKEN"])!;

const supabase = createClient(supabaseUrl, supabaseServiceKey);

export const handler: Handler = async (event) => {
  // Handle preflight requests
  if (event.httpMethod === 'OPTIONS') {
    return {
      statusCode: 204,
      headers: corsHeaders,
      body: '',
    };
  }

  if (event.httpMethod !== 'POST') {
    return {
      statusCode: 405,
      headers: corsHeaders,
      body: JSON.stringify({ error: 'Method not allowed' }),
    };
  }

  // SECURITY: Authenticate the request
  const authResult = await authenticateRequest(event.headers.authorization);
  if (authResult.error || !authResult.user) {
    return unauthorizedResponse(authResult.error || 'Authentication required');
  }

  try {
    const payload = JSON.parse(event.body || '{}');
    const { assistant, contactId } = payload;

    if (!assistant || typeof contactId !== 'string' || !contactId) {
      return {
        statusCode: 400,
        headers: corsHeaders,
        body: JSON.stringify({ error: 'Missing required parameters' }),
      };
    }

    // Get agent details from database to get the phone number
    const { data: agentData, error: agentError } = await supabase
      .from('agent_configs')
      .select('*')
      .eq('name', assistant.name)
      .eq('user_id', authResult.user.id)
      .single();

    if (agentError || !agentData) {
      console.error('Error fetching agent:', agentError);
      return {
        statusCode: 404,
        headers: corsHeaders,
        body: JSON.stringify({ error: 'Agent not found' }),
      };
    }

    // SECURITY: Verify the authenticated user owns this agent
    if (agentData.user_id !== authResult.user.id) {
      return forbiddenResponse('You do not have permission to use this agent');
    }

    const [{ data: subscription, error: subscriptionError }, { data: credits, error: creditsError }] = await Promise.all([
      supabase.from('user_subscriptions').select('status').eq('user_id', agentData.user_id).maybeSingle(),
      supabase.from('user_credits').select('plan_credits,credits_used,add_on_credits,add_on_credits_used').eq('user_id', agentData.user_id).maybeSingle(),
    ]);
    if (subscriptionError || creditsError || !outboundAllowed(subscription, credits)) {
      return forbiddenResponse('An active subscription and available call credits are required');
    }

    // SECURITY: the number to dial is never taken from the request. It is read from
    // a saved contact in a campaign the signed-in user owns.
    const { data: contact } = await supabase
      .from('campaign_contacts')
      .select('id, campaign_id, phone_number, first_name, last_name, metadata')
      .eq('id', contactId)
      .maybeSingle();
    const { data: contactCampaign } = contact
      ? await supabase.from('campaigns').select('id, user_id').eq('id', contact.campaign_id).maybeSingle()
      : { data: null };
    if (!contact?.phone_number || !contactCampaign || contactCampaign.user_id !== authResult.user.id) {
      return forbiddenResponse('Calls can only be placed to contacts in your own campaigns');
    }

    // A customer's own consent claim cannot authorize a call. Require the
    // independently reviewed attestation before manual or scheduled dispatch.
    const { count: approvedConsent } = await supabase
      .from('campaign_consent_attestations')
      .select('id', { count: 'exact', head: true })
      .eq('campaign_id', contactCampaign.id)
      .eq('user_id', contactCampaign.user_id)
      .eq('review_status', 'approved')
      .not('reviewed_by', 'is', null)
      .not('reviewed_at', 'is', null);
    if (!approvedConsent) {
      return forbiddenResponse('Campaign consent must be approved before calling contacts');
    }

    // Respect the account's Do Not Call list.
    const dialDigits = (n: unknown) => String(n ?? '').replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');
    const { data: dncRows } = await supabase
      .from('do_not_call_entries')
      .select('phone_number')
      .eq('user_id', authResult.user.id);
    if ((dncRows ?? []).some((row: { phone_number: string }) => dialDigits(row.phone_number) === dialDigits(contact.phone_number))) {
      return forbiddenResponse('This contact is on your Do Not Call list');
    }

    // Use fixed outbound number to save costs
    const fixedOutboundNumber = '+16204458363';

    // Get the webhook URL from environment variable
    const outboundCallWebhook = process.env.OUTBOUND_CALL_WEBHOOK;
    if (!outboundCallWebhook) {
      throw new Error('OUTBOUND_CALL_WEBHOOK is not configured');
    }

    // Format the payload for Vapi - pass through all customer metadata
    const vapiPayload = {
      assistant: {
        ...createVapiAssistantConfig(agentData),
        firstMessageMode: "assistant-speaks-first",
      },
      phoneNumber: {
        twilioAccountSid,
        twilioAuthToken,
        twilioPhoneNumber: fixedOutboundNumber
      },
      customer: {
        ...(contact.metadata && typeof contact.metadata === 'object' && !Array.isArray(contact.metadata) ? contact.metadata : {}),
        number: contact.phone_number,
        firstName: contact.first_name || '',
        lastName: contact.last_name || '',
      },
      phoneNumberId: undefined // Using shared number, no specific SID needed
    };

    // Identifiers only: contact details (names, numbers, addresses) stay out of the logs.
    console.log('Making outbound call', { agentId: agentData.id, contactId: contact.id });

    // Send POST request to webhook
    const response = await fetch(outboundCallWebhook, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(vapiPayload),
    });

    if (!response.ok) {
      const errorText = await response.text();
      console.error('Webhook error response:', errorText);
      throw new Error(`Webhook responded with status: ${response.status}`);
    }

    const webhookResponse = await response.json();
    console.log('Outbound call accepted by the call provider');

    return {
      statusCode: 200,
      headers: corsHeaders,
      body: JSON.stringify({
        message: 'Call initiated successfully',
        ...webhookResponse,
      }),
    };
  } catch (error) {
    console.error('Error making outbound call:', error);
    return {
      statusCode: 500,
      headers: corsHeaders,
      body: JSON.stringify({ error: 'Failed to initiate call' }),
    };
  }
};
