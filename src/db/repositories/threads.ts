/**
 * Owner-scoped repository for the message-tree conversation engine.
 *
 * Unlike `repositories/conversations.ts` (account-only), this layer accepts any
 * owner id — an account id or a guest browser id — so Temporary Chat and tree
 * branching work before signup, matching the rest of the app.
 *
 * Messages form a real tree: every row names its parent, and a conversation
 * points at the leaf the reader is currently on. A regenerate is a second
 * assistant child of the same user message; an edit-and-resend is a second user
 * child of the same parent. Nothing is overwritten, so every branch stays
 * reachable through the `< 1/N >` switcher.
 */

import { randomUUID } from 'node:crypto';
import type { SQLInputValue } from 'node:sqlite';
import { db } from '../index.ts';
import { toSqlValue } from './sql.ts';

export interface ThreadRow {
  id: string;
  owner_id: string;
  user_id: string | null;
  anonymous_id: string | null;
  title: string;
  is_temporary: number;
  expires_at: string | null;
  is_pinned: number;
  is_archived: number;
  deleted_at: string | null;
  tags: string;
  project_id: string | null;
  folder_id: string | null;
  is_favorite: number;
  active_leaf_message_id: string | null;
  model_id: string | null;
  credential_source: 'platform_free' | 'user_byok';
  created_at: string;
  updated_at: string;
}

export interface ThreadMessageRow {
  id: string;
  conversation_id: string;
  parent_message_id: string | null;
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  reasoning_content: string | null;
  model_identifier: string | null;
  credential_source: 'platform_free' | 'user_byok';
  status: 'queued' | 'processing' | 'completed' | 'failed' | 'cancelled';
  token_input: number;
  token_output: number;
  citations: string;
  tool_calls: string;
  tool_results: string;
  created_at: string;
}

const NOW_MS = `strftime('%Y-%m-%d %H:%M:%f', 'now')`;
const OWNER_MATCH = `(user_id = ? OR anonymous_id = ?)`;
const SELECT_THREAD = `
  SELECT *, COALESCE(user_id, anonymous_id) AS owner_id, model_id AS model
  FROM conversations`;

// ---------------------------------------------------------------------------
// Conversations
// ---------------------------------------------------------------------------

export function createThread(input: {
  ownerId: string;
  title?: string;
  modelId?: string;
  isTemporary?: boolean;
  expiresAt?: string;
  credentialSource?: 'platform_free' | 'user_byok';
}): ThreadRow {
  const id = randomUUID();
  db.prepare(
    `INSERT INTO conversations
       (id, user_id, anonymous_id, title, model_id, is_temporary, expires_at, credential_source)
     VALUES (
       ?,
       (SELECT id FROM users WHERE id = ?),
       CASE WHEN EXISTS (SELECT id FROM users WHERE id = ?) THEN NULL ELSE ? END,
       ?, ?, ?, ?, ?
     )`,
  ).run(
    id,
    input.ownerId,
    input.ownerId,
    input.ownerId,
    input.title ?? 'New chat',
    input.modelId ?? null,
    input.isTemporary ? 1 : 0,
    input.expiresAt ?? null,
    input.credentialSource ?? 'platform_free',
  );

  const row = getThread(id, input.ownerId);
  if (!row) throw new Error(`Conversation ${id} vanished immediately after insert`);
  return row;
}

/** A non-deleted conversation owned by `ownerId`. */
export function getThread(id: string, ownerId: string): ThreadRow | undefined {
  return db
    .prepare(`${SELECT_THREAD} WHERE id = ? AND ${OWNER_MATCH} AND deleted_at IS NULL`)
    .get(id, ownerId, ownerId) as unknown as ThreadRow | undefined;
}

/** Also returns trashed conversations, for the Trash view and restore. */
export function getThreadIncludingTrash(id: string, ownerId: string): ThreadRow | undefined {
  return db
    .prepare(`${SELECT_THREAD} WHERE id = ? AND ${OWNER_MATCH}`)
    .get(id, ownerId, ownerId) as unknown as ThreadRow | undefined;
}

export type ThreadSort = 'newest' | 'oldest' | 'alphabetical' | 'updated';
export type ThreadScope = 'active' | 'archived' | 'all';

export interface ThreadListFilters {
  search?: string;
  model?: string;
  sort?: ThreadSort;
  scope?: ThreadScope;
  /** `exclude` (default) hides temporary chats, `only` shows just those. */
  temporary?: 'exclude' | 'include' | 'only';
  /** Only the trash bin. */
  trash?: boolean;
  pinnedOnly?: boolean;
  createdFrom?: string;
  createdTo?: string;
  limit?: number;
  offset?: number;
}

function placeholders(count: number): string {
  return new Array(count).fill('?').join(', ');
}

export function listThreads(ownerId: string, filters: ThreadListFilters = {}): ThreadRow[] {
  let sql = `${SELECT_THREAD} WHERE ${OWNER_MATCH}`;
  const params: SQLInputValue[] = [ownerId, ownerId];

  if (filters.trash === true) {
    sql += ` AND deleted_at IS NOT NULL`;
  } else {
    sql += ` AND deleted_at IS NULL`;
  }

  // The trash bin shows everything that was deleted, archived or not, so the
  // archive filter only applies outside it.
  if (filters.trash !== true) {
    switch (filters.scope) {
      case 'archived':
        sql += ` AND is_archived = 1`;
        break;
      case 'all':
        break;
      default:
        sql += ` AND is_archived = 0`;
    }
  }

  if (filters.temporary === 'only') {
    sql += ` AND is_temporary = 1`;
  } else if (filters.temporary !== 'include') {
    sql += ` AND is_temporary = 0`;
  }

  if (filters.pinnedOnly === true) sql += ` AND is_pinned = 1`;

  if (filters.search !== undefined && filters.search.trim() !== '') {
    sql += ` AND title LIKE ?`;
    params.push(`%${filters.search.trim()}%`);
  }
  if (filters.model !== undefined && filters.model !== '') {
    sql += ` AND model_id = ?`;
    params.push(filters.model);
  }
  if (filters.createdFrom !== undefined && filters.createdFrom !== '') {
    sql += ` AND created_at >= ?`;
    params.push(filters.createdFrom);
  }
  if (filters.createdTo !== undefined && filters.createdTo !== '') {
    sql += ` AND created_at <= ?`;
    params.push(filters.createdTo);
  }

  switch (filters.sort) {
    case 'oldest':
      sql += ` ORDER BY updated_at ASC`;
      break;
    case 'alphabetical':
      sql += ` ORDER BY title COLLATE NOCASE ASC`;
      break;
    case 'updated':
      // "Updated" ignores the pin: it is the strictly most-recent order.
      sql += ` ORDER BY updated_at DESC`;
      break;
    default:
      sql += ` ORDER BY is_pinned DESC, updated_at DESC`;
  }

  sql += ` LIMIT ? OFFSET ?`;
  params.push(filters.limit ?? 50, filters.offset ?? 0);

  return db.prepare(sql).all(...params) as unknown as ThreadRow[];
}

export function updateThread(
  id: string,
  ownerId: string,
  fields: Partial<{
    title: string;
    is_pinned: boolean | number;
    is_archived: boolean | number;
    is_temporary: boolean | number;
    expires_at: string | null;
    active_leaf_message_id: string | null;
    model_id: string | null;
    credential_source: 'platform_free' | 'user_byok';
    tags: string;
  }>,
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
  values.push(id, ownerId, ownerId);
  return (
    db
      .prepare(`UPDATE conversations SET ${sets.join(', ')} WHERE id = ? AND ${OWNER_MATCH}`)
      .run(...values).changes > 0
  );
}

/** Moves a conversation to the trash; `restoreThread` brings it back. */
export function trashThread(id: string, ownerId: string): boolean {
  return (
    db
      .prepare(
        `UPDATE conversations SET deleted_at = ${NOW_MS}, updated_at = ${NOW_MS}
         WHERE id = ? AND ${OWNER_MATCH} AND deleted_at IS NULL`,
      )
      .run(id, ownerId, ownerId).changes > 0
  );
}

export function restoreThread(id: string, ownerId: string): boolean {
  return (
    db
      .prepare(
        `UPDATE conversations SET deleted_at = NULL, updated_at = ${NOW_MS}
         WHERE id = ? AND ${OWNER_MATCH} AND deleted_at IS NOT NULL`,
      )
      .run(id, ownerId, ownerId).changes > 0
  );
}

/** Hard delete, cascading to messages and shares. */
export function purgeThread(id: string, ownerId: string): boolean {
  return (
    db
      .prepare(`DELETE FROM conversations WHERE id = ? AND ${OWNER_MATCH}`)
      .run(id, ownerId, ownerId).changes > 0
  );
}

/** Removes temporary conversations whose retention window has passed. */
export function purgeExpiredTemporaryThreads(ownerId?: string): number {
  const params: SQLInputValue[] = [];
  let sql = `DELETE FROM conversations
             WHERE is_temporary = 1 AND expires_at IS NOT NULL AND expires_at <= datetime('now')`;
  if (ownerId !== undefined) {
    sql += ` AND ${OWNER_MATCH}`;
    params.push(ownerId, ownerId);
  }
  return Number(db.prepare(sql).run(...params).changes);
}

/** Ids of owner-scoped conversations, used to validate bulk actions. */
export function filterOwnedThreadIds(ownerId: string, ids: string[]): string[] {
  if (ids.length === 0) return [];
  return db
    .prepare(
      `SELECT id FROM conversations WHERE id IN (${placeholders(ids.length)}) AND ${OWNER_MATCH}`,
    )
    .all(...ids, ownerId, ownerId)
    .map((row) => String((row as { id: string }).id));
}

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

export function listThreadMessages(conversationId: string): ThreadMessageRow[] {
  return db
    .prepare(`SELECT * FROM messages WHERE conversation_id = ? ORDER BY created_at ASC, rowid ASC`)
    .all(conversationId) as unknown as ThreadMessageRow[];
}

export function getThreadMessage(id: string, conversationId: string): ThreadMessageRow | undefined {
  return db
    .prepare(`SELECT * FROM messages WHERE id = ? AND conversation_id = ?`)
    .get(id, conversationId) as unknown as ThreadMessageRow | undefined;
}

export function addThreadMessage(input: {
  conversationId: string;
  parentMessageId?: string | null;
  role: ThreadMessageRow['role'];
  content: string;
  status?: ThreadMessageRow['status'];
  modelIdentifier?: string | null;
  credentialSource?: 'platform_free' | 'user_byok';
  tokenOutput?: number;
}): ThreadMessageRow {
  const id = randomUUID();
  db.prepare(
    `INSERT INTO messages
       (id, conversation_id, parent_message_id, role, content, status,
        model_identifier, credential_source, token_output)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.conversationId,
    input.parentMessageId ?? null,
    input.role,
    input.content,
    input.status ?? 'completed',
    input.modelIdentifier ?? null,
    input.credentialSource ?? 'platform_free',
    input.tokenOutput ?? 0,
  );
  db.prepare(`UPDATE conversations SET updated_at = ${NOW_MS} WHERE id = ?`).run(
    input.conversationId,
  );

  const row = getThreadMessage(id, input.conversationId);
  if (!row) throw new Error(`Message ${id} vanished immediately after insert`);
  return row;
}

export function updateThreadMessage(
  id: string,
  conversationId: string,
  fields: Partial<{
    content: string;
    status: ThreadMessageRow['status'];
    token_output: number;
    model_identifier: string | null;
  }>,
): boolean {
  const sets: string[] = [];
  const values: SQLInputValue[] = [];
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    sets.push(`${key} = ?`);
    values.push(toSqlValue(value));
  }
  if (sets.length === 0) return false;
  values.push(id, conversationId);
  return (
    db
      .prepare(`UPDATE messages SET ${sets.join(', ')} WHERE id = ? AND conversation_id = ?`)
      .run(...values).changes > 0
  );
}

export function setActiveLeaf(conversationId: string, ownerId: string, messageId: string | null): void {
  updateThread(conversationId, ownerId, { active_leaf_message_id: messageId });
}

/**
 * Every message that shares `parentId` inside `conversationId`.
 *
 * `IS` rather than `=` so the root-level case (parent NULL) works.
 */
export function siblingsOf(
  conversationId: string,
  parentId: string | null,
): ThreadMessageRow[] {
  return db
    .prepare(
      `SELECT * FROM messages WHERE conversation_id = ? AND parent_message_id IS ?
       ORDER BY created_at ASC, rowid ASC`,
    )
    .all(conversationId, parentId) as unknown as ThreadMessageRow[];
}

/** Walks parent links from `leafId` to the root, returning root → leaf. */
export function pathToLeaf(
  messages: ThreadMessageRow[],
  leafId: string | null,
): ThreadMessageRow[] {
  if (messages.length === 0) return [];
  const byId = new Map(messages.map((message) => [message.id, message]));

  let cursor = leafId !== null ? byId.get(leafId) : undefined;
  if (cursor === undefined) {
    // No usable leaf (a new chat, or a stale id): fall back to the newest row.
    for (const message of messages) cursor = message;
  }

  const chain: ThreadMessageRow[] = [];
  const seen = new Set<string>();
  while (cursor !== undefined && !seen.has(cursor.id)) {
    seen.add(cursor.id);
    chain.push(cursor);
    const parentId = cursor.parent_message_id;
    cursor = parentId !== null ? byId.get(parentId) : undefined;
  }

  return chain.reverse();
}

/** Copies a conversation and its message tree into a new conversation. */
export function forkThread(input: {
  thread: ThreadRow;
  messages: ThreadMessageRow[];
  ownerId: string;
}): ThreadRow {
  const forked = createThread({
    ownerId: input.ownerId,
    title: `${input.thread.title} (fork)`.slice(0, 120),
    ...(input.thread.model_id !== null ? { modelId: input.thread.model_id } : {}),
    credentialSource: input.thread.credential_source,
  });

  const idMap = new Map<string, string>();
  for (const message of input.messages) {
    const newId = randomUUID();
    idMap.set(message.id, newId);
    db.prepare(
      `INSERT INTO messages
         (id, conversation_id, parent_message_id, role, content, status,
          model_identifier, credential_source, token_input, token_output)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      newId,
      forked.id,
      message.parent_message_id !== null ? (idMap.get(message.parent_message_id) ?? null) : null,
      message.role,
      message.content,
      message.status,
      message.model_identifier,
      message.credential_source,
      message.token_input,
      message.token_output,
    );
  }

  const leaf = input.thread.active_leaf_message_id;
  const newLeaf = leaf !== null ? (idMap.get(leaf) ?? null) : null;
  if (newLeaf !== null) {
    db.prepare(`UPDATE conversations SET active_leaf_message_id = ? WHERE id = ?`).run(
      newLeaf,
      forked.id,
    );
  }

  const refreshed = getThread(forked.id, input.ownerId);
  return refreshed ?? forked;
}
