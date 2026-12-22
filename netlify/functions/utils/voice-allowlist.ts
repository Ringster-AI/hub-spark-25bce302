import { createClient } from '@supabase/supabase-js'

// Voices Ringster offers for previews. Keep in sync with supabase/functions/_shared/security-inputs.ts.
export const PREVIEW_VOICE_IDS = ['9BWtsMINqrJLrRacOk9x', 'CwhRBWXzGAHq8TQ4Fs17', 'EXAVITQu4vr4xnSDxMaL', '21m00Tcm4TlvDq8ikWAM']

/** Speech is generated only with a voice Ringster offers or one the caller has saved. */
export function previewVoiceAllowed(voiceId: unknown, savedVoiceIds: unknown[] = []): boolean {
  if (typeof voiceId !== 'string' || !/^[A-Za-z0-9]{1,64}$/.test(voiceId)) return false
  return PREVIEW_VOICE_IDS.includes(voiceId) || savedVoiceIds.includes(voiceId)
}

/** Looks up the caller's saved custom voices only when the voice is not a built-in one. */
export async function callerMayUseVoice(userId: string, voiceId: unknown): Promise<boolean> {
  if (previewVoiceAllowed(voiceId)) return true
  if (typeof voiceId !== 'string' || !/^[A-Za-z0-9]{1,64}$/.test(voiceId)) return false
  const supabase = createClient(process.env.SUPABASE_URL || '', process.env.SUPABASE_SERVICE_ROLE_KEY || '')
  const { data } = await supabase.from('custom_voices').select('voice_id').eq('created_by', userId).eq('voice_id', voiceId).limit(1)
  return previewVoiceAllowed(voiceId, (data ?? []).map((v: { voice_id: string }) => v.voice_id))
}
