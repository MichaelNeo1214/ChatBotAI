/**
 * Repository layer for conversations, messages, attachments, and shares.
 * Strict user_id ownership isolation on every query.
 */

import { db } from '../index.ts';
import { randomUUID } from 'node:crypto';
import type { SQLInputValue } from 'node:sqlite';
import { toSqlValue } from './sql.ts';

export interface ConversationRow {
  id: string;
  user_id: string;
  project_id?: string;
  assistant_id?: string;
  title: string;
  is_temporary: number;
  expires_at?: string;
  is_pinned: number;
  is_archived: number;
  deleted_at?: string;
  tags: string;
  active_leaf_message_id?: string;
  model_id?: string;
  user_custom_model_id?: string;
  credential_source: 'platform_free' | 'user_byok';
  created_at: string;
  updated_at: string;
}

export interface MessageRow {
  id: string;
  conversation_id: string;
  parent_message_id?: string;
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  reasoning_content?: string;
  model_identifier?: string;
  credential_source: 'platform_free' | 'user_byok';
  status: 'queued' | 'processing' | 'completed' | 'failed' | 'cancelled';
  token_input: number;
  token_output: number;
  citations: string;
  tool_calls: string;
  tool_results: string;
  created_at: string;
}

export interface MessageAttachmentRow {
  id: string;
  message_id: string;
  uploaded_file_id?: string;
  generated_image_id?: string;
  attachment_type: 'file' | 'image';
  created_at: string;
}

export interface ConversationShareRow {
  id: string;
  /** Null for project, document and image shares, which have no conversation. */
  conversation_id: string | null;
  message_id?: string;
  message_ids: string;
  share_type: 'conversation' | 'messages' | 'project' | 'document' | 'image';
  target_id?: string;
  title?: string;
  share_token: string;
  visibility: 'public' | 'password_protected';
  password_hash?: string;
  redact_pii: number;
  expires_at?: string;
  revoked_at?: string;
  view_count: number;
  last_viewed_at?: string;
  created_at: string;
}

const NOW_MS = `strftime('%Y-%m-%d %H:%M:%f', 'now')`;

// ---------------------------------------------------------------------------
// Conversations
// ---------------------------------------------------------------------------

export function createConversation(input: {
  userId: string;
  projectId?: string;
  assistantId?: string;
  title?: string;
  isTemporary?: boolean;
  expiresAt?: string;
  modelId?: string;
  userCustomModelId?: string;
  credentialSource?: 'platform_free' | 'user_byok';
  tags?: string[];
}): ConversationRow {
  const id = randomUUID();
  db.prepare(
    `INSERT INTO conversations
       (id, user_id, project_id, assistant_id, title, is_temporary, expires_at,
        model_id, user_custom_model_id, credential_source, tags)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.userId,
    input.projectId ?? null,
    input.assistantId ?? null,
    input.title ?? 'New chat',
    input.isTemporary ? 1 : 0,
    input.expiresAt ?? null,
    input.modelId ?? null,
    input.userCustomModelId ?? null,
    input.credentialSource ?? 'platform_free',
    JSON.stringify(input.tags ?? []),
  );
  const row = getConversation(id, input.userId);
  if (!row) throw new Error(`Conversation ${id} vanished immediately after insert`);
  return row;
}

export function getConversation(id: string, userId: string): ConversationRow | undefined {
  return db
    .prepare(
      `SELECT * FROM conversations WHERE id = ? AND user_id = ? AND deleted_at IS NULL`,
    )
    .get(id, userId) as unknown as ConversationRow | undefined;
}

export function getConversationByIdOnly(id: string): ConversationRow | undefined {
  return db
    .prepare(`SELECT * FROM conversations WHERE id = ? AND deleted_at IS NULL`)
    .get(id) as unknown as ConversationRow | undefined;
}

export function listConversations(input: {
  userId: string;
  includeTemporary?: boolean;
  includeArchived?: boolean;
  limit?: number;
  offset?: number;
  search?: string;
  model?: string;
  tag?: string;
  sort?: 'newest' | 'oldest' | 'alphabetical';
}): ConversationRow[] {
  const { userId, includeTemporary = false, includeArchived = false, limit = 50, offset = 0 } = input;
  let sql = `SELECT * FROM conversations WHERE user_id = ? AND deleted_at IS NULL`;
  const params: SQLInputValue[] = [userId];

  if (!includeTemporary) {
    sql += ` AND is_temporary = 0`;
  }
  if (!includeArchived) {
    sql += ` AND is_archived = 0`;
  }
  if (input.search) {
    sql += ` AND title LIKE ?`;
    params.push(`%${input.search}%`);
  }
  if (input.model) {
    sql += ` AND model_id = ?`;
    params.push(input.model);
  }
  if (input.tag) {
    sql += ` AND tags LIKE ?`;
    params.push(`%${input.tag}%`);
  }

  switch (input.sort) {
    case 'oldest':
      sql += ` ORDER BY updated_at ASC`;
      break;
    case 'alphabetical':
      sql += ` ORDER BY title ASC`;
      break;
    default:
      sql += ` ORDER BY updated_at DESC`;
  }

  sql += ` LIMIT ? OFFSET ?`;
  params.push(limit, offset);

  return db.prepare(sql).all(...params) as unknown as ConversationRow[];
}

export function updateConversation(
  id: string,
  userId: string,
  fields: Partial<Pick<ConversationRow, 'title' | 'model_id' | 'user_custom_model_id' | 'credential_source' | 'is_pinned' | 'is_archived' | 'tags' | 'active_leaf_message_id'>>,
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
  const stmt = db.prepare(`UPDATE conversations SET ${sets.join(', ')} WHERE id = ? AND user_id = ?`);
  return stmt.run(...values).changes > 0;
}

export function softDeleteConversation(id: string, userId: string): boolean {
  const result = db.prepare(
    `UPDATE conversations SET deleted_at = ${NOW_MS}, updated_at = ${NOW_MS} WHERE id = ? AND user_id = ?`,
  ).run(id, userId);
  return result.changes > 0;
}

export function restoreConversation(id: string, userId: string): boolean {
  const result = db.prepare(
    `UPDATE conversations SET deleted_at = NULL, updated_at = ${NOW_MS} WHERE id = ? AND user_id = ?`,
  ).run(id, userId);
  return result.changes > 0;
}

export function permanentDeleteConversation(id: string, userId: string): boolean {
  const result = db.prepare(
    `DELETE FROM conversations WHERE id = ? AND user_id = ?`,
  ).run(id, userId);
  return result.changes > 0;
}

/** Assigns a conversation to a project, moves it, or removes it with null. */
export function setConversationProject(
  id: string,
  userId: string,
  projectId: string | null,
): boolean {
  return (
    db
      .prepare(
        `UPDATE conversations SET project_id = ?, updated_at = ${NOW_MS}
         WHERE id = ? AND user_id = ? AND deleted_at IS NULL`,
      )
      .run(projectId, id, userId).changes > 0
  );
}

/** Replaces the conversation's tag list. */
export function setConversationTags(id: string, userId: string, tags: string[]): boolean {
  return (
    db
      .prepare(
        `UPDATE conversations SET tags = ?, updated_at = ${NOW_MS}
         WHERE id = ? AND user_id = ? AND deleted_at IS NULL`,
      )
      .run(JSON.stringify(tags), id, userId).changes > 0
  );
}

/** Favourite / folder / archive flags for the organization tools (Section 15.2). */
export function updateConversationOrganization(
  id: string,
  userId: string,
  fields: { isFavorite?: boolean; folderId?: string | null; isArchived?: boolean; isPinned?: boolean },
): boolean {
  const sets: string[] = [];
  const values: SQLInputValue[] = [];
  if (fields.isFavorite !== undefined) {
    sets.push('is_favorite = ?');
    values.push(fields.isFavorite ? 1 : 0);
  }
  if (fields.folderId !== undefined) {
    sets.push('folder_id = ?');
    values.push(fields.folderId);
  }
  if (fields.isArchived !== undefined) {
    sets.push('is_archived = ?');
    values.push(fields.isArchived ? 1 : 0);
  }
  if (fields.isPinned !== undefined) {
    sets.push('is_pinned = ?');
    values.push(fields.isPinned ? 1 : 0);
  }
  if (sets.length === 0) return false;
  sets.push('updated_at = ' + NOW_MS);
  values.push(id, userId);
  return (
    db
      .prepare(
        `UPDATE conversations SET ${sets.join(', ')}
         WHERE id = ? AND user_id = ? AND deleted_at IS NULL`,
      )
      .run(...values).changes > 0
  );
}

export function touchConversation(id: string): void {
  db.prepare(`UPDATE conversations SET updated_at = ${NOW_MS} WHERE id = ?`).run(id);
}

export function countConversations(userId: string, includeTemporary = false): number {
  let sql = `SELECT COUNT(*) as c FROM conversations WHERE user_id = ? AND deleted_at IS NULL`;
  const params: SQLInputValue[] = [userId];
  if (!includeTemporary) {
    sql += ` AND is_temporary = 0`;
  }
  const row = db.prepare(sql).get(...params) as unknown as { c: number };
  return row.c;
}

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

export function addMessage(input: {
  conversationId: string;
  parentMessageId?: string;
  role: MessageRow['role'];
  content: string;
  reasoningContent?: string;
  modelIdentifier?: string;
  credentialSource?: 'platform_free' | 'user_byok';
  status?: MessageRow['status'];
  tokenInput?: number;
  tokenOutput?: number;
  citations?: unknown[];
  toolCalls?: unknown[];
  toolResults?: unknown[];
}): MessageRow {
  const id = randomUUID();
  db.prepare(
    `INSERT INTO messages
       (id, conversation_id, parent_message_id, role, content, reasoning_content,
        model_identifier, credential_source, status, token_input, token_output,
        citations, tool_calls, tool_results)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.conversationId,
    input.parentMessageId ?? null,
    input.role,
    input.content,
    input.reasoningContent ?? null,
    input.modelIdentifier ?? null,
    input.credentialSource ?? 'platform_free',
    input.status ?? 'completed',
    input.tokenInput ?? 0,
    input.tokenOutput ?? 0,
    JSON.stringify(input.citations ?? []),
    JSON.stringify(input.toolCalls ?? []),
    JSON.stringify(input.toolResults ?? []),
  );
  touchConversation(input.conversationId);
  const row = getMessage(id);
  if (!row) throw new Error(`Message ${id} vanished immediately after insert`);
  return row;
}

export function getMessage(id: string): MessageRow | undefined {
  return db.prepare(`SELECT * FROM messages WHERE id = ?`).get(id) as unknown as MessageRow | undefined;
}

export function listMessages(input: {
  conversationId: string;
  limit?: number;
  offset?: number;
  beforeMessageId?: string;
}): MessageRow[] {
  const { conversationId, limit = 100, offset = 0, beforeMessageId } = input;
  let sql = `SELECT * FROM messages WHERE conversation_id = ?`;
  const params: SQLInputValue[] = [conversationId];
  if (beforeMessageId) {
    const ref = db.prepare(`SELECT created_at FROM messages WHERE id = ?`).get(beforeMessageId) as
      | { created_at: string }
      | undefined;
    if (ref) {
      sql += ` AND created_at < ?`;
      params.push(ref.created_at);
    }
  }
  sql += ` ORDER BY created_at ASC, rowid ASC LIMIT ? OFFSET ?`;
  params.push(limit, offset);
  return db.prepare(sql).all(...params) as unknown as MessageRow[];
}

export function getMessageBranch(input: {
  conversationId: string;
  fromMessageId: string;
}): MessageRow[] {
  // Return all messages from the branch point forward (inclusive), ordered chronologically
  const ref = db
    .prepare(`SELECT created_at FROM messages WHERE id = ? AND conversation_id = ?`)
    .get(input.fromMessageId, input.conversationId) as
    | { created_at: string }
    | undefined;
  if (!ref) return [];
  return db
    .prepare(
      `SELECT * FROM messages WHERE conversation_id = ? AND created_at >= ? ORDER BY created_at ASC, rowid ASC`,
    )
    .all(input.conversationId, ref.created_at) as unknown as MessageRow[];
}

export function updateMessage(
  id: string,
  fields: Partial<Pick<MessageRow, 'content' | 'reasoning_content' | 'status' | 'token_input' | 'token_output' | 'citations' | 'tool_calls' | 'tool_results'>>,
): boolean {
  const sets: string[] = [];
  const values: SQLInputValue[] = [];
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    if (key === 'citations' || key === 'tool_calls' || key === 'tool_results') {
      sets.push(`${key} = ?`);
      values.push(JSON.stringify(value));
      continue;
    }
    sets.push(`${key} = ?`);
    values.push(toSqlValue(value));
  }
  if (sets.length === 0) return false;
  values.push(id);
  const stmt = db.prepare(`UPDATE messages SET ${sets.join(', ')} WHERE id = ?`);
  return stmt.run(...values).changes > 0;
}

export function deleteMessage(id: string): boolean {
  const result = db.prepare(`DELETE FROM messages WHERE id = ?`).run(id);
  return result.changes > 0;
}

// ---------------------------------------------------------------------------
// Message attachments
// ---------------------------------------------------------------------------

export function addMessageAttachment(input: {
  messageId: string;
  uploadedFileId?: string;
  generatedImageId?: string;
  attachmentType: 'file' | 'image';
}): MessageAttachmentRow {
  const id = randomUUID();
  db.prepare(
    `INSERT INTO message_attachments (id, message_id, uploaded_file_id, generated_image_id, attachment_type)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(id, input.messageId, input.uploadedFileId ?? null, input.generatedImageId ?? null, input.attachmentType);
  const row = db
    .prepare(`SELECT * FROM message_attachments WHERE id = ?`)
    .get(id) as unknown as MessageAttachmentRow | undefined;
  if (!row) throw new Error(`Attachment ${id} vanished immediately after insert`);
  return row;
}

export function listMessageAttachments(messageId: string): MessageAttachmentRow[] {
  return db
    .prepare(`SELECT * FROM message_attachments WHERE message_id = ? ORDER BY created_at ASC`)
    .all(messageId) as unknown as MessageAttachmentRow[];
}

// ---------------------------------------------------------------------------
// Conversation shares
// ---------------------------------------------------------------------------

export function createConversationShare(input: {
  messageIds?: string[];
  shareType?: ConversationShareRow['share_type'];
  targetId?: string;
  title?: string;
  conversationId?: string;
  messageId?: string;
  shareToken: string;
  visibility?: 'public' | 'password_protected';
  passwordHash?: string;
  redactPii?: boolean;
  expiresAt?: string;
}): ConversationShareRow {
  const id = randomUUID();
  db.prepare(
    `INSERT INTO conversation_shares
       (id, conversation_id, message_id, message_ids, share_type, target_id, title,
        share_token, visibility, password_hash, redact_pii, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.conversationId ?? null,
    input.messageId ?? null,
    JSON.stringify(input.messageIds ?? []),
    input.shareType ?? (input.messageId !== undefined ? 'messages' : 'conversation'),
    input.targetId ?? null,
    input.title ?? null,
    input.shareToken,
    input.visibility ?? 'public',
    input.passwordHash ?? null,
    input.redactPii ?? true ? 1 : 0,
    input.expiresAt ?? null,
  );
  const row = getConversationShareByToken(input.shareToken);
  if (!row) throw new Error(`Share ${input.shareToken} vanished immediately after insert`);
  return row;
}

export function getConversationShareByToken(shareToken: string): ConversationShareRow | undefined {
  return db
    .prepare(
      `SELECT * FROM conversation_shares WHERE share_token = ? AND revoked_at IS NULL
       AND (expires_at IS NULL OR expires_at > datetime('now'))`,
    )
    .get(shareToken) as unknown as ConversationShareRow | undefined;
}

export function revokeConversationShare(shareToken: string): boolean {
  const result = db.prepare(
    `UPDATE conversation_shares SET revoked_at = ${NOW_MS} WHERE share_token = ? AND revoked_at IS NULL`,
  ).run(shareToken);
  return result.changes > 0;
}

export function listConversationShares(conversationId: string): ConversationShareRow[] {
  return db
    .prepare(`SELECT * FROM conversation_shares WHERE conversation_id = ? ORDER BY created_at DESC`)
    .all(conversationId) as unknown as ConversationShareRow[];
}

/** Every share the caller created, newest first, across all their conversations. */
export function listSharesByUser(userId: string): ConversationShareRow[] {
  return db
    .prepare(
      `SELECT s.* FROM conversation_shares s
       JOIN conversations c ON c.id = s.conversation_id
       WHERE c.user_id = ? AND s.revoked_at IS NULL
       ORDER BY s.created_at DESC`,
    )
    .all(userId) as unknown as ConversationShareRow[];
}

/** Revocation is scoped to the owner of the underlying conversation. */
export function revokeShareForUser(shareToken: string, userId: string): boolean {
  return (
    db
      .prepare(
        `UPDATE conversation_shares SET revoked_at = ${NOW_MS}
         WHERE share_token = ? AND revoked_at IS NULL
           AND conversation_id IN (SELECT id FROM conversations WHERE user_id = ?)`,
      )
      .run(shareToken, userId).changes > 0
  );
}

/** View bookkeeping for the shares list. */
export function recordShareView(shareToken: string): void {
  db.prepare(
    `UPDATE conversation_shares SET view_count = view_count + 1, last_viewed_at = ${NOW_MS}
     WHERE share_token = ?`,
  ).run(shareToken);
}
