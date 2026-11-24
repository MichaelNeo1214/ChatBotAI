/**
 * Repository layer for user_provider_keys and user_custom_models (BYOK entities).
 * Strict user_id ownership isolation on every query.
 */

import { db } from '../index.ts';
import type { SQLInputValue } from 'node:sqlite';
import { toSqlValue } from './sql.ts';
import { randomUUID } from 'node:crypto';
import type { ProviderSlug } from '../../providers/byok-presets.ts';

/**
 * Provider slugs are owned by the provider catalogue so the SQL CHECK
 * constraint, this repository and the routes cannot drift apart.
 */
export type { ProviderSlug };

export interface UserProviderKeyRow {
  id: string;
  user_id: string;
  provider_slug: ProviderSlug;
  label: string;
  base_url?: string;
  encrypted_api_key: string; // AES-256-GCM: base64url(iv || ciphertext || tag)
  key_hint: string; // sk-...7f3a
  custom_headers_encrypted?: string;
  is_enabled: number;
  last_verified_at?: string;
  last_error?: string;
  created_at: string;
  updated_at: string;
}

export interface UserCustomModelRow {
  id: string;
  user_id: string;
  user_provider_key_id: string;
  model_identifier: string;
  display_name: string;
  description?: string;
  context_window: number;
  max_output_tokens: number;
  modes: string;
  supports_streaming: number;
  supports_vision: number;
  supports_image_gen: number;
  supports_web_search: number;
  supports_audio: number;
  supports_files: number;
  supports_tools: number;
  supports_json_mode: number;
  supported_params: string;
  fallback_user_model_id?: string;
  is_favorite: number;
  created_at: string;
}

const NOW_MS = `strftime('%Y-%m-%d %H:%M:%f', 'now')`;

// ---------------------------------------------------------------------------
// User provider keys
// ---------------------------------------------------------------------------

export function createUserProviderKey(input: {
  userId: string;
  providerSlug: ProviderSlug;
  label: string;
  baseUrl?: string;
  encryptedApiKey: string;
  keyHint: string;
  customHeadersEncrypted?: string;
}): UserProviderKeyRow {
  const id = randomUUID();
  db.prepare(
    `INSERT INTO user_provider_keys
       (id, user_id, provider_slug, label, base_url, encrypted_api_key, key_hint,
        custom_headers_encrypted, is_enabled)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)`,
  ).run(
    id,
    input.userId,
    input.providerSlug,
    input.label,
    input.baseUrl ?? null,
    input.encryptedApiKey,
    input.keyHint,
    input.customHeadersEncrypted ?? null,
  );
  const row = getUserProviderKey(id);
  if (!row) throw new Error(`Provider key ${id} vanished immediately after insert`);
  return row;
}

export function getUserProviderKey(id: string): UserProviderKeyRow | undefined {
  return db
    .prepare(`SELECT * FROM user_provider_keys WHERE id = ?`)
    .get(id) as unknown as UserProviderKeyRow | undefined;
}

export function getUserProviderKeysByUser(userId: string): UserProviderKeyRow[] {
  return db
    .prepare(
      `SELECT * FROM user_provider_keys WHERE user_id = ? ORDER BY created_at DESC`,
    )
    .all(userId) as unknown as UserProviderKeyRow[];
}

export function getUserProviderKeysByUserAndSlug(
  userId: string,
  providerSlug: ProviderSlug,
): UserProviderKeyRow[] {
  return db
    .prepare(
      `SELECT * FROM user_provider_keys WHERE user_id = ? AND provider_slug = ? ORDER BY created_at DESC`,
    )
    .all(userId, providerSlug) as unknown as UserProviderKeyRow[];
}

/**
 * Fields a PATCH may change.
 *
 * The nullable columns accept an explicit `null` so a route can clear a stale
 * error or remove an override; `undefined` still means "leave it alone".
 */
export type UserProviderKeyUpdate = Partial<{
  label: string;
  base_url: string | null;
  encrypted_api_key: string;
  key_hint: string;
  custom_headers_encrypted: string | null;
  is_enabled: boolean | number;
  last_verified_at: string | null;
  last_error: string | null;
}>;

export function updateUserProviderKey(
  id: string,
  userId: string,
  fields: UserProviderKeyUpdate,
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
    `UPDATE user_provider_keys SET ${sets.join(', ')} WHERE id = ? AND user_id = ?`,
  );
  return stmt.run(...values).changes > 0;
}

export function deleteUserProviderKey(id: string, userId: string): boolean {
  const result = db.prepare(
    `DELETE FROM user_provider_keys WHERE id = ? AND user_id = ?`,
  ).run(id, userId);
  return result.changes > 0;
}

export function verifyUserProviderKeyAccess(id: string, userId: string): UserProviderKeyRow | undefined {
  return db
    .prepare(`SELECT * FROM user_provider_keys WHERE id = ? AND user_id = ?`)
    .get(id, userId) as unknown as UserProviderKeyRow | undefined;
}

// ---------------------------------------------------------------------------
// User custom models
// ---------------------------------------------------------------------------

export function createUserCustomModel(input: {
  userId: string;
  userProviderKeyId: string;
  modelIdentifier: string;
  displayName: string;
  description?: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  modes?: string[];
  supportsStreaming?: boolean;
  supportsVision?: boolean;
  supportsImageGen?: boolean;
  supportsWebSearch?: boolean;
  supportsAudio?: boolean;
  supportsFiles?: boolean;
  supportsTools?: boolean;
  supportsJsonMode?: boolean;
  supportedParams?: string[];
  fallbackUserModelId?: string;
  isFavorite?: boolean;
}): UserCustomModelRow {
  const id = randomUUID();
  db.prepare(
    `INSERT INTO user_custom_models
       (id, user_id, user_provider_key_id, model_identifier, display_name, description,
        context_window, max_output_tokens, modes, supports_streaming, supports_vision,
        supports_image_gen, supports_web_search, supports_audio, supports_files,
        supports_tools, supports_json_mode, supported_params, fallback_user_model_id, is_favorite)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.userId,
    input.userProviderKeyId,
    input.modelIdentifier,
    input.displayName,
    input.description ?? null,
    input.contextWindow ?? 128_000,
    input.maxOutputTokens ?? 4096,
    JSON.stringify(input.modes ?? ['fast']),
    input.supportsStreaming ?? true ? 1 : 0,
    input.supportsVision ?? false ? 1 : 0,
    input.supportsImageGen ?? false ? 1 : 0,
    input.supportsWebSearch ?? false ? 1 : 0,
    input.supportsAudio ?? false ? 1 : 0,
    input.supportsFiles ?? false ? 1 : 0,
    input.supportsTools ?? false ? 1 : 0,
    input.supportsJsonMode ?? false ? 1 : 0,
    JSON.stringify(input.supportedParams ?? []),
    input.fallbackUserModelId ?? null,
    input.isFavorite ?? false ? 1 : 0,
  );
  const row = getUserCustomModel(id);
  if (!row) throw new Error(`Custom model ${id} vanished immediately after insert`);
  return row;
}

export function getUserCustomModel(id: string): UserCustomModelRow | undefined {
  return db
    .prepare(`SELECT * FROM user_custom_models WHERE id = ?`)
    .get(id) as unknown as UserCustomModelRow | undefined;
}

export function getUserCustomModelsByUser(userId: string): UserCustomModelRow[] {
  return db
    .prepare(
      `SELECT * FROM user_custom_models WHERE user_id = ? ORDER BY is_favorite DESC, created_at DESC`,
    )
    .all(userId) as unknown as UserCustomModelRow[];
}

export function getUserCustomModelsByKey(userProviderKeyId: string): UserCustomModelRow[] {
  return db
    .prepare(
      `SELECT * FROM user_custom_models WHERE user_provider_key_id = ? ORDER BY is_favorite DESC, created_at DESC`,
    )
    .all(userProviderKeyId) as unknown as UserCustomModelRow[];
}

/**
 * Fields a PATCH may change on a custom model.
 *
 * `modes` and `supported_params` take arrays and are stored as JSON; the
 * capability flags accept a boolean (normalised to 0/1) or a raw integer.
 */
export type UserCustomModelUpdate = Partial<{
  display_name: string;
  description: string | null;
  context_window: number;
  max_output_tokens: number;
  modes: string[];
  supports_streaming: boolean | number;
  supports_vision: boolean | number;
  supports_image_gen: boolean | number;
  supports_web_search: boolean | number;
  supports_audio: boolean | number;
  supports_files: boolean | number;
  supports_tools: boolean | number;
  supports_json_mode: boolean | number;
  supported_params: string[];
  fallback_user_model_id: string | null;
  is_favorite: boolean | number;
}>;

export function updateUserCustomModel(
  id: string,
  userId: string,
  fields: UserCustomModelUpdate,
): boolean {
  const sets: string[] = [];
  const values: SQLInputValue[] = [];
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    if (key === 'modes' || key === 'supported_params') {
      sets.push(`${key} = ?`);
      values.push(JSON.stringify(value));
      continue;
    }
    sets.push(`${key} = ?`);
    values.push(toSqlValue(value));
  }
  if (sets.length === 0) return false;
  values.push(id, userId);
  const stmt = db.prepare(
    `UPDATE user_custom_models SET ${sets.join(', ')} WHERE id = ? AND user_id = ?`,
  );
  return stmt.run(...values).changes > 0;
}

export function deleteUserCustomModel(id: string, userId: string): boolean {
  const result = db.prepare(
    `DELETE FROM user_custom_models WHERE id = ? AND user_id = ?`,
  ).run(id, userId);
  return result.changes > 0;
}
