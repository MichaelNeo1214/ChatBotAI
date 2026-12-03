/**
 * Durable cloud mirror for the engine's SQLite database.
 *
 * ## The problem
 *
 * On Vercel the project directory is read-only, so `src/config.ts` points
 * DATABASE_PATH at `/tmp/chatbotai.db`. That works, but `/tmp` is per-instance:
 * a cold start — or a second concurrent instance — begins with an empty file,
 * so every account, conversation and BYOK record written by the previous
 * instance disappears with no error. That is the "my chats vanished after I
 * closed the browser" report.
 *
 * ## The fix
 *
 * When `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN` are set (Turso's free tier
 * is enough), the whole SQLite file is mirrored to a single row in the cloud
 * database:
 *
 *   - before the engine opens its file, `ensureDurableRestored()` downloads the
 *     last snapshot and writes it to DATABASE_PATH, so a fresh instance starts
 *     with every user's data;
 *   - after a write, `schedulePersist()` uploads a consistent copy made with
 *     `VACUUM INTO`, which is safe while the database is open.
 *
 * The mirror is deliberately whole-file. The engine uses `node:sqlite`
 * synchronously in ~40 repositories; rewriting that surface to an async network
 * client would be a far riskier change than mirroring the file it already
 * writes. When no Turso credentials are configured every function here is a
 * cheap no-op, and `/api/storage` keeps reporting the real durability.
 *
 * ## Transport
 *
 * libSQL's HTTP pipeline API is used directly rather than the `@libsql/client`
 * package: it is a handful of `fetch` calls, so there is no new dependency and
 * nothing native to build on a serverless platform. `libsql://` URLs are
 * translated to `https://`; a plain `http(s)://` URL is accepted as-is so the
 * test suite can point it at a local server.
 */

import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

/** Single-row table that holds the mirrored database file. */
const SNAPSHOT_SQL =
  'CREATE TABLE IF NOT EXISTS cbai_db_snapshot (id INTEGER PRIMARY KEY, data BLOB NOT NULL, updated_at TEXT NOT NULL)';
const SELECT_SQL = 'SELECT data, updated_at FROM cbai_db_snapshot WHERE id = 1';
const UPSERT_SQL =
  'INSERT INTO cbai_db_snapshot (id, data, updated_at) VALUES (1, ?, ?) ' +
  'ON CONFLICT(id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at';

/** Refuse to download a snapshot larger than this (protects a broken row). */
const MAX_SNAPSHOT_BYTES = 32 * 1024 * 1024;
/** Coalesce bursts of writes into one upload. */
const PERSIST_DEBOUNCE_MS = 500;

interface TursoConfig {
  /** Base URL without a trailing slash, e.g. https://db-user.turso.io */
  baseUrl: string;
  token: string;
}

/** Credentials, or null when the mirror is not configured. */
export function tursoConfig(): TursoConfig | null {
  const raw = (process.env['TURSO_DATABASE_URL'] ?? '').trim();
  const token = (process.env['TURSO_AUTH_TOKEN'] ?? '').trim();
  if (raw === '' || token === '') return null;

  const baseUrl = raw
    .replace(/^libsql:\/\//i, 'https://')
    .replace(/^wss:\/\//i, 'https://')
    .replace(/^ws:\/\//i, 'http://')
    .replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(baseUrl)) return null;
  return { baseUrl, token };
}

/** True when the deployment can survive a cold start. */
export function durableMirrorConfigured(): boolean {
  return tursoConfig() !== null;
}

// ---- libSQL HTTP pipeline -------------------------------------------------

type TursoArg =
  | { type: 'null' }
  | { type: 'text'; value: string }
  | { type: 'integer'; value: string }
  | { type: 'blob'; base64: string };

interface TursoValue {
  type: string;
  value?: string;
  base64?: string;
}

interface TursoPipelineResult {
  type: string;
  response?: {
    type: string;
    result?: { cols: Array<{ name: string }>; rows: TursoValue[][] };
  };
  error?: { message?: string };
}

const REQUEST_TIMEOUT_MS = 15_000;

/**
 * Runs one statement through libSQL's HTTP pipeline.
 *
 * Returns the first result's rows. Throws with the upstream message on any
 * error, so a caller can put a useful reason in a log or a response header.
 */
async function execute(sql: string, args: TursoArg[] = []): Promise<TursoValue[][]> {
  const config = tursoConfig();
  if (config === null) throw new Error('Turso is not configured');

  const response = await fetch(`${config.baseUrl}/v2/pipeline`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      requests: [
        { type: 'execute', stmt: { sql, args } },
        { type: 'close' },
      ],
    }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    throw new Error(`Turso HTTP ${response.status}${detail === '' ? '' : `: ${detail.slice(0, 200)}`}`);
  }

  const payload = (await response.json()) as { results?: TursoPipelineResult[] };
  const first = payload.results?.[0];
  if (first === undefined) throw new Error('Turso returned no results');
  if (first.type === 'error' || first.error !== undefined) {
    throw new Error(first.error?.message ?? 'Turso statement failed');
  }
  return first.response?.result?.rows ?? [];
}

/** Ensures the snapshot table exists. Idempotent. */
async function ensureSnapshotTable(): Promise<void> {
  await execute(SNAPSHOT_SQL);
}

// ---- State ----------------------------------------------------------------

let restored: boolean | null = null;
let restoredAt: string | undefined;
let lastPersistedAt: string | undefined;
let lastError: string | undefined;
let persistTimer: ReturnType<typeof setTimeout> | undefined;
let persistInFlight: Promise<boolean> | undefined;

/** Set by src/db/index.ts so a snapshot can be taken of the live handle. */
let snapshotSource: (() => DatabaseSync | undefined) | undefined;

export function registerSnapshotSource(source: () => DatabaseSync | undefined): void {
  snapshotSource = source;
}

export interface DurableMirrorInfo {
  configured: boolean;
  /** True when this instance has a restored snapshot (or found none). */
  restored: boolean | null;
  restoredAt?: string;
  lastPersistedAt?: string;
  lastError?: string;
}

/** Reported by GET /api/storage and used by the tests. */
export function durableMirrorInfo(): DurableMirrorInfo {
  return {
    configured: durableMirrorConfigured(),
    restored,
    ...(restoredAt === undefined ? {} : { restoredAt }),
    ...(lastPersistedAt === undefined ? {} : { lastPersistedAt }),
    ...(lastError === undefined ? {} : { lastError }),
  };
}

/** Test hook: forget what this process has learned about the mirror. */
export function resetDurableMirrorState(): void {
  restored = null;
  restoredAt = undefined;
  lastPersistedAt = undefined;
  lastError = undefined;
  if (persistTimer !== undefined) clearTimeout(persistTimer);
  persistTimer = undefined;
  persistInFlight = undefined;
}

// ---- Restore --------------------------------------------------------------

/**
 * Downloads the last snapshot into `databasePath` if this instance has none.
 *
 * Must run before anything opens the database. An existing non-empty file is
 * never overwritten: it is this instance's own newer state, and replacing it
 * with a stale snapshot would lose the writes made since the last upload.
 *
 * Returns true when a snapshot was restored. Errors are recorded, not thrown:
 * a mirror outage must not stop the engine from serving.
 */
export async function ensureDurableRestored(databasePath: string): Promise<boolean> {
  if (restored !== null) return restored;
  if (!durableMirrorConfigured()) {
    restored = false;
    return false;
  }

  try {
    if (existsSync(databasePath) && statSync(databasePath).size > 0) {
      // This instance already has its own file (local dev, a warm instance, or
      // a persistent volume). Nothing to restore.
      restored = false;
      restoredAt = new Date().toISOString();
      return false;
    }

    await ensureSnapshotTable();
    const rows = await execute(SELECT_SQL);
    const row = rows[0];
    if (row === undefined) {
      // First run against this Turso database: nothing has been uploaded yet.
      restored = false;
      return false;
    }

    const blob = row[0];
    const base64 = blob?.base64 ?? '';
    if (base64 === '') {
      restored = false;
      return false;
    }

    const bytes = Buffer.from(base64, 'base64');
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_SNAPSHOT_BYTES) {
      throw new Error(`snapshot size ${bytes.byteLength} is not usable`);
    }

    writeFileSync(databasePath, bytes);
    restored = true;
    restoredAt = new Date().toISOString();
    return true;
  } catch (error) {
    lastError = error instanceof Error ? error.message : String(error);
    restored = false;
    console.warn(`[db/durable] could not restore the cloud snapshot: ${lastError}`);
    return false;
  }
}

// ---- Persist --------------------------------------------------------------

/**
 * Uploads a consistent copy of the live database.
 *
 * `VACUUM INTO` writes a complete, transactionally consistent copy without
 * blocking readers, which is what makes this safe to run against an open
 * `node:sqlite` handle. The temporary copy lives inside the OS temp directory
 * and is removed even when the upload fails.
 */
async function uploadSnapshot(): Promise<boolean> {
  const source = snapshotSource?.();
  if (source === undefined) return false;

  let directory: string | undefined;
  try {
    await ensureSnapshotTable();

    directory = mkdtempSync(path.join(os.tmpdir(), 'cbai-snapshot-'));
    const target = path.join(directory, 'snapshot.db');
    // The path is generated here from a mkdtemp prefix, never from request
    // data, so embedding it in the statement is not an injection surface.
    source.exec(`VACUUM INTO '${target.replace(/'/g, "''")}'`);

    const bytes = readFileSync(target);
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_SNAPSHOT_BYTES) {
      throw new Error(`refusing to upload ${bytes.byteLength} bytes`);
    }

    await execute(UPSERT_SQL, [
      { type: 'blob', base64: bytes.toString('base64') },
      { type: 'text', value: new Date().toISOString() },
    ]);

    lastPersistedAt = new Date().toISOString();
    lastError = undefined;
    return true;
  } catch (error) {
    lastError = error instanceof Error ? error.message : String(error);
    console.warn(`[db/durable] could not upload the cloud snapshot: ${lastError}`);
    return false;
  } finally {
    if (directory !== undefined) {
      try {
        rmSync(directory, { recursive: true, force: true });
      } catch {
        // A leftover temp directory is harmless.
      }
    }
  }
}

/**
 * Starts an upload, coalescing concurrent callers onto one request.
 *
 * The write path calls this synchronously after every mutating statement, so it
 * must never throw or block: a mirror failure is logged and the local database
 * stays authoritative.
 */
export function flushPersist(): Promise<boolean> {
  if (!durableMirrorConfigured()) return Promise.resolve(false);
  if (persistInFlight !== undefined) return persistInFlight;

  persistInFlight = uploadSnapshot().finally(() => {
    persistInFlight = undefined;
  });
  return persistInFlight;
}

/** Schedules an upload after a short quiet period. Called after each write. */
export function schedulePersist(): void {
  if (!durableMirrorConfigured()) return;
  if (persistTimer !== undefined) clearTimeout(persistTimer);
  persistTimer = setTimeout(() => {
    persistTimer = undefined;
    void flushPersist();
  }, PERSIST_DEBOUNCE_MS);
  // A pending timer must not keep a short-lived process alive.
  if (typeof persistTimer === 'object' && typeof persistTimer.unref === 'function') {
    persistTimer.unref();
  }
}

/**
 * Uploads whatever is pending right now.
 *
 * The serverless handler calls this when the response finishes: the timer above
 * may not have fired yet, and an instance can be frozen soon after a response.
 * Best effort by design — the caller does not block its response on it.
 */
export async function flushPendingPersist(): Promise<boolean> {
  if (persistTimer !== undefined) {
    clearTimeout(persistTimer);
    persistTimer = undefined;
  }
  return flushPersist();
}
