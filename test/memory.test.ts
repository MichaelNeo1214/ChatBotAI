/**
 * Persistent Memory System & Personalization (Section 8) — backend tests.
 *
 * Covers CRUD, category filtering, keyword search, expiry, the pending
 * approval workflow, conflict detection with keep/replace/merge resolution,
 * Temporary Chat isolation, per-conversation and account switches, chat
 * integration (`memoriesUsed` indicator + auto-detected candidates), strict
 * cross-user isolation, and independence from chat history.
 *
 * Each test signs up its own users, so a shared database file between tests in
 * this process cannot leak rows between them.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { createTestServer, uniqueDbPath, CookieJar, payloadsOf, readSse } from './helpers.ts';

process.env.DATABASE_PATH = uniqueDbPath();
process.env.AI_PROVIDER = 'mock';
process.env.BYOK_ENCRYPTION_KEY = Buffer.from(
  'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
  'base64',
).toString('base64');
process.env.CHAT_RATE_LIMIT_PER_OWNER = '1000';
process.env.CHAT_RATE_LIMIT_PER_IP = '1000';
process.env.PLATFORM_FREE_DAILY_MESSAGE_CAP = '1000';

let emailCounter = 0;
function nextEmail(prefix: string): string {
  emailCounter += 1;
  return `${prefix}${emailCounter}@example.com`;
}

/**
 * Every server this file starts is closed once the file finishes.
 * Leaving one listening keeps `node --test` alive forever after the assertions
 * pass, which is how a green suite turns into a hung run.
 */
const openServers: Array<{ close(): Promise<void> }> = [];

async function testServer() {
  const server = await createTestServer();
  openServers.push(server);
  return server;
}

after(async () => {
  await Promise.all(openServers.map((server) => server.close()));
});

async function signup(
  baseUrl: string,
  jar: CookieJar,
  prefix = 'memory',
): Promise<{ id: string; email: string }> {
  const email = nextEmail(prefix);
  const res = await jar.post('/api/auth/signup', {
    email,
    name: 'Memory Tester',
    password: 'password123',
  });
  assert.strictEqual(res.status, 201, 'signup should succeed');
  const body = (await res.json()) as { user: { id: string; email: string } };
  return body.user;
}

async function createMemory(
  jar: CookieJar,
  body: Record<string, unknown>,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await jar.post('/api/memories', body);
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

interface ApiMemory {
  id: string;
  category: string;
  content: string;
  approval_status: 'approved' | 'pending';
  expires_at: string | null;
}

function memoriesOf(body: Record<string, unknown>): ApiMemory[] {
  return (body['memories'] as ApiMemory[] | undefined) ?? [];
}

describe('Memory CRUD (Section 8)', () => {
  it('creates, lists, filters, searches, updates and deletes with user isolation', async () => {
    const server = await testServer();
    const alice = new CookieJar({ baseUrl: server.baseUrl, name: 'alice' });
    const bob = new CookieJar({ baseUrl: server.baseUrl, name: 'bob' });
    await signup(server.baseUrl, alice, 'alice');
    await signup(server.baseUrl, bob, 'bob');

    const created = await createMemory(alice, {
      category: 'preferences',
      content: 'Prefers concise answers',
      approvalStatus: 'approved',
    });
    assert.strictEqual(created.status, 201);
    const memory = created.body['memory'] as ApiMemory;

    const list = await alice.get('/api/memories');
    assert.strictEqual(list.status, 200);
    const listBody = (await list.json()) as Record<string, unknown>;
    assert.strictEqual(memoriesOf(listBody).length, 1);
    assert.strictEqual(memoriesOf(listBody)[0]!.content, 'Prefers concise answers');

    const bobList = (await (await bob.get('/api/memories')).json()) as Record<string, unknown>;
    assert.strictEqual(memoriesOf(bobList).length, 0, 'Bob must not see Alice memories');

    const projects = await createMemory(alice, {
      category: 'projects',
      content: 'Building a chat application',
      approvalStatus: 'approved',
    });
    assert.strictEqual(projects.status, 201);

    const byCategory = (await (
      await alice.get('/api/memories?category=projects')
    ).json()) as Record<string, unknown>;
    assert.strictEqual(memoriesOf(byCategory).length, 1);
    assert.strictEqual(memoriesOf(byCategory)[0]!.category, 'projects');

    const bySearch = (await (
      await alice.get('/api/memories?search=concise')
    ).json()) as Record<string, unknown>;
    assert.strictEqual(memoriesOf(bySearch).length, 1);
    assert.strictEqual(memoriesOf(bySearch)[0]!.id, memory.id);

    const patched = await alice.patch(`/api/memories/${memory.id}`, {
      content: 'Prefers detailed answers',
    });
    assert.strictEqual(patched.status, 200);
    const patchedBody = (await patched.json()) as { memory: ApiMemory };
    assert.strictEqual(patchedBody.memory.content, 'Prefers detailed answers');

    const bobPatch = await bob.patch(`/api/memories/${memory.id}`, { content: 'hijacked' });
    assert.strictEqual(bobPatch.status, 404, 'cross-user update must 404');
    const bobDelete = await bob.delete(`/api/memories/${memory.id}`);
    assert.strictEqual(bobDelete.status, 404, 'cross-user delete must 404');

    const deleted = await alice.delete(`/api/memories/${memory.id}`);
    assert.strictEqual(deleted.status, 204);
    const after = (await (await alice.get('/api/memories')).json()) as Record<string, unknown>;
    assert.strictEqual(memoriesOf(after).length, 1, 'the other memory survives');
  });

  it('supports the pending approval workflow: approve, reject, and candidate extraction', async () => {
    const server = await testServer();
    const alice = new CookieJar({ baseUrl: server.baseUrl, name: 'alice' });
    await signup(server.baseUrl, alice, 'approval');

    const pending = await createMemory(alice, {
      category: 'general',
      content: 'Works as a data analyst',
      approvalStatus: 'pending',
    });
    assert.strictEqual(pending.status, 201);
    const memory = pending.body['memory'] as ApiMemory;
    assert.strictEqual(memory.approval_status, 'pending');

    const pendingList = (await (
      await alice.get('/api/memories?approvalStatus=pending')
    ).json()) as Record<string, unknown>;
    assert.strictEqual(memoriesOf(pendingList).length, 1);

    const approvedList = (await (
      await alice.get('/api/memories')
    ).json()) as Record<string, unknown>;
    assert.strictEqual(memoriesOf(approvedList).length, 0, 'pending is not approved');

    // A candidate the detector finds in a chat turn is pending too.
    const extract = await alice.post('/api/memories/extract', {
      text: 'I am learning Rust and I prefer short answers.',
    });
    assert.strictEqual(extract.status, 201);
    const extractBody = (await extract.json()) as { created: ApiMemory[] };
    assert.ok(extractBody.created.length >= 1, 'should detect at least one fact');
    assert.strictEqual(extractBody.created[0]!.approval_status, 'pending');

    const approve = await alice.post(`/api/memories/${memory.id}/approve`);
    assert.strictEqual(approve.status, 200);
    const approveBody = (await approve.json()) as { memory: ApiMemory; conflicts: ApiMemory[] };
    assert.strictEqual(approveBody.memory.approval_status, 'approved');
    assert.ok(Array.isArray(approveBody.conflicts));

    const second = await createMemory(alice, {
      category: 'work',
      content: 'Prefers async standups',
      approvalStatus: 'pending',
    });
    const secondId = (second.body['memory'] as ApiMemory).id;
    const reject = await alice.post(`/api/memories/${secondId}/reject`);
    assert.strictEqual(reject.status, 200);
    const rejected = await alice.get(`/api/memories/${secondId}`);
    assert.strictEqual(rejected.status, 404, 'rejected candidate is gone');
  });

  it('detects conflicts with both versions and resolves keep/replace/merge', async () => {
    const server = await testServer();
    const alice = new CookieJar({ baseUrl: server.baseUrl, name: 'alice' });
    await signup(server.baseUrl, alice, 'conflict');

    const first = await createMemory(alice, {
      category: 'preferences',
      content: 'Prefers very short answers',
      approvalStatus: 'approved',
    });
    const firstId = (first.body['memory'] as ApiMemory).id;

    const second = await createMemory(alice, {
      category: 'preferences',
      content: 'Prefers short answers in Indonesian',
      approvalStatus: 'approved',
    });
    const secondBody = second.body as { memory: ApiMemory; conflicts: ApiMemory[] };
    assert.ok(secondBody.conflicts.length >= 1, 'create reports the conflicting version');
    assert.ok(
      secondBody.conflicts.some((conflict) => conflict.id === firstId),
      'both versions are returned',
    );

    const conflicts = (await (await alice.get('/api/memories/conflicts')).json()) as {
      conflicts: Array<{ memory: ApiMemory; conflict: ApiMemory }>;
    };
    assert.ok(conflicts.conflicts.length >= 1, 'GET /conflicts lists the pair');

    // keep_existing: the named memory is removed, the other survives.
    const keep = await alice.post(`/api/memories/${secondBody.memory.id}/resolve`, {
      strategy: 'keep_existing',
      conflictId: firstId,
    });
    assert.strictEqual(keep.status, 200);
    assert.strictEqual((await alice.get(`/api/memories/${secondBody.memory.id}`)).status, 404);
    assert.strictEqual((await alice.get(`/api/memories/${firstId}`)).status, 200);

    // replace: the newer version wins and the old one is deleted.
    const third = await createMemory(alice, {
      category: 'preferences',
      content: 'Prefers very short answers please',
      approvalStatus: 'pending',
    });
    const thirdId = (third.body['memory'] as ApiMemory).id;
    const replace = await alice.post(`/api/memories/${thirdId}/resolve`, {
      strategy: 'replace',
      conflictId: firstId,
    });
    assert.strictEqual(replace.status, 200);
    assert.strictEqual((await alice.get(`/api/memories/${firstId}`)).status, 404);
    const replaced = (await (await alice.get(`/api/memories/${thirdId}`)).json()) as {
      memory: ApiMemory;
    };
    assert.strictEqual(replaced.memory.approval_status, 'approved');

    // merge: both statements are kept in one memory.
    const fourth = await createMemory(alice, {
      category: 'preferences',
      content: 'Likes numbered lists',
      approvalStatus: 'approved',
    });
    const fourthId = (fourth.body['memory'] as ApiMemory).id;
    const fifth = await createMemory(alice, {
      category: 'preferences',
      content: 'Likes numbered lists and tables',
      approvalStatus: 'pending',
    });
    const fifthId = (fifth.body['memory'] as ApiMemory).id;
    const merge = await alice.post(`/api/memories/${fifthId}/resolve`, {
      strategy: 'merge',
      conflictId: fourthId,
      content: 'Likes numbered lists and tables in answers',
    });
    assert.strictEqual(merge.status, 200);
    const merged = (await (await alice.get(`/api/memories/${fifthId}`)).json()) as {
      memory: ApiMemory;
    };
    assert.match(merged.memory.content, /tables/);
    assert.strictEqual(merged.memory.approval_status, 'approved');
    assert.strictEqual((await alice.get(`/api/memories/${fourthId}`)).status, 404);
  });

  it('filters expired memories and purges them', async () => {
    const server = await testServer();
    const alice = new CookieJar({ baseUrl: server.baseUrl, name: 'alice' });
    await signup(server.baseUrl, alice, 'expiry');

    const expired = await createMemory(alice, {
      category: 'general',
      content: 'An old fact that has expired',
      approvalStatus: 'approved',
      expiresAt: '2000-01-01T00:00:00.000Z',
    });
    assert.strictEqual(expired.status, 201);
    const future = await createMemory(alice, {
      category: 'general',
      content: 'A fact that is still valid',
      approvalStatus: 'approved',
      expiresAt: '2999-01-01T00:00:00.000Z',
    });
    assert.strictEqual(future.status, 201);

    const visible = (await (await alice.get('/api/memories')).json()) as Record<string, unknown>;
    assert.strictEqual(memoriesOf(visible).length, 1, 'expired memory is hidden by default');
    assert.strictEqual(memoriesOf(visible)[0]!.content, 'A fact that is still valid');

    const all = (await (
      await alice.get('/api/memories?includeExpired=true')
    ).json()) as Record<string, unknown>;
    assert.strictEqual(memoriesOf(all).length, 2);

    const purge = await alice.post('/api/memories/purge-expired');
    assert.strictEqual(purge.status, 200);
    const purgeBody = (await purge.json()) as { purged: number };
    assert.ok(purgeBody.purged >= 1);

    const remaining = (await (
      await alice.get('/api/memories?includeExpired=true')
    ).json()) as Record<string, unknown>;
    assert.strictEqual(memoriesOf(remaining).length, 1);
  });

  it('injects approved memories into chat and reports memoriesUsed', async () => {
    const server = await testServer();
    const alice = new CookieJar({ baseUrl: server.baseUrl, name: 'alice' });
    await signup(server.baseUrl, alice, 'chat');

    await createMemory(alice, {
      category: 'preferences',
      content: 'Prefers answers in Bahasa Indonesia',
      approvalStatus: 'approved',
    });

    const res = await alice.post('/api/chat', { message: 'Hello there' });
    assert.strictEqual(res.status, 200);
    const events = await readSse(res);
    const meta = payloadsOf<{ memoriesUsed: Array<{ content: string }>; memoryAllowed: boolean }>(
      events,
      'meta',
    )[0];
    assert.ok(meta, 'meta event should arrive');
    assert.strictEqual(meta!.memoryAllowed, true);
    assert.strictEqual(meta!.memoriesUsed.length, 1);
    assert.match(meta!.memoriesUsed[0]!.content, /Bahasa Indonesia/);

    const done = payloadsOf<{ memoriesUsed: unknown[] }>(events, 'done')[0];
    assert.ok(done, 'done event should arrive');
    assert.strictEqual(done!.memoriesUsed.length, 1, 'done repeats the indicator');
  });

  it('creates pending candidates from a chat turn, but only when memory is allowed', async () => {
    const server = await testServer();
    const alice = new CookieJar({ baseUrl: server.baseUrl, name: 'alice' });
    await signup(server.baseUrl, alice, 'candidates');

    const res = await alice.post('/api/chat', {
      message: 'I am working on a Rust CLI and I prefer short answers.',
    });
    const done = payloadsOf<{ memoryCandidates: Array<{ content: string; category: string }> }>(
      await readSse(res),
      'done',
    )[0];
    assert.ok(done, 'done event should arrive');
    assert.ok(done!.memoryCandidates.length >= 1, 'should detect a candidate');

    const pending = (await (
      await alice.get('/api/memories?approvalStatus=pending')
    ).json()) as Record<string, unknown>;
    assert.ok(memoriesOf(pending).length >= 1, 'candidate is stored as pending');
    assert.strictEqual(memoriesOf(pending)[0]!.approval_status, 'pending');
  });

  it('isolates Temporary Chats unless the session opts in', async () => {
    const server = await testServer();
    const alice = new CookieJar({ baseUrl: server.baseUrl, name: 'alice' });
    await signup(server.baseUrl, alice, 'temporary');

    await createMemory(alice, {
      category: 'work',
      content: 'Works at a small design studio',
      approvalStatus: 'approved',
    });

    const tempRes = await alice.post('/api/chats', { temporary: true, title: 'Temp' });
    assert.strictEqual(tempRes.status, 201);
    const temp = (await tempRes.json()) as { conversation: { id: string } };

    const isolated = await alice.post('/api/chat', {
      conversationId: temp.conversation.id,
      message: 'I prefer very long answers with examples.',
    });
    const isolatedEvents = await readSse(isolated);
    const isolatedMeta = payloadsOf<{ memoryAllowed: boolean; memoryReason: string }>(
      isolatedEvents,
      'meta',
    )[0];
    assert.ok(isolatedMeta);
    assert.strictEqual(isolatedMeta!.memoryAllowed, false);
    assert.strictEqual(isolatedMeta!.memoryReason, 'temporary_isolated');
    const isolatedDone = payloadsOf<{ memoryCandidates: unknown[] }>(isolatedEvents, 'done')[0];
    assert.strictEqual(isolatedDone!.memoryCandidates.length, 0, 'nothing is written');

    const optedIn = await alice.post('/api/chat', {
      conversationId: temp.conversation.id,
      message: 'Thanks!',
      allowTemporaryMemory: true,
    });
    const optedMeta = payloadsOf<{ memoryAllowed: boolean }>(await readSse(optedIn), 'meta')[0];
    assert.strictEqual(optedMeta!.memoryAllowed, true, 'explicit opt-in enables memory');

    const pending = (await (
      await alice.get('/api/memories?approvalStatus=pending')
    ).json()) as Record<string, unknown>;
    assert.strictEqual(memoriesOf(pending).length, 0, 'the isolated turn wrote no candidate');
  });

  it('respects the global and per-conversation switches', async () => {
    const server = await testServer();
    const alice = new CookieJar({ baseUrl: server.baseUrl, name: 'alice' });
    await signup(server.baseUrl, alice, 'switches');

    await createMemory(alice, {
      category: 'general',
      content: 'Lives in Bandung',
      approvalStatus: 'approved',
    });

    const off = await alice.post('/api/chat', { message: 'Hi', memoryEnabled: false });
    const offMeta = payloadsOf<{ memoryAllowed: boolean; memoryReason: string }>(
      await readSse(off),
      'meta',
    )[0];
    assert.strictEqual(offMeta!.memoryAllowed, false);
    assert.strictEqual(offMeta!.memoryReason, 'conversation_off');

    const settingsOff = await alice.patch('/api/settings/personalization', {
      memoryEnabled: false,
    });
    assert.strictEqual(settingsOff.status, 200);
    const globalMeta = payloadsOf<{ memoryAllowed: boolean; memoryReason: string }>(
      await readSse(await alice.post('/api/chat', { message: 'Hi again' })),
      'meta',
    )[0];
    assert.strictEqual(globalMeta!.memoryReason, 'global_off');

    const backOn = await alice.patch('/api/settings/personalization', { memoryEnabled: true });
    assert.strictEqual(backOn.status, 200);
  });

  it('keeps memories when a conversation is deleted, and keeps conversations when memories are cleared', async () => {
    const server = await testServer();
    const alice = new CookieJar({ baseUrl: server.baseUrl, name: 'alice' });
    await signup(server.baseUrl, alice, 'independence');

    await createMemory(alice, {
      category: 'general',
      content: 'Has a cat named Pixel',
      approvalStatus: 'approved',
    });

    const conversation = (await (
      await alice.post('/api/conversations', { title: 'A chat' })
    ).json()) as { conversation: { id: string } };

    const removed = await alice.delete(`/api/conversations/${conversation.conversation.id}`);
    assert.strictEqual(removed.status, 204);

    const memoriesAfterDelete = (await (
      await alice.get('/api/memories')
    ).json()) as Record<string, unknown>;
    assert.strictEqual(memoriesAfterDelete.total, 1, 'deleting a chat must not delete memory');

    const kept = (await (
      await alice.post('/api/conversations', { title: 'Another chat' })
    ).json()) as { conversation: { id: string } };

    const cleared = await alice.delete('/api/memories');
    assert.strictEqual(cleared.status, 200);
    const clearedBody = (await cleared.json()) as { cleared: number };
    assert.strictEqual(clearedBody.cleared, 1);

    const conversations = (await (
      await alice.get('/api/conversations')
    ).json()) as { conversations: Array<{ id: string }> };
    assert.ok(
      conversations.conversations.some((row) => row.id === kept.conversation.id),
      'clearing memory must not delete conversations',
    );
  });

  it('persists personalization fields and validates them', async () => {
    const server = await testServer();
    const alice = new CookieJar({ baseUrl: server.baseUrl, name: 'alice' });
    await signup(server.baseUrl, alice, 'personalization');

    const initial = (await (await alice.get('/api/settings/personalization')).json()) as {
      personalization: Record<string, unknown>;
    };
    assert.ok(initial.personalization, 'defaults are materialized on read');
    assert.strictEqual(initial.personalization['tone'], 'neutral');

    const patched = await alice.patch('/api/settings/personalization', {
      preferredLanguage: 'id',
      responseLength: 'short',
      responseStyle: 'concise',
      tone: 'formal',
      codingLanguage: 'typescript',
      formatting: 'bullets',
      customInstructions: 'Always answer in Bahasa Indonesia.',
      defaultModel: 'OpenRouter Free',
      defaultMode: 'coding',
      profile: { displayName: 'Alice', occupation: 'Designer', location: 'Bandung', about: 'Likes clean UI.' },
    });
    assert.strictEqual(patched.status, 200);
    const body = (await patched.json()) as { personalization: Record<string, unknown> };
    assert.strictEqual(body.personalization['preferredLanguage'], 'id');
    assert.strictEqual(body.personalization['tone'], 'formal');
    assert.strictEqual(body.personalization['responseLength'], 'short');
    assert.strictEqual(body.personalization['defaultMode'], 'coding');
    assert.deepStrictEqual(body.personalization['profile'], {
      displayName: 'Alice',
      occupation: 'Designer',
      location: 'Bandung',
      about: 'Likes clean UI.',
    });

    const reloaded = (await (await alice.get('/api/settings/personalization')).json()) as {
      personalization: Record<string, unknown>;
    };
    assert.strictEqual(reloaded.personalization['codingLanguage'], 'typescript');

    const badTone = await alice.patch('/api/settings/personalization', { tone: 'shouty' });
    assert.strictEqual(badTone.status, 400);
    const badLength = await alice.patch('/api/settings/personalization', { responseLength: 'epic' });
    assert.strictEqual(badLength.status, 400);
    const noFields = await alice.patch('/api/settings/personalization', {});
    assert.strictEqual(noFields.status, 400);

    const settings = (await (await alice.get('/api/settings')).json()) as {
      settings: Record<string, unknown>;
    };
    assert.strictEqual(settings.settings['response_language'], 'id', 'language mirrors into the prompt column');
    assert.strictEqual(
      settings.settings['custom_system_instruction'],
      'Always answer in Bahasa Indonesia.',
    );
  });

  it('requires authentication on every route', async () => {
    const server = await testServer();
    assert.strictEqual((await fetch(`${server.baseUrl}/api/memories`)).status, 401);
    const create = await fetch(`${server.baseUrl}/api/memories`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'nope' }),
    });
    assert.strictEqual(create.status, 401);
    assert.strictEqual(
      (await fetch(`${server.baseUrl}/api/memories/conflicts`)).status,
      401,
    );
    const purge = await fetch(`${server.baseUrl}/api/memories/purge-expired`, { method: 'POST' });
    assert.strictEqual(purge.status, 401, 'purge must not be anonymous');
    assert.strictEqual(
      (await fetch(`${server.baseUrl}/api/settings/personalization`)).status,
      401,
    );
  });

  it('keeps the memory module dependency-free of chat history tables', () => {
    // A structural guard: the memory route must not reach into conversations
    // for its data, which is what makes the two features independent.
    const source = fs.readFileSync(
      path.join(process.cwd(), 'src/routes/memories.ts'),
      'utf8',
    );
    assert.doesNotMatch(source, /FROM conversations|DELETE FROM messages/);
    assert.match(source, /user_memories|listUserMemories|createUserMemory/);
  });
});
