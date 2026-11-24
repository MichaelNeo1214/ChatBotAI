import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';

/**
 * The engine catch-all without a usable database.
 *
 * A serverless filesystem is read-only apart from /tmp, so the most likely
 * deployment mistake is leaving DATABASE_PATH pointing into the project
 * directory. That has to answer a named 503 with the reason — an unhandled
 * `unable to open database file` becomes an opaque platform 502, which sends
 * whoever debugs it looking at the network instead of the environment.
 *
 * DATABASE_PATH is set to the project directory itself (a directory, not a
 * file), which node:sqlite refuses to open, before the handler is imported.
 */
process.env.DATABASE_PATH = process.cwd();
process.env.AI_PROVIDER = 'mock';

let close: () => Promise<void>;

before(async () => {
  const { default: handler } = await import('../api/[...path].ts');
  const server = createServer((req, res) => {
    void handler(req as never, res as never);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;

  const base = `http://127.0.0.1:${address.port}`;
  (globalThis as Record<string, unknown>)['__engineBase'] = base;

  close = () =>
    new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
});

after(async () => {
  await close?.();
});

describe('api/[...path] (Vercel) without storage', () => {
  it('answers storage_unavailable instead of crashing', async () => {
    const base = (globalThis as Record<string, unknown>)['__engineBase'] as string;
    const response = await fetch(`${base}/api/chats`);
    assert.equal(response.status, 503);

    const body = (await response.json()) as {
      error: { code: string; message: string; detail: string };
    };
    assert.equal(body.error.code, 'storage_unavailable');
    assert.match(body.error.message, /DATABASE_PATH/);
    assert.ok(body.error.detail.length > 0, 'the underlying reason must be reported');
  });

  it('still rejects a path that is not an engine route', async () => {
    const base = (globalThis as Record<string, unknown>)['__engineBase'] as string;
    const response = await fetch(`${base}/api/nope`);
    assert.equal(response.status, 404);
  });
});
