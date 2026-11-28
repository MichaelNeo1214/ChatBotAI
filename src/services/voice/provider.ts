/**
 * Network adapters for speech-to-text and text-to-speech.
 *
 * Three wire protocols cover every provider the registry lists. Nothing here
 * retries: a failed audio call is reported to the caller with the vendor's own
 * message, because a retry would bill the same credential twice for a request
 * that is likely to fail again (an unsupported format, an exhausted quota).
 */

import { VoiceError } from './types.ts';
import type { AudioTarget } from './adapters.ts';
import { uploadFilename } from './audio.ts';
import { MIME_BY_FORMAT, segmentsFromText, type AudioInput, type TranscriptResult } from './types.ts';

const MAX_ERROR_CHARS = 600;

/** Reads a non-2xx body into a bounded, human-readable message. */
async function readFailure(response: Response, label: string): Promise<VoiceError> {
  let detail = '';
  try {
    const text = (await response.text()).slice(0, MAX_ERROR_CHARS).trim();
    try {
      const parsed = JSON.parse(text) as { error?: { message?: unknown } | string; message?: unknown };
      const message =
        typeof parsed.error === 'string'
          ? parsed.error
          : typeof parsed.error?.message === 'string'
            ? parsed.error.message
            : typeof parsed.message === 'string'
              ? parsed.message
              : '';
      detail = message;
    } catch {
      detail = text;
    }
  } catch {
    detail = '';
  }

  const suffix = detail === '' ? '' : ` ${detail}`;
  return new VoiceError(`${label} failed (${response.status}).${suffix}`, {
    status: response.status === 413 ? 413 : 502,
    code: 'audio_upstream_error',
  });
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) {
    throw new VoiceError('The audio request was cancelled.', { status: 499, code: 'aborted' });
  }
}

interface RawSegment {
  start?: unknown;
  end?: unknown;
  text?: unknown;
  speaker?: unknown;
}

interface RawTranscription {
  text?: unknown;
  language?: unknown;
  duration?: unknown;
  segments?: unknown;
}

/** Normalises a vendor transcription JSON into the API's shape. */
export function normalizeTranscription(
  payload: RawTranscription,
  fallback: { language: string; durationMs: number; provider: string; model: string },
): TranscriptResult {
  const transcript = typeof payload.text === 'string' ? payload.text.trim() : '';
  const durationSeconds = typeof payload.duration === 'number' && payload.duration > 0 ? payload.duration : 0;
  const durationMs = durationSeconds > 0 ? Math.round(durationSeconds * 1000) : fallback.durationMs;
  const language =
    typeof payload.language === 'string' && payload.language.trim() !== ''
      ? payload.language.trim().toLowerCase().slice(0, 12)
      : fallback.language;

  const rawSegments = Array.isArray(payload.segments) ? (payload.segments as RawSegment[]) : [];
  const segments = rawSegments
    .map((segment) => {
      const text = typeof segment.text === 'string' ? segment.text.trim() : '';
      const start = typeof segment.start === 'number' ? segment.start : -1;
      const end = typeof segment.end === 'number' ? segment.end : -1;
      const speaker = typeof segment.speaker === 'string' ? segment.speaker : undefined;
      return {
        text,
        startMs: start >= 0 ? Math.round(start * 1000) : -1,
        endMs: end >= 0 ? Math.round(end * 1000) : -1,
        ...(speaker !== undefined ? { speaker } : {}),
      };
    })
    .filter((segment) => segment.text !== '');

  const normalizedSegments =
    segments.length > 0
      ? segments.map((segment, index) => ({
          ...segment,
          startMs: segment.startMs >= 0 ? segment.startMs : 0,
          endMs: segment.endMs >= 0 ? segment.endMs : index === 0 ? durationMs : 0,
        }))
      : segmentsFromText(transcript, durationMs);

  return {
    transcript,
    language,
    durationMs,
    segments: normalizedSegments,
    provider: fallback.provider,
    model: fallback.model,
    mode: 'provider',
  };
}

/** OpenAI-compatible multipart transcription (OpenAI, Groq, custom). */
async function transcribeOpenAiCompatible(
  target: AudioTarget,
  audio: AudioInput,
  options: { language?: string; signal?: AbortSignal },
): Promise<TranscriptResult> {
  const form = new FormData();
  const blob = new Blob([audio.bytes], { type: audio.mimeType });
  form.append('file', blob, uploadFilename(audio));
  form.append('model', target.model);
  form.append('response_format', 'verbose_json');
  if (options.language !== undefined && options.language !== '') form.append('language', options.language);

  const response = await fetch(`${target.baseUrl}/audio/transcriptions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${target.apiKey}` },
    body: form,
    signal: options.signal ?? null,
  });
  throwIfAborted(options.signal);
  if (!response.ok) throw await readFailure(response, 'Transcription');

  const payload = (await response.json().catch(() => ({}))) as RawTranscription;
  return normalizeTranscription(payload, {
    language: options.language ?? 'en',
    durationMs: audio.durationMs,
    provider: target.support.slug,
    model: target.model,
  });
}

/** Gemini multimodal transcription: the audio goes inline as base64. */
async function transcribeGemini(
  target: AudioTarget,
  audio: AudioInput,
  options: { language?: string; signal?: AbortSignal },
): Promise<TranscriptResult> {
  const instruction =
    'Transcribe this audio verbatim. Reply with the transcript only, with no commentary. ' +
    (options.language !== undefined && options.language !== ''
      ? `Write it in the language spoken (expected code: ${options.language}).`
      : 'Write it in the language spoken.');

  const body = {
    contents: [
      {
        role: 'user',
        parts: [
          { text: instruction },
          {
            inline_data: {
              mime_type: audio.mimeType,
              data: Buffer.from(audio.bytes).toString('base64'),
            },
          },
        ],
      },
    ],
    generationConfig: { temperature: 0 },
  };

  const response = await fetch(
    `${target.baseUrl}/models/${encodeURIComponent(target.model)}:generateContent`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': target.apiKey },
      body: JSON.stringify(body),
      signal: options.signal ?? null,
    },
  );
  throwIfAborted(options.signal);
  if (!response.ok) throw await readFailure(response, 'Transcription');

  const payload = (await response.json().catch(() => ({}))) as {
    candidates?: { content?: { parts?: { text?: unknown }[] } }[];
  };
  const text = (payload.candidates?.[0]?.content?.parts ?? [])
    .map((part) => (typeof part.text === 'string' ? part.text : ''))
    .join('\n')
    .trim();

  if (text === '') {
    throw new VoiceError('The provider returned no transcript for this audio.', {
      status: 502,
      code: 'empty_transcript',
    });
  }

  return normalizeTranscription(
    { text, ...(options.language !== undefined ? { language: options.language } : {}) },
    {
      language: options.language ?? 'en',
      durationMs: audio.durationMs,
      provider: target.support.slug,
      model: target.model,
    },
  );
}

/** Transcribes one verified audio payload with the resolved provider. */
export async function transcribeRemote(
  target: AudioTarget,
  audio: AudioInput,
  options: { language?: string; signal?: AbortSignal } = {},
): Promise<TranscriptResult> {
  throwIfAborted(options.signal);
  if (target.support.kind === 'gemini-audio') return transcribeGemini(target, audio, options);
  return transcribeOpenAiCompatible(target, audio, options);
}

export interface SpeechOptions {
  text: string;
  voice: string;
  speed: number;
  language: string;
  format: 'mp3' | 'wav';
  signal?: AbortSignal;
}

/** Synthesizes speech and returns base64 audio, ready for a data URL. */
export async function speakRemote(
  target: AudioTarget,
  options: SpeechOptions,
): Promise<{ base64: string; mimeType: string; durationMs: number }> {
  throwIfAborted(options.signal);

  const response = await fetch(`${target.baseUrl}/audio/speech`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${target.apiKey}`,
    },
    body: JSON.stringify({
      model: target.model,
      input: options.text,
      voice: options.voice,
      speed: options.speed,
      response_format: options.format,
      // Not every compatible endpoint accepts `language`; a vendor that does
      // not simply ignores an unknown field, while one that does can pick a
      // matching accent for the selected language.
      language: options.language,
    }),
    signal: options.signal ?? null,
  });
  throwIfAborted(options.signal);
  if (!response.ok) throw await readFailure(response, 'Speech synthesis');

  const buffer = new Uint8Array(await response.arrayBuffer());
  if (buffer.length === 0) {
    throw new VoiceError('The provider returned an empty audio clip.', {
      status: 502,
      code: 'empty_audio',
    });
  }

  const words = options.text.trim().split(/\s+/).filter(Boolean).length;
  const estimated = Math.round((words / 2.6 / options.speed) * 1000);

  return {
    base64: Buffer.from(buffer).toString('base64'),
    mimeType: MIME_BY_FORMAT[options.format],
    durationMs: Math.max(300, Math.min(3_600_000, estimated)),
  };
}
