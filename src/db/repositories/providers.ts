/**
 * Repository layer for api_providers and ai_models (platform-level AI registry).
 * These are admin-managed; user_id isolation does not apply here.
 */

import { db } from '../index.ts';
import type { SQLInputValue } from 'node:sqlite';
import { toSqlValue } from './sql.ts';
import { randomUUID } from 'node:crypto';

export interface ApiProviderRow {
  id: string;
  name: string;
  slug: string;
  base_url: string;
  encrypted_api_key?: string;
  is_enabled: number;
  is_platform_free_pool: number;
  priority: number;
  rate_limit_rpm: number;
  health_status: 'healthy' | 'degraded' | 'down' | 'unknown';
  avg_latency_ms: number;
  total_requests: number;
  error_count: number;
  last_error?: string;
  last_test_at?: string;
  capabilities_config: string;
  last_health_check_at?: string;
  created_at: string;
  updated_at: string;
}

export interface AiModelRow {
  id: string;
  provider_id: string;
  model_identifier: string;
  display_name: string;
  description?: string;
  is_platform_free: number;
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
  fallback_model_id?: string;
  fallback_model_ids: string;
  is_default: number;
  is_enabled: number;
  min_plan_tier: 'free' | 'basic' | 'pro' | 'premium' | 'enterprise';
  created_at: string;
  updated_at: string;
}

const NOW_MS = `strftime('%Y-%m-%d %H:%M:%f', 'now')`;

// ---------------------------------------------------------------------------
// API providers
// ---------------------------------------------------------------------------

export function createApiProvider(input: {
  name: string;
  slug: string;
  baseUrl: string;
  encryptedApiKey?: string;
  isEnabled?: boolean;
  isPlatformFreePool?: boolean;
  priority?: number;
  rateLimitRpm?: number;
  capabilitiesConfig?: Record<string, unknown>;
}): ApiProviderRow {
  const id = randomUUID();
  db.prepare(
    `INSERT INTO api_providers
       (id, name, slug, base_url, encrypted_api_key, is_enabled, is_platform_free_pool,
        priority, rate_limit_rpm, health_status, capabilities_config)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'unknown', ?)`,
  ).run(
    id,
    input.name,
    input.slug,
    input.baseUrl,
    input.encryptedApiKey ?? null,
    input.isEnabled ?? true ? 1 : 0,
    input.isPlatformFreePool ?? false ? 1 : 0,
    input.priority ?? 100,
    input.rateLimitRpm ?? 60,
    JSON.stringify(input.capabilitiesConfig ?? {}),
  );
  const row = getApiProvider(id);
  if (!row) throw new Error(`Provider ${id} vanished immediately after insert`);
  return row;
}

export function getApiProvider(id: string): ApiProviderRow | undefined {
  return db
    .prepare(`SELECT * FROM api_providers WHERE id = ?`)
    .get(id) as unknown as ApiProviderRow | undefined;
}

export function getApiProviderBySlug(slug: string): ApiProviderRow | undefined {
  return db
    .prepare(`SELECT * FROM api_providers WHERE slug = ?`)
    .get(slug) as unknown as ApiProviderRow | undefined;
}

export function listApiProviders(): ApiProviderRow[] {
  return db
    .prepare(`SELECT * FROM api_providers ORDER BY priority ASC, name ASC`)
    .all() as unknown as ApiProviderRow[];
}

export function updateApiProvider(
  id: string,
  fields: Partial<Pick<
    ApiProviderRow,
    'name' | 'base_url' | 'encrypted_api_key' | 'is_enabled' | 'is_platform_free_pool' |
    'priority' | 'rate_limit_rpm' | 'health_status' | 'avg_latency_ms' | 'capabilities_config' |
    'total_requests' | 'error_count' | 'last_error' | 'last_test_at'
  >>,
): boolean {
  const sets: string[] = [];
  const values: SQLInputValue[] = [];
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    if (key === 'capabilities_config') {
      sets.push(`${key} = ?`);
      values.push(JSON.stringify(value));
      continue;
    }
    sets.push(`${key} = ?`);
    values.push(toSqlValue(value));
  }
  if (sets.length === 0) return false;
  sets.push(`updated_at = ${NOW_MS}`);
  values.push(id);
  const stmt = db.prepare(`UPDATE api_providers SET ${sets.join(', ')} WHERE id = ?`);
  return stmt.run(...values).changes > 0;
}

export function deleteApiProvider(id: string): boolean {
  const result = db.prepare(`DELETE FROM api_providers WHERE id = ?`).run(id);
  return result.changes > 0;
}

export function updateProviderHealth(
  id: string,
  health: 'healthy' | 'degraded' | 'down' | 'unknown',
  latencyMs: number,
  error?: string,
): void {
  db.prepare(
    `UPDATE api_providers SET health_status = ?, avg_latency_ms = ?,
       error_count = error_count + ?, last_error = ?, last_health_check_at = ${NOW_MS},
       last_test_at = ${NOW_MS}, updated_at = ${NOW_MS} WHERE id = ?`,
  ).run(health, latencyMs, error === undefined ? 0 : 1, error ?? null, id);
}

/** Counts one routed request against a provider, for the admin error rate. */
export function recordProviderRequest(id: string, failed: boolean): void {
  db.prepare(
    `UPDATE api_providers SET total_requests = total_requests + 1,
       error_count = error_count + ?, last_error = CASE WHEN ? = 1 THEN last_error ELSE last_error END,
       updated_at = ${NOW_MS} WHERE id = ?`,
  ).run(failed ? 1 : 0, failed ? 0 : 1, id);
}

// ---------------------------------------------------------------------------
// AI models
// ---------------------------------------------------------------------------

export function createAiModel(input: {
  providerId: string;
  modelIdentifier: string;
  displayName: string;
  description?: string;
  isPlatformFree?: boolean;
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
  fallbackModelId?: string;
  fallbackModelIds?: string[];
  isDefault?: boolean;
  isEnabled?: boolean;
  minPlanTier?: 'free' | 'basic' | 'pro' | 'premium' | 'enterprise';
}): AiModelRow {
  const id = randomUUID();
  db.prepare(
    `INSERT INTO ai_models
       (id, provider_id, model_identifier, display_name, description, is_platform_free,
        context_window, max_output_tokens, modes, supports_streaming, supports_vision,
        supports_image_gen, supports_web_search, supports_audio, supports_files,
        supports_tools, supports_json_mode, supported_params, fallback_model_id,
        fallback_model_ids, is_default, is_enabled, min_plan_tier)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.providerId,
    input.modelIdentifier,
    input.displayName,
    input.description ?? null,
    input.isPlatformFree ?? false ? 1 : 0,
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
    input.fallbackModelId ?? null,
    JSON.stringify(input.fallbackModelIds ?? (input.fallbackModelId ? [input.fallbackModelId] : [])),
    input.isDefault ?? false ? 1 : 0,
    input.isEnabled ?? true ? 1 : 0,
    input.minPlanTier ?? 'free',
  );
  const row = getAiModel(id);
  if (!row) throw new Error(`Model ${id} vanished immediately after insert`);
  return row;
}

export function getAiModel(id: string): AiModelRow | undefined {
  return db.prepare(`SELECT * FROM ai_models WHERE id = ?`).get(id) as unknown as AiModelRow | undefined;
}

export function getAiModelByIdentifier(modelIdentifier: string): AiModelRow | undefined {
  return db
    .prepare(`SELECT * FROM ai_models WHERE model_identifier = ? AND is_enabled = 1`)
    .get(modelIdentifier) as unknown as AiModelRow | undefined;
}

export function listAiModels(input?: {
  providerId?: string;
  platformFreeOnly?: boolean;
  enabledOnly?: boolean;
}): AiModelRow[] {
  let sql = `SELECT * FROM ai_models WHERE 1=1`;
  const params: SQLInputValue[] = [];
  if (input?.providerId) {
    sql += ` AND provider_id = ?`;
    params.push(input.providerId);
  }
  if (input?.platformFreeOnly) {
    sql += ` AND is_platform_free = 1`;
  }
  if (input?.enabledOnly !== false) {
    sql += ` AND is_enabled = 1`;
  }
  sql += ` ORDER BY is_default DESC, display_name ASC`;
  return db.prepare(sql).all(...params) as unknown as AiModelRow[];
}

export function getPlatformFreeModels(): AiModelRow[] {
  return db
    .prepare(
      `SELECT * FROM ai_models WHERE is_platform_free = 1 AND is_enabled = 1 ORDER BY display_name ASC`,
    )
    .all() as unknown as AiModelRow[];
}

export function updateAiModel(
  id: string,
  fields: Partial<Pick<
    AiModelRow,
    'provider_id' | 'model_identifier' | 'display_name' | 'description' | 'is_platform_free' | 'context_window' | 'max_output_tokens' |
    'modes' | 'supports_streaming' | 'supports_vision' | 'supports_image_gen' | 'supports_web_search' |
    'supports_audio' | 'supports_files' | 'supports_tools' | 'supports_json_mode' |
    'supported_params' | 'fallback_model_id' | 'fallback_model_ids' | 'is_default' | 'is_enabled' | 'min_plan_tier'
  >>,
): boolean {
  const sets: string[] = [];
  const values: SQLInputValue[] = [];
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    if (key === 'modes' || key === 'supported_params' || key === 'fallback_model_ids') {
      sets.push(`${key} = ?`);
      values.push(JSON.stringify(value));
      continue;
    }
    sets.push(`${key} = ?`);
    values.push(toSqlValue(value));
  }
  if (sets.length === 0) return false;
  sets.push(`updated_at = ${NOW_MS}`);
  values.push(id);
  const stmt = db.prepare(`UPDATE ai_models SET ${sets.join(', ')} WHERE id = ?`);
  return stmt.run(...values).changes > 0;
}

export function deleteAiModel(id: string): boolean {
  const result = db.prepare(`DELETE FROM ai_models WHERE id = ?`).run(id);
  return result.changes > 0;
}
