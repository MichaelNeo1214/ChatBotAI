import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

/**
 * The durable mirror.
 *
 * On Vercel the engine's SQLite file lives in /tmp, which is per-instance.
 * Without a mirror a cold start begins with an empty database, so accounts and
 * conversations disappear — the reported "chats vanish after I close the
 * browser" bug. These tests run the real libSQL HTTP pipeline against a local
 * server that behaves like Turso: one row, one blob, nothing else.
 */
const directory = mkdtempSync(path.join(os.tmpdir(), 'cbai-durable-test-'));
const databasePath = path.join(directory, 'chatbotai.db');

let server: Server;
let endpoint = '';
let stored: Buffer | undefined;
let upserts = 0;

function pipelineResponse(sql: string, args: Array<{ type: string; base64?: string }>) {
  if (/^\s*CREATE TABLE/i.test(sql)) {
    return { type: 'ok', response: { type: 'execute', result: { cols: [], rows: [] } } };
  }
  if (/^\s*SELECT data/i.test(sql)) {
    const rows = stored === undefined
      ? []
      : [[{ type: 'blob', base64: stored.toString('base64') }, { type: 'text', value: 'now' }]];
    return { type: 'ok', response: { type: 'execute', result: { cols: [{ name: 'data' }], rows } } };
  }
  if (/^\s*INSERT INTO cbai_db_snapshot/i.test(sql)) {
    const blob = args[0];
    if (blob?.base64 !== undefined) {
      stored = Buffer.from(blob.base64, 'base64');
      upserts++;
    }
    return { type: 'ok', response: { type: 'execute', result: { cols: [], rows: [] } } };
  }
  return { type: 'error', error: { message: `unexpected statement: ${sql.slice(0, 40)}` } };
}

before(async () => {
  server = createServer((req, res) => {
    if (req.method !== 'POST' || req.url !== '/v2/pipeline') {
      res.statusCode = 404;
      res.end();
      return;
    }
    if (req.headers.authorization !== 'Bearer test-token') {
      res.statusCode = 401;
      res.end('unauthorized');
      return;
    }
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const payload = JSON.parse(body) as {
        requests: Array<{ type: string; stmt?: { sql: string; args?: Array<{ type: string; base64?: string }> } }>;
      };
      const results = payload.requests.map((request) =>
        request.type === 'execute' && request.stmt !== undefined
          ? pipelineResponse(request.stmt.sql, request.stmt.args ?? [])
          : { type: 'ok', response: { type: 'close' } },
      );
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ results }));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
});

describe('durable mirror configuration', () => {
  it('is a no-op when no credentials are set', async () => {
    delete process.env.TURSO_DATABASE_URL;
    delete process.env.TURSO_AUTH_TOKEN;
    const durable = await import('../src/db/durable.ts');
    durable.resetDurableMirrorState();
    assert.equal(durable.durableMirrorConfigured(), false);
    assert.equal(await durable.ensureDurableRestored(path.join(directory, 'unused.db')), false);
    assert.equal(await durable.flushPersist(), false);
  });

  it('accepts libsql:// and translates it to https://', async () => {
    const durable = await import('../src/db/durable.ts');
    process.env.TURSO_DATABASE_URL = 'libsql://example-db.turso.io';
    process.env.TURSO_AUTH_TOKEN = 'test-token';
    assert.equal(durable.tursoConfig()?.baseUrl, 'https://example-db.turso.io');
    // A plain http endpoint is kept, which is what the local test server uses.
    process.env.TURSO_DATABASE_URL = endpoint;
    assert.equal(durable.tursoConfig()?.baseUrl, endpoint);
  });
});

describe('restore before the engine opens the database', () => {
  it('writes the cloud snapshot to the local path', async () => {
    stored = Buffer.from('SQLite format 3\u0000pretend database');
    upserts = 0;
    process.env.TURSO_DATABASE_URL = endpoint;
    process.env.TURSO_AUTH_TOKEN = 'test-token';

    const durable = await import('../src/db/durable.ts');
    durable.resetDurableMirrorState();

    const target = path.join(directory, 'restored.db');
    const restored = await durable.ensureDurableRestored(target);
    assert.equal(restored, true);
    assert.deepEqual(readFileSync(target), stored);
    assert.equal(durable.durableMirrorInfo().restored, true);
  });

  it('never overwrites a database this instance already has', async () => {
    const durable = await import('../src/db/durable.ts');
    durable.resetDurableMirrorState();

    const target = path.join(directory, 'already-here.db');
    const ownBytes = Buffer.from('SQLite format 3\u0000newer local state');
    writeFileSync(target, ownBytes);
    stored = Buffer.from('SQLite format 3\u0000stale snapshot');

    const restored = await durable.ensureDurableRestored(target);
    assert.equal(restored, false);
    assert.deepEqual(readFileSync(target), ownBytes, 'local writes must win over a stale snapshot');
  });
});

describe('persist after a write', () => {
  it('uploads a real SQLite file as a blob', async () => {
    process.env.DATABASE_PATH = databasePath;
    process.env.TURSO_DATABASE_URL = endpoint;
    process.env.TURSO_AUTH_TOKEN = 'test-token';
    process.env.AI_PROVIDER = 'mock';

    const durable = await import('../src/db/durable.ts');
    const { getDb, closeDb } = await import('../src/db/index.ts');
    durable.resetDurableMirrorState();
    stored = undefined;
    upserts = 0;

    getDb().exec('CREATE TABLE IF NOT EXISTS durable_probe (value TEXT)');
    getDb().prepare('INSERT INTO durable_probe (value) VALUES (?)').run('persisted');

    const ok = await durable.flushPendingPersist();
    assert.equal(ok, true, 'the upload must succeed');
    assert.equal(upserts, 1);
    const uploaded = stored as Buffer | undefined;
    assert.ok(uploaded !== undefined && uploaded.byteLength > 100, 'a whole database is uploaded');
    assert.equal(
      uploaded.subarray(0, 15).toString('ascii'),
      'SQLite format 3',
      'the blob must be a SQLite file',
    );
    closeDb();
    assert.equal(existsSync(databasePath), true);
  });

  it('records a failure instead of throwing into the write path', async () => {
    const durable = await import('../src/db/durable.ts');
    const { getDb } = await import('../src/db/index.ts');
    durable.resetDurableMirrorState();
    process.env.TURSO_AUTH_TOKEN = 'wrong-token';
    getDb(); // reopen so the snapshot source exists again

    const result = await durable.flushPersist();
    assert.equal(result, false);
    assert.match(durable.durableMirrorInfo().lastError ?? '', /401|Turso/);
    process.env.TURSO_AUTH_TOKEN = 'test-token';
  });
});
