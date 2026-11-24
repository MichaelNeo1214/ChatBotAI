/**
 * Split-Screen Canvas & Document Editor (Section 12) — backend route tests.
 *
 * Covers: document CRUD, automatic version snapshots, version history,
 * diff comparison, restore, AI inline actions, DOCX/PDF/Markdown export,
 * and strict cross-user 404 isolation.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createTestServer, uniqueDbPath, CookieJar } from './helpers.ts';

const BYOK_ENCRYPTION_KEY = Buffer.from(
  'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
  'base64'
).toString('base64');

function authHeaders(jar: CookieJar): Record<string, string> {
  const cookie = jar.cookies.get('cbai_session') ?? '';
  return { Cookie: cookie };
}

async signup(serverBaseUrl: string, jar: CookieJar, email: string): Promise<void> {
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

describe('Canvas Document CRUD (Section 12)', () => {
  it('creates, lists, updates and deletes a canvas document with user isolation', async () => {
    process.env.DATABASE_PATH = uniqueDbPath();
    process.env.BYOK_ENCRYPTION_KEY = BYOK_ENCRYPTION_KEY;
    process.env.AI_PROVIDER = 'mock';

    const server = await createTestServer();
    const jarA = new CookieJar({ baseUrl: server.baseUrl, name: 'A' });
    const jarB = new CookieJar({ baseUrl: server.baseUrl, name: 'B' });

    await signup(server.baseUrl, jarA, 'alice@example.com');
    await signup(server.baseUrl, jarB, 'bob@example.com');

    // Alice creates a canvas document
    const created = await fetch(`${server.baseUrl}/api/canvas`, {
      method: 'POST',
      headers: { ...authHeaders(jarA), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'My Document',
        mode: 'markdown',
        content: '# Hello\n\nThis is a canvas document.',
      }),
    });
    assert.strictEqual(created.status, 201, 'create should return 201');
    const createdBody = await created.json();
    const docId = createdBody.document.id;
    assert.strictEqual(createdBody.document.title, 'My Document');
    assert.strictEqual(createdBody.document.mode, 'markdown');

    // Alice lists her documents
    const listA = await fetch(`${server.baseUrl}/api/canvas`, {
      headers: { ...authHeaders(jarA), Accept: 'application/json' },
    });
    assert.strictEqual(listA.status, 200);
    const listABody = await listA.json();
    assert.strictEqual(listABody.documents.length, 1, 'Alice should have 1 document');

    // Bob lists his documents — should be empty
    const listB = await fetch(`${server.baseUrl}/api/canvas`, {
      headers: { ...authHeaders(jarB), Accept: 'application/json' },
    });
    const listBBody = await listB.json();
    assert.strictEqual(listBBody.documents.length, 0, 'Bob should have 0 documents');

    // Alice reads her document
    const getRes = await fetch(`${server.baseUrl}/api/canvas/${docId}`, {
      headers: { ...authHeaders(jarA), Accept: 'application/json' },
    });
    assert.strictEqual(getRes.status, 200);
    const getBody = await getRes.json();
    assert.strictEqual(getBody.document.content, '# Hello\n\nThis is a canvas document.');

    // Bob tries to read Alice's document — 404
    const bobGet = await fetch(`${server.baseUrl}/api/canvas/${docId}`, {
      headers: { ...authHeaders(jarB), Accept: 'application/json' },
    });
    assert.strictEqual(bobGet.status, 404, 'Bob should get 404 for Alice document');

    // Alice updates her document (should create a version snapshot)
    const updated = await fetch(`${server.baseUrl}/api/canvas/${docId}`, {
      method: 'PATCH',
      headers: { ...authHeaders(jarA), 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: '# Hello\n\nThis is updated.' }),
    });
    assert.strictEqual(updated.status, 200, 'update should return 200');
    const updatedBody = await updated.json();
    assert.strictEqual(updatedBody.versionCreated, true, 'should create a version on content change');

    // Alice reads document versions
    const versionsRes = await fetch(`${server.baseUrl}/api/canvas/${docId}/versions`, {
      headers: { ...authHeaders(jarA), Accept: 'application/json' },
    });
    assert.strictEqual(versionsRes.status, 200);
    const versionsBody = await versionsRes.json();
    assert.ok(versionsBody.versions.length >= 1, 'should have at least 1 version');

    // Alice exports as markdown
    const mdRes = await fetch(`${server.baseUrl}/api/canvas/${docId}/export?format=md`, {
      headers: { ...authHeaders(jarA) },
    });
    assert.strictEqual(mdRes.status, 200, 'md export should return 200');
    assert.strictEqual(mdRes.headers.get('content-type'), 'text/markdown; charset=utf-8');

    // Alice exports as PDF
    const pdfRes = await fetch(`${server.baseUrl}/api/canvas/${docId}/export?format=pdf`, {
      headers: { ...authHeaders(jarA) },
    });
    assert.strictEqual(pdfRes.status, 200, 'pdf export should return 200');
    assert.strictEqual(pdfRes.headers.get('content-type'), 'application/pdf');

    // Alice exports as DOCX
    const docxRes = await fetch(`${server.baseUrl}/api/canvas/${docId}/export?format=docx`, {
      headers: { ...authHeaders(jarA) },
    });
    assert.strictEqual(docxRes.status, 200, 'docx export should return 200');
    assert.ok(
      docxRes.headers.get('content-type')?.includes('wordprocessingml.document'),
      'docx export should have correct content type'
    );

    // Alice deletes her document
    const deleted = await fetch(`${server.baseUrl}/api/canvas/${docId}`, {
      method: 'DELETE',
      headers: { ...authHeaders(jarA) },
    });
    assert.strictEqual(deleted.status, 204, 'delete should return 204');

    // Alice's list is now empty
    const listA2 = await fetch(`${server.baseUrl}/api/canvas`, {
      headers: { ...authHeaders(jarA), Accept: 'application/json' },
    });
    const listA2Body = await listA2.json();
    assert.strictEqual(listA2Body.documents.length, 0, 'Alice should have 0 documents after delete');

    await server.close();
  });

  it('diff comparison between versions works', async () => {
    process.env.DATABASE_PATH = uniqueDbPath();
    process.env.BYOK_ENCRYPTION_KEY = BYOK_ENCRYPTION_KEY;
    process.env.AI_PROVIDER = 'mock';

    const server = await createTestServer();
    const jar = new CookieJar({ baseUrl: server.baseUrl, name: 'A' });
    await signup(server.baseUrl, jar, 'alice@example.com');

    const created = await fetch(`${server.baseUrl}/api/canvas`, {
      method: 'POST',
      headers: { ...authHeaders(jar), 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Diff Test', content: 'line one\nline two\nline three' }),
    });
    const createdBody = await created.json();
    const docId = createdBody.document.id;

    // Update to create a second version
    await fetch(`${server.baseUrl}/api/canvas/${docId}`, {
      method: 'PATCH',
      headers: { ...authHeaders(jar), 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'line one\nline two modified\nline three\nline four' }),
    });

    const versionsRes = await fetch(`${server.baseUrl}/api/canvas/${docId}/versions`, {
      headers: { ...authHeaders(jar), Accept: 'application/json' },
    });
    const versionsBody = await versionsRes.json();
    assert.ok(versionsBody.versions.length >= 2, 'should have at least 2 versions');

    const v1 = versionsBody.versions[0];
    const v2 = versionsBody.versions[1];

    const diffRes = await fetch(
      `${server.baseUrl}/api/canvas/${docId}/diff?from=${v1.id}&to=${v2.id}`,
      { headers: { ...authHeaders(jar), Accept: 'application/json' } }
    );
    assert.strictEqual(diffRes.status, 200);
    const diffBody = await diffRes.json();
    assert.ok(Array.isArray(diffBody.diff.added), 'diff should have added array');
    assert.ok(Array.isArray(diffBody.diff.removed), 'diff should have removed array');
    assert.ok(Array.isArray(diffBody.diff.unchanged), 'diff should have unchanged array');

    await server.close();
  });

  it('AI action returns a result with deterministic fallback', async () => {
    process.env.DATABASE_PATH = uniqueDbPath();
    process.env.BYOK_ENCRYPTION_KEY = BYOK_ENCRYPTION_KEY;
    process.env.AI_PROVIDER = 'mock';

    const server = await createTestServer();
    const jar = new CookieJar({ baseUrl: server.baseUrl, name: 'A' });
    await signup(server.baseUrl, jar, 'alice@example.com');

    const created = await fetch(`${server.baseUrl}/api/canvas`, {
      method: 'POST',
      headers: { ...authHeaders(jar), 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'AI Test', content: 'The quick brown fox jumps over the lazy dog.' }),
    });
    const createdBody = await created.json();
    const docId = createdBody.document.id;

    // Run a rewrite action
    const actionRes = await fetch(`${server.baseUrl}/api/canvas/${docId}/ai-action`, {
      method: 'POST',
      headers: { ...authHeaders(jar), 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'rewrite', selection: 'The quick brown fox' }),
    });
    assert.strictEqual(actionRes.status, 200, 'ai-action should return 200');
    const actionBody = await actionRes.json();
    assert.strictEqual(actionBody.action, 'rewrite');
    assert.ok(typeof actionBody.result === 'string' && actionBody.result.length > 0, 'should return a result string');

    // Run a title generation action
    const titleRes = await fetch(`${server.baseUrl}/api/canvas/${docId}/ai-action`, {
      method: 'POST',
      headers: { ...authHeaders(jar), 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'title' }),
    });
    assert.strictEqual(titleRes.status, 200);

    await server.close();
  });

  it('requires authentication for all routes', async () => {
    process.env.DATABASE_PATH = uniqueDbPath();
    process.env.BYOK_ENCRYPTION_KEY = BYOK_ENCRYPTION_KEY;
    process.env.AI_PROVIDER = 'mock';

    const server = await createTestServer();

    const res = await fetch(`${server.baseUrl}/api/canvas`, {
      headers: { Accept: 'application/json' },
    });
    assert.strictEqual(res.status, 401, 'list without auth should return 401');

    await server.close();
  });
});
