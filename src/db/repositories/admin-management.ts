/**
 * Admin management reads/writes for Section 22.1 and the monitoring alert log.
 * Kept beside `admin.ts` (feedback/audit) so the original audit repository stays
 * focused on its existing callers.
 */

import { randomUUID } from 'node:crypto';
import type { SQLInputValue } from 'node:sqlite';
import { db } from '../index.ts';
import { toSqlValue } from './sql.ts';

const NOW_MS = `strftime('%Y-%m-%d %H:%M:%f', 'now')`;

export interface AdminUserListRow {
  id: string;
  email: string;
  name: string;
  role: 'user' | 'admin' | 'superadmin';
  status: 'active' | 'suspended' | 'deleted';
  email_verified: number;
  created_at: string;
  updated_at: string;
  plan_tier?: string;
  subscription_status?: string;
  custom_quotas?: string;
  total_tokens: number;
  total_requests: number;
}

export function listAdminUsers(input: {
  search?: string;
  role?: string;
  status?: string;
  limit?: number;
  offset?: number;
}): AdminUserListRow[] {
  let sql = `
    SELECT u.id, u.email, u.name, u.role, u.status, u.email_verified, u.created_at, u.updated_at,
           s.plan_tier, s.status AS subscription_status, s.custom_quotas,
           COALESCE((SELECT SUM(l.input_tokens + l.output_tokens) FROM usage_logs l
                     WHERE l.user_id = u.id), 0) AS total_tokens,
           COALESCE((SELECT COUNT(*) FROM usage_logs l WHERE l.user_id = u.id), 0) AS total_requests
    FROM users u
    LEFT JOIN subscriptions s ON s.user_id = u.id
    WHERE 1=1`;
  const params: SQLInputValue[] = [];
  if (input.search) {
    sql += ' AND (LOWER(u.email) LIKE ? OR LOWER(u.name) LIKE ?)';
    const like = `%${input.search.toLowerCase()}%`;
    params.push(like, like);
  }
  if (input.role) {
    sql += ' AND u.role = ?';
    params.push(input.role);
  }
  if (input.status) {
    sql += ' AND u.status = ?';
    params.push(input.status);
  }
  sql += ' ORDER BY u.created_at DESC LIMIT ? OFFSET ?';
  params.push(input.limit ?? 25, input.offset ?? 0);
  return db.prepare(sql).all(...params) as unknown as AdminUserListRow[];
}

export function countAdminUsers(input: { search?: string; role?: string; status?: string }): number {
  let sql = 'SELECT COUNT(*) AS total FROM users WHERE 1=1';
  const params: SQLInputValue[] = [];
  if (input.search) {
    sql += ' AND (LOWER(email) LIKE ? OR LOWER(name) LIKE ?)';
    const like = `%${input.search.toLowerCase()}%`;
    params.push(like, like);
  }
  if (input.role) {
    sql += ' AND role = ?';
    params.push(input.role);
  }
  if (input.status) {
    sql += ' AND status = ?';
    params.push(input.status);
  }
  const row = db.prepare(sql).get(...params) as { total: number } | undefined;
  return Number(row?.total ?? 0);
}

function parseJson(value: unknown): unknown {
  if (typeof value !== 'string') return value ?? {};
  try {
    return JSON.parse(value);
  } catch {
    return {};
  }
}

export function getAdminUserDetail(userId: string) {
  const user = db
    .prepare('SELECT * FROM users WHERE id = ?')
    .get(userId) as unknown as
    | (AdminUserListRow & { password_hash: string; email_key: string })
    | undefined;
  if (!user) return undefined;
  const { password_hash: _passwordHash, email_key: _emailKey, ...safeUser } = user;
  const subscription = db
    .prepare('SELECT * FROM subscriptions WHERE user_id = ? ORDER BY created_at DESC LIMIT 1')
    .get(userId) as unknown as Record<string, unknown> | undefined;
  const usage = db
    .prepare(
      `SELECT COUNT(*) AS requests,
              COALESCE(SUM(input_tokens), 0) AS input_tokens,
              COALESCE(SUM(output_tokens), 0) AS output_tokens,
              COALESCE(SUM(image_count), 0) AS images,
              COALESCE(SUM(estimated_cost_usd), 0) AS estimated_cost_usd
       FROM usage_logs WHERE user_id = ?`,
    )
    .get(userId) as Record<string, unknown> | undefined;
  const sessions = db
    .prepare(
      `SELECT session_id, device_info, ip_hash, expires_at, last_active_at, revoked_at, created_at
       FROM user_sessions WHERE user_id = ? ORDER BY created_at DESC LIMIT 20`,
    )
    .all(userId) as unknown as Array<Record<string, unknown>>;
  const conversations = db
    .prepare('SELECT COUNT(*) AS total FROM conversations WHERE user_id = ?')
    .get(userId) as { total: number } | undefined;
  const messages = db
    .prepare(
      `SELECT COUNT(*) AS total FROM messages m
       JOIN conversations c ON c.id = m.conversation_id WHERE c.user_id = ?`,
    )
    .get(userId) as { total: number } | undefined;
  return {
    user: { ...safeUser, email_verified: user.email_verified === 1 },
    subscription: subscription
      ? { ...subscription, custom_quotas: parseJson(subscription['custom_quotas']) }
      : null,
    usage: {
      requests: Number(usage?.['requests'] ?? 0),
      input_tokens: Number(usage?.['input_tokens'] ?? 0),
      output_tokens: Number(usage?.['output_tokens'] ?? 0),
      images: Number(usage?.['images'] ?? 0),
      estimated_cost_usd: Number(usage?.['estimated_cost_usd'] ?? 0),
      conversations: Number(conversations?.total ?? 0),
      messages: Number(messages?.total ?? 0),
    },
    sessions,
  };
}

export function countActiveAdmins(): number {
  const row = db
    .prepare(
      "SELECT COUNT(*) AS total FROM users WHERE role IN ('admin', 'superadmin') AND status = 'active'",
    )
    .get() as { total: number } | undefined;
  return Number(row?.total ?? 0);
}

export function updateAdminUser(
  userId: string,
  fields: Partial<{ role: 'user' | 'admin' | 'superadmin'; status: 'active' | 'suspended' }>,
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
  values.push(userId);
  return db.prepare(`UPDATE users SET ${sets.join(', ')} WHERE id = ?`).run(...values).changes > 0;
}

export function deleteAdminUser(userId: string): boolean {
  return db.prepare('DELETE FROM users WHERE id = ?').run(userId).changes > 0;
}

export function updateUserCustomQuotas(userId: string, quotas: Record<string, unknown>): boolean {
  const existing = db
    .prepare('SELECT id FROM subscriptions WHERE user_id = ? ORDER BY created_at DESC LIMIT 1')
    .get(userId) as { id: string } | undefined;
  if (!existing) {
    const now = new Date();
    const end = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);
    db.prepare(
      `INSERT INTO subscriptions
         (id, user_id, plan_tier, billing_cycle, status, current_period_start, current_period_end, custom_quotas)
       VALUES (?, ?, 'free', 'monthly', 'active', ?, ?, ?)`,
    ).run(randomUUID(), userId, now.toISOString(), end.toISOString(), JSON.stringify(quotas));
    return true;
  }
  return (
    db
      .prepare(`UPDATE subscriptions SET custom_quotas = ?, updated_at = ${NOW_MS} WHERE id = ?`)
      .run(JSON.stringify(quotas), existing.id).changes > 0
  );
}

export function listAuditLogRows(input: {
  action?: string;
  resourceType?: string;
  limit?: number;
  offset?: number;
}) {
  let sql = 'SELECT * FROM audit_logs WHERE 1=1';
  const params: SQLInputValue[] = [];
  if (input.action) {
    sql += ' AND action = ?';
    params.push(input.action);
  }
  if (input.resourceType) {
    sql += ' AND resource_type = ?';
    params.push(input.resourceType);
  }
  sql += ' ORDER BY created_at DESC LIMIT ? OFFSET ?';
  params.push(input.limit ?? 100, input.offset ?? 0);
  return db.prepare(sql).all(...params) as unknown as Array<Record<string, unknown>>;
}

export function createSystemAlert(input: {
  severity: 'info' | 'warning' | 'critical';
  type: string;
  message: string;
  metadata?: Record<string, unknown>;
}): void {
  db.prepare(
    `INSERT INTO system_alerts (id, severity, type, message, metadata)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(
    randomUUID(),
    input.severity,
    input.type,
    input.message,
    JSON.stringify(input.metadata ?? {}),
  );
}

export function listSystemAlerts(limit = 50) {
  return db
    .prepare('SELECT * FROM system_alerts ORDER BY created_at DESC LIMIT ?')
    .all(limit) as unknown as Array<Record<string, unknown>>;
}
