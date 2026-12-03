import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import os from 'node:os';
import { after, before, describe, it } from 'node:test';

/**
 * Sign-in on the deployed build.
 *
 * This used to be a second implementation: `api/auth/*.ts` spoke to Supabase
 * while `POST /api/auth/google` and everything else ran through the Express
 * engine. The two never shared a session store, so a visitor could sign in on
 * one path and still be a guest on the other — the "login state is broken on
 * Vercel" report.
 *
 * There is now one implementation: `api/auth/*` is gone and every auth path
 * reaches `api/[...path].ts`, which runs the same Express app as `npm start`.
 * These tests drive that handler over a real socket, so what they prove is
 * what a deployment does.
 */
process.env.DATABASE_PATH = path.join(
  os.tmpdir(),
  `chatbotai-auth-${process.pid}.db`,
);
process.env.AI_PROVIDER = 'mock';

let base = '';
let close: () => Promise<void> = async () => {};

before(async () => {
  const { default: handler } = await import('../api/[...path].ts');
  const server = createServer((req, res) => {
    void handler(req as never, res as never);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  base = `http://127.0.0.1:${address.port}`;
  close = () =>
    new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
});

after(async () => {
  await close();
});

/**
 * Extracts the cbai_session cookie from a response.
 *
 * A signup sets two cookies (the browser's anonymous owner id and the session),
 * and `headers.get('set-cookie')` joins them, so splitting on the first `;`
 * would pick up the owner cookie and then look signed out.
 */
function sessionCookie(response: Response): string | undefined {
  const headers = typeof response.headers.getSetCookie === 'function'
    ? response.headers.getSetCookie()
    : [response.headers.get('set-cookie') ?? ''];
  for (const header of headers) {
    const pair = header.split(';')[0] ?? '';
    if (pair.startsWith('cbai_session=')) return pair;
  }
  return undefined;
}

describe('unified auth through api/[...path]', () => {
  it('answers GET /api/auth/me with an anonymous visitor, not a 404', async () => {
    const response = await fetch(`${base}/api/auth/me`);
    assert.equal(response.status, 200);
    const body = (await response.json()) as { user: unknown };
    assert.equal(body.user, null);
  });

  it('validates a malformed signup before touching storage', async () => {
    const response = await fetch(`${base}/api/auth/signup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'not-an-email', password: 'x', name: 'A' }),
    });
    assert.equal(response.status, 400);
    const body = (await response.json()) as { error: { message: string } };
    assert.match(body.error.message, /email/i);
  });

  it('creates an account and keeps the same session for /api/auth/me', async () => {
    const email = `unified-${process.pid}@example.com`;
    const signup = await fetch(`${base}/api/auth/signup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password: 'correct-horse-battery', name: 'Unified' }),
    });
    assert.equal(signup.status, 201, await signup.clone().text());
    const cookie = sessionCookie(signup);
    assert.ok(cookie, 'signup must start a session');

    const me = await fetch(`${base}/api/auth/me`, { headers: { cookie: cookie! } });
    assert.equal(me.status, 200);
    const body = (await me.json()) as { user: { email: string } | null };
    assert.equal(body.user?.email, email);

    // The session is the one every other engine route scopes to. If these two
    // disagreed, a signed-in account would still see guest data.
    const conversations = await fetch(`${base}/api/conversations`, {
      headers: { cookie: cookie! },
    });
    assert.equal(conversations.status, 200);
    const list = (await conversations.json()) as { conversations: unknown[] };
    assert.ok(Array.isArray(list.conversations));

    const logout = await fetch(`${base}/api/auth/logout`, {
      method: 'POST',
      headers: { cookie: cookie! },
    });
    assert.equal(logout.status, 204);
    const after = await fetch(`${base}/api/auth/me`, { headers: { cookie: cookie! } });
    const afterBody = (await after.json()) as { user: unknown };
    assert.equal(afterBody.user, null, 'logout must end the session');
  });

  it('answers an unknown auth subpath with 404, not a platform error', async () => {
    const response = await fetch(`${base}/api/auth/nonsense`);
    assert.equal(response.status, 404);
  });

  it('answers a CORS preflight for the auth routes', async () => {
    const response = await fetch(`${base}/api/auth/login`, { method: 'OPTIONS' });
    assert.equal(response.status, 204);
  });

  it('has no second auth implementation left in api/', async () => {
    const { readdir } = await import('node:fs/promises');
    const entries = await readdir(new URL('../api/', import.meta.url));
    assert.equal(entries.includes('auth'), false, 'api/auth must be gone');
  });
});
