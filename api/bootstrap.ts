/**
 * GET /api/bootstrap — aggregates the public boot-time configs into one
 * edge-cached response so the client boot loader makes a single request
 * instead of half a dozen.
 *
 * Aggregates (in parallel):
 *   /api/models        hybrid model selector feed
 *   /api/tools         chat tool registry
 *   /api/voice/capabilities   what audio the deployment can do
 *   /api/images/capabilities  what image gen/editing the deployment can do
 *   /api/privacy/retention    data-retention policy
 *   /api/cms/public           published CMS content + featured assistants
 *
 * Individual endpoints stay intact for backward compatibility. This endpoint
 * is intentionally public (no session required) so an anonymous boot can read
 * every config without /api/auth/me first.
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import { createApp } from '../src/app.ts';

type Req = IncomingMessage & { body?: unknown; _body?: boolean };
type Res = ServerResponse;

const BOOT_PATHS = [
  '/api/models',
  '/api/tools',
  '/api/voice/capabilities',
  '/api/images/capabilities',
  '/api/privacy/retention',
  '/api/cms/public',
];

let cachedApp: ((req: Req, res: Res) => void) | undefined;

async function engineApp(): Promise<(req: Req, res: Res) => void> {
  if (cachedApp !== undefined) return cachedApp;
  const { createApp } = await import('../src/app.ts');
  cachedApp = createApp() as unknown as (req: Req, res: Res) => void;
  return cachedApp;
}

/** Minimal request/response doubles for driving createApp() internally. */
function mockRequest(url: string): Req {
  return {
    method: 'GET',
    url,
    headers: {},
    socket: { encrypted: true },
    connection: { encrypted: true },
  } as unknown as Req;
}

function mockResponse(): Res & { statusCode: number; body: string; headers: Record<string, string>; finished: Promise<void> } {
  const chunks: Buffer[] = [];
  const headers: Record<string, string> = {};
  let headersSent = false;
  let finishResolve: (() => void) | null = null;
  const finished = new Promise<void>((resolve) => { finishResolve = resolve; });
  const res: any = {
    statusCode: 200,
    headers,
    get headersSent() { return headersSent; },
    setHeader(key: string, value: string) { headers[String(key)] = String(value); },
    getHeader(key: string) { return headers[String(key)]; },
    removeHeader(key: string) { delete headers[String(key)]; },
    writeHead(code: number) { this.statusCode = code; headersSent = true; },
    write(chunk: any) { chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)); return true; },
    end(chunk?: any) {
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      this.body = Buffer.concat(chunks).toString('utf8');
      headersSent = true;
      if (finishResolve) finishResolve();
    },
    json(body: any) {
      this.setHeader('Content-Type', 'application/json; charset=utf-8');
      this.end(JSON.stringify(body));
    },
    send(body: any) {
      this.end(typeof body === 'string' ? body : JSON.stringify(body));
    },
    status(code: number) { this.statusCode = code; return this; },
    sendStatus(code: number) { this.statusCode = code; this.end(String(code)); },
    on() { return this; },
    once() { return this; },
  };
  return { ...res, finished };
}

/** Runs one internal GET through the full Express middleware stack, waiting
 *  for the route handler (which may be async) to call res.end. */
async function innerGet(app: (req: Req, res: Res) => void, url: string): Promise<any> {
  const req = mockRequest(url);
  const res = mockResponse();
  try {
    app(req, res);
  } catch (error) {
    return { status: 500, body: null };
  }
  await res.finished;
  const body = res.body;
  try {
    return { status: res.statusCode, body: body === '' ? null : JSON.parse(body) };
  } catch {
    return { status: res.statusCode, body: body === '' ? null : body };
  }
}

export default async function handler(req: Req, res: Res): Promise<void> {
  if ((req.method ?? 'GET').toUpperCase() === 'OPTIONS') {
    res.statusCode = 204;
    res.setHeader('Allow', 'GET, OPTIONS');
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end();
    return;
  }

  if ((req.method ?? 'GET').toUpperCase() !== 'GET') {
    res.statusCode = 405;
    res.setHeader('Allow', 'GET, OPTIONS');
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({ error: { status: 405, code: 'method_not_allowed', message: 'Use GET for /api/bootstrap.' } }));
    return;
  }

  const app = await engineApp();

  const results = await Promise.all(BOOT_PATHS.map((path) => innerGet(app, path)));

  const out: Record<string, any> = {};
  let ok = true;
  BOOT_PATHS.forEach((path, i) => {
    const key = path.split('/').pop()!;
    const result = results[i];
    if (!result || result.status !== 200) ok = false;
    out[key] = result && result.body !== null ? result.body : null;
  });

  res.statusCode = ok ? 200 : 207;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'public, s-maxage=300, stale-while-revalidate=3600');
  res.end(JSON.stringify({ ok, models: out.models, tools: out.tools, voice: out.voice, images: out.images, retention: out.retention, cms: out.cms }));
}
