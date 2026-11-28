/**
 * Live voice conversation (Section 11.3).
 *
 * One turn of a spoken exchange: listen (audio or an already-live transcript),
 * answer with the chat model, and return the reply as speech. Turn-taking is
 * the client's job (it owns the microphone and the VAD); this module owns the
 * server half, including cancellation for barge-in.
 *
 * Abort is checked between every await. A barge-in therefore stops the model
 * call and skips synthesis entirely instead of finishing work nobody will hear.
 */

import { isDemoProvider } from '../../providers/index.ts';
import { mockReply } from './mock.ts';
import { synthesizeSpeech } from './speech.ts';
import { transcribeAudio } from './transcription.ts';
import {
  VoiceError,
  detectLanguage,
  segmentsFromText,
  type AudioInput,
  type SpeechResult,
  type TranscriptResult,
} from './types.ts';

export interface LiveTurnInput {
  audio?: AudioInput;
  transcript?: string;
  language?: string;
  signal?: AbortSignal;
  /** System prompt built from memory and personalization, if any. */
  systemPrompt?: string | null;
  /** Provider-backed reply generator. Absent in offline mode. */
  generateReply?: (input: {
    transcript: string;
    systemPrompt: string | null;
    signal: AbortSignal;
  }) => Promise<string>;
  /** Speech options for the reply. */
  voice?: string;
  speed?: number;
  sampleRate?: number;
  /** BYOK/provider overrides for the audio calls this turn makes. */
  transcription?: { provider?: string; apiKey?: string; baseUrl?: string; model?: string };
  speech?: { provider?: string; apiKey?: string; baseUrl?: string; model?: string };
}

export interface LiveTurnResult {
  transcript: TranscriptResult;
  reply: string;
  /** Null when the provider cannot speak; the client uses the browser voice. */
  speech: SpeechResult | null;
}

function abortError(): VoiceError {
  return new VoiceError('The live turn was interrupted.', { status: 499, code: 'aborted' });
}

/** Runs one live voice turn. */
export async function liveVoiceTurn(input: LiveTurnInput): Promise<LiveTurnResult> {
  const signal = input.signal ?? new AbortController().signal;
  if (signal.aborted) throw abortError();

  let transcript: TranscriptResult;
  if (input.audio !== undefined) {
    transcript = await transcribeAudio({
      audio: input.audio,
      ...(input.language !== undefined ? { language: input.language } : {}),
      ...(input.transcription ?? {}),
      signal,
    });
  } else if (typeof input.transcript === 'string' && input.transcript.trim() !== '') {
    const text = input.transcript.trim();
    const words = text.split(/\s+/).length;
    const durationMs = Math.max(400, Math.round((words / 2.6) * 1000));
    transcript = {
      transcript: text,
      language: input.language ?? detectLanguage(text),
      durationMs,
      segments: segmentsFromText(text, durationMs),
      provider: 'live-transcript',
      model: 'none',
      mode: 'mock',
    };
  } else {
    throw new VoiceError('Send "audio" or "transcript" for a live turn.', { code: 'missing_audio' });
  }

  if (signal.aborted) throw abortError();

  let reply: string;
  if (input.generateReply !== undefined) {
    try {
      reply = (await input.generateReply({
        transcript: transcript.transcript,
        systemPrompt: input.systemPrompt ?? null,
        signal,
      })).trim();
    } catch (error) {
      // A barge-in aborts the upstream call, which surfaces as the platform's
      // own AbortError; the client should see one cancelled-turn shape.
      if (signal.aborted) throw abortError();
      throw error;
    }
  } else if (isDemoProvider()) {
    reply = mockReply(transcript.transcript, transcript.language);
  } else {
    throw new VoiceError('Live voice needs a chat model to answer this turn.', {
      code: 'missing_chat_model',
    });
  }

  if (signal.aborted) throw abortError();
  if (reply === '') {
    throw new VoiceError('The assistant returned an empty reply for this turn.', {
      status: 502,
      code: 'empty_reply',
    });
  }

  let speech: SpeechResult | null = null;
  try {
    speech = await synthesizeSpeech({
      text: reply,
      ...(input.voice !== undefined ? { voice: input.voice } : {}),
      language: transcript.language,
      ...(input.speed !== undefined ? { speed: input.speed } : {}),
      ...(input.speech ?? {}),
      format: 'mp3',
      signal,
    });
  } catch (error) {
    // A provider that transcribes but cannot speak still completes the turn:
    // the client reads the reply with the browser voice instead. Anything else
    // (a cancelled request, a corrupt key) is a real failure.
    const code = error instanceof VoiceError ? error.code : '';
    if (code !== 'speech_unsupported' && code !== 'missing_api_key') throw error;
  }

  return { transcript, reply, speech };
}
