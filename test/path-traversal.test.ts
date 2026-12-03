import assert from 'node:assert/strict';
import { request } from 'node:http';
import { after, before, describe, it } from 'node:test';
import { inspectRequestTarget } from '../src/middleware/path-guard.ts';

/**
 * Path traversal.
 *
 * OWASP ZAP flagged the deployed static surface as path-traversable. The guard
 * is now explicit, so these tests assert the decision both as a pure function
 * and over a real socket — `fetch()` normalises `..` out of a URL, so the raw
 * `http.request` path is the only way to send the payload a scanner sends.
 */

process.env.DATABASE_PATH = `${process.env.TEMP ?? process.env.TMP ?? '.'}/chatbotai-traversal-${process.pid}.db`;
process.env.AI_PROVIDER = 'mock';

const { createTestServer } = await (async () => import('./helpers.ts'))();

const BLOCKED = [
  '/%2e%2e/%2e%2e/etc/passwd',
  '/css/%2e%2e/%2e%2e/package.json',
  '/%252e%252e/package.json',
  '/%252e%252e%252fpackage.json',
  '/css/..%5csrc%5capp.ts',
  '/js/../../data/chatbot.db',
  '/css/%00style.css',
  '/..%2fpackage.json',
];

describe('inspectRequestTarget', () => {
  for (const target of BLOCKED) {
    it(`rejects ${target}`, () => {
      assert.notEqual(inspectRequestTarget(target), null);
    });
  }

  it('keeps ordinary asset and API paths', () => {
    for (const target of [
      '/',
      '/index.html',
      '/css/style.css',
      '/js/script.js',
      '/vendor/supabase/2.117.3/supabase.min.js',
      '/api/images/capabilities',
      '/api/chats?limit=10',
      '/api/search?q=what..is..this',
      '/api/search/image?url=https%3A%2F%2Fexample.com%2Fa.png',
    ]) {
      assert.equal(inspectRequestTarget(target), null, target);
    }
  });

  it('refuses malformed encoding rather than guessing', () => {
    assert.notEqual(inspectRequestTarget('/css/%E0%A4%A.css'), null);
  });
});

/** Sends a raw request path over the wire, as a scanner would. */
function rawGet(port: number, path: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request(
      { host: '127.0.0.1', port, path, method: 'GET', headers: { connection: 'close' } },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          body += chunk;
        });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
      },
    );
    req.on('error', reject);
    req.end();
  });
}

describe('the server refuses traversal over HTTP', () => {
  let port = 0;
  let close: (() => Promise<void>) | undefined;

  before(async () => {
    const instance = await createTestServer();
    port = Number(new URL(instance.baseUrl).port);
    close = instance.close;
  });

  after(async () => {
    await close?.();
  });

  for (const target of BLOCKED) {
    it(`answers 400 for ${target}`, async () => {
      const response = await rawGet(port, target);
      assert.equal(response.status, 400, `${target} must be a client error`);
      assert.match(response.body, /invalid_request_target/);
      // A traversal attempt must never leak a file or silently become the shell.
      assert.doesNotMatch(response.body, /"name":\s*"chatbotai"/);
      assert.doesNotMatch(response.body, /root:x:0:0/);
    });
  }

  it('still serves the real asset', async () => {
    const response = await rawGet(port, '/css/style.css');
    assert.equal(response.status, 200);
    assert.ok(response.body.length > 1000, 'stylesheet body');
  });

  it('still 404s a missing asset instead of returning the app shell', async () => {
    const response = await rawGet(port, '/css/does-not-exist.css');
    assert.equal(response.status, 404);
  });
});
