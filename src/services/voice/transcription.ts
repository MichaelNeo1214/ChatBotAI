/**
 * Speech-to-text entry point.
 *
 * Chooses the offline adapter in the documented demo mode, otherwise resolves
 * a provider (BYOK header first, deployment key second) and calls it. The
 * route never has to know which happened: both produce a TranscriptResult with
 * an explicit `mode`.
 */

import { isDemoProvider } from '../../providers/index.ts';
import { resolveAudioTarget, type AudioTargetInput } from './adapters.ts';
import { mockTranscription } from './mock.ts';
import { transcribeRemote } from './provider.ts';
import type { AudioInput, TranscriptResult } from './types.ts';

export interface TranscriptionInput {
  audio: AudioInput;
  language?: string;
  signal?: AbortSignal;
  /** BYOK/provider overrides, absent for the offline or deployment-key path. */
  provider?: string;
  apiKey?: string;
  baseUrl?: string;
  model?: string;
}

/** Transcribes one verified audio payload. */
export async function transcribeAudio(input: TranscriptionInput): Promise<TranscriptResult> {
  if (isDemoProvider()) return mockTranscription(input.audio, input.language);

  const targetInput: AudioTargetInput = {
    operation: 'transcribe',
    ...(input.provider !== undefined ? { provider: input.provider } : {}),
    ...(input.apiKey !== undefined ? { apiKey: input.apiKey } : {}),
    ...(input.baseUrl !== undefined ? { baseUrl: input.baseUrl } : {}),
    ...(input.model !== undefined ? { model: input.model } : {}),
  };
  const target = resolveAudioTarget(targetInput);

  return transcribeRemote(target, input.audio, {
    ...(input.language !== undefined ? { language: input.language } : {}),
    ...(input.signal !== undefined ? { signal: input.signal } : {}),
  });
}
