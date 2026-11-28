/**
 * Voice services (Section 11) — transcription, speech, history, audio tools
 * and cancellation.
 *
 * Runs on the deterministic offline adapter (`AI_PROVIDER=mock`), so every
 * assertion is about this app's behaviour rather than a vendor's.
 */
import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { uniqueDbPath } from './helpers.ts';

process.env.DATABASE_PATH = uniqueDbPath();
process.env.AI_PROVIDER = 'mock';
process.env.BYOK_ENCRYPTION_KEY = Buffer.from(
  'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
  'base64',
).toString('base64');
process.env.CHAT_RATE_LIMIT_PER_OWNER = '1000';
process.env.CHAT_RATE_LIMIT_PER_IP = '1000';
process.env.PLATFORM_FREE_DAILY_MESSAGE_CAP = '1000';
process.env.VOICE_MAX_UPLOAD_BYTES = '4096';
process.env.VOICE_MAX_TEXT_LENGTH = '2000';

const {
  AUDIO_TOOLS,
  VoiceError,
  detectLanguage,
  liveVoiceTurn,
  parseAudioBody,
  runAudioTool,
  segmentsFromText,
  synthesizeSpeech,
  transcribeAudio,
} = await import('../src/services/voice/index.ts');
const {
  clearVoicePlayback,
  createVoicePlayback,
  deleteVoicePlayback,
  listVoicePlayback,
} = await import('../src/db/repositories/voice.ts');

function body(bytes = 1200, overrides: Record<string, unknown> = {}) {
  return {
    audio: Buffer.alloc(bytes, 9).toString('base64'),
    mimeType: 'audio/webm',
    filename: 'memo.webm',
    durationMs: 4000,
    ...overrides,
  };
}

function audio(bytes = 1200) {
  return parseAudioBody(body(bytes));
}

// Anonymous owners: history's CHECK allows exactly one of the two owner
// columns, and these tests do not need an account row to exist.
const owner = { anonymousId: 'anon-1' };
const otherOwner = { anonymousId: 'anon-2' };

describe('audio provider registry', () => {
  it('gates each operation on what the provider can actually do', async () => {
    const { audioProviderSupport, resolveAudioTarget } = await import('../src/services/voice/adapters.ts');

    assert.strictEqual(audioProviderSupport('openai').supportsSpeech, true);
    assert.strictEqual(audioProviderSupport('groq').supportsSpeech, false);
    assert.strictEqual(audioProviderSupport('google').supportsTranscription, true);
    assert.strictEqual(audioProviderSupport('openrouter').kind, 'unsupported');

    assert.throws(
      () => resolveAudioTarget({ operation: 'speak', provider: 'groq' }),
      (error: unknown) => error instanceof VoiceError && error.code === 'speech_unsupported',
    );
    assert.throws(
      () => resolveAudioTarget({ operation: 'transcribe', provider: 'openrouter' }),
      (error: unknown) => error instanceof VoiceError && error.code === 'audio_unsupported',
    );
    assert.throws(
      () => resolveAudioTarget({ operation: 'transcribe', provider: 'openai' }),
      (error: unknown) => error instanceof VoiceError && error.code === 'missing_api_key',
    );

    const custom = resolveAudioTarget({
      operation: 'transcribe',
      provider: 'custom',
      apiKey: 'test-key',
      baseUrl: 'https://audio.example.com/v1',
    });
    assert.strictEqual(custom.baseUrl, 'https://audio.example.com/v1');
    assert.strictEqual(custom.model, 'whisper-1');
  });
});

describe('audio payload validation', () => {
  it('accepts base64 and data URLs for every supported container', () => {
    const webm = parseAudioBody(body());
    assert.strictEqual(webm.format, 'webm');
    assert.strictEqual(webm.size, 1200);

    for (const [mimeType, format] of [
      ['audio/mpeg', 'mp3'],
      ['audio/wav', 'wav'],
      ['audio/mp4', 'm4a'],
      ['audio/ogg', 'ogg'],
      ['video/webm', 'webm'],
    ] as const) {
      const parsed = parseAudioBody(body(64, { mimeType }));
      assert.strictEqual(parsed.format, format, mimeType);
    }

    const dataUrl = parseAudioBody({
      audio: `data:audio/wav;base64,${Buffer.alloc(64, 1).toString('base64')}`,
    });
    assert.strictEqual(dataUrl.format, 'wav');
  });

  it('rejects missing, malformed, unsupported and oversized audio', () => {
    assert.throws(() => parseAudioBody({}), /audio/i);
    assert.throws(() => parseAudioBody({ audio: '***not base64***' }), /base64/i);
    assert.throws(
      () => parseAudioBody(body(64, { mimeType: 'audio/flac', filename: 'x.flac' })),
      (error: unknown) => error instanceof VoiceError && error.code === 'unsupported_audio_format',
    );
    assert.throws(
      () => parseAudioBody(body(8192)),
      (error: unknown) => error instanceof VoiceError && error.status === 413,
    );
  });
});

describe('speech to text', () => {
  it('returns a transcript with language, duration and segments', async () => {
    const result = await transcribeAudio({ audio: audio(1200) });
    assert.strictEqual(result.mode, 'mock');
    assert.ok(result.transcript.length > 40);
    assert.strictEqual(result.language, 'en');
    assert.strictEqual(result.durationMs, 4000);
    assert.ok(result.segments.length >= 2);
    assert.ok(result.segments.every((segment) => segment.endMs >= segment.startMs));
    assert.strictEqual(result.segments.at(-1)?.endMs, 4000);
  });

  it('honours a requested language over detection', async () => {
    const result = await transcribeAudio({ audio: audio(900), language: 'id' });
    assert.strictEqual(result.language, 'id');
  });

  it('detects Indonesian from stopwords', () => {
    assert.strictEqual(detectLanguage('Saya akan mengirim laporan ini untuk tim dengan catatan'), 'id');
    assert.strictEqual(detectLanguage('We will send the report for the team with notes'), 'en');
  });

  it('splits a transcript into proportional sentence segments', () => {
    const segments = segmentsFromText('One sentence. A longer second sentence here.', 6000);
    assert.strictEqual(segments.length, 2);
    assert.strictEqual(segments[0]?.startMs, 0);
    assert.strictEqual(segments.at(-1)?.endMs, 6000);
  });
});

describe('text to speech', () => {
  it('synthesizes a playable WAV for the chosen voice and speed', async () => {
    const slow = await synthesizeSpeech({ text: 'Hello there, this is a test.', voice: 'nova', speed: 0.75 });
    const fast = await synthesizeSpeech({ text: 'Hello there, this is a test.', voice: 'nova', speed: 2 });

    assert.strictEqual(slow.mode, 'mock');
    assert.match(slow.audio.dataUrl, /^data:audio\/wav;base64,/);
    assert.strictEqual(slow.voice, 'nova');
    assert.strictEqual(slow.speed, 0.75);
    assert.ok(slow.durationMs > fast.durationMs, 'half speed must last longer');

    const header = Buffer.from(slow.audio.dataUrl.split(',')[1] ?? '', 'base64').subarray(0, 12);
    assert.strictEqual(header.subarray(0, 4).toString('ascii'), 'RIFF');
    assert.strictEqual(header.subarray(8, 12).toString('ascii'), 'WAVE');
  });

  it('rejects empty text, unknown voices and off-list speeds', async () => {
    await assert.rejects(synthesizeSpeech({ text: '   ' }), /text/i);
    await assert.rejects(synthesizeSpeech({ text: 'hi', voice: 'not-a-voice' }), /voice/i);
    await assert.rejects(synthesizeSpeech({ text: 'hi', speed: 3 }), /speed/i);
    await assert.rejects(synthesizeSpeech({ text: 'x'.repeat(2001) }), /at most/i);
  });
});

describe('audio playback history', () => {
  after(() => {
    clearVoicePlayback(owner);
    clearVoicePlayback(otherOwner);
  });

  it('stores entries per owner and isolates accounts', () => {
    const mine = createVoicePlayback({
      owner,
      text: 'A reply read aloud',
      voice: 'alloy',
      language: 'en',
      speed: 1.25,
      provider: 'mock',
      durationMs: 1200,
    });
    createVoicePlayback({ owner: otherOwner, text: 'Someone else', voice: 'nova', language: 'id', speed: 1, provider: 'mock' });

    const listed = listVoicePlayback({ owner });
    assert.strictEqual(listed.length, 1);
    assert.strictEqual(listed[0]?.id, mine.id);
    assert.strictEqual(listed[0]?.speed, 1.25);
    assert.strictEqual(listVoicePlayback({ owner: otherOwner }).length, 1);

    assert.strictEqual(deleteVoicePlayback(mine.id, otherOwner), false, 'other owner cannot delete');
    assert.strictEqual(deleteVoicePlayback(mine.id, owner), true);
    assert.strictEqual(listVoicePlayback({ owner }).length, 0);
  });

  it('clears only the caller history', () => {
    createVoicePlayback({ owner, text: 'one', voice: 'alloy', language: 'en', speed: 1, provider: 'mock' });
    createVoicePlayback({ owner, text: 'two', voice: 'alloy', language: 'en', speed: 1, provider: 'mock' });
    assert.strictEqual(clearVoicePlayback(owner), 2);
    assert.strictEqual(listVoicePlayback({ owner }).length, 0);
    assert.strictEqual(listVoicePlayback({ owner: otherOwner }).length, 1);
  });
});

describe('audio tools', () => {
  const transcript =
    'Weekly launch review. Priya will send the launch checklist by Friday. ' +
    'We decided to keep the browser fallback for every account. ' +
    'Sam owns the announcement draft and the release notes.';

  it('covers all seven workflows with structured results', async () => {
    for (const operation of AUDIO_TOOLS) {
      const output = await runAudioTool({
        operation,
        transcript,
        ...(operation === 'translate' ? { targetLanguage: 'es' } : {}),
      });
      assert.strictEqual(output.operation, operation);
      assert.ok(Object.keys(output.result).length > 0, operation);
    }
  });

  it('extracts decisions, owners and deadlines', async () => {
    const notes = await runAudioTool({ operation: 'meeting_notes', transcript });
    const notesResult = notes.result as { decisions: string[]; attendees: string[]; agenda: string[] };
    assert.ok(notesResult.decisions.some((decision) => /decided/i.test(decision)));
    assert.ok(notesResult.attendees.includes('Priya'));
    assert.ok(notesResult.attendees.includes('Sam'));

    const actions = await runAudioTool({ operation: 'action_items', transcript });
    const items = (actions.result as { items: { task: string; owner: string | null; deadline: string | null }[] }).items;
    assert.ok(items.length >= 2);
    assert.ok(items.some((item) => item.owner === 'Priya' && /Friday/i.test(item.deadline ?? '')));
  });

  it('diarizes with inferred speaker turns', async () => {
    const output = await runAudioTool({ operation: 'diarize', transcript });
    const diarized = output.result as { method: string; speakerCount: number; speakers: { speaker: string }[] };
    assert.strictEqual(diarized.method, 'inferred');
    assert.ok(diarized.speakerCount >= 2);
    assert.match(diarized.speakers[0]?.speaker ?? '', /Speaker \d/);
  });

  it('summarizes and timestamps a podcast', async () => {
    const output = await runAudioTool({ operation: 'podcast_summary', transcript, language: 'en' });
    const summary = output.result as { takeaways: string[]; timestamps: { at: string; note: string }[] };
    assert.ok(summary.takeaways.length > 0);
    assert.ok(summary.timestamps.length > 0);
    assert.match(summary.timestamps[0]?.at ?? '', /^\d+:\d{2}$/);
  });

  it('translates through a model when one is available, and says so offline', async () => {
    const offline = await runAudioTool({ operation: 'translate', transcript, targetLanguage: 'id' });
    assert.strictEqual(offline.mode, 'mock');
    assert.match(String(offline.note), /offline/i);
    assert.strictEqual((offline.result as { targetLanguage: string }).targetLanguage, 'id');

    const online = await runAudioTool({
      operation: 'translate',
      transcript,
      targetLanguage: 'id',
      translate: async (text, target) => `[${target}] ${text}`,
    });
    assert.strictEqual(online.mode, 'provider');
    assert.match(String((online.result as { translatedText: string }).translatedText), /^\[id\]/);
  });

  it('requires audio or a transcript, and a target language for translation', async () => {
    await assert.rejects(runAudioTool({ operation: 'summarize' }), /audio|transcript/i);
    await assert.rejects(
      runAudioTool({ operation: 'translate', transcript }),
      /targetLanguage/i,
    );
  });
});

describe('cancellation and live turns', () => {
  it('refuses work whose signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      runAudioTool({ operation: 'summarize', transcript: 'hello', signal: controller.signal }),
      (error: unknown) => error instanceof VoiceError && error.code === 'aborted',
    );
    await assert.rejects(
      liveVoiceTurn({ transcript: 'hello', signal: controller.signal }),
      (error: unknown) => error instanceof VoiceError && error.status === 499,
    );
  });

  it('stops a mid-turn generator when barge-in aborts it', async () => {
    const controller = new AbortController();
    await assert.rejects(
      liveVoiceTurn({
        transcript: 'Tell me a long story.',
        signal: controller.signal,
        generateReply: async ({ signal }) => {
          await new Promise((resolve) => setTimeout(resolve, 5));
          controller.abort();
          signal.throwIfAborted();
          return 'never returned';
        },
      }),
      (error: unknown) => error instanceof VoiceError && error.code === 'aborted',
    );
  });

  it('answers a live turn with text and speech', async () => {
    const result = await liveVoiceTurn({ transcript: 'What is on today?' });
    assert.match(result.reply, /What is on today\?/);
    assert.ok(result.speech !== null, 'offline mode always synthesizes speech');
    assert.match(result.speech.audio.dataUrl, /^data:audio\/wav;base64,/);
    assert.strictEqual(result.transcript.language, 'en');
  });
});
