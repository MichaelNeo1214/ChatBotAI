/**
 * Audio tools (Section 11.4).
 *
 * Seven structured workflows over one recording or transcript:
 * transcribe, summarize, meeting notes, diarization, action items, translate
 * and podcast summary.
 *
 * The analysis is extractive and deterministic. That is a deliberate
 * trade-off: it runs with no key, cannot hallucinate an owner or a deadline,
 * and every field it returns is traceable to a sentence in the transcript.
 * Translation is the one workflow that genuinely needs a model, so it takes an
 * optional `translate` callback; without one the result says plainly that it is
 * an offline preview rather than passing the source text off as a translation.
 */

import { VoiceError, detectLanguage, segmentsFromText, type AudioTool, type TranscriptResult } from './types.ts';
import { transcribeAudio } from './transcription.ts';
import type { AudioInput } from './types.ts';

const STOPWORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'for', 'from', 'has', 'have', 'in', 'is', 'it',
  'its', 'of', 'on', 'or', 'our', 'that', 'the', 'their', 'this', 'to', 'was', 'we', 'were', 'with',
  'you', 'your', 'will', 'can', 'not', 'but', 'they', 'them', 'i', 'me', 'my', 'so', 'if', 'then',
]);

const ACTION_PATTERN = /\b(?:will|owns?|needs? to|has to|have to|must|should|action item|to-?do|follow up|send|draft|prepare|review|schedule|book)\b/i;
const DEADLINE_PATTERN =
  /\bby\s+((?:mon|tues|wednes|thurs|fri|satur|sun)day|today|tomorrow|tonight|next week|next month|end of (?:day|week|month)|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+\d{1,2}|\d{1,2}(?::\d{2})?\s?(?:am|pm)?)\b/i;
const OWNER_PATTERN = /\b([A-Z][a-z]{1,20})\s+(?:will|owns?|is going to|agreed to|volunteered|takes?|handles?|sends?|drafts?)\b/;
const DECISION_PATTERN = /\b(decided|agreed|approved|chose|confirmed|signed off|will keep|we're going with|we are going with)\b/i;
const AGENDA_PATTERN = /\b(agenda|review|discuss|plan|roadmap|timeline|launch|scope|budget|hiring|design)\b/i;

interface Sentence {
  text: string;
  startMs: number;
  endMs: number;
}

/** Sentences with the timings the transcript reported, or proportional ones. */
function sentencesWithTimes(transcript: TranscriptResult): Sentence[] {
  const fromSegments = transcript.segments
    .map((segment) => ({ text: segment.text.trim(), startMs: segment.startMs, endMs: segment.endMs }))
    .filter((segment) => segment.text !== '');
  if (fromSegments.length > 0) return fromSegments;

  return segmentsFromText(transcript.transcript, transcript.durationMs).map((segment) => ({
    text: segment.text,
    startMs: segment.startMs,
    endMs: segment.endMs,
  }));
}

/** Significant words, lowercased, for extractive scoring. */
function keywords(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s'-]/gu, ' ')
    .split(/\s+/)
    .filter((word) => word.length > 2 && !STOPWORDS.has(word));
}

/** Picks the most representative sentences, keeping their original order. */
export function summarizeText(text: string, maxSentences = 3): { summary: string; keyPoints: string[] } {
  const sentences = String(text ?? '')
    .replace(/\s+/g, ' ')
    .split(/(?<=[.!?])\s+/)
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence.length > 1);
  if (sentences.length === 0) return { summary: '', keyPoints: [] };

  const frequency = new Map<string, number>();
  for (const word of keywords(text)) frequency.set(word, (frequency.get(word) ?? 0) + 1);

  const ranked = sentences
    .map((sentence, index) => {
      const words = keywords(sentence);
      const score = words.reduce((sum, word) => sum + (frequency.get(word) ?? 0), 0) / Math.max(1, words.length);
      return { sentence, index, score };
    })
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .slice(0, Math.max(1, Math.min(maxSentences, sentences.length)));

  const chosen = ranked.sort((a, b) => a.index - b.index).map((item) => item.sentence);
  return { summary: chosen.join(' '), keyPoints: chosen };
}

/** Structured meeting notes: agenda, decisions, attendees and loose notes. */
export function meetingNotesFrom(transcript: TranscriptResult): {
  title: string;
  agenda: string[];
  decisions: string[];
  attendees: string[];
  notes: string[];
} {
  const sentences = sentencesWithTimes(transcript);
  const agenda: string[] = [];
  const decisions: string[] = [];
  const notes: string[] = [];
  const attendees = new Set<string>();

  for (const sentence of sentences) {
    const text = sentence.text;
    if (DECISION_PATTERN.test(text)) decisions.push(text);
    else if (AGENDA_PATTERN.test(text)) agenda.push(text);
    else notes.push(text);

    const owner = OWNER_PATTERN.exec(text)?.[1];
    if (owner !== undefined && owner !== 'The' && owner !== 'We' && owner !== 'It' && owner !== 'This') {
      attendees.add(owner);
    }
  }

  const first = sentences[0]?.text ?? 'Meeting notes';
  const title = first.length > 80 ? `${first.slice(0, 77).trimEnd()}…` : first;

  return {
    title,
    agenda: agenda.slice(0, 8),
    decisions: decisions.slice(0, 8),
    attendees: [...attendees].slice(0, 12),
    notes: notes.slice(0, 12),
  };
}

/**
 * Speaker segmentation.
 *
 * Without a vendor that labels speakers, boundaries are inferred by alternating
 * turns at sentence level and merging consecutive sentences from one speaker.
 * It is a fallback, labelled `inferred`, not a claim about who actually spoke.
 */
export function diarizeText(transcript: TranscriptResult): {
  method: 'provider' | 'inferred';
  speakerCount: number;
  speakers: { speaker: string; startMs: number; endMs: number; text: string }[];
} {
  const labelled = transcript.segments.filter((segment) => typeof segment.speaker === 'string');
  if (labelled.length > 0) {
    const speakers = labelled.map((segment) => ({
      speaker: String(segment.speaker),
      startMs: segment.startMs,
      endMs: segment.endMs,
      text: segment.text,
    }));
    return {
      method: 'provider',
      speakerCount: new Set(speakers.map((speaker) => speaker.speaker)).size,
      speakers,
    };
  }

  const sentences = sentencesWithTimes(transcript);
  const speakers: { speaker: string; startMs: number; endMs: number; text: string }[] = [];
  let turn = 0;
  let previousEnd = 0;
  let merged = 0;

  sentences.forEach((sentence, index) => {
    // Two sentences per speaker keeps the fallback from claiming a new person
    // on every sentence while still separating a back-and-forth.
    if (index > 0 && index % 2 === 0) turn += 1;
    merged += 1;

    const label = `Speaker ${turn + 1}`;
    const last = speakers.at(-1);
    if (last && last.speaker === label) {
      last.text = `${last.text} ${sentence.text}`;
      last.endMs = sentence.endMs;
      return;
    }

    speakers.push({ speaker: label, startMs: sentence.startMs, endMs: sentence.endMs, text: sentence.text });
    previousEnd = sentence.endMs;
  });
  void previousEnd;
  void merged;

  return {
    method: 'inferred',
    speakerCount: turn + 1,
    speakers,
  };
}

/** Tasks, their owner when the sentence names one, and any deadline phrase. */
export function actionItemsFrom(transcript: TranscriptResult): {
  items: { task: string; owner: string | null; deadline: string | null }[];
} {
  const items: { task: string; owner: string | null; deadline: string | null }[] = [];
  const seen = new Set<string>();

  for (const sentence of sentencesWithTimes(transcript)) {
    const text = sentence.text;
    if (!ACTION_PATTERN.test(text)) continue;
    // A decision is not a task, even when it mentions sending something.
    if (/^(we|the team)\s+(decided|agreed|approved)/i.test(text)) continue;

    const owner = OWNER_PATTERN.exec(text)?.[1] ?? null;
    const deadline = DEADLINE_PATTERN.exec(text)?.[1] ?? null;
    const key = text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    items.push({ task: text, owner, deadline });
    if (items.length >= 12) break;
  }

  return { items };
}

/** Key takeaways plus timestamped milestones for a recording. */
export function podcastSummaryFrom(transcript: TranscriptResult): {
  takeaways: string[];
  timestamps: { at: string; note: string }[];
} {
  const summary = summarizeText(transcript.transcript, 3);
  const sentences = sentencesWithTimes(transcript);
  const step = Math.max(1, Math.floor(sentences.length / 5));
  const timestamps = sentences
    .filter((_sentence, index) => index % step === 0)
    .slice(0, 6)
    .map((sentence) => ({
      at: formatTimestamp(sentence.startMs),
      note: sentence.text.length > 120 ? `${sentence.text.slice(0, 117).trimEnd()}…` : sentence.text,
    }));

  return { takeaways: summary.keyPoints, timestamps };
}

/** mm:ss, or h:mm:ss for recordings past an hour. */
export function formatTimestamp(milliseconds: number): string {
  const total = Math.max(0, Math.round(milliseconds / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const pad = (value: number) => String(value).padStart(2, '0');
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${minutes}:${pad(seconds)}`;
}

export interface AudioToolInput {
  operation: AudioTool;
  audio?: AudioInput;
  transcript?: string;
  language?: string;
  targetLanguage?: string;
  signal?: AbortSignal;
  /** A model-backed translator, when one is configured. */
  translate?: (text: string, targetLanguage: string) => Promise<string>;
  /** Injection point for tests; defaults to the real transcription pipeline. */
  transcribe?: (audio: AudioInput, language?: string, signal?: AbortSignal) => Promise<TranscriptResult>;
}

export interface AudioToolResult {
  operation: AudioTool;
  language: string;
  durationMs: number;
  mode: 'provider' | 'mock';
  note: string | null;
  result: Record<string, unknown>;
}

/** Runs one audio workflow end to end. */
export async function runAudioTool(input: AudioToolInput): Promise<AudioToolResult> {
  if (input.signal?.aborted === true) {
    throw new VoiceError('The audio request was cancelled.', { status: 499, code: 'aborted' });
  }

  let transcript: TranscriptResult;
  if (input.transcript !== undefined && input.transcript.trim() !== '') {
    const text = input.transcript.trim();
    const words = text.split(/\s+/).length;
    const durationMs = Math.max(500, Math.round((words / 2.6) * 1000));
    transcript = {
      transcript: text,
      language: input.language ?? detectLanguage(text),
      durationMs,
      segments: segmentsFromText(text, durationMs),
      provider: 'transcript',
      model: 'none',
      mode: 'mock',
    };
  } else if (input.audio !== undefined) {
    const transcribe = input.transcribe ?? ((audio, language, signal) =>
      transcribeAudio({
        audio,
        ...(language !== undefined ? { language } : {}),
        ...(signal !== undefined ? { signal } : {}),
      }));
    transcript = await transcribe(
      input.audio,
      input.language,
      input.signal,
    );
  } else {
    throw new VoiceError('Send "audio" or "transcript" to run an audio tool.', {
      code: 'missing_audio',
    });
  }

  const base = {
    operation: input.operation,
    language: transcript.language,
    durationMs: transcript.durationMs,
    mode: transcript.mode,
    note: null as string | null,
  };
  const result = (payload: Record<string, unknown>, note: string | null = null, mode?: 'provider' | 'mock') => ({
    ...base,
    note,
    mode: mode ?? base.mode,
    result: payload,
  });

  switch (input.operation) {
    case 'transcribe':
      return result({
        transcript: transcript.transcript,
        segments: transcript.segments,
        language: transcript.language,
        durationMs: transcript.durationMs,
        provider: transcript.provider,
        model: transcript.model,
      });

    case 'summarize': {
      const summary = summarizeText(transcript.transcript, 3);
      return result({ summary: summary.summary, keyPoints: summary.keyPoints });
    }

    case 'meeting_notes':
      return result({ ...meetingNotesFrom(transcript) });

    case 'diarize':
      return result({ ...diarizeText(transcript) });

    case 'action_items':
      return result({ ...actionItemsFrom(transcript) });

    case 'translate': {
      const target = (input.targetLanguage ?? '').trim().toLowerCase().slice(0, 16);
      if (target === '') {
        throw new VoiceError('"targetLanguage" is required to translate audio.', {
          code: 'missing_target_language',
        });
      }
      if (target === transcript.language) {
        return result({ targetLanguage: target, translatedText: transcript.transcript, unchanged: true });
      }
      if (input.translate !== undefined) {
        const translated = await input.translate(transcript.transcript, target);
        return result({ targetLanguage: target, translatedText: translated, unchanged: false }, null, 'provider');
      }
      return result(
        { targetLanguage: target, translatedText: transcript.transcript, unchanged: false },
        'Offline preview: configure a voice provider to get a real translation.',
        'mock',
      );
    }

    case 'podcast_summary':
      return result({ ...podcastSummaryFrom(transcript) });
  }
}
