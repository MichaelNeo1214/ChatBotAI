/**
 * Message-tree engine — Vercel Serverless Function (catch-all).
 *
 * ## The problem this file solves
 *
 * Vercel routes a request to the FILE it lands on. Until now `api/` contained
 * only `chat.ts`, `image.ts`, `health.ts`, `title.ts` and `auth/*`, so every
 * request for `/api/chats`, `/api/models`, `/api/byok/*`, `/api/conversations/*`
 * or `/api/shares/*` fell through to the static host and 404'd. The browser
 * feature-detects `/api/chats` and, on a miss, silently falls back to the
 * legacy stateless `/api/chat` transport — correct, but it meant the deployed
 * build never used the tree engine at all.
 *
 * `api/[...path].ts` is a catch-all, so it receives exactly those paths. Vercel
 * still prefers a more specific file, so `/api/chat`, `/api/image`,
 * `/api/health` and `/api/title` keep their own handlers. `/api/auth/*` used to
 * have its own Supabase-backed files; they never shared the Express session
 * store, so sign-in on one path left the other signed out. Auth is now served
 * here like every other engine family.
 *
 * ## What it does
 *
 * It hands the request to the SAME Express app the local server runs
 * (`createApp()`), so the two deployments answer with one implementation:
 * same routers, same validation, same SSE frames, same owner scoping. There is
 * no second code path to keep in sync.
 *
 * ## Storage
 *
 * This is the one real difference from the local build. The engine keeps the
 * message tree in SQLite, and a serverless filesystem is read-only apart from
 * `/tmp`. `DATABASE_PATH` therefore has to point somewhere writable:
 *
 *     DATABASE_PATH=/tmp/chatbotai.db     (Vercel → Project → Settings → Env)
 *
 * When the deployment is serverless — `VERCEL=1` / `VERCEL_ENV` —
 * `src/config.ts` falls back to that path whenever DATABASE_PATH is unset or
 * still points inside the read-only project directory. `/tmp` is per-instance
 * and does NOT survive a cold start, so with no mirror the tree is durable only
 * while the instance is warm. Setting `TURSO_DATABASE_URL` +
 * `TURSO_AUTH_TOKEN` makes `src/db/durable.ts` restore the last snapshot into
 * `/tmp` before this handler opens the database and upload a consistent copy
 * (`VACUUM INTO`) after each write; responses then carry
 * `X-Engine-Storage: mirrored`. An ephemeral path with no mirror is never
 * refused unless the operator opts in with `ENGINE_REQUIRE_DURABLE_STORAGE=true`.
 *
 * If the database cannot be opened at all, every engine request answers
 * `503 storage_unavailable` with the reason, rather than pretending to work.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { engineStorageInfo } from '../src/services/storage-info.ts';
import { inspectRequestTarget } from '../src/middleware/path-guard.ts';
import {
  durableMirrorConfigured,
  ensureDurableRestored,
  flushPendingPersist,
} from '../src/db/durable.ts';

type Req = IncomingMessage & { body?: unknown; _body?: boolean };
type Res = ServerResponse;

/**
 * The route families this function owns.
 *
 * Matched on a segment boundary, so `/api/models-whatever` is not an engine
 * path even though it starts with `/api/models`.
 *
 * ## Nested paths need a rewrite, not just this list
 *
 * In a plain `@vercel/node` project a `[...path].ts` function only matches ONE
 * path segment: `/api/models` reaches this handler, `/api/voice/capabilities`
 * never does and the platform answers its own 404 before any code runs. Each
 * family with subpaths therefore has a `:path*` rewrite in `vercel.json` whose
 * destination is this file (a rewrite preserves `req.url`, so the handler still
 * self-routes on the caller's path). Adding a family here without adding its
 * rewrite changes nothing in production; `test/serverless-engine.test.ts`
 * fails if the two lists drift apart.
 */
const ENGINE_PREFIXES = [
  // The whole family: there is no second auth implementation, and `vercel.json`
  // rewrites `/api/auth/:path*` here so nested paths reach it too.
  '/api/auth',
  '/api/canvas',
  '/api/chats',
  '/api/byok',
  '/api/memories',
  '/api/models',
  '/api/conversations',
  '/api/shares',
  '/api/settings',
  '/api/knowledge',
  '/api/search',
  '/api/research',
  '/api/images',
  '/api/storage',
  '/api/voice',
  '/api/tasks',
  '/api/notifications',
  '/api/activity',
  '/api/projects',
  '/api/workspaces',
  '/api/collections',
  '/api/assistants',
  '/api/agents',
  '/api/tools',
  '/api/sandbox',
  '/api/data-analysis',
  '/api/search/global',
  '/api/shares',
  '/api/integrations',
  '/api/billing',
  '/api/usage',
  '/api/feedback',
  '/api/changelog',
  '/api/admin',
  '/api/developer',
  '/api/v1',
  '/api/cms',
  '/api/features',
  '/api/privacy',
];

/** True when `path` belongs to one of the engine route families. */
export function isEnginePath(path: string): boolean {
  return ENGINE_PREFIXES.some((prefix) => path === prefix || path.startsWith(`${prefix}/`));
}

/**
 * The path the caller asked for, including its query string.
 *
 * `req.url` is used verbatim: the catch-all file keeps the original URL, so
 * `?limit=1`, `?sort=oldest` and friends survive without being re-encoded.
 * A leading `__path` parameter is honoured as a fallback for deployments that
 * front this function with an explicit rewrite instead.
 */
function requestUrl(req: Req): string {
  const raw = typeof req.url === 'string' && req.url !== '' ? req.url : '/';
  const at = raw.indexOf('?');
  if (at === -1) return raw;

  const params = new URLSearchParams(raw.slice(at + 1));
  const overridden = params.get('__path');
  if (overridden === null || !overridden.startsWith('/api/')) return raw;

  params.delete('__path');
  const rest = params.toString();
  return rest === '' ? overridden : `${overridden}?${rest}`;
}

function sendJson(res: Res, status: number, body: Record<string, unknown>): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  res.end(JSON.stringify(body));
}

/**
 * Ensures the engine has a writable database before any route touches it.
 *
 * Returns the failure reason, or null when storage is usable. The probe is a
 * real statement rather than an import check: `node:sqlite` opens lazily, so a
 * module that imported cleanly can still fail on first use.
 */
async function storageFailure(): Promise<string | null> {
  try {
    const { getDb } = await import('../src/db/index.ts');
    getDb().prepare('SELECT 1 AS ok').get();
    return null;
  } catch (error) {
    return error instanceof Error && error.message.trim() !== '' ? error.message : 'unknown error';
  }
}

/**
 * The Express app, built once per instance. It holds no per-request state —
 * every router resolves the caller from the request — so rebuilding it for
 * each invocation would only add middleware setup to the cold path.
 */
let cachedApp: ((req: Req, res: Res) => void) | undefined;

/** Warn once per instance, not once per request. */
let warnedAboutStorage = false;

async function engineApp(): Promise<(req: Req, res: Res) => void> {
  if (cachedApp !== undefined) return cachedApp;
  const { createApp } = await import('../src/app.ts');
  cachedApp = createApp() as unknown as (req: Req, res: Res) => void;
  return cachedApp;
}

export default async function handler(req: Req, res: Res): Promise<void> {
  const url = requestUrl(req);
  const path = url.split('?')[0] ?? url;

  // Same traversal barrier as the Express app: the catch-all must never hand a
  // crafted path (`%2e%2e`, `..%2f`, a NUL byte) to a router or a file read.
  const unsafe = inspectRequestTarget(url);
  if (unsafe !== null) {
    sendJson(res, 400, {
      error: {
        status: 400,
        code: 'invalid_request_target',
        message: 'The request path is not valid.',
        detail: unsafe,
      },
    });
    return;
  }

  if (!isEnginePath(path)) {
    sendJson(res, 404, {
      error: { status: 404, code: 'engine_route_not_found', message: `No engine route for ${path}` },
    });
    return;
  }

  // The read-only-filesystem fallback lives in config.resolveDatabasePath and
  // runs while config is built — setting DATABASE_PATH here was too late, since
  // `config` had already captured the project-relative default and every engine
  // request then answered 503. Nothing to do at request time.

  // Surface durability on every engine response. A /tmp database works until
  // the instance is replaced, at which point the tree is gone; that must be
  // visible rather than discovered later.
  // A /tmp database backed by the Turso mirror survives a cold start, so it is
  // reported as mirrored rather than ephemeral. Restoring first is essential:
  // the engine's database layer opens lazily but eagerly at module import, so
  // the snapshot must be on disk before storageFailure() imports it.
  const mirrored = durableMirrorConfigured();
  if (mirrored) {
    const { config } = await import('../src/config.ts');
    await ensureDurableRestored(config.databasePath);
  }

  const storage = engineStorageInfo();
  res.setHeader(
    'X-Engine-Storage',
    storage.durable ? 'durable' : mirrored ? 'mirrored' : 'ephemeral',
  );
  if (!storage.durable && !mirrored && !warnedAboutStorage) {
    warnedAboutStorage = true;
    console.warn(`[api/engine] ${storage.reason} ${storage.remedy ?? ''}`.trim());
  }

  // A deployment that cannot tolerate forgetting conversations sets
  // ENGINE_REQUIRE_DURABLE_STORAGE=1: it then fails loudly instead of serving a
  // tree that vanishes on the next cold start. `/api/storage` always answers, so
  // an operator can still diagnose the deployment.
  if (storage.strict && !storage.durable && !path.startsWith('/api/storage')) {
    sendJson(res, 503, {
      error: {
        status: 503,
        code: 'storage_not_durable',
        message: storage.reason,
        remedy: storage.remedy,
      },
    });
    return;
  }

  const storageProblem = await storageFailure();
  if (storageProblem !== null) {
    sendJson(res, 503, {
      error: {
        status: 503,
        code: 'storage_unavailable',
        message:
          'The conversation engine has no writable database on this deployment. ' +
          'Set DATABASE_PATH to a writable path (for example /tmp/chatbotai.db).',
        detail: storageProblem,
      },
    });
    return;
  }

  // Vercel pre-parses JSON into req.body and drains the stream. Express's
  // json parser would then read an empty stream and replace the body with {},
  // so the already-parsed body is flagged as read and left alone.
  if (req.body !== undefined && req.body !== null) req._body = true;

  // An instance can be frozen soon after a response, before the debounced
  // upload timer fires. Uploading when the response finishes gives the write a
  // chance to reach durable storage; a failure is logged, never surfaced to the
  // caller, and the local database stays authoritative.
  if (mirrored) res.once('finish', () => void flushPendingPersist());

  // The app routes on req.url, which must be the caller's URL, not this file's.
  req.url = url;

  try {
    const app = await engineApp();
    app(req, res);
  } catch (error) {
    console.error('[api/engine]', error);
    sendJson(res, 500, {
      error: {
        status: 500,
        code: 'internal_error',
        message: error instanceof Error && error.message.trim() !== '' ? error.message : 'Internal server error',
      },
    });
  }
}
