/**
 * Platform-free metering.
 *
 * The free pool runs on the deployment's own key, so it is bounded on two axes:
 *
 *   daily      — a message cap per account (and per guest browser), reset at
 *                00:00 UTC. Signed-in usage is counted from `usage_logs`, so the
 *                cap survives a restart; guests have no user row to log against
 *                and are counted in memory for the life of the process.
 *   concurrent — how many free turns one account may have in flight at once.
 *
 * BYOK turns never reach these checks: they spend the caller's own quota.
 */

import { config } from '../config.ts';
import { db } from '../db/index.ts';
import { createUsageLog } from '../db/repositories/billing.ts';
import { estimateCostUsd, planForUser } from './billing/plans.ts';

const DAY_MS = 24 * 60 * 60 * 1000;

interface DayBucket {
  dayStart: number;
  count: number;
}

/** Guest counters, keyed by anonymous owner id. */
const guestBuckets = new Map<string, DayBucket>();
/** In-flight free turns, keyed by account or guest owner id. */
const active = new Map<string, number>();

/**
 * UTC midnight of the day `now` falls in.
 *
 * Matches the format `usage_logs.created_at` is written in
 * (`YYYY-MM-DD HH:MM:SS.mmm`), not ISO. A `T` separator sorts *above* a space
 * at the same position, so an ISO boundary would silently exclude every row
 * written today and disable the daily cap.
 */
export function startOfUtcDay(now = Date.now()): string {
  const date = new Date(now);
  date.setUTCHours(0, 0, 0, 0);
  return date.toISOString().replace('T', ' ').replace('Z', '');
}

function dayFloor(now: number): number {
  return Math.floor(now / DAY_MS) * DAY_MS;
}

function countPlatformFreeLogsToday(userId: string): number {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS count FROM usage_logs
       WHERE user_id = ? AND credential_source = 'platform_free' AND created_at >= ?`,
    )
    .get(userId, startOfUtcDay()) as { count?: number } | undefined;
  return typeof row?.count === 'number' ? row.count : 0;
}

/** Free messages this caller has already used today. */
export function platformFreeUsedToday(input: {
  userId: string | undefined;
  ownerId: string;
}): number {
  if (input.userId !== undefined) return countPlatformFreeLogsToday(input.userId);

  const bucket = guestBuckets.get(input.ownerId);
  if (bucket === undefined) return 0;
  return bucket.dayStart === dayFloor(Date.now()) ? bucket.count : 0;
}

export interface DailyLimitCheck {
  allowed: boolean;
  used: number;
  limit: number;
}

/** Whether this caller may start another platform-free turn right now. */
export function checkPlatformFreeDailyLimit(input: {
  userId: string | undefined;
  ownerId: string;
}): DailyLimitCheck {
  // A signed-in caller's plan (and any admin override) owns the limit; a guest
  // has no subscription and keeps the deployment default.
  const limit =
    input.userId === undefined
      ? config.platformFree.dailyMessageCap
      : planForUser(input.userId).quotas.dailyMessages;
  const used = platformFreeUsedToday(input);
  return { allowed: used < limit, used, limit };
}

/**
 * Counts one completed free turn.
 *
 * Signed-in usage is persisted so the daily cap holds across restarts; a guest
 * gets an in-memory bucket that resets with the UTC day.
 */
export function recordPlatformFreeTurn(input: {
  userId: string | undefined;
  ownerId: string;
  conversationId?: string;
  modelIdentifier: string;
  outputChars: number;
  inputChars?: number;
}): void {
  if (input.userId !== undefined) {
    createUsageLog({
      userId: input.userId,
      credentialSource: 'platform_free',
      modelIdentifier: input.modelIdentifier,
      // Rough 4-characters-per-token estimates; exact counts need a tokenizer
      // and these logs drive limits, not an invoice.
      inputTokens: Math.ceil((input.inputChars ?? 0) / 4),
      outputTokens: Math.ceil(input.outputChars / 4),
      ...(input.conversationId !== undefined ? { conversationId: input.conversationId } : {}),
    });
    return;
  }

  const today = dayFloor(Date.now());
  const bucket = guestBuckets.get(input.ownerId);
  if (bucket === undefined || bucket.dayStart !== today) {
    guestBuckets.set(input.ownerId, { dayStart: today, count: 1 });
    return;
  }
  bucket.count += 1;
}

/**
 * Records one completed turn for any credential source.
 *
 * BYOK turns skip the daily cap but must still appear in usage: the dashboard
 * splits platform-free from BYOK tokens, and the monthly limit applies to both.
 */
export function recordTurnUsage(input: {
  userId: string;
  credentialSource: 'platform_free' | 'user_byok';
  modelIdentifier: string;
  conversationId?: string;
  inputChars: number;
  outputChars: number;
  imageCount?: number;
  searchCount?: number;
}): void {
  const inputTokens = Math.ceil(input.inputChars / 4);
  const outputTokens = Math.ceil(input.outputChars / 4);
  createUsageLog({
    userId: input.userId,
    credentialSource: input.credentialSource,
    modelIdentifier: input.modelIdentifier,
    inputTokens,
    outputTokens,
    imageCount: input.imageCount ?? 0,
    searchCount: input.searchCount ?? 0,
    estimatedCostUsd: estimateCostUsd({
      credentialSource: input.credentialSource,
      modelIdentifier: input.modelIdentifier,
      inputTokens,
      outputTokens,
    }),
    ...(input.conversationId !== undefined ? { conversationId: input.conversationId } : {}),
  });
}

/** Key identifying one caller for the concurrency budget. */
export function usageKeyFor(input: { userId: string | undefined; ownerId: string }): string {
  return input.userId !== undefined ? `user:${input.userId}` : `guest:${input.ownerId}`;
}

/**
 * Reserves a free-tier concurrency slot.
 *
 * Returns false when the caller already has `max` free turns in flight; the
 * route answers 429 rather than queueing, so a client sees the limit.
 */
export function acquirePlatformSlot(key: string, max = config.platformFree.maxConcurrent): boolean {
  const current = active.get(key) ?? 0;
  if (current >= max) return false;
  active.set(key, current + 1);
  return true;
}

/** Releases a slot taken by {@link acquirePlatformSlot}. */
export function releasePlatformSlot(key: string): void {
  const current = active.get(key) ?? 0;
  if (current <= 1) {
    active.delete(key);
    return;
  }
  active.set(key, current - 1);
}

/** Test hook: clears the in-memory counters so a suite starts from zero. */
export function resetUsageCounters(): void {
  guestBuckets.clear();
  active.clear();
}
