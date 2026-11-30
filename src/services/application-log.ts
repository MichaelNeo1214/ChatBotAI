/**
 * Small bounded application log used by the admin monitoring view.
 *
 * This is deliberately not a logging framework: the project already logs to
 * stdout. These rows exist so the dashboard can show recent errors without
 * shell access. Writes are best-effort and never throw into a request path.
 */

import { randomUUID } from 'node:crypto';
import { db } from '../db/index.ts';

export type ApplicationLogLevel = 'info' | 'warn' | 'error';

export function logApplication(input: {
  level: ApplicationLogLevel;
  scope: string;
  message: string;
  metadata?: Record<string, unknown>;
}): void {
  try {
    db.prepare(
      `INSERT INTO application_logs (id, level, scope, message, metadata)
       VALUES (?, ?, ?, ?, ?)`,
    ).run(
      randomUUID(),
      input.level,
      input.scope.slice(0, 80),
      input.message.slice(0, 2000),
      JSON.stringify(input.metadata ?? {}),
    );
    // Keep the table bounded; the admin view only needs recent history.
    db.prepare(
      `DELETE FROM application_logs WHERE id IN (
         SELECT id FROM application_logs ORDER BY created_at DESC LIMIT -1 OFFSET 2000
       )`,
    ).run();
  } catch {
    // Logging must not change the outcome of the request being logged.
  }
}

export function listApplicationLogs(input?: {
  level?: ApplicationLogLevel;
  limit?: number;
}) {
  if (input?.level) {
    return db
      .prepare(
        'SELECT * FROM application_logs WHERE level = ? ORDER BY created_at DESC LIMIT ?',
      )
      .all(input.level, input.limit ?? 100) as unknown as Array<Record<string, unknown>>;
  }
  return db
    .prepare('SELECT * FROM application_logs ORDER BY created_at DESC LIMIT ?')
    .all(input?.limit ?? 100) as unknown as Array<Record<string, unknown>>;
}
