/**
 * Text-to-speech entry point.
 *
 * Mirrors transcription: offline adapter in demo mode, otherwise the resolved
 * provider. Text, speed and voice are validated before any credential is used,
 * so an invalid slider value costs nothing.
 */

import { config } from '../../config.ts';
import { isDemoProvider } from '../../providers/index.ts';
import { resolveAudioTarget, type AudioTargetInput } from './adapters.ts';
import { mockSpeech } from './mock.ts';
import { speakRemote } from './provider.ts';
import {
  TTS_OUTPUT_FORMATS,
  VoiceError,
  isTtsVoice,
  normalizeSpeed,
  type SpeechResult,
} from './types.ts';

export interface SpeechInput {
  text: string;
  voice?: string;
  language?: string;
  speed?: number;
  format?: string;
  signal?: AbortSignal;
  provider?: string;
  apiKey?: string;
  baseUrl?: string;
  model?: string;
}

/** The voice used when the caller does not choose one. */
export function defaultVoice(): string {
  return isTtsVoice(config.voice.speechVoice) ? config.voice.speechVoice : 'alloy';
}

/** Synthesizes one clip, returning a data URL the browser can play. */
export async function synthesizeSpeech(input: SpeechInput): Promise<SpeechResult> {
  const text = String(input.text ?? '').trim();
  if (text === '') {
    throw new VoiceError('"text" is required and must be a non-empty string.', {
      code: 'missing_text',
    });
  }
  if (text.length > config.voice.maxTextLength) {
    throw new VoiceError(
      `"text" must be at most ${config.voice.maxTextLength} characters.`,
      { status: 413, code: 'text_too_long' },
    );
  }

  const voice = input.voice ?? defaultVoice();
  if (!isTtsVoice(voice)) {
    throw new VoiceError('"voice" is not one of the supported voices.', { code: 'invalid_voice' });
  }

  const format = (input.format ?? 'mp3').toLowerCase();
  if (!(TTS_OUTPUT_FORMATS as readonly string[]).includes(format)) {
    throw new VoiceError('"format" must be "mp3" or "wav".', { code: 'invalid_audio_format' });
  }

  const speed = normalizeSpeed(input.speed, 1);
  const language = (input.language ?? 'en').trim().toLowerCase().slice(0, 12) || 'en';

  if (isDemoProvider()) {
    return mockSpeech({ text, voice, speed, language, format: format as 'mp3' | 'wav' });
  }

  const targetInput: AudioTargetInput = {
    operation: 'speak',
    ...(input.provider !== undefined ? { provider: input.provider } : {}),
    ...(input.apiKey !== undefined ? { apiKey: input.apiKey } : {}),
    ...(input.baseUrl !== undefined ? { baseUrl: input.baseUrl } : {}),
    ...(input.model !== undefined ? { model: input.model } : {}),
  };
  const target = resolveAudioTarget(targetInput);

  const clip = await speakRemote(target, {
    text,
    voice,
    speed,
    language,
    format: format as 'mp3' | 'wav',
    ...(input.signal !== undefined ? { signal: input.signal } : {}),
  });

  return {
    audio: {
      dataUrl: `data:${clip.mimeType};base64,${clip.base64}`,
      mimeType: clip.mimeType,
      base64: clip.base64,
    },
    voice,
    language,
    speed,
    durationMs: clip.durationMs,
    provider: target.support.slug,
    model: target.model,
    mode: 'provider',
  };
}
