import { serve } from "https://deno.land/std@0.168.0/http/server.ts"
import { createClient } from "https://esm.sh/@supabase/supabase-js@2"
import { ElevenLabsAPI } from '../services/elevenlabs.ts'
import { corsHeaders } from '../_shared/cors.ts'
import { previewVoiceAllowed } from '../_shared/security-inputs.ts'

const MAX_TEXT_LENGTH = 2000

serve(async (req) => {
  // Handle CORS preflight requests
  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders })
  }

  try {
    // Require authentication
    const authHeader = req.headers.get('Authorization')
    if (!authHeader?.startsWith('Bearer ')) {
      return new Response(
        JSON.stringify({ error: 'Unauthorized' }),
        { status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_ANON_KEY')!,
      { global: { headers: { Authorization: authHeader } } }
    )
    const token = authHeader.replace('Bearer ', '')
    const { data: claimsData, error: claimsError } = await supabase.auth.getClaims(token)
    if (claimsError || !claimsData?.claims) {
      return new Response(
        JSON.stringify({ error: 'Unauthorized' }),
        { status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }

    const { text, voiceId } = await req.json()

    if (!text || !voiceId || typeof text !== 'string' || typeof voiceId !== 'string') {
      return new Response(
        JSON.stringify({ error: 'Missing or invalid parameters' }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }

    if (text.length > MAX_TEXT_LENGTH) {
      return new Response(
        JSON.stringify({ error: `Text exceeds maximum length of ${MAX_TEXT_LENGTH} characters` }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }

    // Only voices Ringster offers, or ones this user saved (read under their own access), may spend speech credits.
    let allowed = previewVoiceAllowed(voiceId)
    if (!allowed && /^[A-Za-z0-9]{1,64}$/.test(voiceId)) {
      const { data: saved } = await supabase.from('custom_voices').select('voice_id')
        .eq('created_by', claimsData.claims.sub).eq('voice_id', voiceId).limit(1)
      allowed = previewVoiceAllowed(voiceId, (saved ?? []).map((v: { voice_id: string }) => v.voice_id))
    }
    if (!allowed) {
      return new Response(
        JSON.stringify({ error: 'This voice is not available for your account' }),
        { status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }

    const apiKey = Deno.env.get('ELEVENLABS_API_KEY')
    if (!apiKey) {
      throw new Error('ELEVENLABS_API_KEY not configured')
    }

    const elevenLabs = new ElevenLabsAPI(apiKey)
    const audioStream = await elevenLabs.textToSpeech(text, voiceId)

    // Convert stream to base64
    const chunks: Uint8Array[] = []
    for await (const chunk of audioStream) {
      chunks.push(chunk)
    }
    const audioBuffer = new Uint8Array(chunks.reduce((acc, chunk) => acc + chunk.length, 0))
    let offset = 0
    for (const chunk of chunks) {
      audioBuffer.set(chunk, offset)
      offset += chunk.length
    }

    const base64Audio = btoa(String.fromCharCode(...audioBuffer))

    return new Response(
      JSON.stringify({ audioContent: base64Audio }),
      { 
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      }
    )
  } catch (error) {
    console.error('Error:', error)
    return new Response(
      JSON.stringify({ error: 'Failed to generate speech' }), 
      { 
        status: 500,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      }
    )
  }
})