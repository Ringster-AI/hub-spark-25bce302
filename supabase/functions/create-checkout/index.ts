import { serve } from "https://deno.land/std@0.190.0/http/server.ts";
import Stripe from 'https://esm.sh/stripe@14.21.0';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.45.0';

import { approvedCheckoutMode, checkoutOrigin } from "../_shared/security-inputs.ts";

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    const { priceId } = await req.json();
    if (!priceId || typeof priceId !== 'string') {
      throw new Error('Price ID is required');
    }

    const supabaseClient = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_ANON_KEY') ?? '',
    );

    const authHeader = req.headers.get('Authorization') ?? '';
    const token = authHeader.replace('Bearer ', '');
    const { data: { user } } = await supabaseClient.auth.getUser(token);

    if (!user?.email) {
      throw new Error('User email not found');
    }

    const adminClient = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    // The price must be an active plan on Ringster's own price list, and that
    // plan (not the request) decides whether this is a subscription or a one-time purchase.
    const { data: plan } = await adminClient
      .from('subscription_plans')
      .select('is_active, billing_interval, stripe_price_id')
      .eq('stripe_price_id', priceId)
      .eq('is_active', true)
      .limit(1)
      .maybeSingle();
    const mode = approvedCheckoutMode(plan, priceId);
    if (!mode) {
      return new Response(
        JSON.stringify({ error: 'This plan is not available for purchase.', code: 'plan_unavailable' }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    // Block add-on repurchase while existing add-on credits remain unused
    if (mode === 'payment') {
      const { data: hasUnused, error: rpcError } = await adminClient.rpc(
        'has_unused_addon_credits',
        { p_user_id: user.id }
      );
      if (rpcError) {
        console.error('has_unused_addon_credits error:', rpcError);
      }
      if (hasUnused === true) {
        return new Response(
          JSON.stringify({
            error:
              'You still have unused add-on minutes. Use them up before purchasing another add-on pack.',
            code: 'addon_balance_remaining',
          }),
          { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }
    }

    const stripe = new Stripe(Deno.env.get('STRIPE_SECRET_KEY') || '', {
      apiVersion: '2023-10-16',
    });

    // Check if customer exists
    const customers = await stripe.customers.list({
      email: user.email,
      limit: 1,
    });

    let customerId = customers.data[0]?.id;

    // Create customer if doesn't exist
    if (!customerId) {
      const customer = await stripe.customers.create({
        email: user.email,
        metadata: {
          supabaseUid: user.id,
        },
      });
      customerId = customer.id;
    }

    const returnOrigin = checkoutOrigin(req.headers.get("origin"), Deno.env.get("APP_URL"));

    // Create checkout session
    const session = await stripe.checkout.sessions.create({
      customer: customerId,
      line_items: [
        {
          price: priceId,
          quantity: 1,
        },
      ],
      mode,
      success_url: `${returnOrigin}/dashboard?checkout=success&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${returnOrigin}/dashboard?checkout=cancelled&session_id={CHECKOUT_SESSION_ID}`,
      ...(mode === 'subscription'
        ? {
            subscription_data: {
              metadata: {
                supabaseUid: user.id,
              },
            },
          }
        : {
            payment_intent_data: {
              metadata: {
                supabaseUid: user.id,
                priceId,
              },
            },
            metadata: {
              supabaseUid: user.id,
              priceId,
              type: 'credit_addon',
            },
          }),
    });

    return new Response(
      JSON.stringify({ url: session.url }),
      { 
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        status: 200,
      },
    );
  } catch (error) {
    console.error('Error:', error);
    return new Response(
      JSON.stringify({ error: error.message }),
      { 
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        status: 400,
      },
    );
  }
});