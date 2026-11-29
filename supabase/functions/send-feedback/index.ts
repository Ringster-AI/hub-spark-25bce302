
import { serve } from "https://deno.land/std@0.190.0/http/server.ts";
import { Resend } from "npm:resend@2.0.0";
import { escapeHtml, feedbackInput } from "../_shared/security-inputs.ts";
import { createClient } from 'npm:@supabase/supabase-js@2';

const resend = new Resend(Deno.env.get("RESEND_API_KEY"));
const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
const supabaseKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const supabase = createClient(supabaseUrl, supabaseKey);

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Max-Age': '86400',
  'Access-Control-Allow-Credentials': 'true',
};

interface FeedbackRequest {
  message: string;
  userEmail: string;
}

const handler = async (req: Request): Promise<Response> => {
  console.log(`${req.method} request to ${req.url}`);

  if (req.method === 'OPTIONS') {
    return new Response('ok', { 
      headers: {
        ...corsHeaders,
        'Content-Type': 'text/plain',
      } 
    });
  }

  try {
    if (req.method !== 'POST') {
      throw new Error(`HTTP method ${req.method} is not allowed`);
    }

    const token = req.headers.get('Authorization')?.replace(/^Bearer /, '');
    if (!token) return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
    const { data: { user }, error: authError } = await supabase.auth.getUser(token);
    if (authError || !user?.email) return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
    let message: string;
    try { ({ message } = feedbackInput(await req.json())); }
    catch { return new Response(JSON.stringify({ error: 'Invalid feedback' }), { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }); }
    const userEmail = user.email;
    const { data: profile } = await supabase.from('profiles').select('full_name').eq('id', user.id).maybeSingle();

    const emailResponse = await resend.emails.send({
      from: "Ringster Feedback <feedback@ringster.ai>",
      to: ["marcel.carr@gmail.com"],
      subject: "New User Feedback",
      html: `
        <h2>New Feedback Received</h2>
        <p><strong>From:</strong> ${escapeHtml(profile?.full_name || 'Unknown')} (${escapeHtml(userEmail)})</p>
        <p><strong>Message:</strong></p>
        <p>${escapeHtml(message)}</p>
      `,
    });

    console.log('Email sent successfully:', emailResponse);

    return new Response(
      JSON.stringify({ success: true, data: emailResponse }),
      {
        status: 200,
        headers: {
          'Content-Type': 'application/json',
          ...corsHeaders,
        },
      }
    );
  } catch (error: any) {
    console.error('Error in send-feedback function:', error);
    
    return new Response(
      JSON.stringify({
        error: error.message || 'Internal server error',
        details: error.toString(),
        timestamp: new Date().toISOString()
      }),
      {
        status: error.status || 500,
        headers: {
          'Content-Type': 'application/json',
          ...corsHeaders,
        },
      }
    );
  }
};

serve(handler);
