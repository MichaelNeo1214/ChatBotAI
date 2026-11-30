/**
 * HTTP traffic accounting (Section 22.3, `Network usage`).
 *
 * Node does not expose host-wide byte counters, but the server's own traffic is
 * measurable at the response boundary: request bytes come from the body and
 * header sizes, and response bytes are counted as the socket writes them. That
 * is real measured traffic for this application — the dashboard labels it as
 * process traffic rather than claiming to read interface counters.
 */

import type { NextFunction, Request, Response } from 'express';

interface Totals {
  requests: number;
  bytes_in: number;
  bytes_out: number;
  active: number;
  started_at: number;
}

const totals: Totals = {
  requests: 0,
  bytes_in: 0,
  bytes_out: 0,
  active: 0,
  started_at: Date.now(),
};

/** Per-second buckets for the last minute, used for rates and sparklines. */
const WINDOW_SECONDS = 60;
const buckets: Array<{ second: number; requests: number; bytes_in: number; bytes_out: number }> = [];

function bucketFor(second: number) {
  const last = buckets[buckets.length - 1];
  if (last !== undefined && last.second === second) return last;
  const created = { second, requests: 0, bytes_in: 0, bytes_out: 0 };
  buckets.push(created);
  const cutoff = second - WINDOW_SECONDS;
  while (buckets.length > 0 && buckets[0]!.second < cutoff) buckets.shift();
  return created;
}

function headerBytes(req: Request): number {
  let size = `${req.method} ${req.originalUrl} HTTP/1.1\r\n`.length;
  for (const [name, value] of Object.entries(req.headers)) {
    const rendered = Array.isArray(value) ? value.join(', ') : (value ?? '');
    size += name.length + rendered.length + 4;
  }
  return size + 2;
}

function bodyBytes(req: Request): number {
  const declared = req.headers['content-length'];
  if (typeof declared === 'string' && /^\d+$/.test(declared)) return Number(declared);
  const body = req.body as unknown;
  if (body === undefined || body === null) return 0;
  try {
    return Buffer.byteLength(typeof body === 'string' ? body : JSON.stringify(body), 'utf8');
  } catch {
    return 0;
  }
}

/** Wraps the response so every write is counted once. */
export function trafficMiddleware(req: Request, res: Response, next: NextFunction): void {
  const incoming = headerBytes(req) + bodyBytes(req);
  totals.requests += 1;
  totals.bytes_in += incoming;
  totals.active += 1;
  const bucket = bucketFor(Math.floor(Date.now() / 1000));
  bucket.requests += 1;
  bucket.bytes_in += incoming;

  let counted = false;

  const addOutgoing = (bytes: number): void => {
    if (bytes <= 0) return;
    totals.bytes_out += bytes;
    bucketFor(Math.floor(Date.now() / 1000)).bytes_out += bytes;
  };

  const originalWrite = res.write.bind(res) as (...args: unknown[]) => boolean;
  const originalEnd = res.end.bind(res) as (...args: unknown[]) => Response;

  // Express's write/end are overloaded; the wrapper forwards every argument
  // shape unchanged and only inspects a Buffer/string first argument.
  (res as unknown as { write: (...args: unknown[]) => boolean }).write = (...args: unknown[]): boolean => {
    const chunk = args[0];
    if (typeof chunk === 'string') addOutgoing(Buffer.byteLength(chunk, 'utf8'));
    else if (chunk instanceof Uint8Array) addOutgoing(chunk.byteLength);
    return originalWrite(...args);
  };

  (res as unknown as { end: (...args: unknown[]) => Response }).end = (...args: unknown[]): Response => {
    if (!counted) {
      counted = true;
      addOutgoing(
        typeof res.getHeader('content-length') === 'string'
          ? Number(res.getHeader('content-length')) || 0
          : 0,
      );
      totals.active = Math.max(0, totals.active - 1);
    }
    return originalEnd(...args);
  };

  res.on('close', () => {
    if (counted) return;
    counted = true;
    totals.active = Math.max(0, totals.active - 1);
  });

  next();
}

export interface TrafficSnapshot {
  requests: number;
  bytes_in: number;
  bytes_out: number;
  active_connections: number;
  uptime_seconds: number;
  requests_per_minute: number;
  bytes_in_per_minute: number;
  bytes_out_per_minute: number;
  series: Array<{ second: number; requests: number; bytes_in: number; bytes_out: number }>;
  source: 'process_http';
}

export function trafficSnapshot(now = Date.now()): TrafficSnapshot {
  const currentSecond = Math.floor(now / 1000);
  const recent = buckets.filter((entry) => entry.second > currentSecond - WINDOW_SECONDS);
  const sum = (key: 'requests' | 'bytes_in' | 'bytes_out'): number =>
    recent.reduce((total, entry) => total + entry[key], 0);

  return {
    requests: totals.requests,
    bytes_in: totals.bytes_in,
    bytes_out: totals.bytes_out,
    active_connections: totals.active,
    uptime_seconds: Math.round((now - totals.started_at) / 1000),
    requests_per_minute: sum('requests'),
    bytes_in_per_minute: sum('bytes_in'),
    bytes_out_per_minute: sum('bytes_out'),
    series: recent.map((entry) => ({ ...entry })),
    source: 'process_http',
  };
}

/** Test helper: zero every counter. */
export function resetTrafficCounters(): void {
  totals.requests = 0;
  totals.bytes_in = 0;
  totals.bytes_out = 0;
  totals.active = 0;
  totals.started_at = Date.now();
  buckets.length = 0;
}
