/**
 * `/api/voice/*` routes (Section 11) — contracts, validation, ownership and
 * Vercel parity. Uses the offline audio adapter.
 */
import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { createTestServer, uniqueDbPath, jar, type CookieJar } from './helpers.ts';

process.env.DATABASE_PATH = uniqueDbPath();
process.env.AI_PROVIDER = 'mock';
process.env.BYOK_ENCRYPTION_KEY = Buffer.from(
  'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
  'base64',
).toString('base64');
process.env.CHAT_RATE_LIMIT_PER_OWNER = '1000';
process.env.CHAT_RATE_LIMIT_PER_IP = '1000';
process.env.PLATFORM_FREE_DAILY_MESSAGE_CAP = '1000';
process.env.VOICE_MAX_UPLOAD_BYTES = '2048';
process.env.VOICE_MAX_TEXT_LENGTH = '5000';

/** Every server started here is closed once the file finishes. */
const openServers: Array<{ close(): Promise<void> }> = [];
async function testServer() {
  const server = await createTestServer();
  openServers.push(server);
  return server;
}
after(async () => {
  await Promise.all(openServers.map((server) => server.close()));
});

function audioBody(bytes = 900, overrides: Record<string, unknown> = {}) {
  return {
    audio: Buffer.alloc(bytes, 4).toString('base64'),
    mimeType: 'audio/webm',
    filename: 'memo.webm',
    durationMs: 3000,
    ...overrides,
  };
}

let emailCounter = 0;
function nextEmail(): string {
  emailCounter += 1;
  return `voice${emailCounter}@example.com`;
}

async function signup(server: { baseUrl: string }, client: CookieJar) {
  const res = await client.post('/api/auth/signup', {
    email: nextEmail(),
    password: 'a-long-enough-password',
    name: 'Voice Tester',
  });
  if (res.status !== 201) assert.fail(`signup failed: ${res.status} ${await res.text()}`);
}

// Reads a body only on failure: undici bodies can be consumed once.
async function expectOk(response: Response, label = ''): Promise<void> {
  if (response.status !== 200) {
    assert.fail(`${label} expected 200, got ${response.status}: ${await response.text()}`);
  }
}

async function json<T>(response: Response): Promise<T> {
  return (await response.json()) as T;
}

describe('voice capabilities', () => {
  it('reports the offline adapter and the controls the UI needs', async () => {
    const server = await testServer();
    const client = jar({ baseUrl: server.baseUrl });
    const res = await client.get('/api/voice/capabilities');
    assert.strictEqual(res.status, 200);

    const body = await json<{
      available: boolean;
      mode: string;
      enabled: boolean;
      supports: { transcription: boolean; speech: boolean };
      formats: string[];
      speeds: number[];
      tools: string[];
      maxUploadBytes: number;
      browserFallback: boolean;
    }>(res);

    assert.strictEqual(body.available, true);
    assert.strictEqual(body.enabled, true);
    assert.strictEqual(body.mode, 'mock');
    assert.ok(body.supports.transcription);
    assert.ok(body.supports.speech);
    assert.deepStrictEqual(body.formats, ['mp3', 'wav', 'm4a', 'webm', 'ogg']);
    assert.deepStrictEqual(body.speeds, [0.75, 1, 1.25, 1.5, 2]);
    assert.strictEqual(body.tools.length, 7);
    assert.strictEqual(body.maxUploadBytes, 2048);
    assert.strictEqual(body.browserFallback, true);
  });
});

describe('POST /api/voice/transcribe', () => {
  it('transcribes recorded audio and reports language, duration and segments', async () => {
    const server = await testServer();
    const client = jar({ baseUrl: server.baseUrl });
    const res = await client.post('/api/voice/transcribe', audioBody());
    await expectOk(res);

    const body = await json<{
      transcript: string;
      language: string;
      durationMs: number;
      segments: { startMs: number; endMs: number; text: string }[];
      mode: string;
      audio: { format: string; size: number; mimeType: string };
    }>(res);

    assert.ok(body.transcript.length > 30);
    assert.strictEqual(body.mode, 'mock');
    assert.strictEqual(body.language, 'en');
    assert.strictEqual(body.durationMs, 3000);
    assert.ok(body.segments.length >= 2);
    assert.strictEqual(body.audio.format, 'webm');
    assert.strictEqual(body.audio.size, 900);
    assert.strictEqual(body.audio.mimeType, 'audio/webm');
  });

  it('accepts a data URL and refuses bad or oversized audio', async () => {
    const server = await testServer();
    const client = jar({ baseUrl: server.baseUrl });

    const dataUrl = await client.post('/api/voice/transcribe', {
      audio: `data:audio/wav;base64,${Buffer.alloc(128, 2).toString('base64')}`,
    });
    assert.strictEqual(dataUrl.status, 200);

    const missing = await client.post('/api/voice/transcribe', {});
    assert.strictEqual(missing.status, 400);
    assert.strictEqual((await json<{ error: { code: string } }>(missing)).error.code, 'missing_audio');

    const flac = await client.post('/api/voice/transcribe', audioBody(64, { mimeType: 'audio/flac', filename: 'x.flac' }));
    assert.strictEqual(flac.status, 400);
    assert.strictEqual((await json<{ error: { code: string } }>(flac)).error.code, 'unsupported_audio_format');

    const huge = await client.post('/api/voice/transcribe', audioBody(4096));
    assert.strictEqual(huge.status, 413);
    assert.strictEqual((await json<{ error: { code: string } }>(huge)).error.code, 'audio_too_large');
  });
});

describe('POST /api/voice/speak and playback history', () => {
  it('synthesizes audio, records history, replays and clears it', async () => {
    const server = await testServer();
    const client = jar({ baseUrl: server.baseUrl });

    const speak = await client.post('/api/voice/speak', {
      text: 'Read this answer out loud.',
      voice: 'nova',
      language: 'en',
      speed: 1.5,
    });
    await expectOk(speak);
    const clip = await json<{
      audio: { dataUrl: string; mimeType: string };
      voice: string;
      speed: number;
      durationMs: number;
      historyId: string;
      mode: string;
    }>(speak);
    assert.match(clip.audio.dataUrl, /^data:audio\/wav;base64,/);
    assert.strictEqual(clip.audio.mimeType, 'audio/wav');
    assert.strictEqual(clip.voice, 'nova');
    assert.strictEqual(clip.speed, 1.5);
    assert.ok(clip.historyId);
    assert.ok(clip.durationMs > 0);

    const history = await client.get('/api/voice/playback-history');
    assert.strictEqual(history.status, 200);
    const listed = await json<{ items: { id: string; text: string; voice: string }[]; total: number }>(history);
    assert.strictEqual(listed.total, 1);
    assert.strictEqual(listed.items[0]?.id, clip.historyId);
    assert.strictEqual(listed.items[0]?.text, 'Read this answer out loud.');

    const replay = await client.post(`/api/voice/playback-history/${clip.historyId}/replay`);
    assert.strictEqual(replay.status, 200);
    assert.match((await json<{ audio: { dataUrl: string } }>(replay)).audio.dataUrl, /^data:audio\/wav/);

    assert.strictEqual((await client.delete(`/api/voice/playback-history/${clip.historyId}`)).status, 200);
    assert.strictEqual(((await json<{ total: number }>(await client.get('/api/voice/playback-history'))).total), 0);

    await client.post('/api/voice/speak', { text: 'Second clip' });
    await client.post('/api/voice/speak', { text: 'Third clip' });
    const cleared = await client.delete('/api/voice/playback-history');
    assert.strictEqual(cleared.status, 200);
    assert.strictEqual((await json<{ cleared: number }>(cleared)).cleared, 2);
    assert.strictEqual(((await json<{ total: number }>(await client.get('/api/voice/playback-history'))).total), 0);
  });

  it('validates voice, speed, text and history ownership', async () => {
    const server = await testServer();
    const alice = jar({ baseUrl: server.baseUrl });
    const bob = jar({ baseUrl: server.baseUrl });

    assert.strictEqual((await alice.post('/api/voice/speak', {})).status, 400);
    assert.strictEqual((await alice.post('/api/voice/speak', { text: 'hi', voice: 'ghost' })).status, 400);
    assert.strictEqual((await alice.post('/api/voice/speak', { text: 'hi', speed: 9 })).status, 400);
    assert.strictEqual((await alice.post('/api/voice/speak', { text: 'x'.repeat(5001) })).status, 413);

    const created = await json<{ historyId: string }>(
      await alice.post('/api/voice/speak', { text: 'Alice only' }),
    );
    assert.strictEqual(((await json<{ total: number }>(await bob.get('/api/voice/playback-history'))).total), 0);
    assert.strictEqual((await bob.post(`/api/voice/playback-history/${created.historyId}/replay`)).status, 404);
    assert.strictEqual((await bob.delete(`/api/voice/playback-history/${created.historyId}`)).status, 404);
    assert.strictEqual((await alice.post('/api/voice/playback-history/does-not-exist/replay')).status, 404);
  });

  it('separates signed-in accounts', async () => {
    const server = await testServer();
    const alice = jar({ baseUrl: server.baseUrl });
    const bob = jar({ baseUrl: server.baseUrl });
    await signup(server, alice);
    await signup(server, bob);

    await alice.post('/api/voice/speak', { text: 'Alice reply' });
    assert.strictEqual(((await json<{ total: number }>(await alice.get('/api/voice/playback-history'))).total), 1);
    assert.strictEqual(((await json<{ total: number }>(await bob.get('/api/voice/playback-history'))).total), 0);
  });
});

describe('POST /api/voice/live-turn', () => {
  it('creates a conversation, answers with speech and appends the next turn', async () => {
    const server = await testServer();
    const client = jar({ baseUrl: server.baseUrl });

    const first = await client.post('/api/voice/live-turn', { transcript: 'What is on the agenda today?' });
    await expectOk(first);
    const turn = await json<{
      conversationId: string;
      reply: string;
      transcript: { transcript: string; language: string };
      audio: { dataUrl: string };
      speech: { voice: string; durationMs: number };
      memoriesUsed: unknown[];
      messageId: string;
    }>(first);

    assert.ok(turn.conversationId);
    assert.match(turn.reply, /agenda today\?/);
    assert.match(turn.audio.dataUrl, /^data:audio\/wav;base64,/);
    assert.ok(turn.speech.durationMs > 0);
    assert.deepStrictEqual(turn.memoriesUsed, []);
    assert.ok(turn.messageId);

    const stored = await json<{ messages: { role: string; content: string }[] }>(
      await client.get(`/api/conversations/${turn.conversationId}`),
    );
    assert.strictEqual(stored.messages.length, 2);
    assert.strictEqual(stored.messages[0]?.role, 'user');
    assert.strictEqual(stored.messages[1]?.role, 'assistant');

    const second = await client.post('/api/voice/live-turn', {
      transcript: 'And what about tomorrow?',
      conversationId: turn.conversationId,
    });
    assert.strictEqual(second.status, 200);
    const again = await json<{ conversationId: string }>(second);
    assert.strictEqual(again.conversationId, turn.conversationId);
    const grown = await json<{ messages: unknown[] }>(
      await client.get(`/api/conversations/${turn.conversationId}`),
    );
    assert.strictEqual(grown.messages.length, 4);
  });

  it('accepts audio, rejects an empty turn and a foreign conversation', async () => {
    const server = await testServer();
    const alice = jar({ baseUrl: server.baseUrl });
    const bob = jar({ baseUrl: server.baseUrl });

    const fromAudio = await alice.post('/api/voice/live-turn', audioBody(700));
    await expectOk(fromAudio);
    const conversationId = (await json<{ conversationId: string }>(fromAudio)).conversationId;

    const empty = await alice.post('/api/voice/live-turn', {});
    assert.strictEqual(empty.status, 400);
    assert.strictEqual((await json<{ error: { code: string } }>(empty)).error.code, 'missing_audio');

    const foreign = await bob.post('/api/voice/live-turn', {
      transcript: 'Reading someone else thread',
      conversationId,
    });
    assert.strictEqual(foreign.status, 404);
  });
});

describe('POST /api/voice/tools', () => {
  const transcript =
    'Launch review. Priya will send the checklist by Friday. ' +
    'We decided to keep the browser fallback. Sam owns the announcement.';

  it('runs all seven workflows over a transcript', async () => {
    const server = await testServer();
    const client = jar({ baseUrl: server.baseUrl });

    for (const operation of [
      'transcribe',
      'summarize',
      'meeting_notes',
      'diarize',
      'action_items',
      'translate',
      'podcast_summary',
    ]) {
      const response = await client.post('/api/voice/tools', {
        operation,
        transcript,
        ...(operation === 'translate' ? { targetLanguage: 'es' } : {}),
      });
      await expectOk(response, operation);
      const body = await json<{ operation: string; result: Record<string, unknown>; language: string }>(response);
      assert.strictEqual(body.operation, operation);
      assert.ok(Object.keys(body.result).length > 0, operation);
      assert.strictEqual(body.language, 'en');
    }
  });

  it('runs a workflow on uploaded audio', async () => {
    const server = await testServer();
    const client = jar({ baseUrl: server.baseUrl });
    const response = await client.post('/api/voice/tools', {
      operation: 'summarize',
      ...audioBody(800),
    });
    await expectOk(response);
    const body = await json<{ result: { summary: string; keyPoints: string[] } }>(response);
    assert.ok(body.result.summary.length > 0);
    assert.ok(body.result.keyPoints.length > 0);
  });

  it('validates the operation and the input', async () => {
    const server = await testServer();
    const client = jar({ baseUrl: server.baseUrl });

    const unknown = await client.post('/api/voice/tools', { operation: 'karaoke', transcript: 'x' });
    assert.strictEqual(unknown.status, 400);
    assert.strictEqual((await json<{ error: { code: string } }>(unknown)).error.code, 'invalid_operation');

    const empty = await client.post('/api/voice/tools', { operation: 'summarize' });
    assert.strictEqual(empty.status, 400);
    assert.strictEqual((await json<{ error: { code: string } }>(empty)).error.code, 'missing_audio');

    const noTarget = await client.post('/api/voice/tools', { operation: 'translate', transcript: 'hello' });
    assert.strictEqual(noTarget.status, 400);
  });
});

describe('Vercel parity', () => {
  it('routes /api/voice through the serverless engine', async () => {
    const { isEnginePath } = await import('../api/[...path].ts');
    assert.strictEqual(isEnginePath('/api/voice'), true);
    assert.strictEqual(isEnginePath('/api/voice/transcribe'), true);
    assert.strictEqual(isEnginePath('/api/voice/tools'), true);
    assert.strictEqual(isEnginePath('/api/voicemail'), false);
  });

  it('mounts every voice endpoint on the Express app', async () => {
    const server = await testServer();
    const client = jar({ baseUrl: server.baseUrl });
    const unknown = await client.post('/api/voice/nope', {});
    assert.strictEqual(unknown.status, 404);
    assert.strictEqual((await client.get('/api/voice/capabilities')).status, 200);
  });
});
