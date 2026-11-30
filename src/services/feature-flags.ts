/**
 * Runtime feature flag evaluation and route guards (Section 22.5).
 *
 * The database is the source of truth once a flag has been seeded; the
 * environment is the fallback for a fresh database. Evaluation is per request
 * so an admin change applies immediately.
 */

import type { NextFunction, Request, Response } from 'express';
import { config } from '../config.ts';
import { findUserById } from '../db/repositories/users.ts';
import {
  FEATURE_FLAG_DEFINITIONS,
  ensureFeatureFlags,
  evaluateFeatureFlag,
  isFeatureFlagKey,
  listFeatureFlagOverrides,
  listFeatureFlags,
  flagView,
  type FeatureFlagKey,
} from '../db/repositories/feature-flags.ts';
import { planForUser } from './billing/plans.ts';
import { HttpError } from '../middleware/errors.ts';

let seeded = false;

export function ensureRuntimeFeatureFlags(): void {
  if (seeded) return;
  ensureFeatureFlags(config.featureFlags as unknown as Record<string, boolean>);
  seeded = true;
}

export function evaluateForUser(input: {
  key: FeatureFlagKey;
  userId?: string;
  planTier?: string;
}) {
  ensureRuntimeFeatureFlags();
  const definition = FEATURE_FLAG_DEFINITIONS.find((entry) => entry.key === input.key);
  const environmentDefault = definition
    ? (config.featureFlags as unknown as Record<string, boolean>)[definition.configKey]
    : true;
  return evaluateFeatureFlag({ ...input, environmentDefault });
}

export function isFeatureOn(key: FeatureFlagKey, userId?: string): boolean {
  if (userId === undefined) return evaluateForUser({ key }).enabled;
  const planTier = planForUser(userId).tier;
  return evaluateForUser({ key, userId, planTier }).enabled;
}

/** Every currently effective flag for a caller, for the UI to hide surfaces. */
export function featureSnapshot(userId?: string): Record<FeatureFlagKey, boolean> {
  const planTier = userId === undefined ? 'free' : planForUser(userId).tier;
  const result = {} as Record<FeatureFlagKey, boolean>;
  for (const definition of FEATURE_FLAG_DEFINITIONS) {
    result[definition.key] = evaluateForUser({
      key: definition.key,
      userId,
      planTier,
    }).enabled;
  }
  return result;
}

/** Admin listing with overrides attached to each flag. */
export function featureFlagAdminList() {
  ensureRuntimeFeatureFlags();
  return listFeatureFlags().map((row) => flagView(row, listFeatureFlagOverrides(row.key)));
}

/**
 * Mounted in front of a feature's route family. A disabled flag answers 403
 * with a stable code so the client can explain the state without guessing.
 */
export function requireFeatureFlag(key: FeatureFlagKey) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    try {
      ensureRuntimeFeatureFlags();
      if (!isFeatureFlagKey(key)) {
        throw new HttpError(500, 'Unknown feature flag', { code: 'feature_flag_invalid' });
      }
      if (!isFeatureOn(key, req.userId)) {
        const user = req.userId ? findUserById(req.userId) : undefined;
        void user;
        throw new HttpError(403, 'This feature is currently disabled.', {
          code: 'feature_disabled',
          extra: { feature: key },
        });
      }
      next();
    } catch (error) {
      next(error);
    }
  };
}

export { FEATURE_FLAG_DEFINITIONS, isFeatureFlagKey, type FeatureFlagKey };
