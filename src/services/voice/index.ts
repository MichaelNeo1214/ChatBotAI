/**
 * Voice chat and audio — public service surface.
 *
 *   transcribeAudio / synthesizeSpeech   one operation, provider or offline
 *   runAudioTool                         the seven workflows of Section 11.4
 *   liveVoiceTurn                        one conversational voice turn
 *   voiceCapabilities                    what this deployment can do right now
 *
 * `voiceCapabilities` is what js/voice.js probes on load: it decides between
 * the server endpoints and the browser's Web Speech API, so the UI never has
 * to guess whether a key is configured.
 */

import { config } from '../../config.ts';
import {
  getUserProviderKeysByUserAndSlug,
} from '../../db/repositories/byok.ts';
import { isProviderSlug } from '../../providers/byok-presets.ts';
import { isDemoProvider } from '../../providers/index.ts';
import { decryptApiKey } from '../../security/byok.ts';
import { audioProviderSupport, audioProviderSupportList } from './adapters.ts';
import { defaultVoice } from './speech.ts';
import {
  AUDIO_FORMATS,
  AUDIO_TOOLS,
  PLAYBACK_SPEEDS,
  TTS_VOICES,
  VOICE_LANGUAGES,
  type AudioFormat,
} from './types.ts';

export { transcribeAudio } from './transcription.ts';
export { synthesizeSpeech, defaultVoice } from './speech.ts';
export { runAudioTool } from './tools.ts';
export { liveVoiceTurn } from './live.ts';
export { audioProviderSupport, audioProviderSupportList } from './adapters.ts';
export { parseAudioBody, toDataUrl } from './audio.ts';
export {
  AUDIO_FORMATS,
  AUDIO_MIME_TYPES,
  AUDIO_TOOLS,
  PLAYBACK_SPEEDS,
  TTS_VOICES,
  VOICE_LANGUAGES,
  VoiceError,
  detectLanguage,
  estimateDurationMs,
  isPlaybackSpeed,
  isTtsVoice,
  normalizeSpeed,
  segmentsFromText,
  type AudioFormat,
  type AudioInput,
  type AudioTool,
  type SpeechResult,
  type TranscriptResult,
} from './types.ts';

export interface VoiceCapabilities {
  /** True when a server-side audio path exists (offline adapter included). */
  available: boolean;
  mode: 'mock' | 'provider';
  /** Provider that answers `/api/voice/*` without a per-request key. */
  provider: string;
  /** False when every provider call needs the caller's own key. */
  platformKeyConfigured: boolean;
  supports: {
    transcription: boolean;
    speech: boolean;
    diarization: boolean;
    translation: boolean;
  };
  formats: readonly AudioFormat[];
  speeds: readonly number[];
  voices: readonly string[];
  languages: readonly string[];
  tools: readonly string[];
  maxUploadBytes: number;
  maxTextLength: number;
  defaultVoice: string;
  /** Whether the caller's stored BYOK keys include an audio-capable provider. */
  byokAudioProviders: string[];
  /** The browser can always read aloud and, in Chromium, listen. */
  browserFallback: true;
  note: string | null;
}

/**
 * The audio-capable provider slugs the caller already stores a key for.
 *
 * A corrupt or disabled key is skipped rather than thrown: this only decides
 * whether to offer the server path, and the route reports the real problem
 * when the key is actually used.
 */
export function storedAudioProviders(userId: string | undefined): string[] {
  if (userId === undefined) return [];
  const slugs: string[] = [];
  for (const support of audioProviderSupportList()) {
    if (support.kind === 'unsupported' || !isProviderSlug(support.slug)) continue;
    const row = getUserProviderKeysByUserAndSlug(userId, support.slug)[0];
    if (!row || row.is_enabled !== 1) continue;
    slugs.push(support.slug);
  }
  return slugs;
}

/** The stored key for one provider, decrypted in memory for this call only. */
export function storedAudioKey(userId: string | undefined, slug: string): string | undefined {
  if (userId === undefined || !isProviderSlug(slug)) return undefined;
  const row = getUserProviderKeysByUserAndSlug(userId, slug)[0];
  if (!row || row.is_enabled !== 1) return undefined;
  try {
    return decryptApiKey(row.encrypted_api_key);
  } catch {
    return undefined;
  }
}

/** What this deployment and this caller can do, right now. */
export function voiceCapabilities(userId?: string): VoiceCapabilities {
  const demo = isDemoProvider();
  const support = audioProviderSupport(config.voice.provider);
  const byokAudioProviders = storedAudioProviders(userId);
  const platformKeyConfigured = config.voice.apiKey !== '';
  const serverProviderAvailable =
    support.kind !== 'unsupported' && (platformKeyConfigured || byokAudioProviders.length > 0);

  const available = demo || serverProviderAvailable;

  return {
    available,
    mode: demo ? 'mock' : 'provider',
    provider: demo ? 'mock' : support.slug,
    platformKeyConfigured,
    supports: demo
      ? { transcription: true, speech: true, diarization: true, translation: false }
      : {
          transcription: support.supportsTranscription,
          speech: support.supportsSpeech,
          diarization: support.supportsDiarization,
          translation: support.supportsTranslation,
        },
    formats: AUDIO_FORMATS,
    speeds: PLAYBACK_SPEEDS,
    voices: TTS_VOICES,
    languages: VOICE_LANGUAGES,
    tools: AUDIO_TOOLS,
    maxUploadBytes: config.voice.maxUploadBytes,
    maxTextLength: config.voice.maxTextLength,
    defaultVoice: defaultVoice(),
    byokAudioProviders,
    browserFallback: true,
    note: demo
      ? 'Offline audio adapter: transcripts and speech are generated locally for testing.'
      : serverProviderAvailable
        ? support.note
        : 'No audio key is configured, so the browser Web Speech API handles voice.',
  };
}
