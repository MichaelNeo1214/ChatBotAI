/**
 * Usage dashboard (Section 20.1).
 *
 *   GET /api/usage/dashboard?days=30
 *   GET /api/usage/history?limit=50
 *   GET /api/usage/quotas
 *
 * Every aggregate is scoped to `req.userId`. The platform-free and BYOK pools
 * are reported separately because they answer different questions: what the
 * deployment spent, and what the caller's own key spent.
 */

import { Router } from 'express';
import type { Request } from 'express';
import {
  countUserConversations,
  countUserMessages,
  listUsageLogsByUser,
  monthlyTokens,
  uploadedFileStats,
  usageByModel,
  usageBySource,
  usageDailySeries,
  usageTotals,
} from '../db/repositories/billing.ts';
import { HttpError, badRequest } from '../middleware/errors.ts';
import { rateLimit } from '../middleware/rate-limit.ts';
import { monthStartUtc, planForUser } from '../services/billing/plans.ts';
import { quotaSnapshot } from '../services/billing/quota.ts';

export const usageRouter = Router();

const LIMITER = rateLimit({
  windowMs: 60_000,
  max: 120,
  code: 'rate_limited',
  message: 'Too many usage requests. Please wait a moment.',
});
usageRouter.use(LIMITER);

function requireUser(req: Request): string {
  const userId = req.userId;
  if (!userId) throw new HttpError(401, 'Sign in required', { code: 'auth_required' });
  return userId;
}

function intQuery(req: Request, key: string, fallback: number, max: number): number {
  const raw = req.query[key];
  if (typeof raw !== 'string' || raw === '') return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > max) {
    throw badRequest(`"${key}" must be an integer between 1 and ${max}.`);
  }
  return parsed;
}

function totalsFor(userId: string, start: string): Record<string, number> {
  const totals = usageTotals({ userId, startDate: start });
  return {
    prompts: totals.rows,
    inputTokens: totals.inputTokens,
    outputTokens: totals.outputTokens,
    tokens: totals.inputTokens + totals.outputTokens,
    images: totals.imageCount,
    searches: totals.searchCount,
    estimatedCostUsd: totals.estimatedCostUsd,
  };
}

usageRouter.get('/dashboard', (req, res) => {
  const userId = requireUser(req);
  const days = intQuery(req, 'days', 30, 365);
  const monthStart = monthStartUtc();
  const resolved = planForUser(userId);
  const month = totalsFor(userId, monthStart);
  const allTime = totalsFor(userId, '1970-01-01 00:00:00.000');
  const split = usageBySource({ userId, startDate: monthStart });
  const files = uploadedFileStats(userId);
  const snap = quotaSnapshot(userId);
  const history = listUsageLogsByUser({ userId, limit: 50 });

  res.json({
    plan: {
      tier: resolved.tier,
      name: resolved.plan.name,
      status: resolved.status,
      billing_cycle: resolved.subscription?.billing_cycle ?? 'monthly',
      period_start: resolved.periodStart,
      period_end: resolved.periodEnd,
      cancel_at_period_end: resolved.subscription?.cancel_at_period_end === 1,
    },
    summary: {
      prompts: allTime.prompts,
      conversations: countUserConversations(userId),
      messages: countUserMessages(userId),
      generatedTokens: allTime.tokens,
      inputTokens: allTime.inputTokens,
      outputTokens: allTime.outputTokens,
      images: allTime.images,
      files: files.count,
      searches: allTime.searches,
      estimatedCostUsd: allTime.estimatedCostUsd,
    },
    month,
    bySource: {
      platform_free: {
        prompts: split.platform_free.rows,
        inputTokens: split.platform_free.inputTokens,
        outputTokens: split.platform_free.outputTokens,
        tokens: split.platform_free.inputTokens + split.platform_free.outputTokens,
        estimatedCostUsd: split.platform_free.estimatedCostUsd,
      },
      user_byok: {
        prompts: split.user_byok.rows,
        inputTokens: split.user_byok.inputTokens,
        outputTokens: split.user_byok.outputTokens,
        tokens: split.user_byok.inputTokens + split.user_byok.outputTokens,
        estimatedCostUsd: split.user_byok.estimatedCostUsd,
      },
    },
    models: usageByModel(userId, monthStart).map((row) => ({
      model_identifier: row.model_identifier,
      source: row.credential_source,
      prompts: row.prompts,
      input_tokens: row.input_tokens,
      output_tokens: row.output_tokens,
      estimated_cost_usd: Math.round(row.estimated_cost_usd * 1_000_000) / 1_000_000,
    })),
    daily: usageDailySeries({ userId, days }),
    quotas: snap,
    monthTokens: monthlyTokens(userId, monthStart),
    history: history.map((row) => ({
      id: row.id,
      model_identifier: row.model_identifier,
      source: row.credential_source,
      input_tokens: row.input_tokens,
      output_tokens: row.output_tokens,
      image_count: row.image_count,
      search_count: row.search_count,
      estimated_cost_usd: row.estimated_cost_usd,
      created_at: row.created_at,
    })),
    notice:
      'Usage is measured from your own account only. Token counts are estimates derived from character length, and estimated cost uses public list prices.',
  });
});

usageRouter.get('/history', (req, res) => {
  const userId = requireUser(req);
  const limit = intQuery(req, 'limit', 50, 200);
  const rows = listUsageLogsByUser({ userId, limit });
  res.json({ history: rows, count: rows.length });
});

usageRouter.get('/quotas', (req, res) => {
  const userId = requireUser(req);
  res.json({ quotas: quotaSnapshot(userId) });
});
