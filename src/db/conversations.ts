import { randomUUID } from 'node:crypto';
import { DEFAULT_MODEL_LABEL } from '../providers/presets.ts';
import { db, type ConversationRow, type MessageRow } from './index.ts';

const MAX_TITLE_LENGTH = 60;

/**
 * Millisecond-resolution UTC timestamp, matching the column defaults in
 * schema.sql. datetime('now') is only accurate to the second, which let rows
 * written in the same second tie on updated_at and sort arbitrarily.
 */
const NOW_MS = `strftime('%Y-%m-%d %H:%M:%f', 'now')`;

/**
 * Ownership predicate for the legacy chat API.
 *
 * The new schema splits ownership in two: `user_id` for an account, and
 * `anonymous_id` for the browser id that lets someone chat before signing up.
 * The middleware already resolves which one applies to a request, so matching
 * both with the same value keeps these call sites unchanged.
 */
const OWNER_MATCH = `(user_id = ? OR anonymous_id = ?)`;

/** Columns the chat API returns, with the owner and model under their old names. */
const SELECT_CONVERSATION = `
  SELECT *, COALESCE(user_id, anonymous_id) AS owner_id, model_id AS model
  FROM conversations`;

const statements = {
  // The subselects classify the supplied owner against `users`: an account id
  // fills user_id and leaves anonymous_id NULL, and a guest id does the reverse.
  insertConversation: db.prepare(
    `INSERT INTO conversations (id, user_id, anonymous_id, title, model_id)
     VALUES (
       ?,
       (SELECT id FROM users WHERE id = ?),
       CASE WHEN EXISTS (SELECT id FROM users WHERE id = ?) THEN NULL ELSE ? END,
       ?, ?
     )`,
  ),
  listConversations: db.prepare(
    `${SELECT_CONVERSATION}
     WHERE ${OWNER_MATCH} AND deleted_at IS NULL
     ORDER BY updated_at DESC LIMIT ?`,
  ),
  getConversation: db.prepare(
    `${SELECT_CONVERSATION} WHERE id = ? AND ${OWNER_MATCH} AND deleted_at IS NULL`,
  ),
  renameConversation: db.prepare(
    `UPDATE conversations SET title = ?, updated_at = ${NOW_MS}
     WHERE id = ? AND ${OWNER_MATCH} AND deleted_at IS NULL`,
  ),
  setMemory: db.prepare(
    `UPDATE conversations SET memory_enabled = ?, updated_at = ${NOW_MS}
     WHERE id = ? AND ${OWNER_MATCH} AND deleted_at IS NULL`,
  ),
  touchConversation: db.prepare(
    `UPDATE conversations SET updated_at = ${NOW_MS} WHERE id = ?`,
  ),
  deleteConversation: db.prepare(
    `DELETE FROM conversations WHERE id = ? AND ${OWNER_MATCH}`,
  ),
  insertMessage: db.prepare(
    `INSERT INTO messages (id, conversation_id, role, content, status)
     VALUES (?, ?, ?, ?, 'completed')`,
  ),
  listMessages: db.prepare(
    `SELECT * FROM messages WHERE conversation_id = ? ORDER BY created_at, rowid`,
  ),
  /** Raw owner lookup, used to refuse a sync that targets someone else's id. */
  conversationOwner: db.prepare(
    `SELECT COALESCE(user_id, anonymous_id) AS owner_id FROM conversations WHERE id = ?`,
  ),
  insertSyncedConversation: db.prepare(
    `INSERT INTO conversations (id, user_id, anonymous_id, title, model_id, created_at, updated_at)
     VALUES (
       ?,
       (SELECT id FROM users WHERE id = ?),
       CASE WHEN EXISTS (SELECT id FROM users WHERE id = ?) THEN NULL ELSE ? END,
       ?, ?, ?, ?
     )
     ON CONFLICT(id) DO UPDATE SET
       title = excluded.title,
       model_id = excluded.model_id,
       updated_at = excluded.updated_at`,
  ),
  /**
   * Only ever rewrites a message inside its own conversation. A client-supplied
   * id that already belongs to another thread is left untouched rather than
   * letting one account overwrite another's transcript.
   */
  upsertSyncedMessage: db.prepare(
    `INSERT INTO messages (id, conversation_id, role, content, status, created_at)
     VALUES (?, ?, ?, ?, 'completed', ?)
     ON CONFLICT(id) DO UPDATE SET content = excluded.content, created_at = excluded.created_at
     WHERE messages.conversation_id = excluded.conversation_id`,
  ),
};

/** One conversation with its full transcript, in the shape the client syncs. */
export interface SyncedConversation {
  id: string;
  title: string;
  model: string | null;
  created_at: string;
  updated_at: string;
  messages: Array<{ id: string; role: string; content: string; created_at: string }>;
}

/** True when `id` is not owned by `ownerId`. */
export function isConversationOwnedByOther(id: string, ownerId: string): boolean {
  const row = statements.conversationOwner.get(id) as { owner_id?: string } | undefined;
  if (row === undefined) return false;
  return row.owner_id !== ownerId;
}

/**
 * Writes one client conversation and its messages, idempotently.
 *
 * Used by POST /api/conversations/sync for two jobs: uploading chats made while
 * signed out (the guest-to-account migration) and pushing a device's history
 * after sign-in. The caller has already checked ownership; `isConversationOwnedByOther`
 * is the guard that stops a crafted id from rewriting another account's thread.
 */
export function upsertSyncedConversation(
  ownerId: string,
  data: SyncedConversation,
): number {
  statements.insertSyncedConversation.run(
    data.id,
    ownerId,
    ownerId,
    ownerId,
    data.title,
    data.model,
    data.created_at,
    data.updated_at,
  );

  let written = 0;
  for (const message of data.messages) {
    const result = statements.upsertSyncedMessage.run(
      message.id,
      data.id,
      message.role,
      message.content,
      message.created_at,
    );
    if (result.changes > 0) written++;
  }
  return written;
}

/** Derives a sidebar title from the first thing the user said. */
export function titleFromMessage(text: string): string {
  const cleaned = text.replace(/\s+/g, ' ').trim();
  if (cleaned === '') return 'New chat';
  return cleaned.length <= MAX_TITLE_LENGTH
    ? cleaned
    : `${cleaned.slice(0, MAX_TITLE_LENGTH - 1).trimEnd()}…`;
}

export function createConversation(
  ownerId: string,
  options: { title?: string; model?: string } = {},
): ConversationRow {
  const id = randomUUID();
  statements.insertConversation.run(
    id,
    ownerId,
    ownerId,
    ownerId,
    options.title ?? 'New chat',
    options.model ?? DEFAULT_MODEL_LABEL,
  );
  const created = getConversation(id, ownerId);
  if (!created) throw new Error(`Conversation ${id} vanished immediately after insert`);
  return created;
}

export function listConversations(ownerId: string, limit = 50): ConversationRow[] {
  return statements.listConversations.all(ownerId, ownerId, limit) as unknown as ConversationRow[];
}

export function getConversation(id: string, ownerId: string): ConversationRow | undefined {
  return statements.getConversation.get(id, ownerId, ownerId) as unknown as
    | ConversationRow
    | undefined;
}

export function renameConversation(id: string, ownerId: string, title: string): boolean {
  return statements.renameConversation.run(title, id, ownerId, ownerId).changes > 0;
}

/**
 * Per-conversation Memory switch (Section 8). Off means this thread neither
 * reads nor writes `user_memories`, whatever the account-wide setting says.
 */
export function setConversationMemory(id: string, ownerId: string, enabled: boolean): boolean {
  return statements.setMemory.run(enabled ? 1 : 0, id, ownerId, ownerId).changes > 0;
}

export function deleteConversation(id: string, ownerId: string): boolean {
  return statements.deleteConversation.run(id, ownerId, ownerId).changes > 0;
}

export function listMessages(conversationId: string): MessageRow[] {
  return statements.listMessages.all(conversationId) as unknown as MessageRow[];
}

/** Every conversation plus its transcript, for GET /api/conversations/sync. */
export function listConversationsWithMessages(
  ownerId: string,
  limit = 100,
): SyncedConversation[] {
  return listConversations(ownerId, limit).map((conversation) => ({
    id: conversation.id,
    title: conversation.title,
    model: conversation.model ?? null,
    created_at: conversation.created_at,
    updated_at: conversation.updated_at,
    messages: listMessages(conversation.id).map((message) => ({
      id: message.id,
      role: message.role,
      content: message.content,
      created_at: message.created_at,
    })),
  }));
}

export function addMessage(
  conversationId: string,
  role: MessageRow['role'],
  content: string,
): MessageRow {
  const id = randomUUID();
  statements.insertMessage.run(id, conversationId, role, content);
  statements.touchConversation.run(conversationId);
  return {
    id,
    conversation_id: conversationId,
    role,
    content,
    created_at: new Date().toISOString(),
  };
}
