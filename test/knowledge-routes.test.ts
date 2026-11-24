import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { jar, readSse, uniqueDbPath, type CookieJar, type TestServer } from './helpers.ts';

/**
 * Slice 2.1 over HTTP: uploads, the file library, knowledge bases, and the
 * grounded answer. Includes the ownership boundary — a second account must not
 * be able to see, read, re-index or delete the first account's files.
 */
process.env.DATABASE_PATH = uniqueDbPath();
process.env.AI_PROVIDER = 'mock';

let server: TestServer;
let alice: CookieJar;
let bob: CookieJar;

const POLICY = [
  '# Refund policy',
  '',
  'The refund window is 30 days from delivery.',
  '',
  '## Exceptions',
  '',
  'Custom orders are non-refundable because they are made to order.',
].join('\n');

const base64 = (text: string): string => Buffer.from(text, 'utf8').toString('base64');

async function signUp(target: CookieJar, email: string): Promise<void> {
  const response = await target.post('/api/auth/signup', { email, password: 'correct horse battery', name: 'Tester' });
  assert.ok(response.status === 201 || response.status === 200, `signup failed: ${response.status}`);
}

interface UploadBody {
  file: { id: string; filename: string; page_count: number | null; parse_status: string };
  document: { id: string; chunk_count: number } | null;
  chunk_count: number;
  page_count: number;
  notes: string[];
}

async function upload(
  target: CookieJar,
  body: Record<string, unknown>,
): Promise<Response> {
  return target.post('/api/knowledge/files', body);
}

before(async () => {
  const { createTestServer } = await import('./helpers.ts');
  server = await createTestServer();

  alice = jar({ baseUrl: server.baseUrl, name: 'alice' });
  bob = jar({ baseUrl: server.baseUrl, name: 'bob' });

  await signUp(alice, 'alice@example.com');
  await signUp(bob, 'bob@example.com');
});

after(async () => {
  await server?.close();
});

describe('knowledge upload', () => {
  it('requires a session', async () => {
    const anonymous = jar({ baseUrl: server.baseUrl, name: 'anonymous' });
    const response = await anonymous.post('/api/knowledge/files', {
      filename: 'policy.md',
      content: base64(POLICY),
    });
    assert.equal(response.status, 401);
  });

  it('scans, extracts, chunks and indexes an upload', async () => {
    const response = await upload(alice, {
      filename: 'policy.md',
      mimeType: 'text/markdown',
      content: base64(POLICY),
    });

    assert.equal(response.status, 201);
    const body = (await response.json()) as UploadBody;

    assert.equal(body.file.filename, 'policy.md');
    assert.equal(body.file.parse_status, 'completed');
    assert.equal(body.page_count, 1);
    assert.ok(body.chunk_count > 0, 'the document should produce chunks');
    assert.equal(body.document?.chunk_count, body.chunk_count);
    assert.equal(body.notes[0], undefined);
  });

  it('rejects an unsupported type before storing anything', async () => {
    const response = await upload(alice, { filename: 'setup.exe', content: base64('MZ') });
    assert.equal(response.status, 400);
    const body = (await response.json()) as { error: { code: string } };
    assert.equal(body.error.code, 'unsupported_type');
  });

  it('rejects a MIME mismatch', async () => {
    const response = await upload(alice, {
      filename: 'policy.pdf',
      mimeType: 'text/html',
      content: base64('%PDF-1.4'),
    });
    assert.equal(response.status, 400);
    const body = (await response.json()) as { error: { code: string } };
    assert.equal(body.error.code, 'mime_mismatch');
  });

  it('refuses the EICAR test file', async () => {
    const eicar = ['X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR', '-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*'].join('');
    const response = await upload(alice, { filename: 'sample.txt', content: base64(eicar) });

    assert.equal(response.status, 400);
    const body = (await response.json()) as { error: { code: string } };
    assert.equal(body.error.code, 'infected_file');
  });

  it('rejects malformed base64', async () => {
    const response = await upload(alice, { filename: 'notes.txt', content: 'not base64!!' });
    assert.equal(response.status, 400);
  });

  it('keeps an expiration window when one is requested', async () => {
    const response = await upload(alice, {
      filename: 'temporary.md',
      content: base64('# Temporary\n\nThis note expires.'),
      expiresInHours: 6,
    });

    assert.equal(response.status, 201);
    const body = (await response.json()) as { file: { expires_at: string | null } };
    assert.ok(body.file.expires_at !== null);
    assert.ok(Date.parse(body.file.expires_at) > Date.now());
  });

  it('rejects an out-of-range expiration', async () => {
    const response = await upload(alice, {
      filename: 'forever.md',
      content: base64('x'),
      expiresInHours: 100_000,
    });
    assert.equal(response.status, 400);
  });
});

describe('file library', () => {
  it('lists the caller’s files without leaking storage keys', async () => {
    const response = await alice.get('/api/knowledge/files');
    assert.equal(response.status, 200);

    const body = (await response.json()) as { files: Record<string, unknown>[] };
    assert.ok(body.files.length >= 1);
    assert.ok(body.files.some((file) => file['filename'] === 'policy.md'));
    assert.doesNotMatch(JSON.stringify(body), /storage_key|sha256_hash/);
  });

  it('previews page-level text', async () => {
    const list = (await (await alice.get('/api/knowledge/files')).json()) as {
      files: { id: string; filename: string }[];
    };
    const policy = list.files.find((file) => file.filename === 'policy.md');
    assert.ok(policy);

    const response = await alice.get(`/api/knowledge/files/${policy.id}/preview`);
    assert.equal(response.status, 200);

    const body = (await response.json()) as { pages: { page: number; label: string; text: string }[] };
    assert.equal(body.pages.length, 1);
    // A plain-text file has no pagination, so its single unit is the document.
    assert.equal(body.pages[0]?.label, 'Document');
    assert.match(body.pages[0]?.text ?? '', /refund window is 30 days/);
  });

  it('re-processes an existing file', async () => {
    const list = (await (await alice.get('/api/knowledge/files')).json()) as {
      files: { id: string; filename: string }[];
    };
    const policy = list.files.find((file) => file.filename === 'policy.md');
    assert.ok(policy);

    const response = await alice.post(`/api/knowledge/files/${policy.id}/reprocess`);
    assert.equal(response.status, 200);
    const body = (await response.json()) as { chunk_count: number; documents: number };
    assert.ok(body.chunk_count > 0);
    assert.equal(body.documents, 1);
  });
});

describe('knowledge bases', () => {
  it('creates a base and reports its size', async () => {
    const created = await alice.post('/api/knowledge/bases', { name: 'Work notes', description: 'Team docs' });
    assert.equal(created.status, 201);

    const createdBody = (await created.json()) as { base: { id: string; name: string; document_count: number } };
    assert.equal(createdBody.base.name, 'Work notes');
    assert.equal(createdBody.base.document_count, 0);

    const list = (await (await alice.get('/api/knowledge/bases')).json()) as {
      bases: { name: string; document_count: number; chunk_count: number }[];
    };
    const auto = list.bases.find((base) => base.name === 'My files');
    assert.ok(auto, 'the default base is created on first upload');
    assert.ok(auto.document_count >= 1);
    assert.ok(auto.chunk_count > 0);
  });

  it('renames a base and rejects an empty patch', async () => {
    const list = (await (await alice.get('/api/knowledge/bases')).json()) as { bases: { id: string; name: string }[] };
    const work = list.bases.find((base) => base.name === 'Work notes');
    assert.ok(work);

    const renamed = await alice.patch(`/api/knowledge/bases/${work.id}`, { name: 'Work docs' });
    assert.equal(renamed.status, 200);
    assert.equal(((await renamed.json()) as { base: { name: string } }).base.name, 'Work docs');

    const empty = await alice.patch(`/api/knowledge/bases/${work.id}`, {});
    assert.equal(empty.status, 400);
  });

  it('attaches an existing file to another base and reuses the attachment', async () => {
    const list = (await (await alice.get('/api/knowledge/files')).json()) as {
      files: { id: string; filename: string }[];
    };
    const policy = list.files.find((file) => file.filename === 'policy.md');
    assert.ok(policy);

    const bases = (await (await alice.get('/api/knowledge/bases')).json()) as { bases: { id: string; name: string }[] };
    const work = bases.bases.find((base) => base.name === 'Work docs');
    assert.ok(work);

    const first = await alice.post(`/api/knowledge/bases/${work.id}/documents`, { fileId: policy.id });
    assert.equal(first.status, 201);
    const firstBody = (await first.json()) as { chunk_count: number; reused: boolean };
    assert.ok(firstBody.chunk_count > 0);
    assert.equal(firstBody.reused, false);

    const second = await alice.post(`/api/knowledge/bases/${work.id}/documents`, { fileId: policy.id });
    assert.equal(second.status, 200);
    assert.equal(((await second.json()) as { reused: boolean }).reused, true);

    const documents = (await (await alice.get(`/api/knowledge/bases/${work.id}/documents`)).json()) as {
      documents: { id: string; filename: string; index_status: string }[];
    };
    assert.equal(documents.documents.length, 1);
    assert.equal(documents.documents[0]?.index_status, 'indexed');

    const reindexed = await alice.post(
      `/api/knowledge/bases/${work.id}/documents/${documents.documents[0]?.id}/reindex`,
    );
    assert.equal(reindexed.status, 200);

    const removed = await alice.delete(`/api/knowledge/bases/${work.id}/documents/${documents.documents[0]?.id}`);
    assert.equal(removed.status, 204);
  });

  it('deletes a base', async () => {
    const created = await alice.post('/api/knowledge/bases', { name: 'Scratch' });
    const { base } = (await created.json()) as { base: { id: string } };

    assert.equal((await alice.delete(`/api/knowledge/bases/${base.id}`)).status, 204);
    assert.equal((await alice.delete(`/api/knowledge/bases/${base.id}`)).status, 404);
  });
});

describe('grounded ask', () => {
  it('streams an answer with citations from the retrieved chunks', async () => {
    const response = await alice.post('/api/knowledge/ask', { question: 'How long is the refund window?' });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') ?? '', /text\/event-stream/);

    const events = await readSse(response);
    const names = events.map(([name]) => name);
    assert.equal(names[0], 'meta');
    assert.equal(names[names.length - 1], 'done');

    const meta = events.find(([name]) => name === 'meta')?.[1] as { citations: { n: number; documentName: string }[] };
    assert.ok(meta.citations.length > 0, 'the relevant document should be retrieved');
    assert.equal(meta.citations[0]?.documentName, 'policy.md');

    const done = events.find(([name]) => name === 'done')?.[1] as {
      content: string;
      citations: { n: number }[];
    };
    assert.ok(done.content.length > 0);
    // Only sources the answer referenced may come back as citations.
    for (const citation of done.citations) {
      assert.ok(meta.citations.some((source) => source.n === citation.n));
    }
  });

  it('answers honestly when the library holds nothing relevant', async () => {
    const response = await bob.post('/api/knowledge/ask', { question: 'How long is the refund window?' });
    const events = await readSse(response);

    const meta = events.find(([name]) => name === 'meta')?.[1] as { citations: unknown[] };
    assert.deepEqual(meta.citations, [], 'another account’s chunks must not be retrieved');

    const done = events.find(([name]) => name === 'done')?.[1] as { content: string; citations: unknown[] };
    assert.match(done.content, /could not find anything/i);
    assert.deepEqual(done.citations, []);
  });

  it('rejects an empty question and a foreign knowledge base', async () => {
    const empty = await alice.post('/api/knowledge/ask', { question: '   ' });
    assert.equal(empty.status, 400);

    const bases = (await (await alice.get('/api/knowledge/bases')).json()) as { bases: { id: string }[] };
    const foreign = await bob.post('/api/knowledge/ask', {
      question: 'anything',
      knowledgeBaseId: bases.bases[0]?.id,
    });
    assert.equal(foreign.status, 404);
  });
});

describe('ownership isolation', () => {
  it('hides another account’s files, previews and deletions', async () => {
    const list = (await (await alice.get('/api/knowledge/files')).json()) as {
      files: { id: string; filename: string }[];
    };
    const policy = list.files.find((file) => file.filename === 'policy.md');
    assert.ok(policy);

    const bobList = (await (await bob.get('/api/knowledge/files')).json()) as { files: unknown[] };
    assert.deepEqual(bobList.files, []);

    assert.equal((await bob.get(`/api/knowledge/files/${policy.id}/preview`)).status, 404);
    assert.equal((await bob.post(`/api/knowledge/files/${policy.id}/reprocess`)).status, 404);
    assert.equal((await bob.delete(`/api/knowledge/files/${policy.id}`)).status, 404);

    // Still there for its owner.
    assert.equal((await alice.get(`/api/knowledge/files/${policy.id}/preview`)).status, 200);
  });

  it('hides another account’s bases', async () => {
    const bobBases = (await (await bob.get('/api/knowledge/bases')).json()) as { bases: unknown[] };
    assert.deepEqual(bobBases.bases, []);

    const aliceBases = (await (await alice.get('/api/knowledge/bases')).json()) as { bases: { id: string }[] };
    assert.equal((await bob.patch(`/api/knowledge/bases/${aliceBases.bases[0]?.id}`, { name: 'stolen' })).status, 404);
    assert.equal((await bob.delete(`/api/knowledge/bases/${aliceBases.bases[0]?.id}`)).status, 404);
  });

  it('deletes a file for its owner only', async () => {
    const created = await upload(alice, { filename: 'throwaway.md', content: base64('# Throwaway\n\nNothing here.') });
    const { file } = (await created.json()) as { file: { id: string } };

    assert.equal((await alice.delete(`/api/knowledge/files/${file.id}`)).status, 204);
    assert.equal((await alice.get(`/api/knowledge/files/${file.id}/preview`)).status, 404);
  });
});

describe('storage diagnostics', () => {
  it('reports the database path and whether it is durable', async () => {
    const response = await fetch(`${server.baseUrl}/api/storage`);
    assert.equal(response.status, 200);

    const body = (await response.json()) as {
      storage: { durable: boolean; path: string; reason: string; remedy: string | null };
    };
    // This suite runs on a temp database, so the report must say so.
    assert.equal(body.storage.durable, false);
    assert.match(body.storage.reason, /temporary/i);
    assert.match(body.storage.remedy ?? '', /DATABASE_PATH/);
    assert.doesNotMatch(JSON.stringify(body), /password|api[_-]?key/i);
  });
});
