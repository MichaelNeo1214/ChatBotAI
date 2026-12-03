import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

/**
 * The Vercel engine catch-all, exercised over a real socket.
 *
 * `api/[...path].ts` hands the request to the same Express app the local build
 * runs, so the only way to prove the wiring is to send real HTTP through it:
 * Express needs a genuine IncomingMessage/ServerResponse pair, and the SSE
 * routes need a body that can actually be streamed.
 */
process.env.DATABASE_PATH = `${process.env.TEMP ?? process.env.TMP ?? '.'}/chatbotai-engine-${process.pid}.db`;
process.env.AI_PROVIDER = 'mock';

interface RunningServer {
  base: string;
  close: () => Promise<void>;
}

let running: RunningServer;

before(async () => {
  const { default: handler } = await import('../api/[...path].ts');
  const server = createServer((req, res) => {
    void handler(req as never, res as never);
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;

  running = {
    base: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
});

after(async () => {
  await running?.close();
});

/** The `cookie` header to send back, from whatever the response set. */
function sessionCookie(response: Response): string {
  const raw = response.headers.getSetCookie?.() ?? [];
  const first = raw[0] ?? response.headers.get('set-cookie') ?? '';
  return first.split(';')[0] ?? '';
}

describe('api/[...path] (Vercel) routing', () => {
  it('serves the model catalogue', async () => {
    const response = await fetch(`${running.base}/api/models`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') ?? '', /application\/json/);

    const body = (await response.json()) as {
      models: { id: string; credential_source: string; key_hint?: string | null }[];
      credential_sources: { platform_free: boolean; user_byok: boolean };
    };

    assert.ok(Array.isArray(body.models) && body.models.length > 0, 'expected at least one model');
    assert.equal(typeof body.credential_sources, 'object');
    // The engine must never leak a credential alongside the catalogue.
    assert.doesNotMatch(JSON.stringify(body), /api[_-]?key"\s*:\s*"[^"]+"/i);
  });

  it('creates, lists and reads a tree conversation', async () => {
    const created = await fetch(`${running.base}/api/chats`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Vercel parity' }),
    });
    assert.equal(created.status, 201);

    const cookie = sessionCookie(created);
    assert.match(cookie, /^cbai_owner=/, 'the engine must scope a guest to an anonymous id');

    const createdBody = (await created.json()) as { conversation: { id: string; title: string } };
    assert.equal(createdBody.conversation.title, 'Vercel parity');

    const list = await fetch(`${running.base}/api/chats`, { headers: { cookie } });
    assert.equal(list.status, 200);
    const listBody = (await list.json()) as { conversations: { id: string }[] };
    assert.ok(
      listBody.conversations.some((row) => row.id === createdBody.conversation.id),
      'the created conversation must appear in the same owner’s list',
    );

    const read = await fetch(`${running.base}/api/chats/${createdBody.conversation.id}`, {
      headers: { cookie },
    });
    assert.equal(read.status, 200);
    const readBody = (await read.json()) as { messages: unknown[] };
    assert.deepEqual(readBody.messages, []);
  });

  it('streams a turn through the tree engine', async () => {
    const created = await fetch(`${running.base}/api/chats`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Streaming' }),
    });
    const cookie = sessionCookie(created);
    const { conversation } = (await created.json()) as { conversation: { id: string } };

    const turn = await fetch(`${running.base}/api/chats/${conversation.id}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ message: 'hello from vercel' }),
    });

    assert.equal(turn.status, 200);
    assert.match(turn.headers.get('content-type') ?? '', /text\/event-stream/);

    const frames = await turn.text();
    const names = [...frames.matchAll(/^event: (.+)$/gm)].map((match) => match[1]);
    assert.equal(names[0], 'meta');
    assert.ok(names.includes('delta'), 'expected at least one delta frame');
    assert.equal(names[names.length - 1], 'done');
    assert.match(frames, /"conversationId":"[^"]+"/);
  });

  it('leaves the legacy and auxiliary handlers to their own files', async () => {
    // The catch-all must not answer for a path another function owns; Vercel
    // prefers the specific file, and this asserts the handler agrees.
    const response = await fetch(`${running.base}/api/unknown-thing`);
    assert.equal(response.status, 404);
    const body = (await response.json()) as { error: { code: string } };
    assert.equal(body.error.code, 'engine_route_not_found');
  });

  it('answers an unknown subpath of an engine family as a 404, not a 500', async () => {
    const response = await fetch(`${running.base}/api/models/does-not-exist`);
    assert.equal(response.status, 404);
  });

  it('requires a session for BYOK routes', async () => {
    const response = await fetch(`${running.base}/api/byok/keys`);
    assert.equal(response.status, 401);
  });

  // Live-deployment audit: /api/notifications/* and /api/voice/* answered 404
  // while /api/chats answered 503, which meant those families were not listed
  // in ENGINE_PREFIXES and fell through to engine_route_not_found. Every router
  // mounted in src/app.ts must be reachable through the catch-all, except the
  // four families that own their own function file in api/.
  it('covers every router mounted in the Express app', async () => {
    const { isEnginePath } = await import('../api/[...path].ts');
    const app = readFileSync(path.join(process.cwd(), 'src', 'app.ts'), 'utf8');
    const mounted = [...app.matchAll(/app\.use\('(\/api\/[^']*)'/g)].map((match) => match[1] ?? '');
    const dedicated = new Set(['/api/auth', '/api/chat', '/api/health', '/api/image']);

    assert.ok(mounted.length > 30, 'src/app.ts still mounts the routers');
    const unreachable = [...new Set(mounted)].filter((prefix) => !dedicated.has(prefix) && !isEnginePath(prefix));
    assert.deepEqual(unreachable, [], 'these API prefixes would 404 on Vercel');
  });

  // Live-deployment audit: these families answered 503 (chats) or 404
  // (notifications, voice, images) while the database path was misresolved.
  // The catch-all now owns them and storage resolves before any query runs.
  it('answers the previously failing capability routes', async () => {
    for (const path of ['/api/features', '/api/images/capabilities', '/api/voice/capabilities']) {
      const response = await fetch(`${running.base}${path}`);
      assert.equal(response.status, 200, `${path} must answer 200`);
      assert.match(response.headers.get('content-type') ?? '', /application\/json/);
      assert.notEqual(response.headers.get('x-engine-storage'), null, `${path} engine header`);
    }

    // The tool catalogue is public deployment metadata, so a signed-out visit
    // must receive it: a 401 here was the red console error on first paint.
    const tools = await fetch(`${running.base}/api/tools`);
    assert.equal(tools.status, 200);
    const catalog = (await tools.json()) as { tools: unknown[]; total: number };
    assert.ok(Array.isArray(catalog.tools) && catalog.tools.length > 0, 'a guest gets the catalogue');
  });

  // Live-deployment audit on https://chat.michaelap.my.id: these exact paths
  // answered Vercel's own 404 with no cookie. `api/[...path].ts` only matches a
  // single path segment in a plain @vercel/node project, so nested paths never
  // reached the engine; vercel.json now rewrites each family. This proves the
  // handler itself answers them for a visitor who is not signed in.
  it('answers the guest-facing routes that 404’d in production', async () => {
    const paths = [
      '/api/voice/capabilities',
      '/api/images/capabilities',
      '/api/notifications/unread-count',
      '/api/privacy/retention',
      '/api/cms/public',
      '/api/tools',
    ];

    for (const path of paths) {
      const response = await fetch(`${running.base}${path}`);
      assert.equal(response.status, 200, `${path} must answer 200 for a guest`);
      assert.match(response.headers.get('content-type') ?? '', /application\/json/, path);
    }

    const unread = (await (await fetch(`${running.base}/api/notifications/unread-count`)).json()) as {
      unread: number;
      unreadCount: number;
    };
    assert.equal(unread.unread, 0, 'a guest has nothing unread');
    assert.equal(unread.unreadCount, 0, 'the long-form key is served too');
  });

  it('stamps every engine response with the storage durability', async () => {
    const response = await fetch(`${running.base}/api/models`);
    // This suite runs on a temp database, so the honest answer is ephemeral.
    assert.equal(response.headers.get('x-engine-storage'), 'ephemeral');
  });

  it('refuses a non-durable tree when durability is required', async () => {
    process.env['ENGINE_REQUIRE_DURABLE_STORAGE'] = '1';
    try {
      const refused = await fetch(`${running.base}/api/chats`);
      assert.equal(refused.status, 503);

      const body = (await refused.json()) as { error: { code: string; remedy: string } };
      assert.equal(body.error.code, 'storage_not_durable');
      assert.match(body.error.remedy, /DATABASE_PATH/);

      // The diagnostic route must stay reachable to explain the refusal.
      const info = await fetch(`${running.base}/api/storage`);
      assert.equal(info.status, 200);
    } finally {
      delete process.env['ENGINE_REQUIRE_DURABLE_STORAGE'];
    }
  });
});

describe('vercel.json declarations', () => {
  const root = process.cwd();
  const config = JSON.parse(readFileSync(path.join(root, 'vercel.json'), 'utf8')) as {
    functions?: Record<string, unknown>;
    rewrites?: { source: string; destination: string }[];
  };

  it('declares the engine catch-all as a function', () => {
    assert.ok(config.functions?.['api/[...path].ts'], 'api/[...path].ts must be declared in vercel.json');
  });

  // An unanchored directory rule matches at every depth. `supabase/` therefore
  // also excluded vendor/supabase/, so the SDK was never uploaded and the
  // browser got the HTML 404 page ("MIME type ('text/html') is not executable"),
  // and `data/` excluded src/services/data/ from the build.
  it('anchors every directory rule in .vercelignore to the repo root', () => {
    const ignore = readFileSync(path.join(root, '.vercelignore'), 'utf8')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line !== '' && !line.startsWith('#'));

    const unanchoredDirectories = ignore.filter((line) => /^[\w.*-]+\/$/.test(line) && !line.startsWith('/'));
    assert.deepEqual(unanchoredDirectories, [], 'directory rules must start with "/"');
  });

  it('only ever rewrites an engine path to the engine catch-all', () => {
    const enginePaths = ['/api/chats', '/api/byok', '/api/models', '/api/conversations', '/api/shares'];
    for (const rewrite of config.rewrites ?? []) {
      for (const enginePath of enginePaths) {
        if (!rewrite.source.startsWith(enginePath)) continue;
        assert.equal(
          rewrite.destination,
          '/api/[...path]',
          `${rewrite.source} must reach the engine, not ${rewrite.destination}`,
        );
      }
    }
  });

  /** `:path*` is the only wildcard used here; everything else is literal. */
  function patternOf(source: string): RegExp {
    const escaped = source
      .split(':path*')
      .join('\u0000')
      .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      .split('\u0000')
      .join('.*');
    return new RegExp(`^${escaped}$`);
  }

  // A Vercel `[...path].ts` function only matches ONE path segment when the
  // project is not Next.js: /api/voice/capabilities never reaches the function
  // and the platform answers 404. Every engine family with subpaths therefore
  // needs an explicit splat rewrite whose destination is the catch-all file.
  it('rewrites every engine family’s subpaths to the catch-all', () => {
    const apiSource = readFileSync(path.join(root, 'api', '[...path].ts'), 'utf8');
    const start = apiSource.indexOf('const ENGINE_PREFIXES');
    const end = apiSource.indexOf('];', start);
    assert.ok(start !== -1 && end !== -1, 'ENGINE_PREFIXES must be a literal array');

    const prefixes = [...apiSource.slice(start, end).matchAll(/'\/api\/[^']*'/g)].map((match) =>
      match[0].slice(1, -1),
    );
    assert.ok(prefixes.length > 30, 'expected the full engine prefix list');

    const splat = (config.rewrites ?? [])
      .filter((rewrite) => rewrite.destination === '/api/[...path]')
      .map((rewrite) => rewrite.source);

    // A family may be covered by its own splat or by an ancestor's: the engine
    // lists both /api/search and /api/search/global, and /api/search/:path*
    // already reaches the second one.
    const patterns = splat.map((source) => patternOf(source));
    const missing = prefixes
      // /api/auth keeps dedicated Supabase-backed function files for signup,
      // login, me, logout, logout-all and account, so only its Google and
      // password-reset subpaths belong to the engine.
      .filter((prefix) => prefix !== '/api/auth')
      .filter((prefix) => !patterns.some((pattern) => pattern.test(`${prefix}/probe`)));
    assert.deepEqual(missing, [], 'these families would 404 on any nested path');

    for (const owned of ['/api/auth/google', '/api/auth/firebase-config', '/api/auth/password-reset/:path*']) {
      assert.ok(splat.includes(owned), `${owned} must reach the engine`);
    }
  });

  // The rewrites run before filesystem routing, so a splat that also matches a
  // dedicated file would send that family to the /tmp engine database instead.
  it('never shadows a dedicated function file', () => {
    const matchers = (config.rewrites ?? []).map((rewrite) => ({
      source: rewrite.source,
      pattern: patternOf(rewrite.source),
    }));

    const dedicated = [
      '/api/chat',
      '/api/image',
      '/api/health',
      '/api/title',
      '/api/auth',
      '/api/auth/signup',
      '/api/auth/login',
      '/api/auth/me',
      '/api/auth/logout',
      '/api/auth/logout-all',
      '/api/auth/account',
    ];

    for (const pathname of dedicated) {
      const shadowed = matchers.filter((matcher) => matcher.pattern.test(pathname)).map((matcher) => matcher.source);
      assert.deepEqual(shadowed, [], `${pathname} must keep its own function file`);
    }
  });
});
