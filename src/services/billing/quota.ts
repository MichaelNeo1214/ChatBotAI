/**
 * Quota enforcement (Section 20.3).
 *
 * One place resolves "may this turn happen?" so chat, images and uploads all
 * agree on the numbers. Limits come from the plan, then from an admin's
 * `custom_quotas`, and never from the request body.
 *
 * The platform-free daily cap is deliberately layered on top of the monthly
 * one: BYOK turns skip the daily cap (they spend the caller's quota) but still
 * count toward the monthly token limit and the anti-abuse concurrency budget.
 */

import {
  monthlyImageCount,
  monthlyTokens,
  monthlyTokensByModel,
  uploadedFileStats,
  usageBySource,
  usageTotals,
  type SubscriptionRow,
} from '../../db/repositories/billing.ts';
import { HttpError } from '../../middleware/errors.ts';
import { startOfUtcDay } from '../usage.ts';
import {
  getPlan,
  monthStartUtc,
  planForUser,
  type PlanQuotas,
  type PlanTier,
} from './plans.ts';

export interface QuotaSnapshot {
  tier: PlanTier;
  planName: string;
  status: SubscriptionRow['status'];
  periodStart: string;
  periodEnd: string;
  restricted: boolean;
  daily: { used: number; limit: number; remaining: number; resetsAt: string };
  monthlyTokens: { used: number; limit: number; remaining: number; percent: number };
  images: { used: number; limit: number; remaining: number };
  files: { used: number; limit: number; remaining: number; maxFileBytes: number };
  concurrency: { limit: number };
  requestsPerMinute: { limit: number };
  customQuotas: Record<string, unknown>;
}

export function dailyPlatformUsage(userId: string): number {
  return usageTotals({
    userId,
    credentialSource: 'platform_free',
    startDate: startOfUtcDay(),
  }).rows;
}

function nextUtcMidnight(now = Date.now()): string {
  const date = new Date(now);
  date.setUTCHours(24, 0, 0, 0);
  return date.toISOString().replace('T', ' ').replace('Z', '');
}

export function quotaSnapshot(userId: string, now = Date.now()): QuotaSnapshot {
  const resolved = planForUser(userId, now);
  const quotas: PlanQuotas = resolved.quotas;
  const monthStart = monthStartUtc(now);
  const tokensUsed = monthlyTokens(userId, monthStart);
  const imagesUsed = monthlyImageCount(userId, monthStart);
  const files = uploadedFileStats(userId);
  const dailyUsed = dailyPlatformUsage(userId);

  return {
    tier: resolved.tier,
    planName: resolved.plan.name,
    status: resolved.status,
    periodStart: resolved.periodStart,
    periodEnd: resolved.periodEnd,
    restricted: resolved.restricted,
    daily: {
      used: dailyUsed,
      limit: quotas.dailyMessages,
      remaining: Math.max(0, quotas.dailyMessages - dailyUsed),
      resetsAt: nextUtcMidnight(now),
    },
    monthlyTokens: {
      used: tokensUsed,
      limit: quotas.monthlyTokens,
      remaining: Math.max(0, quotas.monthlyTokens - tokensUsed),
      percent:
        quotas.monthlyTokens === 0
          ? 100
          : Math.min(100, Math.round((tokensUsed / quotas.monthlyTokens) * 1000) / 10),
    },
    images: {
      used: imagesUsed,
      limit: quotas.imagesPerMonth,
      remaining: Math.max(0, quotas.imagesPerMonth - imagesUsed),
    },
    files: {
      used: files.count,
      limit: quotas.filesPerMonth,
      remaining: Math.max(0, quotas.filesPerMonth - files.count),
      maxFileBytes: quotas.maxFileBytes,
    },
    concurrency: { limit: quotas.maxConcurrent },
    requestsPerMinute: { limit: quotas.requestsPerMinute },
    customQuotas: resolved.customQuotas,
  };
}

function quotaError(message: string, code: string, extra: Record<string, unknown>): HttpError {
  return new HttpError(429, message, { code, extra });
}

/**
 * Checks a turn before any row is written.
 *
 * `platform_free` gets the daily cap plus the monthly token cap. `user_byok`
 * skips the daily cap and still respects the monthly token and restriction
 * rules. An account marked past_due may not keep spending the platform pool.
 */
export function assertTurnQuota(input: {
  userId: string;
  credentialSource: 'platform_free' | 'user_byok';
  modelIdentifier?: string;
}): void {
  const resolved = planForUser(input.userId);
  const quotas = resolved.quotas;

  if (input.credentialSource === 'platform_free') {
    if (resolved.restricted) {
      throw quotaError(
        'Your subscription payment is past due. Update billing or connect your own API key to keep chatting.',
        'subscription_restricted',
        { status: resolved.status },
      );
    }
    const used = dailyPlatformUsage(input.userId);
    if (used >= quotas.dailyMessages) {
      throw quotaError(
        `You have reached today's platform message limit (${quotas.dailyMessages}). Upgrade your plan or add your own API key to keep chatting.`,
        'daily_limit_reached',
        { limit: quotas.dailyMessages, used },
      );
    }
  }

  const monthStart = monthStartUtc();
  const usedTokens = monthlyTokens(input.userId, monthStart);
  if (usedTokens >= quotas.monthlyTokens) {
    throw quotaError(
      `You have reached your monthly token limit (${quotas.monthlyTokens.toLocaleString()} tokens). It resets at the start of next month.`,
      'monthly_token_limit',
      { limit: quotas.monthlyTokens, used: usedTokens },
    );
  }

  if (input.modelIdentifier !== undefined && quotas.perModelTokens > 0) {
    const model = monthlyTokensByModel(input.userId, monthStart).find(
      (entry) => entry.model_identifier === input.modelIdentifier,
    );
    if (model !== undefined && model.tokens >= quotas.perModelTokens) {
      throw quotaError(
        `You have reached this plan's limit for ${input.modelIdentifier} this month.`,
        'model_token_limit',
        { model: input.modelIdentifier, limit: quotas.perModelTokens, used: model.tokens },
      );
    }
  }
}

export function assertImageQuota(userId: string, count: number): void {
  const snapshot = quotaSnapshot(userId);
  if (snapshot.images.used + count > snapshot.images.limit) {
    throw quotaError(
      `Your plan allows ${snapshot.images.limit} generated images a month and ${snapshot.images.used} are already used.`,
      'image_limit_reached',
      { limit: snapshot.images.limit, used: snapshot.images.used, requested: count },
    );
  }
}

export function assertFileQuota(userId: string, sizeBytes: number): void {
  const snapshot = quotaSnapshot(userId);
  if (snapshot.files.used >= snapshot.files.limit) {
    throw quotaError(
      `Your plan stores ${snapshot.files.limit} files. Delete one or upgrade to upload more.`,
      'file_count_limit',
      { limit: snapshot.files.limit, used: snapshot.files.used },
    );
  }
  if (sizeBytes > snapshot.files.maxFileBytes) {
    throw new HttpError(
      413,
      `This file is larger than your plan's ${Math.floor(snapshot.files.maxFileBytes / (1024 * 1024))} MB limit.`,
      {
        code: 'file_size_limit',
        extra: { limit: snapshot.files.maxFileBytes, size: sizeBytes },
      },
    );
  }
}

/** Anti-abuse concurrency budget for any signed-in caller. */
export function concurrencyLimit(userId: string): number {
  return planForUser(userId).quotas.maxConcurrent;
}

/** Remaining images and tokens, used by the dashboard cards. */
export function usageSplit(userId: string): ReturnType<typeof usageBySource> {
  return usageBySource({ userId, startDate: monthStartUtc() });
}

export { getPlan };
