/**
 * Owner-scoped research history.
 *
 * A session row is created before the first search and updated after every
 * phase, so a run that is stopped (or a function instance that disappears) can
 * be listed, inspected and resumed. Steps carry the live progress timeline.
 */

import { randomUUID } from 'node:crypto';
import { db } from '../index.ts';

const NOW = `strftime('%Y-%m-%d %H:%M:%f', 'now')`;

export type ResearchStatus = 'running' | 'completed' | 'cancelled' | 'failed';

export interface ResearchSessionRow {
  id: string;
  owner_id: string;
  user_id: string | null;
  question: string;
  status: ResearchStatus;
  plan_json: string;
  report_markdown: string | null;
  citations_json: string;
  sources_json: string;
  progress: number;
  error: string | null;
  created_at: string;
  updated_at: string;
}

export interface ResearchStepRow {
  id: string;
  session_id: string;
  step_index: number;
  phase: string;
  title: string;
  detail_json: string;
  created_at: string;
}

export function createResearchSession(input: {
  ownerId: string;
  userId?: string | undefined;
  question: string;
}): ResearchSessionRow {
  const id = randomUUID();
  db.prepare(
    `INSERT INTO research_sessions (id, owner_id, user_id, question) VALUES (?, ?, ?, ?)`,
  ).run(id, input.ownerId, input.userId ?? null, input.question);

  const row = getResearchSession(id, input.ownerId);
  if (!row) throw new Error(`Research session ${id} vanished immediately after insert`);
  return row;
}

export function getResearchSession(id: string, ownerId: string): ResearchSessionRow | undefined {
  return db
    .prepare(`SELECT * FROM research_sessions WHERE id = ? AND owner_id = ?`)
    .get(id, ownerId) as unknown as ResearchSessionRow | undefined;
}

export function listResearchSessions(ownerId: string, limit = 20): ResearchSessionRow[] {
  return db
    .prepare(`SELECT * FROM research_sessions WHERE owner_id = ? ORDER BY created_at DESC LIMIT ?`)
    .all(ownerId, Math.min(Math.max(limit, 1), 100)) as unknown as ResearchSessionRow[];
}

export function updateResearchSession(
  id: string,
  ownerId: string,
  fields: Partial<
    Pick<ResearchSessionRow, 'status' | 'plan_json' | 'report_markdown' | 'citations_json' | 'sources_json' | 'progress' | 'error'>
  >,
): boolean {
  const entries = Object.entries(fields).filter(([, value]) => value !== undefined);
  if (entries.length === 0) return false;

  const assignments = entries.map(([key]) => `${key} = ?`).join(', ');
  const values = entries.map(([, value]) => value as string | number | null);

  const result = db
    .prepare(`UPDATE research_sessions SET ${assignments}, updated_at = ${NOW} WHERE id = ? AND owner_id = ?`)
    .run(...values, id, ownerId);

  return Number(result.changes) > 0;
}

export function deleteResearchSession(id: string, ownerId: string): boolean {
  db.prepare(`DELETE FROM research_steps WHERE session_id = ?`).run(id);
  const result = db.prepare(`DELETE FROM research_sessions WHERE id = ? AND owner_id = ?`).run(id, ownerId);
  return Number(result.changes) > 0;
}

/** Appends one step, numbering it after whatever is already stored. */
export function addResearchStep(input: {
  sessionId: string;
  phase: string;
  title: string;
  detail?: Record<string, unknown>;
}): ResearchStepRow {
  const next = db
    .prepare(`SELECT COALESCE(MAX(step_index), -1) + 1 AS next FROM research_steps WHERE session_id = ?`)
    .get(input.sessionId) as unknown as { next: number };

  const row: ResearchStepRow = {
    id: randomUUID(),
    session_id: input.sessionId,
    step_index: Number(next.next) || 0,
    phase: input.phase,
    title: input.title,
    detail_json: JSON.stringify(input.detail ?? {}),
    created_at: new Date().toISOString(),
  };

  db.prepare(
    `INSERT INTO research_steps (id, session_id, step_index, phase, title, detail_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(row.id, row.session_id, row.step_index, row.phase, row.title, row.detail_json, row.created_at);

  return row;
}

export function listResearchSteps(sessionId: string): ResearchStepRow[] {
  return db
    .prepare(`SELECT * FROM research_steps WHERE session_id = ? ORDER BY step_index ASC`)
    .all(sessionId) as unknown as ResearchStepRow[];
}
