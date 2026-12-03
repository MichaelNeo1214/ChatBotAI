import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { CookieJar, TestServer } from './helpers.ts';

/**
 * Cloud sync endpoints.
 *
 * The frontend pushes every local conversation to POST /api/conversations/sync
 * and merges the account's history from GET /api/conversations/sync. Two things
 * have to hold for that to be safe: the upload is idempotent (it runs on every
 * sign-in and every "Sync now"), and one account can never read or overwrite
 * another's transcript by guessing an id.
 */
let server: TestServer;
let jar: (options: { baseUrl: string; name?: string }) => CookieJar;

before(async () => {
  process.env.DATABASE_PATH = (
    await import('./helpers.ts')
  ).uniqueDbPath();
  process.env.AI_PROVIDER = 'mock';
  const helpers = await import('./helpers.ts');
  jar = helpers.jar;
  server = await helpers.createTestServer();
});

after(async () => {
  await server.close();
});

async function signUp(name: string): Promise<CookieJar> {
  const browser = jar({ baseUrl: server.baseUrl, name });
  const response = await browser.post('/api/auth/signup', {
    email: `${name}-${process.pid}@example.com`,
    password: 'correct-horse-battery',
    name,
  });
  assert.equal(response.status, 201, await response.clone().text());
  return browser;
}

/**
 * A conversation with a unique id per test.
 *
 * The ids are a primary key shared by the whole database, so reusing one across
 * two accounts would make the second upload legitimately belong to the first —
 * which is the isolation rule being tested, not a fixture.
 */
function makeConversation(seed: number, title = 'Cloud sync probe') {
  const tail = String(seed).padStart(12, '0');
  return {
    id: `11111111-1111-4111-8111-${tail}`,
    title,
    model: 'OpenRouter Free',
    createdAt: '2026-05-01T10:00:00.000Z',
    updatedAt: '2026-05-01T10:05:00.000Z',
    messages: [
      {
        id: `22222222-2222-4222-8222-${tail}`,
        role: 'user',
        text: 'Hello from this device',
        createdAt: '2026-05-01T10:00:00.000Z',
      },
      {
        id: `33333333-3333-4333-8333-${tail}`,
        role: 'assistant',
        text: 'Hello back',
        createdAt: '2026-05-01T10:01:00.000Z',
      },
    ],
  };
}

describe('POST /api/conversations/sync', () => {
  it('uploads a transcript and returns it from the read endpoint', async () => {
    const alice = await signUp('alice');
    const conversation = makeConversation(1);

    const push = await alice.post('/api/conversations/sync', { conversations: [conversation] });
    assert.equal(push.status, 200, await push.clone().text());
    const pushBody = (await push.json()) as { synced: { conversations: number; messages: number; skipped: number } };
    assert.deepEqual(pushBody.synced, { conversations: 1, messages: 2, skipped: 0 });

    const pull = await alice.get('/api/conversations/sync');
    assert.equal(pull.status, 200);
    const list = (await pull.json()) as {
      conversations: Array<{
        id: string;
        title: string;
        messages: Array<{ role: string; content: string }>;
      }>;
    };
    const found = list.conversations.find((entry) => entry.id === conversation.id);
    assert.ok(found, 'the uploaded conversation must be returned');
    assert.equal(found?.title, 'Cloud sync probe');
    assert.deepEqual(
      found?.messages.map((message) => [message.role, message.content]),
      [
        ['user', 'Hello from this device'],
        ['assistant', 'Hello back'],
      ],
    );
  });

  it('is idempotent, so sign-in and Sync now can both run', async () => {
    const alice = await signUp('alice-idempotent');
    const conversation = makeConversation(2);
    await alice.post('/api/conversations/sync', { conversations: [conversation] });
    const second = await alice.post('/api/conversations/sync', { conversations: [conversation] });
    assert.equal(second.status, 200);

    const pull = (await (await alice.get('/api/conversations/sync')).json()) as {
      conversations: Array<{ id: string; messages: unknown[] }>;
    };
    const matches = pull.conversations.filter((entry) => entry.id === conversation.id);
    assert.equal(matches.length, 1, 'a re-sync must not duplicate the conversation');
    assert.equal(matches[0]?.messages.length, 2, 'a re-sync must not duplicate messages');
  });

  it('never lets an account overwrite another account’s conversation', async () => {
    const owner = await signUp('owner');
    const conversation = makeConversation(3);
    await owner.post('/api/conversations/sync', { conversations: [conversation] });

    const attacker = await signUp('attacker');
    const attempt = await attacker.post('/api/conversations/sync', {
      conversations: [{ ...conversation, title: 'hijacked' }],
    });
    assert.equal(attempt.status, 200);
    const body = (await attempt.json()) as { synced: { conversations: number; skipped: number } };
    assert.equal(body.synced.skipped, 1, 'the foreign id must be skipped');
    assert.equal(body.synced.conversations, 0);

    const attackerView = (await (await attacker.get('/api/conversations/sync')).json()) as {
      conversations: unknown[];
    };
    assert.equal(attackerView.conversations.length, 0, 'the attacker must not gain the row');

    const ownerView = (await (await owner.get('/api/conversations/sync')).json()) as {
      conversations: Array<{ id: string; title: string }>;
    };
    assert.equal(
      ownerView.conversations.find((entry) => entry.id === conversation.id)?.title,
      'Cloud sync probe',
    );
  });

  it('rejects a malformed payload before writing anything', async () => {
    const alice = await signUp('alice-invalid');
    const response = await alice.post('/api/conversations/sync', { conversations: 'nope' });
    assert.equal(response.status, 400);
    const body = (await response.json()) as { error: { message: string } };
    assert.match(body.error.message, /conversations/i);
  });

  it('scopes a guest’s synced chats to that browser', async () => {
    const guestA = jar({ baseUrl: server.baseUrl, name: 'guest-a' });
    const guestB = jar({ baseUrl: server.baseUrl, name: 'guest-b' });
    const guestConversation = makeConversation(4, 'Guest chat');

    const push = await guestA.post('/api/conversations/sync', { conversations: [guestConversation] });
    assert.equal(push.status, 200);

    const seenByA = (await (await guestA.get('/api/conversations/sync')).json()) as {
      conversations: Array<{ id: string }>;
    };
    assert.ok(seenByA.conversations.some((entry) => entry.id === guestConversation.id));

    const seenByB = (await (await guestB.get('/api/conversations/sync')).json()) as {
      conversations: Array<{ id: string }>;
    };
    assert.equal(
      seenByB.conversations.some((entry) => entry.id === guestConversation.id),
      false,
      'another browser must not see this guest’s chats',
    );
  });
});
