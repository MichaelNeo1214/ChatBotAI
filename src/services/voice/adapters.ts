/**
 * Capability registry for voice and audio providers.
 *
 * Audio is not one capability: a vendor can transcribe speech and say nothing,
 * or synthesize speech from a hosted voice but not read an uploaded meeting
 * recording. Every entry states what it can actually do, and the routes gate on
 * the specific operation instead of assuming all four travel together.
 *
 * `kind` names the wire protocol, not the vendor:
 *
 *   openai-audio   POST /audio/transcriptions and /audio/speech (OpenAI, custom)
 *   groq-audio     POST /audio/transcriptions (Whisper on Groq's LPU)
 *   gemini-audio   POST /models/{id}:generateContent with inline audio
 *   mock           deterministic offline adapter (AI_PROVIDER=mock)
 *   unsupported    the vendor has no audio API this app calls
 */

import { config } from '../../config.ts';
import { VoiceError } from './types.ts';

export type AudioAdapterKind = 'openai-audio' | 'groq-audio' | 'gemini-audio' | 'mock' | 'unsupported';

export interface AudioProviderSupport {
  slug: string;
  label: string;
  kind: AudioAdapterKind;
  supportsTranscription: boolean;
  supportsSpeech: boolean;
  /** True when the provider can label speakers, rather than the local heuristic. */
  supportsDiarization: boolean;
  supportsTranslation: boolean;
  defaultTranscriptionModel: string | null;
  defaultSpeechModel: string | null;
  note: string | null;
}

const SUPPORT: Readonly<Record<string, AudioProviderSupport>> = {
  openai: {
    slug: 'openai',
    label: 'OpenAI',
    kind: 'openai-audio',
    supportsTranscription: true,
    supportsSpeech: true,
    supportsDiarization: true,
    supportsTranslation: true,
    defaultTranscriptionModel: 'gpt-4o-mini-transcribe',
    defaultSpeechModel: 'gpt-4o-mini-tts',
    note: 'Diarization needs the gpt-4o-transcribe-diarize model; otherwise speakers are inferred from segment boundaries.',
  },
  groq: {
    slug: 'groq',
    label: 'Groq',
    kind: 'groq-audio',
    supportsTranscription: true,
    supportsSpeech: false,
    supportsDiarization: false,
    supportsTranslation: true,
    defaultTranscriptionModel: 'whisper-large-v3-turbo',
    defaultSpeechModel: null,
    note: 'Groq transcribes quickly and cheaply but exposes no speech endpoint; read-aloud falls back to the browser.',
  },
  google: {
    slug: 'google',
    label: 'Google Gemini',
    kind: 'gemini-audio',
    supportsTranscription: true,
    supportsSpeech: false,
    supportsDiarization: true,
    supportsTranslation: true,
    defaultTranscriptionModel: 'gemini-2.5-flash',
    defaultSpeechModel: null,
    note: 'Gemini reads audio inline and can label speakers when asked; it returns text, not audio.',
  },
  custom: {
    slug: 'custom',
    label: 'Custom OpenAI-compatible endpoint',
    kind: 'openai-audio',
    supportsTranscription: true,
    supportsSpeech: true,
    supportsDiarization: false,
    supportsTranslation: true,
    defaultTranscriptionModel: 'whisper-1',
    defaultSpeechModel: 'tts-1',
    note: 'A custom endpoint is assumed to implement the OpenAI audio API; its own errors are reported as-is.',
  },
  openrouter: {
    slug: 'openrouter',
    label: 'OpenRouter',
    kind: 'unsupported',
    supportsTranscription: false,
    supportsSpeech: false,
    supportsDiarization: false,
    supportsTranslation: false,
    defaultTranscriptionModel: null,
    defaultSpeechModel: null,
    note: 'OpenRouter routes chat completions only, so audio goes through the provider that owns the key.',
  },
  anthropic: {
    slug: 'anthropic',
    label: 'Anthropic',
    kind: 'unsupported',
    supportsTranscription: false,
    supportsSpeech: false,
    supportsDiarization: false,
    supportsTranslation: false,
    defaultTranscriptionModel: null,
    defaultSpeechModel: null,
    note: 'Anthropic models read images but have no audio endpoint.',
  },
  deepseek: unsupported('deepseek', 'DeepSeek'),
  mistral: unsupported('mistral', 'Mistral'),
  xai: unsupported('xai', 'xAI'),
  together: unsupported('together', 'Together AI'),
  fireworks: unsupported('fireworks', 'Fireworks AI'),
};

function unsupported(slug: string, label: string): AudioProviderSupport {
  return {
    slug,
    label,
    kind: 'unsupported',
    supportsTranscription: false,
    supportsSpeech: false,
    supportsDiarization: false,
    supportsTranslation: false,
    defaultTranscriptionModel: null,
    defaultSpeechModel: null,
    note: `${label} exposes no audio transcription or speech endpoint here.`,
  };
}

/** The registry entry for a slug, or the unsupported shape for anything else. */
export function audioProviderSupport(slug: string): AudioProviderSupport {
  const normalized = String(slug ?? '').toLowerCase();
  return SUPPORT[normalized] ?? unsupported(normalized, normalized || 'Unknown provider');
}

/** Every entry, for `/api/voice/capabilities`. */
export function audioProviderSupportList(): AudioProviderSupport[] {
  return Object.values(SUPPORT);
}

export interface AudioTarget {
  support: AudioProviderSupport;
  apiKey: string;
  baseUrl: string | undefined;
  model: string;
  /** The operation this target was resolved for, so speech-only vendors are usable. */
  operation: 'transcribe' | 'speak';
  mode: 'provider' | 'mock';
}

export interface AudioTargetInput {
  /** Provider slug from the request body; defaults to VOICE_PROVIDER. */
  provider?: string | undefined;
  /** BYOK key from the request headers; never logged. */
  apiKey?: string | undefined;
  /** BYOK base URL override. */
  baseUrl?: string | undefined;
  /** Model override from the request. */
  model?: string | undefined;
  operation: 'transcribe' | 'speak';
}

const KNOWN_BASE_URLS: Readonly<Record<string, string>> = {
  openai: 'https://api.openai.com/v1',
  groq: 'https://api.groq.com/openai/v1',
  google: 'https://generativelanguage.googleapis.com/v1beta',
  custom: '',
};

/**
 * Chooses the credential, endpoint and model for one audio operation.
 *
 * The offline adapter is selected by the caller (`AI_PROVIDER=mock`), not here:
 * this function answers whether a provider *could* be used.
 */
export function resolveAudioTarget(input: AudioTargetInput): AudioTarget {
  const slug = (input.provider ?? config.voice.provider ?? '').trim().toLowerCase();
  const support = audioProviderSupport(slug);

  if (support.kind === 'unsupported') {
    throw new VoiceError(
      `${support.label} cannot ${input.operation === 'speak' ? 'synthesize speech' : 'transcribe audio'} through this app. Pick OpenAI, Groq, Gemini or a custom endpoint.`,
      { code: 'audio_unsupported' },
    );
  }
  if (input.operation === 'speak' && !support.supportsSpeech) {
    throw new VoiceError(
      `${support.label} has no speech output endpoint. Read-aloud falls back to the browser voice.`,
      { code: 'speech_unsupported' },
    );
  }
  if (input.operation === 'transcribe' && !support.supportsTranscription) {
    throw new VoiceError(`${support.label} cannot transcribe audio.`, { code: 'transcription_unsupported' });
  }

  const apiKey = (input.apiKey ?? '').trim() || config.voice.apiKey;
  if (apiKey === '') {
    throw new VoiceError('Add an API key for Voice in Settings, or use the browser voice.', {
      code: 'missing_api_key',
      status: 400,
    });
  }

  const baseUrl = (input.baseUrl ?? '').trim().replace(/\/+$/, '') || config.voice.baseUrl || KNOWN_BASE_URLS[slug];
  if (support.slug === 'custom' && (!baseUrl || baseUrl === '')) {
    throw new VoiceError('A custom audio endpoint needs a base URL.', { code: 'invalid_provider_config' });
  }

  const configured = input.operation === 'speak' ? config.voice.speechModel : config.voice.transcriptionModel;
  const model =
    (input.model ?? '').trim() ||
    configured ||
    (input.operation === 'speak' ? support.defaultSpeechModel : support.defaultTranscriptionModel) ||
    '';

  if (model === '') {
    throw new VoiceError('No audio model is configured for this provider.', {
      code: 'invalid_provider_config',
    });
  }

  return { support, apiKey, baseUrl, model, operation: input.operation, mode: 'provider' };
}
