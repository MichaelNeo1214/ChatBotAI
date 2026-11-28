/**
 * Audio payload validation for the voice routes.
 *
 * The wire format is the same one the rest of the app uses for uploads: a
 * base64 string, optionally as a `data:` URL, with its MIME type alongside.
 * That keeps the server free of multipart parsing while still accepting the
 * blobs MediaRecorder produces.
 */

import { config } from '../../config.ts';
import {
  AUDIO_MIME_TYPES,
  MIME_BY_FORMAT,
  VoiceError,
  estimateDurationMs,
  type AudioFormat,
  type AudioInput,
} from './types.ts';

const DATA_URL = /^data:([a-z0-9.+-]+\/[a-z0-9.+-]+)?(?:;[^,]*)?;base64,(.*)$/is;
const BASE64 = /^[A-Za-z0-9+/\s]*={0,2}$/;

/** Strips a data-URL prefix (when present) and all whitespace. */
export function normalizeBase64(raw: string): { base64: string; mimeType?: string } {
  const value = String(raw ?? '').trim();
  if (value === '') return { base64: '' };

  const match = DATA_URL.exec(value);
  if (match) {
    return {
      base64: (match[2] ?? '').replace(/\s+/g, ''),
      ...(match[1] ? { mimeType: match[1].toLowerCase() } : {}),
    };
  }
  return { base64: value.replace(/\s+/g, '') };
}

/** Resolves the format from MIME type, filename extension, or both. */
export function resolveFormat(mimeType: string | undefined, filename: string | undefined): AudioFormat {
  const mime = (mimeType ?? '').toLowerCase().split(';')[0]!.trim();
  const fromMime = AUDIO_MIME_TYPES[mime];
  if (fromMime) return fromMime;

  const extension = (filename ?? '').toLowerCase().match(/\.([a-z0-9]+)$/)?.[1];
  if (extension === 'mp3' || extension === 'wav' || extension === 'm4a' || extension === 'webm' || extension === 'ogg') {
    return extension;
  }
  if (extension === 'oga') return 'ogg';
  if (extension === 'mp4') return 'm4a';
  if (extension === 'opus') return 'ogg';

  throw new VoiceError(
    'Unsupported audio format. Send MP3, WAV, M4A, WEBM or OGG.',
    { code: 'unsupported_audio_format' },
  );
}

export interface RawAudioBody {
  audio?: unknown;
  audioBase64?: unknown;
  mimeType?: unknown;
  filename?: unknown;
  durationMs?: unknown;
}

/**
 * Decodes and validates the audio carried by a request body.
 *
 * Decoding happens once here: the size limit applies to the decoded bytes, not
 * to the ~4/3 larger base64 text, so a payload that passes this check is safe
 * to hand to a provider as-is.
 */
export function parseAudioBody(body: RawAudioBody): AudioInput {
  const raw = body.audio ?? body.audioBase64;
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new VoiceError('"audio" is required as base64 or a data: URL.', {
      code: 'missing_audio',
    });
  }
  if (typeof body.mimeType !== 'undefined' && typeof body.mimeType !== 'string') {
    throw new VoiceError('"mimeType" must be a string when provided.', { code: 'invalid_mime_type' });
  }
  if (typeof body.filename !== 'undefined' && typeof body.filename !== 'string') {
    throw new VoiceError('"filename" must be a string when provided.', { code: 'invalid_filename' });
  }

  const normalized = normalizeBase64(raw);
  const mimeType = (typeof body.mimeType === 'string' ? body.mimeType : normalized.mimeType ?? '')
    .split(';')[0]!
    .trim()
    .toLowerCase();
  const filename = (typeof body.filename === 'string' ? body.filename : 'recording').slice(0, 200);

  if (normalized.base64 === '' || !BASE64.test(normalized.base64)) {
    throw new VoiceError('"audio" is not valid base64.', { code: 'invalid_audio' });
  }

  const format = resolveFormat(mimeType, filename);
  const bytes = Uint8Array.from(Buffer.from(normalized.base64, 'base64'));
  const max = config.voice.maxUploadBytes;

  if (bytes.length === 0) {
    throw new VoiceError('"audio" decoded to an empty payload.', { code: 'invalid_audio' });
  }
  if (bytes.length > max) {
    throw new VoiceError(
      `Audio must be at most ${Math.round(max / (1024 * 1024))} MB.`,
      { status: 413, code: 'audio_too_large' },
    );
  }

  const durationHint = typeof body.durationMs === 'number' && Number.isFinite(body.durationMs)
    ? Math.round(body.durationMs)
    : 0;

  return {
    bytes,
    format,
    mimeType: mimeType !== '' ? mimeType : MIME_BY_FORMAT[format],
    filename: filename !== '' ? filename : `recording.${format}`,
    size: bytes.length,
    durationMs: durationHint > 0 ? Math.min(durationHint, 3_600_000) : estimateDurationMs(bytes.length),
  };
}

/** Builds the data URL the UI uses for playback of synthesised audio. */
export function toDataUrl(base64: string, mimeType: string): string {
  return `data:${mimeType || 'audio/mpeg'};base64,${base64}`;
}

/** The filename sent upstream: the vendor chooses its parser from this. */
export function uploadFilename(input: AudioInput): string {
  const stem = input.filename.replace(/\.[a-z0-9]+$/i, '').replace(/[^\w-]+/g, '-').slice(0, 80);
  return `${stem === '' ? 'recording' : stem}.${input.format}`;
}
