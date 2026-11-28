/**
 * Split-Screen Canvas & Document Editor (Section 12) — backend tests.
 *
 * Covers document CRUD with snapshots, sequential version numbering, diff,
 * restore (including the restore snapshot), inline AI actions and document
 * generators, DOCX/PDF/Markdown export, validation, and strict cross-user
 * isolation.
 */

import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { createTestServer, uniqueDbPath, CookieJar } from './helpers.ts';

process.env.DATABASE_PATH = uniqueDbPath();
process.env.AI_PROVIDER = 'mock';
process.env.BYOK_ENCRYPTION_KEY = Buffer.from(
  'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
  'base64',
).toString('base64');

let emailCounter = 0;
function nextEmail(prefix: string): string {
  emailCounter += 1;
  return `${prefix}${emailCounter}@example.com`;
}

async function signup(baseUrl: string, jar: CookieJar, prefix = 'canvas'): Promise<void> {
  const res = await jar.post('/api/auth/signup', {
    email: nextEmail(prefix),
    name: 'Canvas Tester',
    password: 'password123',
  });
  assert.strictEqual(res.status, 201, 'signup should succeed');
}

/** Servers are closed once the file finishes; a listener left open hangs the run. */
const openServers: Array<{ close(): Promise<void> }> = [];

async function testServer() {
  const server = await createTestServer();
  openServers.push(server);
  return server;
}

after(async () => {
  await Promise.all(openServers.map((server) => server.close()));
});

interface CanvasDoc {
  id: string;
  title: string;
  mode: 'richtext' | 'markdown' | 'code';
  language: string | null;
  content: string;
  conversation_id: string | null;
  created_at: string;
  updated_at: string;
}

interface CanvasVersion {
  id: string;
  document_id: string;
  version_number: number;
  title: string;
  content: string;
  change_summary: string | null;
}

async function createDocument(
  jar: CookieJar,
  body: Record<string, unknown>,
): Promise<CanvasDoc> {
  const res = await jar.post('/api/canvas', body);
  assert.strictEqual(res.status, 201, 'create should return 201');
  const parsed = (await res.json()) as { document: CanvasDoc };
  return parsed.document;
}

describe('Canvas documents (Section 12)', () => {
  it('creates a document with an initial version, lists, searches, updates and deletes it', async () => {
    const server = await testServer();
    const alice = new CookieJar({ baseUrl: server.baseUrl, name: 'alice' });
    const bob = new CookieJar({ baseUrl: server.baseUrl, name: 'bob' });
    await signup(server.baseUrl, alice, 'doc');
    await signup(server.baseUrl, bob, 'doc');

    const doc = await createDocument(alice, {
      title: 'Release notes',
      mode: 'markdown',
      content: '# Release\n\nFirst draft.',
    });
    assert.strictEqual(doc.title, 'Release notes');
    assert.strictEqual(doc.mode, 'markdown');
    assert.strictEqual(doc.content, '# Release\n\nFirst draft.');

    const versions = (await (await alice.get(`/api/canvas/${doc.id}/versions`)).json()) as {
      versions: CanvasVersion[];
    };
    assert.strictEqual(versions.versions.length, 1, 'creation records version 1');
    assert.strictEqual(versions.versions[0]!.version_number, 1);
    assert.strictEqual(versions.versions[0]!.change_summary, 'created');

    const list = (await (await alice.get('/api/canvas')).json()) as {
      documents: CanvasDoc[];
      total: number;
    };
    assert.strictEqual(list.documents.length, 1);
    assert.strictEqual(list.total, 1);

    const search = (await (await alice.get('/api/canvas?search=Release')).json()) as {
      documents: CanvasDoc[];
    };
    assert.strictEqual(search.documents.length, 1);
    const miss = (await (await alice.get('/api/canvas?search=zzz')).json()) as {
      documents: CanvasDoc[];
    };
    assert.strictEqual(miss.documents.length, 0);

    const bobList = (await (await bob.get('/api/canvas')).json()) as { documents: CanvasDoc[] };
    assert.strictEqual(bobList.documents.length, 0, 'documents are per user');
    assert.strictEqual((await bob.get(`/api/canvas/${doc.id}`)).status, 404);
    assert.strictEqual(
      (await bob.patch(`/api/canvas/${doc.id}`, { content: 'hijacked' })).status,
      404,
    );
    assert.strictEqual((await bob.delete(`/api/canvas/${doc.id}`)).status, 404);
    assert.strictEqual((await bob.get(`/api/canvas/${doc.id}/versions`)).status, 404);
    assert.strictEqual((await bob.get(`/api/canvas/${doc.id}/export?format=md`)).status, 404);

    const updated = await alice.patch(`/api/canvas/${doc.id}`, {
      title: 'Release notes v2',
      content: '# Release\n\nSecond draft.',
    });
    assert.strictEqual(updated.status, 200);
    const updatedBody = (await updated.json()) as {
      document: CanvasDoc;
      versionCreated: boolean;
    };
    assert.strictEqual(updatedBody.versionCreated, true);
    assert.strictEqual(updatedBody.document.title, 'Release notes v2');

    // A title-only change does not create a version.
    const renamed = await alice.patch(`/api/canvas/${doc.id}`, { title: 'Release notes final' });
    const renamedBody = (await renamed.json()) as { versionCreated: boolean };
    assert.strictEqual(renamedBody.versionCreated, false);

    const deleted = await alice.delete(`/api/canvas/${doc.id}`);
    assert.strictEqual(deleted.status, 204);
    assert.strictEqual((await alice.get(`/api/canvas/${doc.id}`)).status, 404);
  });

  it('numbers versions sequentially across several edits and restores them', async () => {
    const server = await testServer();
    const alice = new CookieJar({ baseUrl: server.baseUrl, name: 'alice' });
    await signup(server.baseUrl, alice, 'versions');

    const doc = await createDocument(alice, {
      title: 'Draft',
      content: 'line one',
    });

    await alice.patch(`/api/canvas/${doc.id}`, { content: 'line one\nline two' });
    await alice.patch(`/api/canvas/${doc.id}`, { content: 'line one\nline two\nline three' });

    const versionsRes = await alice.get(`/api/canvas/${doc.id}/versions`);
    const versionsBody = (await versionsRes.json()) as { versions: CanvasVersion[] };
    const numbers = versionsBody.versions.map((version) => version.version_number);
    assert.deepStrictEqual(numbers, [1, 2, 3], 'each edit gets a new number, no collisions');
    assert.strictEqual(versionsBody.versions[2]!.content, 'line one\nline two\nline three');

    const restored = await alice.post(
      `/api/canvas/${doc.id}/restore/${versionsBody.versions[0]!.id}`,
    );
    assert.strictEqual(restored.status, 200);
    const restoredBody = (await restored.json()) as { document: CanvasDoc };
    assert.strictEqual(restoredBody.document.content, 'line one');

    const afterRestore = (await (await alice.get(`/api/canvas/${doc.id}/versions`)).json()) as {
      versions: CanvasVersion[];
    };
    assert.strictEqual(afterRestore.versions.length, 4, 'the restore is recorded as a version');
    assert.match(String(afterRestore.versions[3]!.change_summary), /restored/i);

    const foreign = await alice.post(`/api/canvas/${doc.id}/restore/${'missing-version'}`);
    assert.strictEqual(foreign.status, 404);
  });

  it('diffs two versions', async () => {
    const server = await testServer();
    const alice = new CookieJar({ baseUrl: server.baseUrl, name: 'alice' });
    await signup(server.baseUrl, alice, 'diff');

    const doc = await createDocument(alice, {
      title: 'Diff',
      content: 'alpha\nbravo\ncharlie',
    });
    await alice.patch(`/api/canvas/${doc.id}`, { content: 'alpha\nbravo changed\ncharlie\ndelta' });

    const versions = (await (await alice.get(`/api/canvas/${doc.id}/versions`)).json()) as {
      versions: CanvasVersion[];
    };
    const from = versions.versions[0]!;
    const to = versions.versions[1]!;

    const diff = (await (
      await alice.get(`/api/canvas/${doc.id}/diff?from=${from.id}&to=${to.id}`)
    ).json()) as { diff: { added: string[]; removed: string[]; unchanged: string[] } };
    assert.ok(diff.diff.added.includes('delta'));
    assert.ok(diff.diff.removed.includes('bravo'));
    assert.ok(diff.diff.unchanged.includes('alpha'));
    assert.ok(diff.diff.unchanged.includes('charlie'));

    const numeric = await alice.get(`/api/canvas/${doc.id}/diff?from=1&to=2`);
    assert.strictEqual(numeric.status, 200, 'version numbers work as well as ids');

    const missing = await alice.get(`/api/canvas/${doc.id}/diff?from=99&to=100`);
    assert.strictEqual(missing.status, 400);
  });

  it('runs inline AI actions and document generators', async () => {
    const server = await testServer();
    const alice = new CookieJar({ baseUrl: server.baseUrl, name: 'alice' });
    await signup(server.baseUrl, alice, 'ai');

    const doc = await createDocument(alice, {
      title: 'AI',
      content: 'The quick brown fox jumps over the lazy dog. It was very fast.',
    });

    for (const action of ['rewrite', 'expand', 'shorten', 'fix_grammar', 'improve_clarity']) {
      const res = await alice.post(`/api/canvas/${doc.id}/ai-action`, {
        action,
        selection: 'The quick brown fox',
      });
      assert.strictEqual(res.status, 200, `${action} should answer`);
      const body = (await res.json()) as { result: string; action: string };
      assert.strictEqual(body.action, action);
      assert.ok(typeof body.result === 'string' && body.result.length > 0);
    }

    const tone = await alice.post(`/api/canvas/${doc.id}/ai-action`, {
      action: 'change_tone',
      selection: 'The quick brown fox',
      tone: 'formal',
    });
    assert.strictEqual(tone.status, 200);

    for (const action of ['outline', 'title', 'summary']) {
      const res = await alice.post(`/api/canvas/${doc.id}/ai-action`, { action });
      assert.strictEqual(res.status, 200, `${action} generator should answer`);
    }

    const bad = await alice.post(`/api/canvas/${doc.id}/ai-action`, { action: 'explode' });
    assert.strictEqual(bad.status, 400);
    const bob = new CookieJar({ baseUrl: server.baseUrl, name: 'bob' });
    await signup(server.baseUrl, bob, 'ai');
    assert.strictEqual(
      (await bob.post(`/api/canvas/${doc.id}/ai-action`, { action: 'rewrite' })).status,
      404,
    );
  });

  it('exports Markdown, PDF and DOCX', async () => {
    const server = await testServer();
    const alice = new CookieJar({ baseUrl: server.baseUrl, name: 'alice' });
    await signup(server.baseUrl, alice, 'export');

    const doc = await createDocument(alice, {
      title: 'Quarterly Report',
      content: '# Quarterly Report\n\n- revenue up\n- churn down',
    });

    const md = await alice.get(`/api/canvas/${doc.id}/export?format=md`);
    assert.strictEqual(md.status, 200);
    assert.strictEqual(md.headers.get('content-type'), 'text/markdown; charset=utf-8');
    assert.match(md.headers.get('content-disposition') ?? '', /Quarterly-Report\.md/);
    assert.match(await md.text(), /revenue up/);

    const pdf = await alice.get(`/api/canvas/${doc.id}/export?format=pdf`);
    assert.strictEqual(pdf.status, 200);
    assert.strictEqual(pdf.headers.get('content-type'), 'application/pdf');
    const pdfBytes = new Uint8Array(await pdf.arrayBuffer());
    assert.strictEqual(Buffer.from(pdfBytes.slice(0, 4)).toString('latin1'), '%PDF');

    const docx = await alice.get(`/api/canvas/${doc.id}/export?format=docx`);
    assert.strictEqual(docx.status, 200);
    assert.match(
      docx.headers.get('content-type') ?? '',
      /wordprocessingml\.document/,
    );
    const docxBytes = new Uint8Array(await docx.arrayBuffer());
    assert.strictEqual(Buffer.from(docxBytes.slice(0, 2)).toString('latin1'), 'PK');

    const bad = await alice.get(`/api/canvas/${doc.id}/export?format=exe`);
    assert.strictEqual(bad.status, 400);
  });

  it('validates input and requires authentication', async () => {
    const server = await testServer();
    assert.strictEqual((await fetch(`${server.baseUrl}/api/canvas`)).status, 401);
    assert.strictEqual(
      (
        await fetch(`${server.baseUrl}/api/canvas`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ content: 'x' }),
        })
      ).status,
      401,
    );

    const alice = new CookieJar({ baseUrl: server.baseUrl, name: 'alice' });
    await signup(server.baseUrl, alice, 'validate');

    assert.strictEqual((await alice.post('/api/canvas', { mode: 'slides' })).status, 400);
    assert.strictEqual((await alice.post('/api/canvas', { title: 7 })).status, 400);
    assert.strictEqual((await alice.post('/api/canvas', { content: 7 })).status, 400);
    assert.strictEqual(
      (await alice.post('/api/canvas', { content: 'x'.repeat(200_001) })).status,
      400,
    );

    const doc = await createDocument(alice, { title: 'Valid', content: 'ok' });
    assert.strictEqual((await alice.patch(`/api/canvas/${doc.id}`, { content: 5 })).status, 400);
    assert.strictEqual(
      (await alice.patch(`/api/canvas/not-a-doc`, { content: 'x' })).status,
      404,
    );
    assert.strictEqual((await alice.get('/api/canvas/not-a-doc')).status, 404);
  });
});
