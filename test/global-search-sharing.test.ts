/**
 * Global search and sharing / export (Sections 15.1 and 16).
 *
 * The server is closed once, at file level, so the run exits cleanly.
 */

import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { CookieJar, TestServer } from './helpers.ts';

process.env.DATABASE_PATH = path.join(tmpdir(), `chatbotai-search-share-${randomUUID()}.db`);
process.env.AI_PROVIDER = 'mock';
process.env.BYOK_ENCRYPTION_KEY = randomBytes(32).toString('base64');
process.env.CHAT_RATE_LIMIT_PER_OWNER = '1000';
process.env.CHAT_RATE_LIMIT_PER_IP = '1000';
process.env.PLATFORM_FREE_DAILY_MESSAGE_CAP = '1000';

const { CookieJar: Jar, createTestServer } = await import('./helpers.ts');

let server: TestServer;

before(async () => {
  server = await createTestServer();
});

after(async () => {
  await server.close();
});

let counter = 0;

async function account(label: string): Promise<CookieJar> {
  counter += 1;
  const jar = new Jar({ baseUrl: server.baseUrl, name: `${label}-${counter}` });
  const res = await jar.post('/api/auth/signup', {
    email: `${label}-${counter}@example.test`,
    name: `${label} tester`,
    password: 'password123',
  });
  assert.equal(res.status, 201, await res.text());
  return jar;
}

function expectStatus(res: Response, status: number, body: string) {
  assert.equal(res.status, status, body);
}

interface Message {
  id: string;
  role: string;
  content: string;
}

async function importChat(
  jar: CookieJar,
  title: string,
  messages: Array<{ role: 'user' | 'assistant'; content: string }>,
): Promise<{ id: string; messages: Message[] }> {
  const res = await jar.post('/api/chats/import', { title, messages });
  const text = await res.text();
  expectStatus(res, 201, text);
  const body = JSON.parse(text) as { conversation: { id: string } };
  const detail = (await (await jar.get(`/api/chats/${body.conversation.id}`)).json()) as {
    messages: Message[];
  };
  return { id: body.conversation.id, messages: detail.messages };
}

interface SearchHit {
  type: string;
  id: string;
  title: string;
  snippet: string;
  url: string;
}

interface SearchBody {
  query: string;
  hits: SearchHit[];
  counts: Record<string, number>;
  total: number;
}

describe('global search', () => {
  test('finds conversations and messages, and every scope has a count', async () => {
    const jar = await account('search');
    const seeded = await importChat(jar, 'Quarterly forecast review', [
      { role: 'user', content: 'What does the forecast say about runway?' },
      { role: 'assistant', content: 'The forecast puts runway at 18 months.' },
    ]);
    await importChat(jar, 'Unrelated notes', [{ role: 'user', content: 'Buy milk' }]);

    const res = await jar.get('/api/search/global?q=forecast');
    const text = await res.text();
    expectStatus(res, 200, text);
    const body = JSON.parse(text) as SearchBody;
    assert.ok(body.hits.length >= 2, 'title and message should both match');

    const types = new Set(body.hits.map((hit) => hit.type));
    assert.ok(types.has('conversations'));
    assert.ok(types.has('messages'));

    const conversationHit = body.hits.find((hit) => hit.type === 'conversations');
    assert.equal(conversationHit?.id, seeded.id);

    for (const scope of ['conversations', 'messages', 'files', 'projects', 'assistants', 'tasks', 'images']) {
      assert.equal(typeof body.counts[scope], 'number', `${scope} count`);
    }
  });

  test('type and date filters narrow the result set', async () => {
    const jar = await account('filter');
    await importChat(jar, 'Alpha report', [{ role: 'user', content: 'Alpha report body' }]);

    const onlyMessages = (await (await jar.get('/api/search/global?q=alpha&type=messages')).json()) as SearchBody;
    assert.ok(onlyMessages.hits.every((hit) => hit.type === 'messages'));
    assert.equal(onlyMessages.counts['messages'], 1, 'the searched scope reports its count');

    const future = new Date(Date.now() + 86_400_000).toISOString();
    const after = (await (await jar.get(`/api/search/global?q=alpha&dateFrom=${future}`)).json()) as SearchBody;
    assert.equal(after.hits.length, 0, 'nothing was created in the future');

    expectStatus(await jar.get('/api/search/global?q=alpha&type=bogus'), 400, 'unknown type');
  });

  test('tag filters and temporary chats', async () => {
    const jar = await account('tags');
    const chat = await importChat(jar, 'Tagged plan', [{ role: 'user', content: 'tagged content' }]);
    expectStatus(
      await jar.patch(`/api/chats/${chat.id}`, { tags: ['planning'] }),
      200,
      'tag the conversation',
    );

    const tagged = (await (await jar.get('/api/search/global?q=tagged&tags=planning')).json()) as SearchBody;
    assert.ok(tagged.hits.length > 0, 'tagged chat should match its tag');

    const otherTag = (await (await jar.get('/api/search/global?q=tagged&tags=finance')).json()) as SearchBody;
    assert.equal(otherTag.hits.length, 0, 'a different tag excludes it');

    const temporary = await jar.post('/api/chats', { temporary: true });
    expectStatus(temporary, 201, await temporary.clone().text());
    const temp = (await temporary.json()) as { conversation: { id: string } };
    await jar.post(`/api/chats/${temp.conversation.id}/messages`, { message: 'ephemeral pineapplez' });
    const search = (await (await jar.get('/api/search/global?q=pineapplez')).json()) as SearchBody;
    assert.ok(search.hits.every((hit) => hit.id !== temp.conversation.id), 'temporary chats stay out');
  });

  test('recent searches are recorded, listed and cleared', async () => {
    const jar = await account('history');
    await jar.get('/api/search/global?q=storedquery');

    const history = (await (await jar.get('/api/search/global/history')).json()) as {
      history: Array<{ id: string; query: string }>;
    };
    assert.ok(history.history.some((entry) => entry.query === 'storedquery'));

    const clear = await jar.delete('/api/search/global/history');
    expectStatus(clear, 200, await clear.clone().text());
    const cleared = (await (await jar.get('/api/search/global/history')).json()) as { history: unknown[] };
    assert.deepEqual(cleared.history, []);
  });

  test('another user\'s content is invisible', async () => {
    const first = await account('iso-search-a');
    const second = await account('iso-search-b');
    await importChat(second, 'Secret zebra memo', [{ role: 'user', content: 'zebra migration' }]);

    const result = (await (await first.get('/api/search/global?q=zebra')).json()) as SearchBody;
    assert.equal(result.hits.length, 0);
  });
});

describe('shares', () => {
  const PII = [
    'Contact me at jane.doe@example.com or +1 (415) 555-0142.',
    'Key sk-live-abcdef0123456789 and Bearer eyJhbGciOiJIUzI1NiJ9.token.',
    'Server 192.168.10.24 answered.',
  ].join(' ');

  test('a public share masks personal data and only the selected messages', async () => {
    const jar = await account('share-pii');
    const chat = await importChat(jar, 'Handoff notes', [
      { role: 'user', content: PII },
      { role: 'assistant', content: 'Noted, thanks.' },
    ]);

    const assistant = chat.messages.find((message) => message.role === 'assistant');
    assert.ok(assistant, 'assistant message exists');

    const created = await jar.post('/api/shares', {
      type: 'messages',
      conversationId: chat.id,
      messageIds: [assistant.id],
      redactPii: true,
    });
    const createdText = await created.text();
    expectStatus(created, 201, createdText);
    const share = (JSON.parse(createdText) as { share: { token: string } }).share;

    const read = await jar.get(`/api/shares/${share.token}`);
    expectStatus(read, 200, await read.clone().text());
    const body = (await read.json()) as {
      share: { type: string; redact_pii: boolean };
      messages: Array<{ content: string }>;
    };
    assert.equal(body.share.type, 'messages');
    assert.equal(body.share.redact_pii, true);
    assert.deepEqual(body.messages.map((message) => message.content), ['Noted, thanks.']);

    // A full conversation share keeps every message but scrubs the PII.
    const full = await jar.post('/api/shares', {
      type: 'conversation',
      conversationId: chat.id,
      redactPii: true,
    });
    const fullShare = ((await full.json()) as { share: { token: string } }).share;
    const fullBody = (await (await jar.get(`/api/shares/${fullShare.token}`)).json()) as {
      messages: Array<{ content: string }>;
    };
    const shared = fullBody.messages.map((message) => message.content).join(' ');
    assert.equal(fullBody.messages.length, 2);
    assert.doesNotMatch(shared, /jane\.doe@example\.com/);
    assert.doesNotMatch(shared, /415\) 555-0142/);
    assert.doesNotMatch(shared, /sk-live-abcdef/);
    assert.doesNotMatch(shared, /Bearer ey/);
    assert.doesNotMatch(shared, /192\.168\.10\.24/);
    assert.match(shared, /Noted, thanks/);
  });

  test('redaction can be turned off', async () => {
    const jar = await account('share-raw');
    const chat = await importChat(jar, 'Raw', [{ role: 'user', content: 'write to raw@example.com' }]);
    const created = await jar.post('/api/shares', {
      type: 'conversation',
      conversationId: chat.id,
      redactPii: false,
    });
    const token = ((await created.json()) as { share: { token: string } }).share.token;
    const body = (await (await jar.get(`/api/shares/${token}`)).json()) as {
      messages: Array<{ content: string }>;
    };
    assert.match(body.messages[0]?.content ?? '', /raw@example\.com/);
  });

  test('password protection, expiry and revocation', async () => {
    const jar = await account('share-lock');
    const chat = await importChat(jar, 'Locked', [{ role: 'user', content: 'members only' }]);

    expectStatus(
      await jar.post('/api/shares', {
        type: 'conversation',
        conversationId: chat.id,
        visibility: 'password_protected',
      }),
      400,
      'a protected share needs a password',
    );

    const created = await jar.post('/api/shares', {
      type: 'conversation',
      conversationId: chat.id,
      visibility: 'password_protected',
      password: 'open-sesame',
      expiresInHours: 24,
    });
    const text = await created.text();
    expectStatus(created, 201, text);
    const share = (JSON.parse(text) as { share: { token: string; expires_at: string | null } }).share;
    assert.ok(share.expires_at, 'expiry is stored');

    expectStatus(await jar.get(`/api/shares/${share.token}`), 401, 'password required');
    expectStatus(
      await jar.post(`/api/shares/${share.token}/verify`, { password: 'wrong' }),
      401,
      'wrong password',
    );
    expectStatus(
      await jar.post(`/api/shares/${share.token}/verify`, { password: 'open-sesame' }),
      200,
      'right password',
    );

    const read = await jar.get(`/api/shares/${share.token}?password=open-sesame`);
    expectStatus(read, 200, await read.clone().text());

    const list = (await (await jar.get('/api/shares')).json()) as {
      shares: Array<{ token: string }>;
    };
    assert.ok(list.shares.some((entry) => entry.token === share.token));

    expectStatus(await jar.delete(`/api/shares/${share.token}`), 204, 'revoke');
    expectStatus(await jar.get(`/api/shares/${share.token}`), 404, 'revoked link is gone');
  });

  test('projects and canvas documents can be shared read-only', async () => {
    const jar = await account('share-target');
    const projectRes = await jar.post('/api/projects', { name: 'Shared project' });
    const project = ((await projectRes.json()) as { project: { id: string } }).project;

    const projectShare = await jar.post('/api/shares', { type: 'project', projectId: project.id });
    const projectText = await projectShare.text();
    expectStatus(projectShare, 201, projectText);
    const projectToken = (JSON.parse(projectText) as { share: { token: string } }).share.token;
    const projectBody = (await (await jar.get(`/api/shares/${projectToken}`)).json()) as {
      project: { name: string };
      chats: unknown[];
      files: unknown[];
    };
    assert.equal(projectBody.project.name, 'Shared project');
    assert.deepEqual(projectBody.chats, []);
    assert.deepEqual(projectBody.files, []);

    const canvas = await jar.post('/api/canvas', {
      title: 'Architecture notes',
      mode: 'markdown',
      content: '# Plan\n\nContact ops@example.com',
    });
    const canvasText = await canvas.text();
    expectStatus(canvas, 201, canvasText);
    const document = (JSON.parse(canvasText) as { document: { id: string } }).document;

    const documentShare = await jar.post('/api/shares', { type: 'document', documentId: document.id });
    const documentText = await documentShare.text();
    expectStatus(documentShare, 201, documentText);
    const documentToken = (JSON.parse(documentText) as { share: { token: string } }).share.token;
    const documentBody = (await (await jar.get(`/api/shares/${documentToken}`)).json()) as {
      document: { title: string; content: string };
    };
    assert.equal(documentBody.document.title, 'Architecture notes');
    assert.doesNotMatch(documentBody.document.content, /ops@example\.com/);
  });

  test('a read-only project member cannot create a project share', async () => {
    const owner = await account('share-owner');
    const reader = await account('share-reader');
    const project = ((await (await owner.post('/api/projects', { name: 'No share' })).json()) as {
      project: { id: string };
    }).project;
    const readerId = ((await (await reader.get('/api/auth/me')).json()) as { user?: { id: string } }).user?.id;
    assert.ok(readerId, 'reader id');
    const invite = await owner.post(`/api/projects/${project.id}/members`, {
      userId: readerId,
      role: 'read_only',
    });
    expectStatus(invite, 201, await invite.clone().text());

    expectStatus(
      await reader.post('/api/shares', { type: 'project', projectId: project.id }),
      403,
      'read_only shares nothing',
    );
  });
});

describe('exports', () => {
  test('every format is downloadable and DOCX/CSV are real files', async () => {
    const jar = await account('export');
    const chat = await importChat(jar, 'Export me', [
      { role: 'user', content: 'hello there' },
      { role: 'assistant', content: 'general kenobi' },
    ]);

    for (const format of ['txt', 'markdown', 'json', 'html', 'pdf']) {
      const res = await jar.get(`/api/chats/${chat.id}/export?format=${format}`);
      expectStatus(res, 200, `${format} export`);
      assert.ok((await res.arrayBuffer()).byteLength > 0, `${format} has bytes`);
    }

    const docx = await jar.get(`/api/chats/${chat.id}/export?format=docx`);
    expectStatus(docx, 200, 'docx export');
    assert.match(docx.headers.get('content-type') ?? '', /wordprocessingml/);
    const docxBytes = Buffer.from(await docx.arrayBuffer());
    assert.equal(docxBytes.subarray(0, 2).toString('latin1'), 'PK', 'DOCX is a ZIP container');

    const csv = await jar.get(`/api/chats/${chat.id}/export?format=csv`);
    expectStatus(csv, 200, 'csv export');
    assert.match(csv.headers.get('content-type') ?? '', /text\/csv/);
    const csvText = await csv.text();
    assert.match(csvText, /role,content|user/);
    assert.match(csvText, /general kenobi/);

    expectStatus(await jar.get(`/api/chats/${chat.id}/export?format=xml`), 400, 'unknown format');
    expectStatus(await jar.get(`/api/chats/${chat.id}/attachments`), 404, 'no attachments to bundle');
  });

  test('bulk export bundles several conversations as a ZIP', async () => {
    const jar = await account('bulk');
    const first = await importChat(jar, 'Bulk one', [{ role: 'user', content: 'one' }]);
    const second = await importChat(jar, 'Bulk two', [{ role: 'user', content: 'two' }]);

    const res = await jar.post('/api/chats/bulk', {
      action: 'export',
      ids: [first.id, second.id],
      format: 'markdown',
    });
    expectStatus(res, 200, await res.clone().text());
    assert.match(res.headers.get('content-type') ?? '', /zip/);
    const bytes = Buffer.from(await res.arrayBuffer());
    assert.equal(bytes.subarray(0, 2).toString('latin1'), 'PK');
  });
});
