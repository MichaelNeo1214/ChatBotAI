/**
 * Repository layer for productivity entities: projects, members, files,
 * memories, assistants, assistant_tools, scheduled_tasks, task_executions,
 * notifications. Strict user_id / project_id ownership isolation.
 */

import { db } from '../index.ts';
import type { SQLInputValue } from 'node:sqlite';
import { toSqlValue } from './sql.ts';
import { randomUUID } from 'node:crypto';

export interface ProjectRow {
  id: string;
  workspace_id?: string;
  owner_id: string;
  name: string;
  description?: string;
  icon?: string;
  color?: string;
  custom_instructions?: string;
  is_favorite: number;
  is_archived: number;
  created_at: string;
}

export interface ProjectMemberRow {
  project_id: string;
  user_id: string;
  role: 'owner' | 'editor' | 'read_only';
  invited_by?: string;
  joined_at: string;
}

export interface ProjectFileRow {
  project_id: string;
  file_id: string;
  added_by: string;
  created_at: string;
}

export interface UserMemoryRow {
  id: string;
  user_id: string;
  project_id?: string;
  category: 'preferences' | 'projects' | 'learning' | 'work' | 'instructions' | 'general';
  content: string;
  source_conversation_id?: string;
  approval_status: 'approved' | 'pending';
  expires_at?: string;
  created_at: string;
  updated_at: string;
}

export interface AssistantRow {
  id: string;
  creator_id: string;
  name: string;
  description?: string;
  avatar_url?: string;
  system_instruction?: string;
  behavior_config: string;
  response_style?: string;
  preferred_model_id?: string;
  user_custom_model_id?: string;
  greeting_message?: string;
  conversation_starters: string;
  visibility: 'private' | 'shared' | 'public' | 'featured';
  category: 'coding' | 'study' | 'writing' | 'data_analyst' | 'research' | 'business' | 'general';
  rating_avg: number;
  rating_count: number;
  is_archived: number;
  created_at: string;
  updated_at: string;
}

export interface AssistantToolRow {
  assistant_id: string;
  tool_key: string;
  is_enabled: number;
  config: string;
}

export interface ScheduledTaskRow {
  id: string;
  user_id: string;
  conversation_id?: string;
  assistant_id?: string;
  title: string;
  prompt: string;
  schedule_type: 'one_time' | 'daily' | 'weekly' | 'monthly' | 'custom';
  cron_expression?: string;
  timezone: string;
  next_run_at: string;
  last_run_at?: string;
  status: 'active' | 'paused' | 'completed' | 'failed';
  retry_count: number;
  max_retries: number;
  backoff_seconds: number;
  notification_channels: string;
  task_kind: string;
  source_url?: string;
  custom_interval_minutes?: number;
  last_output?: string;
  last_error?: string;
  created_at: string;
  updated_at: string;
}

export interface TaskExecutionRow {
  id: string;
  task_id: string;
  idempotency_key: string;
  status: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled';
  started_at?: string;
  finished_at?: string;
  output_summary?: string;
  result_conversation_id?: string;
  error_message?: string;
  attempt_number: number;
  created_at: string;
}

export interface NotificationRow {
  id: string;
  user_id: string;
  category: string;
  title: string;
  body: string;
  action_url?: string;
  is_read: number;
  delivery_channels: string;
  created_at: string;
}

const NOW_MS = `strftime('%Y-%m-%d %H:%M:%f', 'now')`;

// ---------------------------------------------------------------------------
// Projects
// ---------------------------------------------------------------------------

export function createProject(input: {
  ownerId: string;
  workspaceId?: string;
  name: string;
  description?: string;
  icon?: string;
  color?: string;
  customInstructions?: string;
}): ProjectRow {
  const id = randomUUID();
  db.prepare(
    `INSERT INTO projects
       (id, workspace_id, owner_id, name, description, icon, color, custom_instructions)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.workspaceId ?? null,
    input.ownerId,
    input.name,
    input.description ?? null,
    input.icon ?? null,
    input.color ?? null,
    input.customInstructions ?? null,
  );
  // Owner is automatically a member
  db.prepare(
    `INSERT OR IGNORE INTO project_members (project_id, user_id, role, invited_by) VALUES (?, ?, 'owner', ?)`,
  ).run(id, input.ownerId, input.ownerId);
  const row = getProject(id, input.ownerId);
  if (!row) throw new Error(`Project ${id} vanished immediately after insert`);
  return row;
}

export function getProject(id: string, userId: string): ProjectRow | undefined {
  return db
    .prepare(
      `SELECT p.* FROM projects p
       LEFT JOIN project_members pm ON pm.project_id = p.id AND pm.user_id = ?
       WHERE p.id = ? AND p.is_archived = 0 AND (p.owner_id = ? OR pm.user_id IS NOT NULL)`,
    )
    .get(userId, id, userId) as unknown as ProjectRow | undefined;
}

/** One project by id, without an owner filter. Used only by the share reader. */
export function getProjectById(id: string): ProjectRow | undefined {
  return db.prepare(`SELECT * FROM projects WHERE id = ?`).get(id) as unknown as
    | ProjectRow
    | undefined;
}

/** Like `getProject`, but archived projects are still visible (and restorable). */
export function getProjectAnyState(id: string, userId: string): ProjectRow | undefined {
  return db
    .prepare(
      `SELECT p.* FROM projects p
       LEFT JOIN project_members pm ON pm.project_id = p.id AND pm.user_id = ?
       WHERE p.id = ? AND (p.owner_id = ? OR pm.user_id IS NOT NULL)`,
    )
    .get(userId, id, userId) as unknown as ProjectRow | undefined;
}

export function listProjects(input: {
  userId: string;
  includeArchived?: boolean;
  favoritesOnly?: boolean;
}): ProjectRow[] {
  const { userId, includeArchived = false, favoritesOnly = false } = input;
  let sql = `
    SELECT DISTINCT p.* FROM projects p
    LEFT JOIN project_members pm ON pm.project_id = p.id AND pm.user_id = ?
    WHERE p.owner_id = ? OR pm.user_id IS NOT NULL
  `;
  const params: SQLInputValue[] = [userId, userId];
  if (!includeArchived) {
    sql += ` AND p.is_archived = 0`;
  }
  if (favoritesOnly) {
    sql += ` AND p.is_favorite = 1`;
  }
  sql += ` ORDER BY p.is_favorite DESC, p.created_at DESC`;
  return db.prepare(sql).all(...params) as unknown as ProjectRow[];
}

export function updateProject(
  id: string,
  userId: string,
  fields: Partial<Pick<
    ProjectRow, 'name' | 'description' | 'icon' | 'color' | 'custom_instructions' |
    'is_favorite' | 'is_archived'
  >>,
): boolean {
  const sets: string[] = [];
  const values: SQLInputValue[] = [];
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    sets.push(`${key} = ?`);
    values.push(toSqlValue(value));
  }
  if (sets.length === 0) return false;
  sets.push(`updated_at = ${NOW_MS}`);
  values.push(id, userId);
  const stmt = db.prepare(
    `UPDATE projects SET ${sets.join(', ')} WHERE id = ? AND owner_id = ?`,
  );
  return stmt.run(...values).changes > 0;
}

export function deleteProject(id: string, userId: string): boolean {
  const result = db.prepare(`DELETE FROM projects WHERE id = ? AND owner_id = ?`).run(id, userId);
  return result.changes > 0;
}

// ---------------------------------------------------------------------------
// Project members
// ---------------------------------------------------------------------------

export function addProjectMember(input: {
  projectId: string;
  userId: string;
  role?: 'owner' | 'editor' | 'read_only';
  invitedBy?: string;
}): ProjectMemberRow {
  db.prepare(
    `INSERT OR IGNORE INTO project_members (project_id, user_id, role, invited_by)
     VALUES (?, ?, ?, ?)`,
  ).run(input.projectId, input.userId, input.role ?? 'read_only', input.invitedBy ?? null);
  const row = db
    .prepare(`SELECT * FROM project_members WHERE project_id = ? AND user_id = ?`)
    .get(input.projectId, input.userId) as unknown as ProjectMemberRow | undefined;
  if (!row) throw new Error(`Project membership vanished immediately after insert`);
  return row;
}

export function getProjectMember(projectId: string, userId: string): ProjectMemberRow | undefined {
  return db
    .prepare(`SELECT * FROM project_members WHERE project_id = ? AND user_id = ?`)
    .get(projectId, userId) as unknown as ProjectMemberRow | undefined;
}

export function listProjectMembers(projectId: string): ProjectMemberRow[] {
  return db
    .prepare(`SELECT * FROM project_members WHERE project_id = ? ORDER BY joined_at ASC`)
    .all(projectId) as unknown as ProjectMemberRow[];
}

export function updateProjectMemberRole(
  projectId: string,
  userId: string,
  role: 'owner' | 'editor' | 'read_only',
): boolean {
  const result = db.prepare(
    `UPDATE project_members SET role = ? WHERE project_id = ? AND user_id = ? AND role != 'owner'`,
  ).run(role, projectId, userId);
  return result.changes > 0;
}

export function removeProjectMember(projectId: string, userId: string): boolean {
  const result = db.prepare(
    `DELETE FROM project_members WHERE project_id = ? AND user_id = ? AND role != 'owner'`,
  ).run(projectId, userId);
  return result.changes > 0;
}

export function getUserProjects(userId: string): ProjectRow[] {
  return listProjects({ userId });
}

// ---------------------------------------------------------------------------
// Project files
// ---------------------------------------------------------------------------

export function addProjectFile(input: {
  projectId: string;
  fileId: string;
  addedBy: string;
}): void {
  db.prepare(
    `INSERT OR IGNORE INTO project_files (project_id, file_id, added_by) VALUES (?, ?, ?)`,
  ).run(input.projectId, input.fileId, input.addedBy);
}

export function removeProjectFile(projectId: string, fileId: string): boolean {
  const result = db.prepare(
    `DELETE FROM project_files WHERE project_id = ? AND file_id = ?`,
  ).run(projectId, fileId);
  return result.changes > 0;
}

export function listProjectFiles(projectId: string): ProjectFileRow[] {
  return db
    .prepare(`SELECT * FROM project_files WHERE project_id = ? ORDER BY created_at DESC`)
    .all(projectId) as unknown as ProjectFileRow[];
}

// ---------------------------------------------------------------------------
// User memories
// ---------------------------------------------------------------------------

export function createUserMemory(input: {
  userId: string;
  projectId?: string;
  category: UserMemoryRow['category'];
  content: string;
  sourceConversationId?: string;
  approvalStatus?: 'approved' | 'pending';
  expiresAt?: string;
}): UserMemoryRow {
  const id = randomUUID();
  db.prepare(
    `INSERT INTO user_memories
       (id, user_id, project_id, category, content, source_conversation_id, approval_status, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.userId,
    input.projectId ?? null,
    input.category,
    input.content,
    input.sourceConversationId ?? null,
    input.approvalStatus ?? 'pending',
    input.expiresAt ?? null,
  );
  const row = getUserMemory(id);
  if (!row) throw new Error(`Memory ${id} vanished immediately after insert`);
  return row;
}

export function getUserMemory(id: string): UserMemoryRow | undefined {
  return db
    .prepare(`SELECT * FROM user_memories WHERE id = ?`)
    .get(id) as unknown as UserMemoryRow | undefined;
}

export function listUserMemories(input: {
  userId: string;
  category?: UserMemoryRow['category'];
  approvalStatus?: 'approved' | 'pending';
  projectId?: string;
  search?: string;
}): UserMemoryRow[] {
  let sql = `SELECT * FROM user_memories WHERE user_id = ?`;
  const params: SQLInputValue[] = [input.userId];
  if (input.category) {
    sql += ` AND category = ?`;
    params.push(input.category);
  }
  if (input.approvalStatus) {
    sql += ` AND approval_status = ?`;
    params.push(input.approvalStatus);
  }
  if (input.projectId) {
    sql += ` AND project_id = ?`;
    params.push(input.projectId);
  }
  if (input.search) {
    sql += ` AND content LIKE ?`;
    params.push(`%${input.search}%`);
  }
  sql += ` ORDER BY created_at DESC`;
  return db.prepare(sql).all(...params) as unknown as UserMemoryRow[];
}

export function updateUserMemory(
  id: string,
  userId: string,
  fields: Partial<Pick<
    UserMemoryRow, 'content' | 'category' | 'approval_status' | 'expires_at' | 'project_id'
  >>,
): boolean {
  const sets: string[] = [];
  const values: SQLInputValue[] = [];
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    sets.push(`${key} = ?`);
    values.push(toSqlValue(value));
  }
  if (sets.length === 0) return false;
  sets.push(`updated_at = ${NOW_MS}`);
  values.push(id, userId);
  const stmt = db.prepare(`UPDATE user_memories SET ${sets.join(', ')} WHERE id = ? AND user_id = ?`);
  return stmt.run(...values).changes > 0;
}

export function deleteUserMemory(id: string, userId: string): boolean {
  const result = db.prepare(`DELETE FROM user_memories WHERE id = ? AND user_id = ?`).run(id, userId);
  return result.changes > 0;
}

export function clearAllUserMemories(userId: string): number {
  const result = db.prepare(`DELETE FROM user_memories WHERE user_id = ?`).run(userId);
  return Number(result.changes);
}

// ---------------------------------------------------------------------------
// Assistants
// ---------------------------------------------------------------------------

export function createAssistant(input: {
  creatorId: string;
  name: string;
  description?: string;
  avatarUrl?: string;
  systemInstruction?: string;
  behaviorConfig?: Record<string, unknown>;
  responseStyle?: string;
  preferredModelId?: string;
  userCustomModelId?: string;
  greetingMessage?: string;
  conversationStarters?: string[];
  visibility?: 'private' | 'shared' | 'public' | 'featured';
  category?: AssistantRow['category'];
}): AssistantRow {
  const id = randomUUID();
  db.prepare(
    `INSERT INTO assistants
       (id, creator_id, name, description, avatar_url, system_instruction, behavior_config,
        response_style, preferred_model_id, user_custom_model_id, greeting_message,
        conversation_starters, visibility, category)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.creatorId,
    input.name,
    input.description ?? null,
    input.avatarUrl ?? null,
    input.systemInstruction ?? null,
    JSON.stringify(input.behaviorConfig ?? {}),
    input.responseStyle ?? 'balanced',
    input.preferredModelId ?? null,
    input.userCustomModelId ?? null,
    input.greetingMessage ?? null,
    JSON.stringify(input.conversationStarters ?? []),
    input.visibility ?? 'private',
    input.category ?? 'general',
  );
  const row = getAssistant(id);
  if (!row) throw new Error(`Assistant ${id} vanished immediately after insert`);
  return row;
}

export function getAssistant(id: string): AssistantRow | undefined {
  return db
    .prepare(`SELECT * FROM assistants WHERE id = ? AND is_archived = 0`)
    .get(id) as unknown as AssistantRow | undefined;
}

export function listAssistants(input?: {
  creatorId?: string;
  visibility?: 'private' | 'shared' | 'public' | 'featured';
  category?: AssistantRow['category'];
  search?: string;
}): AssistantRow[] {
  let sql = `SELECT * FROM assistants WHERE is_archived = 0`;
  const params: SQLInputValue[] = [];
  if (input?.creatorId) {
    sql += ` AND creator_id = ?`;
    params.push(input.creatorId);
  }
  if (input?.visibility) {
    sql += ` AND visibility = ?`;
    params.push(input.visibility);
  }
  if (input?.category) {
    sql += ` AND category = ?`;
    params.push(input.category);
  }
  if (input?.search) {
    sql += ` AND (name LIKE ? OR description LIKE ?)`;
    params.push(`%${input.search}%`, `%${input.search}%`);
  }
  sql += ` ORDER BY is_favorite DESC, rating_avg DESC, created_at DESC`;
  return db.prepare(sql).all(...params) as unknown as AssistantRow[];
}

export function updateAssistant(
  id: string,
  userId: string,
  fields: Partial<Pick<
    AssistantRow,
    'name' | 'description' | 'avatar_url' | 'system_instruction' | 'behavior_config' |
    'response_style' | 'preferred_model_id' | 'user_custom_model_id' | 'greeting_message' |
    'conversation_starters' | 'visibility' | 'category'
  >>,
): boolean {
  const sets: string[] = [];
  const values: SQLInputValue[] = [];
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    if (key === 'behavior_config' || key === 'conversation_starters') {
      sets.push(`${key} = ?`);
      values.push(JSON.stringify(value));
      continue;
    }
    sets.push(`${key} = ?`);
    values.push(toSqlValue(value));
  }
  if (sets.length === 0) return false;
  sets.push(`updated_at = ${NOW_MS}`);
  values.push(id, userId);
  const stmt = db.prepare(`UPDATE assistants SET ${sets.join(', ')} WHERE id = ? AND creator_id = ?`);
  return stmt.run(...values).changes > 0;
}

export function deleteAssistant(id: string, userId: string): boolean {
  const result = db.prepare(
    `UPDATE assistants SET is_archived = 1, updated_at = ${NOW_MS} WHERE id = ? AND creator_id = ?`,
  ).run(id, userId);
  return result.changes > 0;
}

// ---------------------------------------------------------------------------
// Assistant tools
// ---------------------------------------------------------------------------

export function setAssistantTool(input: {
  assistantId: string;
  toolKey: string;
  isEnabled: boolean;
  config?: Record<string, unknown>;
}): void {
  db.prepare(
    `INSERT INTO assistant_tools (assistant_id, tool_key, is_enabled, config)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(assistant_id, tool_key) DO UPDATE SET
       is_enabled = excluded.is_enabled,
       config = excluded.config`,
  ).run(input.assistantId, input.toolKey, input.isEnabled ? 1 : 0, JSON.stringify(input.config ?? {}));
}

export function getAssistantTools(assistantId: string): AssistantToolRow[] {
  return db
    .prepare(`SELECT * FROM assistant_tools WHERE assistant_id = ?`)
    .all(assistantId) as unknown as AssistantToolRow[];
}

// ---------------------------------------------------------------------------
// Scheduled tasks
// ---------------------------------------------------------------------------

export function createScheduledTask(input: {
  userId: string;
  conversationId?: string;
  assistantId?: string;
  title: string;
  prompt: string;
  scheduleType: ScheduledTaskRow['schedule_type'];
  cronExpression?: string;
  timezone: string;
  nextRunAt: string;
  notificationChannels?: string[];
  taskKind?: string;
  sourceUrl?: string;
  customIntervalMinutes?: number;
}): ScheduledTaskRow {
  const id = randomUUID();
  db.prepare(
    `INSERT INTO scheduled_tasks
       (id, user_id, conversation_id, assistant_id, title, prompt, schedule_type,
        cron_expression, timezone, next_run_at, notification_channels,
        task_kind, source_url, custom_interval_minutes)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.userId,
    input.conversationId ?? null,
    input.assistantId ?? null,
    input.title,
    input.prompt,
    input.scheduleType,
    input.cronExpression ?? null,
    input.timezone,
    input.nextRunAt,
    JSON.stringify(input.notificationChannels ?? ['in_app']),
    input.taskKind ?? 'reminder',
    input.sourceUrl ?? null,
    input.customIntervalMinutes ?? null,
  );
  const row = getScheduledTask(id);
  if (!row) throw new Error(`Task ${id} vanished immediately after insert`);
  return row;
}

export function getScheduledTask(id: string): ScheduledTaskRow | undefined {
  return db
    .prepare(`SELECT * FROM scheduled_tasks WHERE id = ?`)
    .get(id) as unknown as ScheduledTaskRow | undefined;
}

export function listScheduledTasksByUser(
  userId: string,
  status?: ScheduledTaskRow['status'],
): ScheduledTaskRow[] {
  if (status !== undefined) {
    return db
      .prepare(
        `SELECT * FROM scheduled_tasks WHERE user_id = ? AND status = ? ORDER BY next_run_at ASC`,
      )
      .all(userId, status) as unknown as ScheduledTaskRow[];
  }
  return db
    .prepare(
      `SELECT * FROM scheduled_tasks WHERE user_id = ? ORDER BY next_run_at ASC`,
    )
    .all(userId) as unknown as ScheduledTaskRow[];
}

/** One task, only when `userId` owns it. Cross-user access is a 404. */
export function getScheduledTaskForUser(
  id: string,
  userId: string,
): ScheduledTaskRow | undefined {
  return db
    .prepare(`SELECT * FROM scheduled_tasks WHERE id = ? AND user_id = ?`)
    .get(id, userId) as unknown as ScheduledTaskRow | undefined;
}

export function listDueScheduledTasks(): ScheduledTaskRow[] {
  const now = new Date().toISOString();
  return db
    .prepare(
      `SELECT * FROM scheduled_tasks
       WHERE status = 'active' AND next_run_at <= ? ORDER BY next_run_at ASC`,
    )
    .all(now) as unknown as ScheduledTaskRow[];
}

export function updateScheduledTask(
  id: string,
  userId: string,
  fields: Partial<Pick<
    ScheduledTaskRow,
    'title' | 'prompt' | 'schedule_type' | 'cron_expression' | 'timezone' |
    'next_run_at' | 'status' | 'max_retries' | 'backoff_seconds' | 'retry_count' |
    'task_kind' | 'source_url'
  >> & { notification_channels?: string[] },
): boolean {
  const sets: string[] = [];
  const values: SQLInputValue[] = [];
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    if (key === 'notification_channels') {
      sets.push(`${key} = ?`);
      values.push(JSON.stringify(value));
      continue;
    }
    sets.push(`${key} = ?`);
    values.push(toSqlValue(value));
  }
  if (sets.length === 0) return false;
  sets.push(`updated_at = ${NOW_MS}`);
  values.push(id, userId);
  const stmt = db.prepare(
    `UPDATE scheduled_tasks SET ${sets.join(', ')} WHERE id = ? AND user_id = ?`,
  );
  return stmt.run(...values).changes > 0;
}

export function deleteScheduledTask(id: string, userId: string): boolean {
  const result = db.prepare(
    `DELETE FROM scheduled_tasks WHERE id = ? AND user_id = ?`,
  ).run(id, userId);
  return result.changes > 0;
}

export function markTaskLastRun(id: string, lastRunAt: string): void {
  db.prepare(
    `UPDATE scheduled_tasks SET last_run_at = ?, updated_at = ${NOW_MS} WHERE id = ?`,
  ).run(lastRunAt, id);
}

/**
 * Records the outcome of one attempt on the task row itself: the last output,
 * the failure reason and the retry counter the worker reads next tick.
 */
export function recordTaskRun(input: {
  id: string;
  lastRunAt?: string;
  nextRunAt?: string;
  status?: ScheduledTaskRow['status'];
  retryCount?: number;
  lastOutput?: string | null;
  lastError?: string | null;
}): void {
  const sets: string[] = [];
  const values: SQLInputValue[] = [];
  if (input.lastRunAt !== undefined) {
    sets.push('last_run_at = ?');
    values.push(input.lastRunAt);
  }
  if (input.nextRunAt !== undefined) {
    sets.push('next_run_at = ?');
    values.push(input.nextRunAt);
  }
  if (input.status !== undefined) {
    sets.push('status = ?');
    values.push(input.status);
  }
  if (input.retryCount !== undefined) {
    sets.push('retry_count = ?');
    values.push(input.retryCount);
  }
  if (input.lastOutput !== undefined) {
    sets.push('last_output = ?');
    values.push(input.lastOutput);
  }
  if (input.lastError !== undefined) {
    sets.push('last_error = ?');
    values.push(input.lastError);
  }
  if (sets.length === 0) return;
  sets.push(`updated_at = ${NOW_MS}`);
  values.push(input.id);
  db.prepare(`UPDATE scheduled_tasks SET ${sets.join(', ')} WHERE id = ?`).run(...values);
}

// ---------------------------------------------------------------------------
// Task executions
// ---------------------------------------------------------------------------

export function createTaskExecution(input: {
  taskId: string;
  idempotencyKey: string;
  scheduledFor?: string;
  attemptNumber?: number;
}): TaskExecutionRow {
  const id = randomUUID();
  db.prepare(
    `INSERT INTO task_executions
       (id, task_id, idempotency_key, status, attempt_number, scheduled_for)
     VALUES (?, ?, ?, 'pending', ?, ?)`,
  ).run(
    id,
    input.taskId,
    input.idempotencyKey,
    input.attemptNumber ?? 1,
    input.scheduledFor ?? null,
  );
  const row = getTaskExecution(id);
  if (!row) throw new Error(`Task execution ${id} vanished immediately after insert`);
  return row;
}

/**
 * Claims one occurrence for execution.
 *
 * The UNIQUE index on `idempotency_key` is the whole guard: two workers racing
 * on the same occurrence both try to insert, exactly one insert succeeds, and
 * the loser gets `created: false` with the existing row instead of running the
 * task a second time. This is a database guarantee, not a check-then-write.
 */
export function claimTaskExecution(input: {
  taskId: string;
  idempotencyKey: string;
  scheduledFor?: string;
  attemptNumber?: number;
}): { execution: TaskExecutionRow; created: boolean } {
  const id = randomUUID();
  const result = db
    .prepare(
      `INSERT OR IGNORE INTO task_executions
         (id, task_id, idempotency_key, status, attempt_number, scheduled_for)
       VALUES (?, ?, ?, 'pending', ?, ?)`,
    )
    .run(
      id,
      input.taskId,
      input.idempotencyKey,
      input.attemptNumber ?? 1,
      input.scheduledFor ?? null,
    );
  const row = getTaskExecutionByIdempotencyKey(input.idempotencyKey);
  if (!row) throw new Error(`Task execution ${input.idempotencyKey} vanished immediately after claim`);
  return { execution: row, created: Number(result.changes) > 0 };
}

/**
 * Marks every running execution of one task as cancelled.
 *
 * The scheduler aborts its in-memory controller first; this is the durable
 * half, so an execution is never left `running` after a cancel even when the
 * worker is in another process or the abort raced the completion write.
 */
export function cancelRunningTaskExecutions(taskId: string): number {
  return Number(
    db
      .prepare(
        `UPDATE task_executions
         SET status = 'cancelled',
             finished_at = strftime('%Y-%m-%d %H:%M:%f', 'now'),
             error_message = COALESCE(error_message, 'Cancelled by the user')
         WHERE task_id = ? AND status IN ('pending', 'running')`,
      )
      .run(taskId).changes,
  );
}

/** Executions currently holding the task. Used for the execution limit. */
export function countRunningTaskExecutions(taskId: string): number {
  const row = db
    .prepare(`SELECT COUNT(*) AS c FROM task_executions WHERE task_id = ? AND status = 'running'`)
    .get(taskId) as unknown as { c: number };
  return Number(row.c);
}

export function getTaskExecution(id: string): TaskExecutionRow | undefined {
  return db
    .prepare(`SELECT * FROM task_executions WHERE id = ?`)
    .get(id) as unknown as TaskExecutionRow | undefined;
}

export function getTaskExecutionByIdempotencyKey(idempotencyKey: string): TaskExecutionRow | undefined {
  return db
    .prepare(`SELECT * FROM task_executions WHERE idempotency_key = ?`)
    .get(idempotencyKey) as unknown as TaskExecutionRow | undefined;
}

export function listTaskExecutionsByTask(taskId: string): TaskExecutionRow[] {
  return db
    .prepare(`SELECT * FROM task_executions WHERE task_id = ? ORDER BY created_at DESC`)
    .all(taskId) as unknown as TaskExecutionRow[];
}

export function updateTaskExecution(
  id: string,
  fields: Partial<Pick<
    TaskExecutionRow,
    'status' | 'started_at' | 'finished_at' | 'output_summary' |
    'result_conversation_id' | 'error_message' | 'attempt_number'
  >>,
): boolean {
  const sets: string[] = [];
  const values: SQLInputValue[] = [];
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    sets.push(`${key} = ?`);
    values.push(toSqlValue(value));
  }
  if (sets.length === 0) return false;
  values.push(id);
  const stmt = db.prepare(`UPDATE task_executions SET ${sets.join(', ')} WHERE id = ?`);
  return stmt.run(...values).changes > 0;
}

// ---------------------------------------------------------------------------
// Notifications
// ---------------------------------------------------------------------------

export function createNotification(input: {
  userId: string;
  category: string;
  title: string;
  body: string;
  actionUrl?: string;
  deliveryChannels?: string[];
}): NotificationRow {
  const id = randomUUID();
  db.prepare(
    `INSERT INTO notifications
       (id, user_id, category, title, body, action_url, delivery_channels)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.userId,
    input.category,
    input.title,
    input.body,
    input.actionUrl ?? null,
    JSON.stringify(input.deliveryChannels ?? ['in_app']),
  );
  const row = getNotification(id);
  if (!row) throw new Error(`Notification ${id} vanished immediately after insert`);
  return row;
}

export function getNotification(id: string): NotificationRow | undefined {
  return db.prepare(`SELECT * FROM notifications WHERE id = ?`).get(id) as unknown as NotificationRow | undefined;
}

export function listNotificationsByUser(input: {
  userId: string;
  unreadOnly?: boolean;
  category?: string;
  limit?: number;
  offset?: number;
}): NotificationRow[] {
  const { userId, unreadOnly = false, category, limit = 50, offset = 0 } = input;
  let sql = `SELECT * FROM notifications WHERE user_id = ?`;
  const params: SQLInputValue[] = [userId];
  if (unreadOnly) {
    sql += ` AND is_read = 0`;
  }
  if (category !== undefined) {
    sql += ` AND category = ?`;
    params.push(category);
  }
  sql += ` ORDER BY created_at DESC LIMIT ? OFFSET ?`;
  params.push(limit, offset);
  return db.prepare(sql).all(...params) as unknown as NotificationRow[];
}

/** DELETE /api/notifications — clear every notification for this account. */
export function clearAllNotifications(userId: string): number {
  const result = db.prepare(`DELETE FROM notifications WHERE user_id = ?`).run(userId);
  return Number(result.changes);
}

export function markNotificationRead(id: string, userId: string): boolean {
  const result = db.prepare(
    `UPDATE notifications SET is_read = 1 WHERE id = ? AND user_id = ?`,
  ).run(id, userId);
  return result.changes > 0;
}

export function markAllNotificationsRead(userId: string): number {
  const result = db.prepare(
    `UPDATE notifications SET is_read = 1 WHERE user_id = ? AND is_read = 0`,
  ).run(userId);
  return Number(result.changes);
}

export function deleteNotification(id: string, userId: string): boolean {
  const result = db.prepare(
    `DELETE FROM notifications WHERE id = ? AND user_id = ?`,
  ).run(id, userId);
  return result.changes > 0;
}

export function countUnreadNotifications(userId: string): number {
  const row = db
    .prepare(`SELECT COUNT(*) as c FROM notifications WHERE user_id = ? AND is_read = 0`)
    .get(userId) as unknown as { c: number };
  return row.c;
}

// ---------------------------------------------------------------------------
// Canvas documents (Section 12)
// ---------------------------------------------------------------------------

export interface CanvasDocumentRow {
  id: string;
  user_id: string;
  conversation_id?: string;
  title: string;
  mode: 'richtext' | 'markdown' | 'code';
  language?: string;
  content: string;
  created_at: string;
  updated_at: string;
}

export interface CanvasVersionRow {
  id: string;
  document_id: string;
  version_number: number;
  title: string;
  content: string;
  change_summary?: string;
  created_at: string;
}

export function createCanvasDocument(input: {
  userId: string;
  conversationId?: string;
  title?: string;
  mode?: 'richtext' | 'markdown' | 'code';
  language?: string;
  content?: string;
}): CanvasDocumentRow {
  const id = randomUUID();
  db.prepare(
    `INSERT INTO canvas_documents
       (id, user_id, conversation_id, title, mode, language, content)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.userId,
    input.conversationId ?? null,
    input.title ?? 'Untitled document',
    input.mode ?? 'markdown',
    input.language ?? null,
    input.content ?? '',
  );
  const row = getCanvasDocument(id);
  if (!row) throw new Error(`Canvas document ${id} vanished immediately after insert`);
  // Version 1 is the document as created, so the first edit always has
  // something to compare against and restore to.
  createCanvasVersion({ documentId: id, userId: input.userId, changeSummary: 'created' });
  return row;
}

export function getCanvasDocument(id: string, userId?: string): CanvasDocumentRow | undefined {
  if (userId !== undefined) {
    return db
      .prepare(`SELECT * FROM canvas_documents WHERE id = ? AND user_id = ?`)
      .get(id, userId) as unknown as CanvasDocumentRow | undefined;
  }
  return db
    .prepare(`SELECT * FROM canvas_documents WHERE id = ?`)
    .get(id) as unknown as CanvasDocumentRow | undefined;
}

export function listCanvasDocumentsByUser(input: {
  userId: string;
  limit?: number;
  offset?: number;
  search?: string;
}): CanvasDocumentRow[] {
  const { userId, limit = 50, offset = 0, search } = input;
  let sql = `SELECT * FROM canvas_documents WHERE user_id = ?`;
  const params: SQLInputValue[] = [userId];
  if (search) {
    sql += ` AND (title LIKE ? OR content LIKE ?)`;
    params.push(`%${search}%`, `%${search}%`);
  }
  sql += ` ORDER BY updated_at DESC LIMIT ? OFFSET ?`;
  params.push(limit, offset);
  return db.prepare(sql).all(...params) as unknown as CanvasDocumentRow[];
}

export function updateCanvasDocument(
  id: string,
  userId: string,
  fields: Partial<Pick<
    CanvasDocumentRow, 'title' | 'mode' | 'language' | 'content' | 'conversation_id'
  >>,
  createVersion = false,
): boolean {
  const sets: string[] = [];
  const values: SQLInputValue[] = [];
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    sets.push(`${key} = ?`);
    values.push(toSqlValue(value));
  }
  if (sets.length === 0) return false;
  sets.push(`updated_at = ${NOW_MS}`);
  values.push(id, userId);
  const stmt = db.prepare(
    `UPDATE canvas_documents SET ${sets.join(', ')} WHERE id = ? AND user_id = ?`,
  );
  const changed = stmt.run(...values).changes > 0;
  if (changed && createVersion) {
    createCanvasVersion({ documentId: id, userId, changeSummary: 'edit' });
  }
  return changed;
}

export function deleteCanvasDocument(id: string, userId: string): boolean {
  const result = db.prepare(
    `DELETE FROM canvas_documents WHERE id = ? AND user_id = ?`,
  ).run(id, userId);
  return result.changes > 0;
}

export function createCanvasVersion(input: {
  documentId: string;
  userId: string;
  versionNumber?: number;
  title?: string;
  content?: string;
  changeSummary?: string;
}): CanvasVersionRow {
  const doc = getCanvasDocument(input.documentId, input.userId);
  if (!doc) throw new Error(`Canvas document ${input.documentId} not found`);
  // Sequential numbering is the whole identity of a version: two edits in a
  // row used to both pick number 2 and collide on the unique index.
  const versionNumber =
    input.versionNumber ??
    Number(
      (db
        .prepare(
          `SELECT COALESCE(MAX(version_number), 0) + 1 AS next FROM canvas_versions WHERE document_id = ?`,
        )
        .get(input.documentId) as unknown as { next: number }).next,
    );
  const id = randomUUID();
  db.prepare(
    `INSERT INTO canvas_versions
       (id, document_id, version_number, title, content, change_summary)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.documentId,
    versionNumber,
    input.title ?? doc.title,
    input.content ?? doc.content,
    input.changeSummary ?? null,
  );
  const row = getCanvasVersion(id);
  if (!row) throw new Error(`Canvas version ${id} vanished immediately after insert`);
  return row;
}

export function getCanvasVersion(id: string): CanvasVersionRow | undefined {
  return db
    .prepare(`SELECT * FROM canvas_versions WHERE id = ?`)
    .get(id) as unknown as CanvasVersionRow | undefined;
}

export function listCanvasVersions(documentId: string): CanvasVersionRow[] {
  return db
    .prepare(
      `SELECT * FROM canvas_versions WHERE document_id = ? ORDER BY version_number ASC`,
    )
    .all(documentId) as unknown as CanvasVersionRow[];
}

export function restoreCanvasVersion(documentId: string, versionId: string, userId: string): boolean {
  const version = db
    .prepare(`SELECT * FROM canvas_versions WHERE id = ? AND document_id = ?`)
    .get(versionId, documentId) as unknown as CanvasVersionRow | undefined;
  if (!version) return false;
  const doc = getCanvasDocument(documentId, userId);
  if (!doc) return false;
  const current = db.prepare(
    `UPDATE canvas_documents SET title = ?, content = ?, updated_at = ${NOW_MS} WHERE id = ? AND user_id = ?`,
  ).run(version.title, version.content, documentId, userId);
  if (current.changes === 0) return false;
  // Record the restore as its own state: otherwise the history stops at the
  // version that was restored and can no longer explain the current content.
  createCanvasVersion({
    documentId,
    userId,
    changeSummary: `restored version ${version.version_number}`,
  });
  return true;
}

// ---------------------------------------------------------------------------
// Memory conflict detection helpers (Section 8)
// ---------------------------------------------------------------------------

export function findConflictingMemories(
  userId: string,
  category: UserMemoryRow['category'],
  content: string,
  excludeId?: string,
): UserMemoryRow[] {
  // A conflict is a same-category approved memory whose content shares
  // significant keyword overlap with the candidate.
  let sql = `SELECT * FROM user_memories WHERE user_id = ? AND category = ? AND approval_status = 'approved'`;
  const params: SQLInputValue[] = [userId, category];
  if (excludeId) {
    sql += ` AND id != ?`;
    params.push(excludeId);
  }
  const rows = db.prepare(sql).all(...params) as unknown as UserMemoryRow[];
  const candidateWords = new Set(
    content.toLowerCase().split(/\s+/).filter((w) => w.length > 3),
  );
  const conflicts: UserMemoryRow[] = [];
  for (const row of rows) {
    const existingWords = new Set(
      row.content.toLowerCase().split(/\s+/).filter((w) => w.length > 3),
    );
    const intersection = new Set(
      [...candidateWords].filter((w) => existingWords.has(w)),
    );
    const union = new Set([...candidateWords, ...existingWords]);
    const jaccard = intersection.size / Math.max(union.size, 1);
    if (jaccard >= 0.5) conflicts.push(row);
  }
  return conflicts;
}

export function purgeExpiredMemories(): number {
  const result = db.prepare(
    `DELETE FROM user_memories WHERE expires_at IS NOT NULL AND expires_at <= datetime('now')`,
  ).run();
  return Number(result.changes);
}

// ---------------------------------------------------------------------------
// Task audit trail (Section 23.4)
// ---------------------------------------------------------------------------

export interface TaskAuditRow {
  id: string;
  user_id?: string;
  task_id?: string;
  action: string;
  detail: string;
  created_at: string;
}

export function appendTaskAudit(input: {
  userId?: string;
  taskId?: string;
  action: string;
  detail?: Record<string, unknown>;
}): void {
  db.prepare(
    `INSERT INTO task_audit_log (id, user_id, task_id, action, detail)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(
    randomUUID(),
    input.userId ?? null,
    input.taskId ?? null,
    input.action,
    JSON.stringify(input.detail ?? {}),
  );
}

export function listTaskAudit(taskId: string, limit = 50): TaskAuditRow[] {
  return db
    .prepare(
      `SELECT * FROM task_audit_log WHERE task_id = ? ORDER BY created_at DESC LIMIT ?`,
    )
    .all(taskId, limit) as unknown as TaskAuditRow[];
}
