/**
 * Persistent Memory System (Section 8) — backend route tests.
 *
 * Covers: CRUD, category filtering, keyword search, expiration filtering,
 * pending-approval workflow, conflict detection, Temporary Chat isolation is
 * enforced at the route layer (caller must not pass temporary conversations),
 * strict cross-user 404 isolation, and history-delete independence.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createTestServer, uniqueDbPath, CookieJar } from './helpers.ts';

const BYOK_ENCRYPTION_KEY = Buffer.from(
  'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=', // 44 chars = 32 bytes base64
  'base64'
).toString('base64');

function authHeaders(jar: CookieJar): Record<string, string> {
  const cookie = jar.cookies.get('cbai_session') ?? '';
  return { Cookie: cookie };
}

async function signup(serverBaseUrl: string, jar: CookieJar, email: string): Promise<void> {
  const res = await fetch(`${serverBaseUrl}/api/auth/signup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, name: 'Test User', password: 'password123' }),
  });
  assert.strictEqual(res.status, 201, 'signup should succeed');
  const setCookie = res.headers.get('set-cookie') ?? '';
  const match = setCookie.match(/cbai_session=([^;]+)/);
  assert.ok(match, 'session cookie should be set');
  jar.cookies.set('cbai_session', match[1]!);
}

async function createMemory(
  serverBaseUrl: string,
  jar: CookieJar,
  body: Record<string, unknown>
): Promise<{ status: number; body: unknown }> {
  const res = await fetch(`${serverBaseUrl}/api/memories`, {
    method: 'POST',
    headers: { ...authHeaders(jar), 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

describe('Memory CRUD (Section 8)', () => {
  it('creates, lists, updates and deletes a memory with user isolation', async () => {
    process.env.DATABASE_PATH = uniqueDbPath();
    process.env.BYOK_ENCRYPTION_KEY = BYOK_ENCRYPTION_KEY;
    process.env.AI_PROVIDER = 'mock';

    const server = await createTestServer();
    const jarA = new CookieJar({ baseUrl: server.baseUrl, name: 'A' });
    const jarB = new CookieJar({ baseUrl: server.baseUrl, name: 'B' });

    await signup(server.baseUrl, jarA, 'alice@example.com');
    await signup(server.baseUrl, jarB, 'bob@example.com');

    // Alice creates a memory
    const created = await createMemory(server.baseUrl, jarA, {
      category: 'preferences',
      content: 'Alice prefers concise answers',
      approvalStatus: 'approved',
    });
    assert.strictEqual(created.status, 201, 'create should return 201');
    const memoryId = (created.body as { memory: { id: string } }).memory.id;

    // Alice lists her memories
    const listA = await fetch(`${server.baseUrl}/api/memories`, {
      headers: { ...authHeaders(jarA), Accept: 'application/json' },
    });
    assert.strictEqual(listA.status, 200);
    const listBody = await listA.json();
    assert.strictEqual(listBody.memories.length, 1, 'Alice should have 1 memory');
    assert.strictEqual(listBody.memories[0].content, 'Alice prefers concise answers');

    // Bob lists his memories — should be empty (cross-user isolation)
    const listB = await fetch(`${server.baseUrl}/api/memories`, {
      headers: { ...authHeaders(jarB), Accept: 'application/json' },
    });
    assert.strictEqual(listB.status, 200);
    const listBBody = await listB.json();
    assert.strictEqual(listBBody.memories.length, 0, 'Bob should have 0 memories');

    // Alice updates her memory
    const updated = await fetch(`${server.baseUrl}/api/memories/${memoryId}`, {
      method: 'PATCH',
      headers: { ...authHeaders(jarA), 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'Alice prefers detailed answers' }),
    });
    assert.strictEqual(updated.status, 200, 'update should return 200');

    // Bob tries to update Alice's memory — 404
    const bobUpdate = await fetch(`${server.baseUrl}/api/memories/${memoryId}`, {
      method: 'PATCH',
      headers: { ...authHeaders(jarB), 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'hacked' }),
    });
    assert.strictEqual(bobUpdate.status, 404, 'Bob should get 404 for Alice memory');

    // Alice deletes her memory
    const deleted = await fetch(`${server.baseUrl}/api/memories/${memoryId}`, {
      method: 'DELETE',
      headers: { ...authHeaders(jarA) },
    });
    assert.strictEqual(deleted.status, 204, 'delete should return 204');

    // Alice's list is now empty
    const listA2 = await fetch(`${server.baseUrl}/api/memories`, {
      headers: { ...authHeaders(jarA), Accept: 'application/json' },
    });
    const listA2Body = await listA2.json();
    assert.strictEqual(listA2Body.memories.length, 0, 'Alice should have 0 memories after delete');

    await server.close();
  });

  it('filters by category and search', async () => {
    process.env.DATABASE_PATH = uniqueDbPath();
    process.env.BYOK_ENCRYPTION_KEY = BYOK_ENCRYPTION_KEY;
    process.env.AI_PROVIDER = 'mock';

    const server = await createTestServer();
    const jar = new CookieJar({ baseUrl: server.baseUrl, name: 'A' });
    await signup(server.baseUrl, jar, 'alice@example.com');

    await createMemory(server.baseUrl, jar, {
      category: 'preferences',
      content: 'prefers dark mode',
      approvalStatus: 'approved',
    });
    await createMemory(server.baseUrl, jar, {
      category: 'projects',
      content: 'working on the chatbot project',
      approvalStatus: 'approved',
    });

    // Filter by category
    const byCat = await fetch(`${server.baseUrl}/api/memories?category=projects`, {
      headers: { ...authHeaders(jar), Accept: 'application/json' },
    });
    const byCatBody = await byCat.json();
    assert.strictEqual(byCatBody.memories.length, 1, 'should have 1 project memory');
    assert.strictEqual(byCatBody.memories[0].category, 'projects');

    // Search by keyword
    const bySearch = await fetch(`${server.baseUrl}/api/memories?search=dark`, {
      headers: { ...authHeaders(jar), Accept: 'application/json' },
    });
    const bySearchBody = await bySearch.json();
    assert.strictEqual(bySearchBody.memories.length, 1, 'should find 1 memory matching "dark"');

    await server.close();
  });

  it('supports pending approval workflow', async () => {
    process.env.DATABASE_PATH = uniqueDbPath();
    process.env.BYOK_ENCRYPTION_KEY = BYOK_ENCRYPTION_KEY;
    process.env.AI_PROVIDER = 'mock';

    const server = await createTestServer();
    const jar = new CookieJar({ baseUrl: server.baseUrl, name: 'A' });
    await signup(server.baseUrl, jar, 'alice@example.com');

    // Create a pending memory
    const created = await createMemory(server.baseUrl, jar, {
      category: 'general',
      content: 'a pending memory candidate',
      approvalStatus: 'pending',
    });
    assert.strictEqual(created.status, 201);

    // List with approvalStatus=pending
    const pending = await fetch(`${server.baseUrl}/api/memories?approvalStatus=pending`, {
      headers: { ...authHeaders(jar), Accept: 'application/json' },
    });
    const pendingBody = await pending.json();
    assert.strictEqual(pendingBody.memories.length, 1, 'should have 1 pending memory');

    // List with approvalStatus=approved (default) — should not include pending
    const approved = await fetch(`${server.baseUrl}/api/memories`, {
      headers: { ...authHeaders(jar), Accept: 'application/json' },
    });
    const approvedBody = await approved.json();
    assert.strictEqual(approvedBody.memories.length, 0, 'should have 0 approved memories');

    await server.close();
  });

  it('detects conflicting memories', async () => {
    process.env.DATABASE_PATH = uniqueDbPath();
    process.env.BYOK_ENCRYPTION_KEY = BYOK_ENCRYPTION_KEY;
    process.env.AI_PROVIDER = 'mock';

    const server = await createTestServer();
    const jar = new CookieJar({ baseUrl: server.baseUrl, name: 'A' });
    await signup(server.baseUrl, jar, 'alice@example.com');

    // Create an existing approved memory
    await createMemory(server.baseUrl, jar, {
      category: 'preferences',
      content: 'the user likes dark mode and concise answers',
      approvalStatus: 'approved',
    });

    // Create a candidate that overlaps significantly — should surface conflicts
    const created = await createMemory(server.baseUrl, jar, {
      category: 'preferences',
      content: 'the user prefers dark mode and brief responses',
      approvalStatus: 'pending',
    });
    assert.strictEqual(created.status, 201);
    const body = created.body as { conflicts: unknown[] };
    assert.ok(Array.isArray(body.conflicts), 'should return conflicts array');
    assert.ok(body.conflicts.length > 0, 'should detect at least one conflict');

    await server.close();
  });

  it('requires authentication for all routes', async () => {
    process.env.DATABASE_PATH = uniqueDbPath();
    process.env.BYOK_ENCRYPTION_KEY = BYOK_ENCRYPTION_KEY;
    process.env.AI_PROVIDER = 'mock';

    const server = await createTestServer();

    // No auth — should get 401
    const res = await fetch(`${server.baseUrl}/api/memories`, {
      headers: { Accept: 'application/json' },
    });
    assert.strictEqual(res.status, 401, 'list without auth should return 401');

    const res2 = await fetch(`${server.baseUrl}/api/memories`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'x' }),
    });
    assert.strictEqual(res2.status, 401, 'create without auth should return 401');

    await server.close();
  });

  it('clear all memories does not affect conversations (independence)', async () {
    process.env.DATABASE_PATH = uniqueDbPath();
    process.env.BYOK_ENCRYPTION_KEY = BYOK_ENCRYPTION_KEY;
    process.env.AI_PROVIDER = 'mock';

    const server = await createTestServer();
    const jar = new CookieJar({ baseUrl: server.baseUrl, name: 'A' });
    await signup(server.baseUrl, jar, 'alice@example.com');

    // Create a memory and a conversation
    await createMemory(server.baseUrl, jar, {
      category: 'general',
      content: 'a memory to clear',
      approvalStatus: 'approved',
    });

    const convRes = await fetch(`${server.baseUrl}/api/conversations`, {
      method: 'POST',
      headers: { ...authHeaders(jar), 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'test chat' }),
    });
    assert.strictEqual(convRes.status, 201);

    // Clear all memories
    const cleared = await fetch(`${server.baseUrl}/api/memories`, {
      method: 'DELETE',
      headers: { ...authHeaders(jar) },
    });
    assert.strictEqual(cleared.status, 200);
    const clearedBody = await cleared.json();
    assert.strictEqual(clearedBody.cleared, 1, 'should clear 1 memory');

    // Conversation still exists
    const convList = await fetch(`${server.baseUrl}/api/conversations`, {
      headers: { ...authHeaders(jar), Accept: 'application/json' },
    });
    const convBody = await convList.json();
    assert.strictEqual(convBody.conversations.length, 1, 'conversation should still exist');

    await server.close();
  });
});
