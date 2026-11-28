/**
 * Multi-step AI agent persistence (Sections 9.4 and 23.3).
 *
 * A run is the durable record of one goal decomposition: its plan, every step
 * with the tool input and output, the memory the engine accumulated, and the
 * terminal status. The engine reads the status between steps, which is what
 * makes cancellation immediate even when a run is waiting for approval.
 */

import { randomUUID } from 'node:crypto';
import type { SQLInputValue } from 'node:sqlite';
import { db } from '../index.ts';
import { toSqlValue } from './sql.ts';

const NOW_MS = `strftime('%Y-%m-%d %H:%M:%f', 'now')`;

export const AGENT_RUN_STATUSES = [
  'planning',
  'running',
  'awaiting_approval',
  'completed',
  'failed',
  'cancelled',
] as const;

export type AgentRunStatus = (typeof AGENT_RUN_STATUSES)[number];

export const AGENT_STEP_STATUSES = [
  'pending',
  'running',
  'awaiting_approval',
  'completed',
  'failed',
  'skipped',
  'rejected',
] as const;

export type AgentStepStatus = (typeof AGENT_STEP_STATUSES)[number];

export interface AgentRunRow {
  id: string;
  user_id: string;
  conversation_id?: string | null;
  assistant_id?: string | null;
  goal: string;
  status: AgentRunStatus;
  plan: string;
  memory: string;
  max_steps: number;
  step_count: number;
  error?: string | null;
  created_at: string;
  updated_at: string;
  completed_at?: string | null;
}

export interface AgentStepRow {
  id: string;
  run_id: string;
  position: number;
  kind: 'plan' | 'tool' | 'approval' | 'answer' | 'error';
  tool_key?: string | null;
  title: string;
  input: string;
  output: string;
  status: AgentStepStatus;
  error?: string | null;
  started_at?: string | null;
  finished_at?: string | null;
  created_at: string;
}

export interface PlannedStep {
  toolKey: string;
  title: string;
  input: Record<string, unknown>;
  requiresApproval?: boolean;
}

function all(sql: string, ...params: SQLInputValue[]): Array<Record<string, unknown>> {
  return db.prepare(sql).all(...params) as unknown as Array<Record<string, unknown>>;
}

function one(sql: string, ...params: SQLInputValue[]): Record<string, unknown> | undefined {
  return db.prepare(sql).get(...params) as unknown as Record<string, unknown> | undefined;
}

export function createAgentRun(input: {
  userId: string;
  goal: string;
  conversationId?: string;
  assistantId?: string;
  maxSteps: number;
}): AgentRunRow {
  const id = randomUUID();
  db.prepare(
    `INSERT INTO agent_runs (id, user_id, conversation_id, assistant_id, goal, status, max_steps)
     VALUES (?, ?, ?, ?, ?, 'planning', ?)`,
  ).run(
    id,
    input.userId,
    input.conversationId ?? null,
    input.assistantId ?? null,
    input.goal,
    input.maxSteps,
  );
  const row = getAgentRun(id, input.userId);
  if (!row) throw new Error(`Agent run ${id} vanished immediately after insert`);
  return row;
}

export function getAgentRun(id: string, userId: string): AgentRunRow | undefined {
  return one(`SELECT * FROM agent_runs WHERE id = ? AND user_id = ?`, id, userId) as unknown as
    | AgentRunRow
    | undefined;
}

/** Unscoped read for the engine, which already resolved the owning caller. */
export function getAgentRunById(id: string): AgentRunRow | undefined {
  return one(`SELECT * FROM agent_runs WHERE id = ?`, id) as unknown as AgentRunRow | undefined;
}

export function listAgentRuns(userId: string, limit = 20): AgentRunRow[] {
  return all(
    `SELECT * FROM agent_runs WHERE user_id = ? ORDER BY created_at DESC LIMIT ?`,
    userId,
    limit,
  ) as unknown as AgentRunRow[];
}

export interface AgentRunUpdate {
  status?: AgentRunStatus;
  plan?: unknown;
  memory?: unknown;
  stepCount?: number;
  error?: string | null;
  touchCompletion?: boolean;
}

export function updateAgentRun(id: string, update: AgentRunUpdate): void {
  const sets: string[] = [];
  const params: SQLInputValue[] = [];
  const put = (column: string, value: unknown): void => {
    sets.push(`${column} = ?`);
    params.push(toSqlValue(value));
  };

  if (update.status !== undefined) {
    put('status', update.status);
    if (update.status === 'completed' || update.status === 'failed' || update.status === 'cancelled') {
      sets.push(`completed_at = ${NOW_MS}`);
    }
  }
  if (update.plan !== undefined) put('plan', JSON.stringify(update.plan));
  if (update.memory !== undefined) put('memory', JSON.stringify(update.memory));
  if (update.stepCount !== undefined) put('step_count', update.stepCount);
  if (update.error !== undefined) put('error', update.error);

  if (sets.length === 0) return;
  sets.push(`updated_at = ${NOW_MS}`);
  params.push(id);
  db.prepare(`UPDATE agent_runs SET ${sets.join(', ')} WHERE id = ?`).run(...params);
}

/** The engine's cancellation check, read fresh from the database each step. */
export function isAgentRunCancelled(id: string): boolean {
  const row = one(`SELECT status FROM agent_runs WHERE id = ?`, id);
  return row?.['status'] === 'cancelled';
}

export function appendAgentStep(input: {
  runId: string;
  position: number;
  kind: AgentStepRow['kind'];
  title: string;
  toolKey?: string;
  input?: Record<string, unknown>;
  output?: Record<string, unknown>;
  status?: AgentStepStatus;
  error?: string | null;
}): AgentStepRow {
  const id = randomUUID();
  db.prepare(
    `INSERT INTO agent_steps (id, run_id, position, kind, tool_key, title, input, output, status, error)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.runId,
    input.position,
    input.kind,
    input.toolKey ?? null,
    input.title,
    JSON.stringify(input.input ?? {}),
    JSON.stringify(input.output ?? {}),
    input.status ?? 'pending',
    input.error ?? null,
  );
  const row = one(`SELECT * FROM agent_steps WHERE id = ?`, id) as unknown as AgentStepRow | undefined;
  if (!row) throw new Error('Agent step vanished immediately after insert');
  return row;
}

export interface AgentStepUpdate {
  status?: AgentStepStatus;
  output?: unknown;
  error?: string | null;
  markStarted?: boolean;
  markFinished?: boolean;
}

export function updateAgentStep(id: string, update: AgentStepUpdate): void {
  const sets: string[] = [];
  const params: SQLInputValue[] = [];
  const put = (column: string, value: unknown): void => {
    sets.push(`${column} = ?`);
    params.push(toSqlValue(value));
  };

  if (update.status !== undefined) put('status', update.status);
  if (update.output !== undefined) put('output', JSON.stringify(update.output));
  if (update.error !== undefined) put('error', update.error);
  if (update.markStarted === true) sets.push(`started_at = ${NOW_MS}`);
  if (update.markFinished === true) sets.push(`finished_at = ${NOW_MS}`);

  if (sets.length === 0) return;
  params.push(id);
  db.prepare(`UPDATE agent_steps SET ${sets.join(', ')} WHERE id = ?`).run(...params);
}

export function getAgentStep(id: string): AgentStepRow | undefined {
  return one(`SELECT * FROM agent_steps WHERE id = ?`, id) as unknown as AgentStepRow | undefined;
}

export function listAgentSteps(runId: string): AgentStepRow[] {
  return all(
    `SELECT * FROM agent_steps WHERE run_id = ? ORDER BY position ASC`,
    runId,
  ) as unknown as AgentStepRow[];
}

/** Steps still waiting for a human before they may run. */
export function pendingApprovalSteps(runId: string): AgentStepRow[] {
  return all(
    `SELECT * FROM agent_steps WHERE run_id = ? AND status = 'awaiting_approval' ORDER BY position ASC`,
    runId,
  ) as unknown as AgentStepRow[];
}
