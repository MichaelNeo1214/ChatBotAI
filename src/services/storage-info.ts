/**
 * Where the engine's SQLite file lives, and whether that location survives.
 *
 * Vercel functions have a read-only project directory and a writable /tmp. The
 * engine therefore falls back to /tmp/chatbotai.db on that platform — which
 * works, but /tmp is per-instance: a cold start or a second concurrent instance
 * starts from an empty database, so conversation trees (and uploads) are lost
 * without any error. That failure is silent by nature, which is exactly why it
 * has to be reported somewhere a person will look.
 *
 * This module answers the question once, so three callers agree:
 *   - the Vercel catch-all, which stamps `X-Engine-Storage` on every response
 *     and logs a single warning per instance;
 *   - `GET /api/storage`, which the app and operators can query;
 *   - the test suite.
 */

import os from 'node:os';
import path from 'node:path';
import { config } from '../config.ts';

export interface StorageInfo {
  /** Absolute path the SQLite handle opens. */
  path: string;
  /** False when the path is a temporary directory. */
  durable: boolean;
  reason: string;
  /** What to do about it, when not durable. */
  remedy: string | null;
  /**
   * True when ENGINE_REQUIRE_DURABLE_STORAGE=1 asks for a hard refusal on an
   * ephemeral path instead of a warning.
   */
  strict: boolean;
}

/** True when `candidate` sits inside `directory` (used for the temp check). */
function isInside(candidate: string, directory: string): boolean {
  const relative = path.relative(path.resolve(directory), path.resolve(candidate));
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

/** Classifies a database path. Exported for tests with an explicit path. */
export function classifyStoragePath(databasePath: string): StorageInfo {
  const resolved = path.resolve(databasePath);
  const temporaryRoots = [os.tmpdir(), '/tmp', '/var/tmp'].filter((root) => root !== '');
  const temporary = temporaryRoots.find((root) => resolved === path.resolve(root) || isInside(resolved, root));

  if (temporary !== undefined) {
    return {
      path: resolved,
      durable: false,
      reason: `The database is inside the temporary directory ${temporary}, which does not survive a restart or a second instance.`,
      remedy:
        'Point DATABASE_PATH at a persistent volume (or run the local server, which uses ./data/chatbot.db). ' +
        'Until then, conversations and uploads are lost when the instance is replaced.',
      strict: requireDurable(),
    };
  }

  return {
    path: resolved,
    durable: true,
    reason: 'The database lives on a persistent path.',
    remedy: null,
    strict: requireDurable(),
  };
}

/** Storage information for the running deployment. */
export function engineStorageInfo(): StorageInfo {
  return classifyStoragePath(config.databasePath);
}

/**
 * Whether a non-durable path should be refused rather than flagged.
 *
 * The default is to serve and report: a demo deployment still gets a working
 * tree engine. Turning this on trades that for a guarantee — a request either
 * reaches durable storage or fails loudly, never quietly forgetting data.
 *
 * Off unless the operator opts in explicitly: `1`, `true`, `yes` or `on`.
 */
export function requireDurable(): boolean {
  const value = (process.env['ENGINE_REQUIRE_DURABLE_STORAGE'] ?? '').trim().toLowerCase();
  return value === '1' || value === 'true' || value === 'yes' || value === 'on';
}
