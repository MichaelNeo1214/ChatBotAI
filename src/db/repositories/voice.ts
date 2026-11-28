/**
 * Audio playback history (Section 11.2).
 *
 * One row per response the user asked to hear. It is owned by either an
 * account (`user_id`) or a browser (`anonymous_id`) — never both, never
 * neither, which the table's CHECK constraint enforces. Replaying an entry
 * re-synthesizes it rather than storing audio: text is small, audio is not,
 * and the same text with a different voice is the common case.
 */

import { randomUUID } from 'node:crypto';
import { db } from '../index.ts';
import { toSqlValue } from './sql.ts';

export interface VoicePlaybackRow {
  id: string;
  user_id: string | null;
  anonymous_id: string | null;
  conversation_id: string | null;
  message_id: string | null;
  text: string;
  voice: string;
  language: string;
  speed: number;
  provider: string;
  model: string | null;
  duration_ms: number;
  created_at: string;
}

/** History is scoped to an account when signed in, a browser otherwise. */
export interface VoiceOwner {
  userId?: string | undefined;
  anonymousId: string;
}

function ownerWhere(owner: VoiceOwner): { clause: string; value: string } {
  if (owner.userId !== undefined && owner.userId !== '') {
    return { clause: 'user_id = ?', value: owner.userId };
  }
  if (owner.anonymousId === '') {
    throw new Error('Audio history needs an owner');
  }
  return { clause: 'anonymous_id = ?', value: owner.anonymousId };
}

export function createVoicePlayback(input: {
  owner: VoiceOwner;
  text: string;
  voice: string;
  language: string;
  speed: number;
  provider: string;
  model?: string | null;
  durationMs?: number;
  conversationId?: string | null;
  messageId?: string | null;
}): VoicePlaybackRow {
  const id = randomUUID();
  const signedIn = input.owner.userId !== undefined && input.owner.userId !== '';
  db.prepare(
    `INSERT INTO voice_playback_history
       (id, user_id, anonymous_id, conversation_id, message_id, text, voice, language, speed, provider, model, duration_ms)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    toSqlValue(id),
    toSqlValue(signedIn ? input.owner.userId! : null),
    toSqlValue(signedIn ? null : input.owner.anonymousId),
    toSqlValue(input.conversationId ?? null),
    toSqlValue(input.messageId ?? null),
    toSqlValue(input.text.slice(0, 24_000)),
    toSqlValue(input.voice),
    toSqlValue(input.language),
    toSqlValue(input.speed),
    toSqlValue(input.provider),
    toSqlValue(input.model ?? null),
    toSqlValue(Math.max(0, Math.round(input.durationMs ?? 0))),
  );

  const row = db
    .prepare('SELECT * FROM voice_playback_history WHERE id = ?')
    .get(toSqlValue(id)) as VoicePlaybackRow | undefined;
  if (!row) throw new Error('Audio history row disappeared after insert');
  return row;
}

export function listVoicePlayback(input: {
  owner: VoiceOwner;
  limit?: number;
  search?: string;
}): VoicePlaybackRow[] {
  const { clause, value } = ownerWhere(input.owner);
  const limit = Math.max(1, Math.min(100, input.limit ?? 50));
  const search = (input.search ?? '').trim();

  if (search === '') {
    return db
      .prepare(`SELECT * FROM voice_playback_history WHERE ${clause} ORDER BY created_at DESC LIMIT ?`)
      .all(toSqlValue(value), toSqlValue(limit)) as unknown as VoicePlaybackRow[];
  }

  const pattern = `%${search.replace(/[\\%_]/g, (character) => `\\${character}`)}%`;
  return db
    .prepare(
      `SELECT * FROM voice_playback_history
       WHERE ${clause} AND text LIKE ? ESCAPE '\\'
       ORDER BY created_at DESC LIMIT ?`,
    )
    .all(toSqlValue(value), toSqlValue(pattern), toSqlValue(limit)) as unknown as VoicePlaybackRow[];
}

/** One entry, only when the caller owns it. */
export function getVoicePlayback(id: string, owner: VoiceOwner): VoicePlaybackRow | undefined {
  const { clause, value } = ownerWhere(owner);
  return db
    .prepare(`SELECT * FROM voice_playback_history WHERE id = ? AND ${clause}`)
    .get(toSqlValue(id), toSqlValue(value)) as VoicePlaybackRow | undefined;
}

/** Deletes one entry; false when it did not exist or belongs to someone else. */
export function deleteVoicePlayback(id: string, owner: VoiceOwner): boolean {
  const { clause, value } = ownerWhere(owner);
  const result = db
    .prepare(`DELETE FROM voice_playback_history WHERE id = ? AND ${clause}`)
    .run(toSqlValue(id), toSqlValue(value));
  return Number(result.changes) > 0;
}

/** Clears the caller's history and reports how many rows were removed. */
export function clearVoicePlayback(owner: VoiceOwner): number {
  const { clause, value } = ownerWhere(owner);
  const result = db
    .prepare(`DELETE FROM voice_playback_history WHERE ${clause}`)
    .run(toSqlValue(value));
  return Number(result.changes);
}
