/**
 * Repository layer for admin/audit entities: feedback, audit_logs,
 * archived_conversations.
 */

import { db } from '../index.ts';
import type { SQLInputValue } from 'node:sqlite';
import { randomUUID } from 'node:crypto';

export interface FeedbackRow {
  id: string;
  user_id?: string;
  message_id?: string;
  rating: 'like' | 'dislike';
  category?: 'incorrect_info' | 'harmful_content' | 'technical_issue';
  comment?: string;
  created_at: string;
}

export interface AuditLogRow {
  id: string;
  actor_user_id?: string;
  action: string;
  resource_type: string;
  resource_id?: string;
  ip_hash: string;
  metadata: string;
  created_at: string;
}

export interface ArchivedConversationRow {
  id: string;
  conversation_id: string;
  user_id: string;
  folder: string;
  archived_at: string;
  created_at: string;
}

const NOW_MS = `strftime('%Y-%m-%d %H:%M:%f', 'now')`;

// ---------------------------------------------------------------------------
// Feedback
// ---------------------------------------------------------------------------

export function createFeedback(input: {
  userId?: string;
  messageId?: string;
  rating: 'like' | 'dislike';
  category?: 'incorrect_info' | 'harmful_content' | 'technical_issue';
  comment?: string;
}): FeedbackRow {
  const id = randomUUID();
  db.prepare(
    `INSERT INTO feedback (id, user_id, message_id, rating, category, comment)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.userId ?? null,
    input.messageId ?? null,
    input.rating,
    input.category ?? null,
    input.comment ?? null,
  );
  const row = getFeedback(id);
  if (!row) throw new Error(`Feedback ${id} vanished immediately after insert`);
  return row;
}

export function getFeedback(id: string): FeedbackRow | undefined {
  return db.prepare(`SELECT * FROM feedback WHERE id = ?`).get(id) as unknown as FeedbackRow | undefined;
}

export function listFeedbackByMessage(messageId: string): FeedbackRow[] {
  return db
    .prepare(`SELECT * FROM feedback WHERE message_id = ? ORDER BY created_at DESC`)
    .all(messageId) as unknown as FeedbackRow[];
}

export function listFeedbackByUser(userId: string, limit = 50): FeedbackRow[] {
  return db
    .prepare(`SELECT * FROM feedback WHERE user_id = ? ORDER BY created_at DESC LIMIT ?`)
    .all(userId, limit) as unknown as FeedbackRow[];
}

export function getFeedbackStats(): {
  total: number;
  likes: number;
  dislikes: number;
  byCategory: Record<string, number>;
} {
  const rows = db.prepare(`SELECT * FROM feedback`).all() as unknown as FeedbackRow[];
  const byCategory: Record<string, number> = {};
  let likes = 0;
  let dislikes = 0;
  for (const row of rows) {
    if (row.rating === 'like') likes += 1;
    if (row.rating === 'dislike') dislikes += 1;
    if (row.category) {
      byCategory[row.category] = (byCategory[row.category] ?? 0) + 1;
    }
  }
  return { total: rows.length, likes, dislikes, byCategory };
}

// ---------------------------------------------------------------------------
// Audit logs
// ---------------------------------------------------------------------------

export function createAuditLog(input: {
  actorUserId?: string;
  action: string;
  resourceType: string;
  resourceId?: string;
  ipHash: string;
  metadata?: Record<string, unknown>;
}): AuditLogRow {
  const id = randomUUID();
  db.prepare(
    `INSERT INTO audit_logs (id, actor_user_id, action, resource_type, resource_id, ip_hash, metadata)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.actorUserId ?? null,
    input.action,
    input.resourceType,
    input.resourceId ?? null,
    input.ipHash,
    JSON.stringify(input.metadata ?? {}),
  );
  const row = db
    .prepare(`SELECT * FROM audit_logs WHERE id = ?`)
    .get(id) as unknown as AuditLogRow | undefined;
  if (!row) throw new Error(`Audit log ${id} vanished immediately after insert`);
  return row;
}

export function listAuditLogs(input?: {
  actorUserId?: string;
  action?: string;
  limit?: number;
  offset?: number;
}): AuditLogRow[] {
  let sql = `SELECT * FROM audit_logs WHERE 1=1`;
  const params: SQLInputValue[] = [];
  if (input?.actorUserId) {
    sql += ` AND actor_user_id = ?`;
    params.push(input.actorUserId);
  }
  if (input?.action) {
    sql += ` AND action = ?`;
    params.push(input.action);
  }
  sql += ` ORDER BY created_at DESC LIMIT ? OFFSET ?`;
  params.push(input?.limit ?? 100, input?.offset ?? 0);
  return db.prepare(sql).all(...params) as unknown as AuditLogRow[];
}

// ---------------------------------------------------------------------------
// Archived conversations
// ---------------------------------------------------------------------------

export function archiveConversation(input: {
  conversationId: string;
  userId: string;
  folder?: string;
}): ArchivedConversationRow {
  const id = randomUUID();
  db.prepare(
    `INSERT OR IGNORE INTO archived_conversations
       (id, conversation_id, user_id, folder)
     VALUES (?, ?, ?, ?)`,
  ).run(id, input.conversationId, input.userId, input.folder ?? 'archive');
  const row = getArchivedConversation(input.conversationId);
  if (!row) throw new Error(`Archived conversation ${input.conversationId} vanished immediately after insert`);
  return row;
}

export function getArchivedConversation(conversationId: string): ArchivedConversationRow | undefined {
  return db
    .prepare(`SELECT * FROM archived_conversations WHERE conversation_id = ?`)
    .get(conversationId) as unknown as ArchivedConversationRow | undefined;
}

export function listArchivedConversationsByUser(userId: string): ArchivedConversationRow[] {
  return db
    .prepare(
      `SELECT * FROM archived_conversations WHERE user_id = ? ORDER BY archived_at DESC`,
    )
    .all(userId) as unknown as ArchivedConversationRow[];
}

export function unarchiveConversation(conversationId: string): boolean {
  const result = db.prepare(
    `DELETE FROM archived_conversations WHERE conversation_id = ?`,
  ).run(conversationId);
  return result.changes > 0;
}
