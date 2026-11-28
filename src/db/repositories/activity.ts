/**
 * Activity Center and notification preferences/push subscriptions
 * (Sections 7.3 and 19).
 *
 * `activity_events` is a per-account feed of asynchronous work: an image that
 * finished generating, a document that finished indexing, a scheduled task that
 * ran. It is deliberately separate from `notifications`: notifications are
 * things the user must be told about, activity is what the platform did.
 */

import { randomUUID } from 'node:crypto';
import type { SQLInputValue } from 'node:sqlite';
import { db } from '../index.ts';
import { toSqlValue } from './sql.ts';

const NOW_MS = `strftime('%Y-%m-%d %H:%M:%f', 'now')`;

export type ActivityStatus = 'pending' | 'processing' | 'completed' | 'failed';

export interface ActivityEventRow {
  id: string;
  user_id: string;
  type: string;
  title: string;
  status: ActivityStatus;
  entity_type?: string;
  entity_id?: string;
  conversation_id?: string;
  action_url?: string;
  metadata: string;
  created_at: string;
  updated_at: string;
}

export type ActivityType =
  | 'image_generation'
  | 'document_analysis'
  | 'scheduled_task'
  | 'file_export'
  | 'project_update'
  | 'agent_run'
  | 'agent_approval'
  | 'assistant_created'
  | 'file_upload'
  | 'research'
  | 'voice';

export const ACTIVITY_TYPES: readonly ActivityType[] = [
  'image_generation',
  'document_analysis',
  'scheduled_task',
  'file_export',
  'project_update',
  'agent_run',
  'agent_approval',
  'assistant_created',
  'file_upload',
  'research',
  'voice',
];

export function createActivityEvent(input: {
  userId: string;
  type: string;
  title: string;
  status?: ActivityStatus;
  entityType?: string;
  entityId?: string;
  conversationId?: string;
  actionUrl?: string;
  metadata?: Record<string, unknown>;
}): ActivityEventRow {
  const id = randomUUID();
  db.prepare(
    `INSERT INTO activity_events
       (id, user_id, type, title, status, entity_type, entity_id, conversation_id,
        action_url, metadata)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.userId,
    input.type,
    input.title,
    input.status ?? 'completed',
    input.entityType ?? null,
    input.entityId ?? null,
    input.conversationId ?? null,
    input.actionUrl ?? null,
    JSON.stringify(input.metadata ?? {}),
  );
  const row = getActivityEvent(id, input.userId);
  if (!row) throw new Error(`Activity event ${id} vanished immediately after insert`);
  return row;
}

export function getActivityEvent(id: string, userId: string): ActivityEventRow | undefined {
  return db
    .prepare(`SELECT * FROM activity_events WHERE id = ? AND user_id = ?`)
    .get(id, userId) as unknown as ActivityEventRow | undefined;
}

export function updateActivityEvent(
  id: string,
  userId: string,
  fields: Partial<Pick<ActivityEventRow, 'status' | 'title' | 'action_url' | 'metadata'>>,
): boolean {
  const sets: string[] = [];
  const values: SQLInputValue[] = [];
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    sets.push(`${key} = ?`);
    values.push(key === 'metadata' ? JSON.stringify(value) : toSqlValue(value));
  }
  if (sets.length === 0) return false;
  sets.push(`updated_at = ${NOW_MS}`);
  values.push(id, userId);
  return (
    db
      .prepare(`UPDATE activity_events SET ${sets.join(', ')} WHERE id = ? AND user_id = ?`)
      .run(...values).changes > 0
  );
}

export function listActivityEvents(input: {
  userId: string;
  status?: ActivityStatus;
  type?: string;
  limit?: number;
  offset?: number;
}): ActivityEventRow[] {
  const { userId, status, type, limit = 50, offset = 0 } = input;
  let sql = `SELECT * FROM activity_events WHERE user_id = ?`;
  const params: SQLInputValue[] = [userId];
  if (status !== undefined) {
    sql += ` AND status = ?`;
    params.push(status);
  }
  if (type !== undefined) {
    sql += ` AND type = ?`;
    params.push(type);
  }
  sql += ` ORDER BY created_at DESC LIMIT ? OFFSET ?`;
  params.push(limit, offset);
  return db.prepare(sql).all(...params) as unknown as ActivityEventRow[];
}

export function clearActivityEvents(userId: string): number {
  return Number(db.prepare(`DELETE FROM activity_events WHERE user_id = ?`).run(userId).changes);
}

// ---------------------------------------------------------------------------
// Notification preferences
// ---------------------------------------------------------------------------

export interface NotificationPreferencesRow {
  user_id: string;
  in_app: number;
  browser_push: number;
  email: number;
  scheduled_task: number;
  task_completed: number;
  task_failed: number;
  generation_complete: number;
  file_processed: number;
  project_shared: number;
  security: number;
  system: number;
  maintenance: number;
  quiet_hours_start?: string | null;
  quiet_hours_end?: string | null;
  quiet_hours_timezone: string;
  updated_at: string;
}

export const NOTIFICATION_CATEGORIES = [
  'scheduled_task',
  'task_completed',
  'task_failed',
  'generation_complete',
  'file_processed',
  'project_shared',
  'security',
  'system',
  'maintenance',
] as const;

export function getNotificationPreferences(userId: string): NotificationPreferencesRow {
  const existing = db
    .prepare(`SELECT * FROM notification_preferences WHERE user_id = ?`)
    .get(userId) as unknown as NotificationPreferencesRow | undefined;
  if (existing) return existing;

  db.prepare(`INSERT OR IGNORE INTO notification_preferences (user_id) VALUES (?)`).run(userId);
  const created = db
    .prepare(`SELECT * FROM notification_preferences WHERE user_id = ?`)
    .get(userId) as unknown as NotificationPreferencesRow | undefined;
  if (!created) throw new Error(`Notification preferences for ${userId} vanished after insert`);
  return created;
}

export function updateNotificationPreferences(
  userId: string,
  fields: Partial<Omit<NotificationPreferencesRow, 'user_id' | 'updated_at'>>,
): NotificationPreferencesRow {
  getNotificationPreferences(userId);
  const sets: string[] = [];
  const values: SQLInputValue[] = [];
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    sets.push(`${key} = ?`);
    values.push(toSqlValue(value));
  }
  if (sets.length > 0) {
    sets.push(`updated_at = ${NOW_MS}`);
    values.push(userId);
    db.prepare(
      `UPDATE notification_preferences SET ${sets.join(', ')} WHERE user_id = ?`,
    ).run(...values);
  }
  return getNotificationPreferences(userId);
}

// ---------------------------------------------------------------------------
// Web Push subscriptions
// ---------------------------------------------------------------------------

export interface PushSubscriptionRow {
  id: string;
  user_id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  status: 'active' | 'expired' | 'failed';
  failure_count: number;
  last_error?: string;
  created_at: string;
  updated_at: string;
}

export function savePushSubscription(input: {
  userId: string;
  endpoint: string;
  p256dh: string;
  auth: string;
}): PushSubscriptionRow {
  db.prepare(
    `INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(endpoint) DO UPDATE SET
       user_id = excluded.user_id,
       p256dh = excluded.p256dh,
       auth = excluded.auth,
       status = 'active',
       failure_count = 0,
       last_error = NULL,
       updated_at = ${NOW_MS}`,
  ).run(randomUUID(), input.userId, input.endpoint, input.p256dh, input.auth);
  const row = db
    .prepare(`SELECT * FROM push_subscriptions WHERE endpoint = ?`)
    .get(input.endpoint) as unknown as PushSubscriptionRow | undefined;
  if (!row) throw new Error('Push subscription vanished immediately after insert');
  return row;
}

export function listPushSubscriptions(userId: string): PushSubscriptionRow[] {
  return db
    .prepare(`SELECT * FROM push_subscriptions WHERE user_id = ? ORDER BY created_at DESC`)
    .all(userId) as unknown as PushSubscriptionRow[];
}

/** Delivery bookkeeping: a send either succeeded, or moved closer to removal. */
export function recordPushDelivery(
  id: string,
  userId: string,
  outcome: { ok: boolean; error?: string },
): boolean {
  const sets = outcome.ok
    ? `status = 'active', failure_count = 0, last_error = NULL, updated_at = ${NOW_MS}`
    : `failure_count = failure_count + 1,
       status = CASE WHEN failure_count + 1 >= 3 THEN 'failed' ELSE 'active' END,
       last_error = ?,
       updated_at = ${NOW_MS}`;
  const values: SQLInputValue[] = outcome.ok ? [id, userId] : [outcome.error ?? 'delivery failed', id, userId];
  return (
    db.prepare(`UPDATE push_subscriptions SET ${sets} WHERE id = ? AND user_id = ?`).run(...values)
      .changes > 0
  );
}

export function deletePushSubscription(id: string, userId: string): boolean {
  return (
    db
      .prepare(`DELETE FROM push_subscriptions WHERE id = ? AND user_id = ?`)
      .run(id, userId).changes > 0
  );
}
