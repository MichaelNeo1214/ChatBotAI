/**
 * Subscription plans and quota definitions (Sections 20.2 and 20.3).
 *
 * A plan is a pure description: prices, what it includes, and the limits the
 * quota service enforces. `planForUser` adds the caller's subscription row and
 * their admin-set `custom_quotas`, which always win over the plan default.
 *
 * Prices are illustrative for this deployment; the payment provider is not
 * connected, so `POST /api/billing/subscribe` records an invoice locally
 * instead of charging a card. Nothing here ever claims a charge succeeded.
 */

import { config } from '../../config.ts';
import { getSubscriptionByUser, type SubscriptionRow } from '../../db/repositories/billing.ts';

export type PlanTier = 'free' | 'basic' | 'pro' | 'premium' | 'enterprise';
export type BillingCycle = 'monthly' | 'yearly';

export interface PlanQuotas {
  dailyMessages: number;
  monthlyTokens: number;
  perModelTokens: number;
  imagesPerMonth: number;
  filesPerMonth: number;
  maxFileBytes: number;
  maxConcurrent: number;
  requestsPerMinute: number;
}

export interface PlanDefinition {
  tier: PlanTier;
  name: string;
  description: string;
  prices: Record<BillingCycle, number>;
  currency: 'USD';
  trialDays: number;
  quotas: PlanQuotas;
  features: string[];
}

const MB = 1024 * 1024;

export const PLANS: readonly PlanDefinition[] = [
  {
    tier: 'free',
    name: 'Free',
    description: 'The platform-free pool with a daily message cap.',
    prices: { monthly: 0, yearly: 0 },
    currency: 'USD',
    trialDays: 0,
    quotas: {
      dailyMessages: config.platformFree.dailyMessageCap,
      monthlyTokens: 100_000,
      perModelTokens: 50_000,
      imagesPerMonth: 10,
      filesPerMonth: 10,
      maxFileBytes: 8 * MB,
      maxConcurrent: config.platformFree.maxConcurrent,
      requestsPerMinute: config.chatRateLimit.perOwner,
    },
    features: [
      'Platform-free models',
      'Basic chat history and memory',
      'Web search, images and voice tools',
      'Daily platform message limit',
    ],
  },
  {
    tier: 'basic',
    name: 'Basic',
    description: 'For regular personal use and larger documents.',
    prices: { monthly: 9, yearly: 90 },
    currency: 'USD',
    trialDays: 7,
    quotas: {
      dailyMessages: 300,
      monthlyTokens: 2_000_000,
      perModelTokens: 1_000_000,
      imagesPerMonth: 100,
      filesPerMonth: 100,
      maxFileBytes: 25 * MB,
      maxConcurrent: 3,
      requestsPerMinute: 60,
    },
    features: [
      'Everything in Free',
      '2M tokens a month',
      'Larger file uploads',
      'Priority support',
    ],
  },
  {
    tier: 'pro',
    name: 'Pro',
    description: 'For heavy daily use, projects and custom assistants.',
    prices: { monthly: 29, yearly: 290 },
    currency: 'USD',
    trialDays: 14,
    quotas: {
      dailyMessages: 1_000,
      monthlyTokens: 8_000_000,
      perModelTokens: 4_000_000,
      imagesPerMonth: 500,
      filesPerMonth: 500,
      maxFileBytes: 50 * MB,
      maxConcurrent: 5,
      requestsPerMinute: 120,
    },
    features: [
      'Everything in Basic',
      '8M tokens a month',
      'Custom assistants and agents',
      'Code interpreter and data analysis',
    ],
  },
  {
    tier: 'premium',
    name: 'Premium',
    description: 'For teams of one who never want to think about limits.',
    prices: { monthly: 79, yearly: 790 },
    currency: 'USD',
    trialDays: 14,
    quotas: {
      dailyMessages: 3_000,
      monthlyTokens: 25_000_000,
      perModelTokens: 10_000_000,
      imagesPerMonth: 2_000,
      filesPerMonth: 2_000,
      maxFileBytes: 100 * MB,
      maxConcurrent: 8,
      requestsPerMinute: 240,
    },
    features: [
      'Everything in Pro',
      '25M tokens a month',
      'Advanced analytics and exports',
      'Early access to new features',
    ],
  },
  {
    tier: 'enterprise',
    name: 'Enterprise',
    description: 'Custom limits, SSO and a named contact.',
    prices: { monthly: 0, yearly: 0 },
    currency: 'USD',
    trialDays: 30,
    quotas: {
      dailyMessages: 10_000,
      monthlyTokens: 100_000_000,
      perModelTokens: 25_000_000,
      imagesPerMonth: 10_000,
      filesPerMonth: 10_000,
      maxFileBytes: 200 * MB,
      maxConcurrent: 20,
      requestsPerMinute: 600,
    },
    features: [
      'Custom quotas and onboarding',
      'SSO and audit exports',
      'Named support contact',
      'Contact sales for pricing',
    ],
  },
];

export function getPlan(tier: PlanTier): PlanDefinition {
  return PLANS.find((plan) => plan.tier === tier) ?? PLANS[0]!;
}

export function isPlanTier(value: unknown): value is PlanTier {
  return typeof value === 'string' && PLANS.some((plan) => plan.tier === value);
}

/** UTC midnight on the first day of the current month, in SQLite's format. */
export function monthStartUtc(now = Date.now()): string {
  const date = new Date(now);
  return `${date.toISOString().slice(0, 7)}-01 00:00:00.000`;
}

export function monthEndUtc(now = Date.now()): string {
  const date = new Date(now);
  const end = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1));
  return end.toISOString().replace('T', ' ').replace('Z', '');
}

export function periodFor(cycle: BillingCycle, now = Date.now()): { start: string; end: string } {
  const start = new Date(now);
  const end = new Date(start);
  if (cycle === 'yearly') end.setUTCFullYear(end.getUTCFullYear() + 1);
  else end.setUTCMonth(end.getUTCMonth() + 1);
  const format = (date: Date): string => date.toISOString().replace('T', ' ').replace('Z', '');
  return { start: format(start), end: format(end) };
}

/** Merges an admin's custom quotas over the plan, ignoring unknown keys. */
export function quotasFor(
  tier: PlanTier,
  customQuotas: Record<string, unknown> = {},
): PlanQuotas {
  const base = { ...getPlan(tier).quotas };
  const numericKeys: Array<[keyof PlanQuotas, string]> = [
    ['dailyMessages', 'daily_messages'],
    ['monthlyTokens', 'monthly_tokens'],
    ['perModelTokens', 'per_model_tokens'],
    ['imagesPerMonth', 'images_per_month'],
    ['filesPerMonth', 'files_per_month'],
    ['maxFileBytes', 'max_file_bytes'],
    ['maxConcurrent', 'max_concurrent'],
    ['requestsPerMinute', 'requests_per_minute'],
  ];
  for (const [quotaKey, overridesKey] of numericKeys) {
    const value = customQuotas[overridesKey];
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
      base[quotaKey] = Math.floor(value);
    }
  }
  return base;
}

export interface ResolvedPlan {
  subscription: SubscriptionRow | null;
  tier: PlanTier;
  plan: PlanDefinition;
  quotas: PlanQuotas;
  customQuotas: Record<string, unknown>;
  status: SubscriptionRow['status'];
  periodStart: string;
  periodEnd: string;
  /** A past-due or restricted account keeps its row but loses platform-free use. */
  restricted: boolean;
}

function parseCustomQuotas(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/** The plan and quotas in force for an account right now. */
export function planForUser(userId: string, now = Date.now()): ResolvedPlan {
  const subscription = getSubscriptionByUser(userId) ?? null;
  const active =
    subscription !== null &&
    (subscription.status === 'active' || subscription.status === 'trialing') &&
    Date.parse(subscription.current_period_end.replace(' ', 'T')) > now;

  const customQuotas = subscription === null ? {} : parseCustomQuotas(subscription.custom_quotas);
  const tier: PlanTier = active ? subscription.plan_tier : 'free';
  const plan = getPlan(tier);

  return {
    subscription,
    tier,
    plan,
    quotas: quotasFor(tier, active ? customQuotas : {}),
    customQuotas: active ? customQuotas : {},
    status: subscription?.status ?? 'active',
    periodStart: active ? subscription.current_period_start : monthStartUtc(now),
    periodEnd: active ? subscription.current_period_end : monthEndUtc(now),
    restricted: subscription !== null && subscription.status === 'past_due',
  };
}

/**
 * Estimated cost of one turn. The platform-free pool is not billed to the
 * user (0); BYOK numbers are an estimate for display only, based on public
 * list prices, and never a charge.
 */
export function estimateCostUsd(input: {
  credentialSource: 'platform_free' | 'user_byok';
  modelIdentifier: string;
  inputTokens: number;
  outputTokens: number;
}): number {
  if (input.credentialSource === 'platform_free') return 0;
  const model = input.modelIdentifier.toLowerCase();
  let inputPerMillion = 0.5;
  let outputPerMillion = 1.5;
  if (model.includes('claude') || model.includes('anthropic')) {
    inputPerMillion = 3;
    outputPerMillion = 15;
  } else if (model.includes('gpt-4') || model.includes('o1') || model.includes('o3')) {
    inputPerMillion = 5;
    outputPerMillion = 15;
  } else if (model.includes('gemini')) {
    inputPerMillion = 0.5;
    outputPerMillion = 1.5;
  } else if (model.includes('deepseek')) {
    inputPerMillion = 0.27;
    outputPerMillion = 1.1;
  }
  const cost =
    (input.inputTokens / 1_000_000) * inputPerMillion +
    (input.outputTokens / 1_000_000) * outputPerMillion;
  return Math.round(cost * 1_000_000) / 1_000_000;
}
