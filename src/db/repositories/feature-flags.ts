/**
 * Runtime feature flags (Section 22.5).
 *
 * Resolution order is user override → plan override → global rollout. A flag
 * row absent from the table is seeded from the deployment's environment default,
 * so an existing install keeps its current behaviour and the admin can change it
 * without a redeploy.
 */

import { createHash, randomUUID } from 'node:crypto';
import type { SQLInputValue } from 'node:sqlite';
import { db } from '../index.ts';
import { toSqlValue } from './sql.ts';

export const FEATURE_FLAG_DEFINITIONS = [
  { key: 'ENABLE_IMAGE_GENERATION', configKey: 'imageGeneration', description: 'Image generation and editing' },
  { key: 'ENABLE_WEB_SEARCH', configKey: 'webSearch', description: 'Web search and URL reading' },
  { key: 'ENABLE_TEMPORARY_CHAT', configKey: 'temporaryChat', description: 'Temporary Chat sessions' },
  { key: 'ENABLE_MEMORY', configKey: 'memory', description: 'Long-term memory' },
  { key: 'ENABLE_SCHEDULED_TASKS', configKey: 'scheduledTasks', description: 'Scheduled tasks and reminders' },
  { key: 'ENABLE_VOICE_MODE', configKey: 'voiceMode', description: 'Voice input and output' },
  { key: 'ENABLE_PROJECTS', configKey: 'projects', description: 'Projects and workspaces' },
  { key: 'ENABLE_CUSTOM_ASSISTANTS', configKey: 'customAssistants', description: 'Custom assistants' },
  { key: 'ENABLE_CODE_INTERPRETER', configKey: 'codeInterpreter', description: 'Code interpreter and data analysis' },
] as const;

export type FeatureFlagKey = (typeof FEATURE_FLAG_DEFINITIONS)[number]['key'];

export interface FeatureFlagRow {
  key: FeatureFlagKey;
  description: string;
  enabled: number;
  rollout_percentage: number;
  updated_by?: string;
  created_at: string;
  updated_at: string;
}

export interface FeatureFlagOverrideRow {
  id: string;
  flag_key: FeatureFlagKey;
  scope: 'plan' | 'user';
  scope_id: string;
  enabled: number;
  created_at: string;
  updated_at: string;
}

export function isFeatureFlagKey(value: unknown): value is FeatureFlagKey {
  return (
    typeof value === 'string' &&
    FEATURE_FLAG_DEFINITIONS.some((definition) => definition.key === value)
  );
}

/**
 * Seeds every known flag from environment defaults. `configDefaults` is passed
 * in rather than imported so this repository stays usable from tests.
 */
export function ensureFeatureFlags(configDefaults: Record<string, boolean>): void {
  for (const definition of FEATURE_FLAG_DEFINITIONS) {
    const enabled = configDefaults[definition.configKey] !== false;
    db.prepare(
      `INSERT OR IGNORE INTO feature_flags (key, description, enabled, rollout_percentage)
       VALUES (?, ?, ?, 100)`,
    ).run(definition.key, definition.description, enabled ? 1 : 0);
  }
}

export function getFeatureFlag(key: FeatureFlagKey): FeatureFlagRow | undefined {
  return db
    .prepare('SELECT * FROM feature_flags WHERE key = ?')
    .get(key) as unknown as FeatureFlagRow | undefined;
}

export function listFeatureFlags(): FeatureFlagRow[] {
  const order = FEATURE_FLAG_DEFINITIONS.map((definition) => definition.key);
  const rows = db
    .prepare('SELECT * FROM feature_flags ORDER BY key')
    .all() as unknown as FeatureFlagRow[];
  return rows.sort((a, b) => order.indexOf(a.key) - order.indexOf(b.key));
}

export function updateFeatureFlag(input: {
  key: FeatureFlagKey;
  enabled?: boolean;
  rolloutPercentage?: number;
  updatedBy?: string;
}): FeatureFlagRow | undefined {
  const fields: string[] = [];
  const values: SQLInputValue[] = [];
  if (input.enabled !== undefined) {
    fields.push('enabled = ?');
    values.push(input.enabled ? 1 : 0);
  }
  if (input.rolloutPercentage !== undefined) {
    fields.push('rollout_percentage = ?');
    values.push(Math.min(100, Math.max(0, Math.trunc(input.rolloutPercentage))));
  }
  if (input.updatedBy !== undefined) {
    fields.push('updated_by = ?');
    values.push(input.updatedBy);
  }
  if (fields.length === 0) return getFeatureFlag(input.key);
  fields.push("updated_at = strftime('%Y-%m-%d %H:%M:%f', 'now')");
  values.push(input.key);
  db.prepare(`UPDATE feature_flags SET ${fields.join(', ')} WHERE key = ?`).run(...values);
  return getFeatureFlag(input.key);
}

export function listFeatureFlagOverrides(flagKey?: FeatureFlagKey): FeatureFlagOverrideRow[] {
  if (flagKey !== undefined) {
    return db
      .prepare('SELECT * FROM feature_flag_overrides WHERE flag_key = ? ORDER BY scope, scope_id')
      .all(flagKey) as unknown as FeatureFlagOverrideRow[];
  }
  return db
    .prepare('SELECT * FROM feature_flag_overrides ORDER BY flag_key, scope, scope_id')
    .all() as unknown as FeatureFlagOverrideRow[];
}

export function setFeatureFlagOverride(input: {
  flagKey: FeatureFlagKey;
  scope: 'plan' | 'user';
  scopeId: string;
  enabled: boolean;
}): FeatureFlagOverrideRow {
  const existing = db
    .prepare(
      'SELECT * FROM feature_flag_overrides WHERE flag_key = ? AND scope = ? AND scope_id = ?',
    )
    .get(input.flagKey, input.scope, input.scopeId) as unknown as
    | FeatureFlagOverrideRow
    | undefined;
  if (existing) {
    db.prepare(
      `UPDATE feature_flag_overrides SET enabled = ?,
         updated_at = strftime('%Y-%m-%d %H:%M:%f', 'now')
       WHERE id = ?`,
    ).run(input.enabled ? 1 : 0, existing.id);
  } else {
    db.prepare(
      `INSERT INTO feature_flag_overrides (id, flag_key, scope, scope_id, enabled)
       VALUES (?, ?, ?, ?, ?)`,
    ).run(randomUUID(), input.flagKey, input.scope, input.scopeId, input.enabled ? 1 : 0);
  }
  return db
    .prepare(
      'SELECT * FROM feature_flag_overrides WHERE flag_key = ? AND scope = ? AND scope_id = ?',
    )
    .get(input.flagKey, input.scope, input.scopeId) as unknown as FeatureFlagOverrideRow;
}

export function deleteFeatureFlagOverride(id: string): boolean {
  return db.prepare('DELETE FROM feature_flag_overrides WHERE id = ?').run(id).changes > 0;
}

/** Stable 0–99 bucket for a gradual rollout. */
export function rolloutBucket(flagKey: string, userId: string): number {
  const digest = createHash('sha256').update(`${flagKey}:${userId}`).digest();
  return digest[0]! % 100;
}

export interface FeatureEvaluation {
  key: FeatureFlagKey;
  enabled: boolean;
  source: 'user' | 'plan' | 'rollout' | 'global' | 'environment';
  rollout_percentage: number;
}

export function evaluateFeatureFlag(input: {
  key: FeatureFlagKey;
  userId?: string;
  planTier?: string;
  environmentDefault?: boolean;
}): FeatureEvaluation {
  const flag = getFeatureFlag(input.key);
  if (!flag) {
    return {
      key: input.key,
      enabled: input.environmentDefault !== false,
      source: 'environment',
      rollout_percentage: 100,
    };
  }

  if (input.userId !== undefined) {
    const userOverride = db
      .prepare(
        `SELECT enabled FROM feature_flag_overrides
         WHERE flag_key = ? AND scope = 'user' AND scope_id = ?`,
      )
      .get(input.key, input.userId) as { enabled: number } | undefined;
    if (userOverride) {
      return {
        key: input.key,
        enabled: userOverride.enabled === 1,
        source: 'user',
        rollout_percentage: flag.rollout_percentage,
      };
    }
  }

  if (input.planTier !== undefined) {
    const planOverride = db
      .prepare(
        `SELECT enabled FROM feature_flag_overrides
         WHERE flag_key = ? AND scope = 'plan' AND scope_id = ?`,
      )
      .get(input.key, input.planTier) as { enabled: number } | undefined;
    if (planOverride) {
      return {
        key: input.key,
        enabled: planOverride.enabled === 1,
        source: 'plan',
        rollout_percentage: flag.rollout_percentage,
      };
    }
  }

  if (flag.enabled !== 1) {
    return {
      key: input.key,
      enabled: false,
      source: 'global',
      rollout_percentage: flag.rollout_percentage,
    };
  }

  if (flag.rollout_percentage >= 100) {
    return {
      key: input.key,
      enabled: true,
      source: 'global',
      rollout_percentage: 100,
    };
  }

  const bucket =
    input.userId === undefined ? 0 : rolloutBucket(input.key, input.userId);
  return {
    key: input.key,
    enabled: bucket < flag.rollout_percentage,
    source: 'rollout',
    rollout_percentage: flag.rollout_percentage,
  };
}

/** Convenience wrapper used by route guards. */
export function isFeatureEnabled(input: {
  key: FeatureFlagKey;
  userId?: string;
  planTier?: string;
  environmentDefault?: boolean;
}): boolean {
  return evaluateFeatureFlag(input).enabled;
}

/** Used by the admin route to serialize numeric booleans consistently. */
export function flagView(row: FeatureFlagRow, overrides: FeatureFlagOverrideRow[]) {
  return {
    ...row,
    enabled: row.enabled === 1,
    overrides: overrides.map((override) => ({
      ...override,
      enabled: override.enabled === 1,
    })),
  };
}

/** Bind-safe helper kept exported for the audit metadata callers. */
export function flagValue(value: boolean): SQLInputValue {
  return toSqlValue(value);
}
