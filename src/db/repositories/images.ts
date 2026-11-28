/**
 * Repository layer for `generated_images`.
 *
 * Ownership is enforced in SQL, not in the caller: every read and write names
 * `user_id`, so a guessed image id cannot be used to view, edit or delete
 * another account's picture. `parent_image_id` is what makes version history
 * possible — an edit points at the image it came from rather than replacing it,
 * so nothing is lost when a user experiments.
 */

import { randomUUID } from 'node:crypto';
import { db } from '../index.ts';

export interface GeneratedImageRecord {
  id: string;
  user_id: string;
  conversation_id: string | null;
  parent_image_id: string | null;
  prompt: string;
  enhanced_prompt: string | null;
  model_identifier: string;
  aspect_ratio: string;
  resolution: string;
  style: string | null;
  mask_data_url: string | null;
  storage_key: string;
  format: string;
  created_at: string;
}

export interface CreateImageRecordInput {
  /** Preferred when the caller already minted the blob key from this id. */
  id?: string;
  userId: string;
  conversationId?: string | null;
  parentImageId?: string | null;
  prompt: string;
  enhancedPrompt?: string | null;
  modelIdentifier: string;
  aspectRatio: string;
  resolution: string;
  style?: string | null;
  /** Only a short marker is kept: full masks are large and are not needed later. */
  maskDataUrl?: string | null;
  storageKey: string;
  format: string;
}

export function createImageRecord(input: CreateImageRecordInput): GeneratedImageRecord {
  const id = input.id ?? randomUUID();
  db.prepare(
    `INSERT INTO generated_images
       (id, user_id, conversation_id, parent_image_id, prompt, enhanced_prompt,
        model_identifier, aspect_ratio, resolution, style, mask_data_url, storage_key, format)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.userId,
    input.conversationId ?? null,
    input.parentImageId ?? null,
    input.prompt,
    input.enhancedPrompt ?? null,
    input.modelIdentifier,
    input.aspectRatio,
    input.resolution,
    input.style ?? null,
    input.maskDataUrl ?? null,
    input.storageKey,
    input.format,
  );

  const row = getOwnedImage(id, input.userId);
  if (!row) throw new Error(`Generated image ${id} vanished immediately after insert`);
  return row;
}

/**
 * One image by id, without an ownership filter.
 *
 * Only the share renderer uses this, after the share's creation already proved
 * the caller owned the image. Every user-facing library read stays scoped.
 */
export function getImageById(id: string): GeneratedImageRecord | undefined {
  return db
    .prepare(`SELECT * FROM generated_images WHERE id = ?`)
    .get(id) as unknown as GeneratedImageRecord | undefined;
}

export function getOwnedImage(id: string, userId: string): GeneratedImageRecord | undefined {
  return db
    .prepare(`SELECT * FROM generated_images WHERE id = ? AND user_id = ?`)
    .get(id, userId) as unknown as GeneratedImageRecord | undefined;
}

export interface ListImagesInput {
  userId: string;
  /** Case-insensitive substring match on the prompt. */
  query?: string;
  limit?: number;
  offset?: number;
}

/** Escapes LIKE wildcards so a search for "100%" matches that literal text. */
function likePattern(query: string): string {
  return `%${query.replace(/[\\%_]/g, (match) => `\\${match}`)}%`;
}

export function listOwnedImages(input: ListImagesInput): GeneratedImageRecord[] {
  const { userId, query, limit = 50, offset = 0 } = input;
  const trimmed = (query ?? '').trim();

  if (trimmed === '') {
    return db
      .prepare(
        `SELECT * FROM generated_images WHERE user_id = ?
         ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?`,
      )
      .all(userId, limit, offset) as unknown as GeneratedImageRecord[];
  }

  return db
    .prepare(
      `SELECT * FROM generated_images
       WHERE user_id = ? AND (prompt LIKE ? ESCAPE '\\' OR IFNULL(style, '') LIKE ? ESCAPE '\\')
       ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?`,
    )
    .all(userId, likePattern(trimmed), likePattern(trimmed), limit, offset) as unknown as GeneratedImageRecord[];
}

export function countOwnedImages(input: { userId: string; query?: string }): number {
  const trimmed = (input.query ?? '').trim();
  const row =
    trimmed === ''
      ? (db
          .prepare(`SELECT COUNT(*) AS total FROM generated_images WHERE user_id = ?`)
          .get(input.userId) as { total: number } | undefined)
      : (db
          .prepare(
            `SELECT COUNT(*) AS total FROM generated_images
             WHERE user_id = ? AND (prompt LIKE ? ESCAPE '\\' OR IFNULL(style, '') LIKE ? ESCAPE '\\')`,
          )
          .get(input.userId, likePattern(trimmed), likePattern(trimmed)) as { total: number } | undefined);

  return Number(row?.total ?? 0);
}

export function listOwnedChildren(parentImageId: string, userId: string): GeneratedImageRecord[] {
  return db
    .prepare(
      `SELECT * FROM generated_images WHERE parent_image_id = ? AND user_id = ?
       ORDER BY created_at ASC, rowid ASC`,
    )
    .all(parentImageId, userId) as unknown as GeneratedImageRecord[];
}

/**
 * The lineage of one image: its ancestors, itself and every descendant.
 *
 * A walk rather than a recursive CTE so the order is deterministic
 * (oldest first) and a cycle written by hand cannot spin forever.
 */
export function listOwnedVersions(id: string, userId: string): GeneratedImageRecord[] {
  const start = getOwnedImage(id, userId);
  if (!start) return [];

  const seen = new Set<string>([start.id]);
  const ancestors: GeneratedImageRecord[] = [];

  let cursor = start;
  for (let depth = 0; depth < 32 && cursor.parent_image_id !== null; depth += 1) {
    const parent = getOwnedImage(cursor.parent_image_id, userId);
    if (!parent || seen.has(parent.id)) break;
    seen.add(parent.id);
    ancestors.push(parent);
    cursor = parent;
  }

  const descendants: GeneratedImageRecord[] = [];
  const queue: GeneratedImageRecord[] = [start];
  while (queue.length > 0) {
    const node = queue.shift();
    if (!node) break;
    for (const child of listOwnedChildren(node.id, userId)) {
      if (seen.has(child.id)) continue;
      seen.add(child.id);
      descendants.push(child);
      queue.push(child);
    }
  }

  return [...ancestors.reverse(), start, ...descendants];
}

export function deleteOwnedImage(id: string, userId: string): boolean {
  const result = db
    .prepare(`DELETE FROM generated_images WHERE id = ? AND user_id = ?`)
    .run(id, userId);
  return Number(result.changes) > 0;
}

export function renameOwnedImage(id: string, userId: string, prompt: string): boolean {
  const result = db
    .prepare(`UPDATE generated_images SET prompt = ? WHERE id = ? AND user_id = ?`)
    .run(prompt, id, userId);
  return Number(result.changes) > 0;
}
