/**
 * Sandbox run history and tool execution history (Sections 13.2 and 14.2).
 *
 * Artifacts are stored base64 in the database rather than on disk: a run's
 * temporary directory is deleted as soon as the process exits, and a downloaded
 * artifact has to outlive that directory. Each row is capped by the runner
 * before it is written.
 */

import { randomUUID } from 'node:crypto';
import type { SQLInputValue } from 'node:sqlite';
import { db } from '../index.ts';
import { toSqlValue } from './sql.ts';

const NOW_MS = `strftime('%Y-%m-%d %H:%M:%f', 'now')`;

export type SandboxStatus = 'queued' | 'running' | 'completed' | 'failed' | 'timeout' | 'unavailable';

export interface SandboxRunRow {
  id: string;
  user_id: string;
  language: string;
  code: string;
  status: SandboxStatus;
  stdout: string;
  stderr: string;
  exit_code?: number | null;
  duration_ms: number;
  error?: string | null;
  created_at: string;
}

export interface SandboxArtifactRow {
  id: string;
  run_id: string;
  filename: string;
  mime_type: string;
  size_bytes: number;
  content_base64: string;
  created_at: string;
}

export interface ToolInvocationRow {
  id: string;
  user_id: string;
  conversation_id?: string | null;
  tool_key: string;
  status: 'ok' | 'error' | 'cancelled';
  input: string;
  output: string;
  error?: string | null;
  duration_ms: number;
  created_at: string;
}

function one(sql: string, ...params: SQLInputValue[]): Record<string, unknown> | undefined {
  return db.prepare(sql).get(...params) as unknown as Record<string, unknown> | undefined;
}

function all(sql: string, ...params: SQLInputValue[]): Array<Record<string, unknown>> {
  return db.prepare(sql).all(...params) as unknown as Array<Record<string, unknown>>;
}

export function createSandboxRun(input: { userId: string; code: string; language?: string }): SandboxRunRow {
  const id = randomUUID();
  db.prepare(
    `INSERT INTO sandbox_runs (id, user_id, language, code, status) VALUES (?, ?, ?, ?, 'running')`,
  ).run(id, input.userId, input.language ?? 'python', input.code);
  const row = getSandboxRun(id, input.userId);
  if (!row) throw new Error(`Sandbox run ${id} vanished immediately after insert`);
  return row;
}

export function completeSandboxRun(
  id: string,
  result: {
    status: SandboxStatus;
    stdout: string;
    stderr: string;
    exitCode: number | null;
    durationMs: number;
    error?: string;
  },
): void {
  db.prepare(
    `UPDATE sandbox_runs
     SET status = ?, stdout = ?, stderr = ?, exit_code = ?, duration_ms = ?, error = ?
     WHERE id = ?`,
  ).run(
    result.status,
    result.stdout,
    result.stderr,
    result.exitCode,
    result.durationMs,
    result.error ?? null,
    id,
  );
}

export function getSandboxRun(id: string, userId: string): SandboxRunRow | undefined {
  return one(`SELECT * FROM sandbox_runs WHERE id = ? AND user_id = ?`, id, userId) as unknown as
    | SandboxRunRow
    | undefined;
}

export function listSandboxRuns(userId: string, limit = 20): SandboxRunRow[] {
  return all(
    `SELECT id, user_id, language, status, exit_code, duration_ms, error, created_at,
            substr(code, 1, 400) AS code, '' AS stdout, '' AS stderr
     FROM sandbox_runs WHERE user_id = ? ORDER BY created_at DESC LIMIT ?`,
    userId,
    limit,
  ) as unknown as SandboxRunRow[];
}

export function addSandboxArtifact(input: {
  runId: string;
  filename: string;
  mimeType: string;
  contentBase64: string;
}): SandboxArtifactRow {
  const id = randomUUID();
  const size = Math.floor((input.contentBase64.length * 3) / 4);
  db.prepare(
    `INSERT INTO sandbox_artifacts (id, run_id, filename, mime_type, size_bytes, content_base64)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(id, input.runId, input.filename, input.mimeType, size, input.contentBase64);
  const row = one(`SELECT * FROM sandbox_artifacts WHERE id = ?`, id) as unknown as
    | SandboxArtifactRow
    | undefined;
  if (!row) throw new Error('Sandbox artifact vanished immediately after insert');
  return row;
}

/** Metadata only — the base64 payload is fetched for one artifact at a time. */
export function listSandboxArtifacts(
  runId: string,
): Array<Omit<SandboxArtifactRow, 'content_base64'>> {
  return all(
    `SELECT id, run_id, filename, mime_type, size_bytes, created_at
     FROM sandbox_artifacts WHERE run_id = ? ORDER BY filename ASC`,
    runId,
  ) as unknown as Array<Omit<SandboxArtifactRow, 'content_base64'>>;
}

export function getSandboxArtifact(
  artifactId: string,
  userId: string,
): SandboxArtifactRow | undefined {
  return one(
    `SELECT a.* FROM sandbox_artifacts a
     JOIN sandbox_runs r ON r.id = a.run_id
     WHERE a.id = ? AND r.user_id = ?`,
    artifactId,
    userId,
  ) as unknown as SandboxArtifactRow | undefined;
}

// ---------------------------------------------------------------------------
// Tool execution history
// ---------------------------------------------------------------------------

export function recordToolInvocation(input: {
  userId: string;
  toolKey: string;
  status: 'ok' | 'error' | 'cancelled';
  input?: unknown;
  output?: unknown;
  error?: string;
  durationMs?: number;
  conversationId?: string;
}): ToolInvocationRow {
  const id = randomUUID();
  db.prepare(
    `INSERT INTO tool_invocations
       (id, user_id, conversation_id, tool_key, status, input, output, error, duration_ms)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.userId,
    input.conversationId ?? null,
    input.toolKey,
    input.status,
    JSON.stringify(input.input ?? {}),
    JSON.stringify(input.output ?? {}),
    input.error ?? null,
    input.durationMs ?? 0,
  );
  const row = one(`SELECT * FROM tool_invocations WHERE id = ?`, id) as unknown as
    | ToolInvocationRow
    | undefined;
  if (!row) throw new Error('Tool invocation vanished immediately after insert');
  return row;
}

export function listToolInvocations(userId: string, limit = 30): ToolInvocationRow[] {
  return all(
    `SELECT * FROM tool_invocations WHERE user_id = ? ORDER BY created_at DESC LIMIT ?`,
    userId,
    limit,
  ) as unknown as ToolInvocationRow[];
}

export function getToolInvocation(id: string, userId: string): ToolInvocationRow | undefined {
  return one(`SELECT * FROM tool_invocations WHERE id = ? AND user_id = ?`, id, userId) as unknown as
    | ToolInvocationRow
    | undefined;
}

/** Removes history older than `days`, so the table cannot grow without bound. */
export function pruneToolInvocations(userId: string, days = 90): number {
  return Number(
    db
      .prepare(
        `DELETE FROM tool_invocations
         WHERE user_id = ? AND created_at < datetime('now', ?)`,
      )
      .run(userId, `-${days} days`).changes,
  );
}

export function touchToolInvocation(
  id: string,
  update: { status?: 'ok' | 'error' | 'cancelled'; output?: unknown; error?: string; durationMs?: number },
): void {
  const sets: string[] = [];
  const params: SQLInputValue[] = [];
  if (update.status !== undefined) {
    sets.push('status = ?');
    params.push(update.status);
  }
  if (update.output !== undefined) {
    sets.push('output = ?');
    params.push(JSON.stringify(update.output));
  }
  if (update.error !== undefined) {
    sets.push('error = ?');
    params.push(update.error);
  }
  if (update.durationMs !== undefined) {
    sets.push('duration_ms = ?');
    params.push(update.durationMs);
  }
  if (sets.length === 0) return;
  params.push(id);
  db.prepare(`UPDATE tool_invocations SET ${sets.join(', ')} WHERE id = ?`).run(...params);
}

/** Keeps `updated_at` meaningful on a table whose only timestamp is created_at. */
export const TOOL_INVOCATION_NOW = NOW_MS;

export function sqlValue(value: unknown): SQLInputValue {
  return toSqlValue(value);
}
