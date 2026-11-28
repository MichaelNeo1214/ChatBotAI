/**
 * Deterministic offline audio adapter.
 *
 * Used when `AI_PROVIDER=mock` (the documented offline mode and the test
 * suite). It produces a real WAV file and real structured transcripts derived
 * from the payload, so the whole path — validation, history, playback, audio
 * tools — behaves exactly as it does with a vendor, minus the network.
 *
 * Nothing here pretends to understand speech: the transcript comes from a
 * small set of fixtures chosen by the payload size. That is why every response
 * carries `mode: "mock"` and the UI labels it as an offline preview.
 */

import {
  MIME_BY_FORMAT,
  detectLanguage,
  segmentsFromText,
  type AudioInput,
  type SpeechResult,
  type TranscriptResult,
} from './types.ts';

const FIXTURES = [
  'Weekly product meeting. We reviewed the voice feature and agreed to ship it this month. ' +
    'Priya will send the launch checklist by Friday. Sam owns the announcement draft and the release notes. ' +
    'We decided to keep the browser fallback enabled for every account.',
  'Podcast episode about small teams shipping software. The guest explains how a two-person team ' +
    'releases weekly by keeping the scope tiny. The main takeaway is that boring process beats heroic effort. ' +
    'The host closes with a reminder to write decisions down the same day.',
  'Voice memo from the design review. The team wants a calmer composer with fewer visible controls. ' +
    'Aria will test the push-to-talk flow on Monday and report back with screenshots. ' +
    'The group agreed the microphone button should stay next to the plus menu.',
] as const;

/** A deterministic fixture index for this payload. */
function fixtureFor(audio: AudioInput): string {
  const seed = audio.size + audio.filename.length * 7 + audio.format.length;
  return FIXTURES[seed % FIXTURES.length] ?? FIXTURES[0];
}

/** The offline transcription result. */
export function mockTranscription(audio: AudioInput, language?: string): TranscriptResult {
  const transcript = fixtureFor(audio);
  const detected = language !== undefined && language !== '' ? language : detectLanguage(transcript);
  const durationMs = audio.durationMs > 0 ? audio.durationMs : 4_000;
  return {
    transcript,
    language: detected,
    durationMs,
    segments: segmentsFromText(transcript, durationMs),
    provider: 'mock',
    model: 'offline-audio',
    mode: 'mock',
  };
}

/** Encodes mono 16-bit PCM as a RIFF/WAVE file. */
function wavFromSamples(samples: Int16Array, sampleRate: number): Uint8Array {
  const dataBytes = samples.length * 2;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);

  const ascii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i += 1) view.setUint8(offset + i, text.charCodeAt(i));
  };

  ascii(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  ascii(8, 'WAVE');
  ascii(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  ascii(36, 'data');
  view.setUint32(40, dataBytes, true);
  for (let i = 0; i < samples.length; i += 1) view.setInt16(44 + i * 2, samples[i]!, true);

  return new Uint8Array(buffer);
}

/**
 * Synthesizes a real WAV tone whose length tracks the text.
 *
 * A quiet 440 Hz tone with a soft envelope: it is audible, seekable, and its
 * duration follows the word count and speed the caller asked for, so the
 * player's controls can be exercised offline.
 */
export function mockSpeech(input: {
  text: string;
  voice: string;
  speed: number;
  language: string;
  format: 'mp3' | 'wav';
}): SpeechResult {
  const words = input.text.trim().split(/\s+/).filter(Boolean).length;
  const seconds = Math.max(0.6, Math.min(12, (words / 2.6) / input.speed));
  const sampleRate = 8_000;
  const total = Math.round(seconds * sampleRate);
  const samples = new Int16Array(total);
  const frequency = 392 + (input.voice.length % 5) * 24;

  for (let i = 0; i < total; i += 1) {
    const t = i / sampleRate;
    // 20 ms fade in/out keeps the clip from clicking at its edges.
    const envelope = Math.min(1, t / 0.02, (seconds - t) / 0.02);
    samples[i] = Math.round(Math.sin(2 * Math.PI * frequency * t) * 3_000 * Math.max(0, envelope));
  }

  // WAV is what the offline adapter can produce honestly; an "mp3" request is
  // still answered with WAV, and the response's mimeType says so.
  const wav = wavFromSamples(samples, sampleRate);
  return {
    audio: {
      dataUrl: `data:${MIME_BY_FORMAT.wav};base64,${Buffer.from(wav).toString('base64')}`,
      mimeType: MIME_BY_FORMAT.wav,
      base64: Buffer.from(wav).toString('base64'),
    },
    voice: input.voice,
    language: input.language,
    speed: input.speed,
    durationMs: Math.round(seconds * 1000),
    provider: 'mock',
    model: 'offline-tts',
    mode: 'mock',
  };
}

/** A deterministic spoken reply for one live-voice turn. */
export function mockReply(transcript: string, language: string): string {
  const trimmed = transcript.trim();
  const short = trimmed.length > 180 ? `${trimmed.slice(0, 177).trimEnd()}…` : trimmed;
  const english =
    `I heard: "${short}". This is the offline voice preview, so the reply is canned rather than generated. ` +
    'Add a voice or chat API key to get a real answer.';
  if (language.startsWith('id')) {
    return `Saya mendengar: "${short}". Ini pratinjau suara offline, jadi balasannya masih contoh. ` +
      'Tambahkan kunci API untuk jawaban sungguhan.';
  }
  return english;
}
