/**
 * Voice chat and audio (Section 11) — shared vocabulary.
 *
 * Every value the API accepts is declared once, here, so the routes, the
 * adapters and the offline fallback cannot drift apart. A format or speed the
 * client sends is checked against these lists rather than trusted.
 */

/** MIME types the upload path accepts, mapped to the format the UI shows. */
export const AUDIO_MIME_TYPES: Readonly<Record<string, AudioFormat>> = {
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/wave': 'wav',
  'audio/vnd.wave': 'wav',
  'audio/mp4': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/m4a': 'm4a',
  'audio/webm': 'webm',
  // MediaRecorder in Chromium labels its WebM track as video/webm even when
  // only audio was requested, so the recorder's own output must be accepted.
  'video/webm': 'webm',
  'audio/ogg': 'ogg',
  'audio/opus': 'ogg',
  'audio/vorbis': 'ogg',
  'application/ogg': 'ogg',
};

export type AudioFormat = 'mp3' | 'wav' | 'm4a' | 'webm' | 'ogg';

export const AUDIO_FORMATS: readonly AudioFormat[] = ['mp3', 'wav', 'm4a', 'webm', 'ogg'];

/** The canonical MIME type for a format, used when synthesising one. */
export const MIME_BY_FORMAT: Readonly<Record<AudioFormat, string>> = {
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  m4a: 'audio/mp4',
  webm: 'audio/webm',
  ogg: 'audio/ogg',
};

/** Voices both OpenAI's speech API and common compatible endpoints know. */
export const TTS_VOICES = [
  'alloy',
  'ash',
  'ballad',
  'coral',
  'echo',
  'fable',
  'nova',
  'onyx',
  'sage',
  'shimmer',
] as const;

export type TtsVoice = (typeof TTS_VOICES)[number];

export const TTS_OUTPUT_FORMATS: readonly AudioFormat[] = ['mp3', 'wav'];

/** Playback speeds the UI offers. */
export const PLAYBACK_SPEEDS: readonly number[] = [0.75, 1, 1.25, 1.5, 2];

export const VOICE_LANGUAGES = [
  'en',
  'id',
  'es',
  'fr',
  'de',
  'pt',
  'it',
  'nl',
  'tr',
  'ru',
  'ar',
  'hi',
  'ja',
  'ko',
  'zh',
] as const;

export type VoiceLanguage = (typeof VOICE_LANGUAGES)[number];

/** The seven audio workflows of Section 11.4. */
export const AUDIO_TOOLS = [
  'transcribe',
  'summarize',
  'meeting_notes',
  'diarize',
  'action_items',
  'translate',
  'podcast_summary',
] as const;

export type AudioTool = (typeof AUDIO_TOOLS)[number];

/** A structured error the route turns into a JSON body. */
export class VoiceError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(message: string, options: { status?: number; code?: string } = {}) {
    super(message);
    this.name = 'VoiceError';
    this.status = options.status ?? 400;
    this.code = options.code ?? 'voice_error';
  }
}

/** One verified audio payload, already decoded. */
export interface AudioInput {
  bytes: Uint8Array;
  mimeType: string;
  format: AudioFormat;
  filename: string;
  /** Decoded size, the value the limit applies to. */
  size: number;
  durationMs: number;
}

export interface TranscriptSegment {
  startMs: number;
  endMs: number;
  text: string;
  /** Set by diarization, absent for a plain transcription. */
  speaker?: string;
}

export interface TranscriptResult {
  transcript: string;
  language: string;
  durationMs: number;
  segments: TranscriptSegment[];
  provider: string;
  model: string;
  /** `mock` when no vendor was called (offline mode or tests). */
  mode: 'provider' | 'mock';
}

export interface SpeechResult {
  audio: {
    dataUrl: string;
    mimeType: string;
    base64: string;
  };
  voice: string;
  language: string;
  speed: number;
  durationMs: number;
  provider: string;
  model: string;
  mode: 'provider' | 'mock';
}

/** True for one of the declared speeds (exact match, to a centisecond). */
export function isPlaybackSpeed(value: unknown): boolean {
  return (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    PLAYBACK_SPEEDS.some((speed) => Math.abs(speed - value) < 0.001)
  );
}

/** Validates a speed, defaulting when absent and rejecting anything else. */
export function normalizeSpeed(value: unknown, fallback = 1): number {
  if (value === undefined || value === null) return fallback;
  const numeric = typeof value === 'string' ? Number(value) : value;
  if (!isPlaybackSpeed(numeric)) {
    throw new VoiceError(
      `"speed" must be one of ${PLAYBACK_SPEEDS.join(', ')}.`,
      { code: 'invalid_speed' },
    );
  }
  return numeric as number;
}

/** True when the value is a declared TTS voice. */
export function isTtsVoice(value: unknown): value is TtsVoice {
  return typeof value === 'string' && (TTS_VOICES as readonly string[]).includes(value);
}

/** True when the value names a language the app advertises. */
export function isVoiceLanguage(value: unknown): boolean {
  return typeof value === 'string' && (VOICE_LANGUAGES as readonly string[]).includes(value);
}

const STOPWORDS: Readonly<Record<string, readonly string[]>> = {
  en: ['the', 'and', 'you', 'that', 'with', 'this', 'have', 'for', 'are', 'was', 'will', 'our'],
  id: ['yang', 'dan', 'dengan', 'untuk', 'saya', 'ini', 'itu', 'kita', 'akan', 'dari', 'tidak', 'adalah'],
  es: ['que', 'los', 'las', 'por', 'para', 'con', 'una', 'este', 'como', 'pero', 'más', 'está'],
  fr: ['les', 'des', 'une', 'pour', 'avec', 'dans', 'est', 'nous', 'vous', 'sur', 'pas', 'plus'],
  de: ['der', 'die', 'das', 'und', 'mit', 'für', 'ist', 'nicht', 'wir', 'sie', 'auf', 'ein'],
  pt: ['que', 'não', 'para', 'com', 'uma', 'dos', 'das', 'por', 'como', 'mais', 'está', 'isso'],
};

/**
 * A tiny stopword detector, used when the provider omits a language.
 *
 * It is deterministic and costs nothing. A vendor's own detection (Whisper's
 * `language` field) always wins when present, so this is only the fallback.
 */
export function detectLanguage(text: string): string {
  const words = String(text ?? '')
    .toLowerCase()
    .replace(/[^\p{L}\s']/gu, ' ')
    .split(/\s+/)
    .filter((word) => word !== '');
  if (words.length === 0) return 'en';

  const counts = new Map<string, number>();
  for (const [language, list] of Object.entries(STOPWORDS)) {
    let hits = 0;
    for (const word of words) if (list.includes(word)) hits += 1;
    counts.set(language, hits);
  }

  let best = 'en';
  let bestCount = 0;
  for (const [language, count] of counts) {
    if (count > bestCount) {
      best = language;
      bestCount = count;
    }
  }
  return best;
}

/**
 * Duration from byte count when the container does not state one.
 *
 * WebM and Ogg from MediaRecorder carry their duration in a place a byte
 * scanner cannot read reliably, so the estimate assumes the 32 kbps mono
 * stream those recorders produce by default. It is labelled as an estimate in
 * the API response by rounding to the nearest 100 ms.
 */
export function estimateDurationMs(size: number): number {
  if (!Number.isFinite(size) || size <= 0) return 0;
  const milliseconds = Math.round((size * 8 * 1000) / 32_000);
  return Math.max(250, Math.min(3_600_000, Math.round(milliseconds / 100) * 100));
}

/** Splits a transcript into sentence-sized segments with proportional timing. */
export function segmentsFromText(text: string, durationMs: number): TranscriptSegment[] {
  const sentences = String(text ?? '')
    .replace(/\s+/g, ' ')
    .split(/(?<=[.!?])\s+/)
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence !== '');
  const parts = sentences.length > 0 ? sentences : [String(text ?? '').trim()].filter(Boolean);
  if (parts.length === 0) return [];

  const total = Math.max(durationMs, parts.length * 500);
  const weights = parts.map((part) => Math.max(1, part.length));
  const weightSum = weights.reduce((sum, weight) => sum + weight, 0);

  let cursor = 0;
  return parts.map((part, index) => {
    const share = Math.round((weights[index]! / weightSum) * total);
    const start = cursor;
    const end = index === parts.length - 1 ? total : start + share;
    cursor = end;
    return { startMs: start, endMs: end, text: part };
  });
}
