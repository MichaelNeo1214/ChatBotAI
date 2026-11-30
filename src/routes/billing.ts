/**
 * Plans, subscriptions and invoices (Section 20.2).
 *
 *   GET  /api/billing/plans
 *   GET  /api/billing/subscription
 *   POST /api/billing/start-trial
 *   POST /api/billing/subscribe
 *   POST /api/billing/upgrade
 *   POST /api/billing/downgrade
 *   POST /api/billing/cancel
 *   POST /api/billing/renew
 *   GET  /api/billing/payments
 *   GET  /api/billing/invoices/:id
 *
 * No payment provider is connected, so `subscribe` records a paid invoice row
 * and says so in `payment_mode`. It never claims a card was charged.
 */

import { Router } from 'express';
import type { Request, Response } from 'express';
import {
  createPayment,
  createSubscription,
  getPaymentForUser,
  getSubscriptionByUser,
  getUserBillingProfile,
  listPaymentsByUser,
  nextInvoiceNumber,
  updateSubscription,
  type SubscriptionRow,
} from '../db/repositories/billing.ts';
import { HttpError, badRequest } from '../middleware/errors.ts';
import { rateLimit } from '../middleware/rate-limit.ts';
import { invoiceHtml, invoicePdf } from '../services/billing/invoice.ts';
import {
  getPlan,
  isPlanTier,
  periodFor,
  PLANS,
  planForUser,
  type BillingCycle,
  type PlanTier,
} from '../services/billing/plans.ts';
import { quotaSnapshot } from '../services/billing/quota.ts';

export const billingRouter = Router();

const LIMITER = rateLimit({
  windowMs: 60_000,
  max: 80,
  code: 'rate_limited',
  message: 'Too many billing requests. Please wait a moment.',
});
billingRouter.use(LIMITER);

const RANK: Record<PlanTier, number> = {
  free: 0,
  basic: 1,
  pro: 2,
  premium: 3,
  enterprise: 4,
};

function requireUser(req: Request): string {
  const userId = req.userId;
  if (!userId) throw new HttpError(401, 'Sign in required', { code: 'auth_required' });
  return userId;
}

function sqlNow(offsetMs = 0): string {
  return new Date(Date.now() + offsetMs).toISOString().replace('T', ' ').replace('Z', '');
}

function serializeSubscription(row: SubscriptionRow | null): Record<string, unknown> | null {
  if (row === null) return null;
  let customQuotas: unknown = {};
  try {
    customQuotas = JSON.parse(row.custom_quotas) as unknown;
  } catch {
    customQuotas = {};
  }
  return {
    id: row.id,
    plan_tier: row.plan_tier,
    billing_cycle: row.billing_cycle,
    status: row.status,
    current_period_start: row.current_period_start,
    current_period_end: row.current_period_end,
    cancel_at_period_end: row.cancel_at_period_end === 1,
    trial_ends_at: row.trial_ends_at ?? null,
    custom_quotas: customQuotas,
  };
}

function readTier(value: unknown): PlanTier {
  if (!isPlanTier(value)) throw badRequest('"plan" must be one of free, basic, pro, premium, enterprise.');
  return value;
}

function readCycle(value: unknown): BillingCycle {
  if (value === undefined) return 'monthly';
  if (value === 'monthly' || value === 'yearly') return value;
  throw badRequest('"cycle" must be monthly or yearly.');
}

function ensurePurchasable(tier: PlanTier): void {
  if (tier === 'free') {
    throw badRequest('The Free plan has no purchase. Use cancel to return to it.', {
      code: 'free_plan_not_purchasable',
    });
  }
  if (tier === 'enterprise') {
    throw badRequest('Enterprise plans are arranged with sales; custom quotas are set on the account.', {
      code: 'enterprise_contact_sales',
    });
  }
}

function recordInvoice(input: {
  userId: string;
  subscriptionId: string;
  tier: PlanTier;
  cycle: BillingCycle;
}): ReturnType<typeof createPayment> {
  const price = getPlan(input.tier).prices[input.cycle];
  return createPayment({
    userId: input.userId,
    subscriptionId: input.subscriptionId,
    amount: price,
    currency: 'USD',
    status: 'paid',
    invoiceNumber: nextInvoiceNumber(),
    paidAt: sqlNow(),
  });
}

function responseFor(userId: string, subscription: SubscriptionRow | null): Record<string, unknown> {
  const resolved = planForUser(userId);
  return {
    subscription: serializeSubscription(subscription),
    plan: {
      tier: resolved.tier,
      name: resolved.plan.name,
      status: resolved.status,
      period_start: resolved.periodStart,
      period_end: resolved.periodEnd,
      custom_quotas: resolved.customQuotas,
    },
    quotas: quotaSnapshot(userId),
  };
}

billingRouter.get('/plans', (_req, res) => {
  res.json({
    plans: PLANS.map((plan) => ({
      tier: plan.tier,
      name: plan.name,
      description: plan.description,
      prices: plan.prices,
      currency: plan.currency,
      trial_days: plan.trialDays,
      quotas: {
        daily_messages: plan.quotas.dailyMessages,
        monthly_tokens: plan.quotas.monthlyTokens,
        per_model_tokens: plan.quotas.perModelTokens,
        images_per_month: plan.quotas.imagesPerMonth,
        files_per_month: plan.quotas.filesPerMonth,
        max_file_bytes: plan.quotas.maxFileBytes,
        max_concurrent: plan.quotas.maxConcurrent,
        requests_per_minute: plan.quotas.requestsPerMinute,
      },
      features: plan.features,
      enterprise: plan.tier === 'enterprise',
    })),
    cycles: ['monthly', 'yearly'],
    payment_mode: 'recorded',
  });
});

billingRouter.get('/subscription', (req, res) => {
  const userId = requireUser(req);
  const row = getSubscriptionByUser(userId) ?? null;
  res.json(responseFor(userId, row));
});

billingRouter.post('/start-trial', (req, res) => {
  const userId = requireUser(req);
  const body = (req.body ?? {}) as Record<string, unknown>;
  const tier = body['plan'] === undefined ? 'pro' : readTier(body['plan']);
  ensurePurchasable(tier);

  const existing = getSubscriptionByUser(userId);
  const now = Date.now();
  const existingActive =
    existing !== undefined &&
    (existing.status === 'active' || existing.status === 'trialing') &&
    Date.parse(existing.current_period_end.replace(' ', 'T') + 'Z') > now;
  if (existingActive) {
    throw new HttpError(409, 'This account already has an active subscription or trial.', {
      code: 'subscription_exists',
    });
  }

  const plan = getPlan(tier);
  const days = plan.trialDays > 0 ? plan.trialDays : 7;
  const start = sqlNow();
  const end = sqlNow(days * 24 * 60 * 60 * 1000);
  let row: SubscriptionRow | null;
  if (existing === undefined) {
    row = createSubscription({
      userId,
      planTier: tier,
      billingCycle: 'monthly',
      status: 'trialing',
      currentPeriodStart: start,
      currentPeriodEnd: end,
      trialEndsAt: end,
    });
  } else {
    updateSubscription(existing.id, {
      plan_tier: tier,
      billing_cycle: 'monthly',
      status: 'trialing',
      current_period_start: start,
      current_period_end: end,
      trial_ends_at: end,
      cancel_at_period_end: 0,
    });
    row = getSubscriptionByUser(userId) ?? null;
  }

  res.status(201).json({
    ...responseFor(userId, row),
    trial_ends_at: end,
    payment_mode: 'trial',
  });
});

billingRouter.post('/subscribe', (req, res) => {
  const userId = requireUser(req);
  const body = (req.body ?? {}) as Record<string, unknown>;
  const tier = readTier(body['plan'] ?? body['tier']);
  const cycle = readCycle(body['cycle']);
  ensurePurchasable(tier);

  const existing = getSubscriptionByUser(userId);
  const now = Date.now();
  const active =
    existing !== undefined &&
    (existing.status === 'active' || existing.status === 'trialing') &&
    Date.parse(existing.current_period_end.replace(' ', 'T') + 'Z') > now;
  if (active) {
    throw new HttpError(409, 'An active subscription already exists. Use upgrade or downgrade.', {
      code: 'subscription_exists',
    });
  }

  const period = periodFor(cycle);
  let row: SubscriptionRow | null;
  if (existing === undefined) {
    row = createSubscription({
      userId,
      planTier: tier,
      billingCycle: cycle,
      status: 'active',
      currentPeriodStart: period.start,
      currentPeriodEnd: period.end,
    });
  } else {
    updateSubscription(existing.id, {
      plan_tier: tier,
      billing_cycle: cycle,
      status: 'active',
      current_period_start: period.start,
      current_period_end: period.end,
      cancel_at_period_end: 0,
      trial_ends_at: null,
    });
    row = getSubscriptionByUser(userId) ?? null;
  }

  if (!row) throw new HttpError(500, 'The subscription could not be saved.');
  const payment = recordInvoice({ userId, subscriptionId: row.id, tier, cycle });
  res.status(201).json({
    ...responseFor(userId, row),
    payment: serializePayment(payment),
    payment_mode: 'recorded',
  });
});

function changePlan(
  userId: string,
  res: Response,
  body: Record<string, unknown>,
  direction: 'upgrade' | 'downgrade',
): void {
  const tier = readTier(body['plan'] ?? body['tier']);
  ensurePurchasable(tier);

  const existing = getSubscriptionByUser(userId);
  if (existing === undefined) {
    throw new HttpError(404, 'There is no subscription to change. Subscribe first.', {
      code: 'subscription_missing',
    });
  }
  const current = RANK[existing.plan_tier];
  const next = RANK[tier];
  if (direction === 'upgrade' && next <= current) {
    throw badRequest('Choose a higher plan to upgrade.', { code: 'not_an_upgrade' });
  }
  if (direction === 'downgrade' && next >= current) {
    throw badRequest('Choose a lower plan to downgrade.', { code: 'not_a_downgrade' });
  }

  const cycle = body['cycle'] === undefined ? existing.billing_cycle : readCycle(body['cycle']);
  const period = periodFor(cycle);
  updateSubscription(existing.id, {
    plan_tier: tier,
    billing_cycle: cycle,
    status: 'active',
    current_period_start: period.start,
    current_period_end: period.end,
    cancel_at_period_end: 0,
    trial_ends_at: null,
  });
  const payment = recordInvoice({ userId, subscriptionId: existing.id, tier, cycle });
  const updated = getSubscriptionByUser(userId) ?? null;
  res.json({
    ...responseFor(userId, updated),
    payment: serializePayment(payment),
    payment_mode: 'recorded',
    effective: 'immediately',
  });
}

billingRouter.post('/upgrade', (req, res) => {
  changePlan(requireUser(req), res, (req.body ?? {}) as Record<string, unknown>, 'upgrade');
});
billingRouter.post('/downgrade', (req, res) => {
  changePlan(requireUser(req), res, (req.body ?? {}) as Record<string, unknown>, 'downgrade');
});

billingRouter.post('/cancel', (req, res) => {
  const userId = requireUser(req);
  const existing = getSubscriptionByUser(userId);
  if (existing === undefined || existing.status === 'canceled' || existing.status === 'expired') {
    throw new HttpError(409, 'There is no active subscription to cancel.', {
      code: 'subscription_not_active',
    });
  }
  updateSubscription(existing.id, { cancel_at_period_end: 1 });
  const updated = getSubscriptionByUser(userId) ?? null;
  res.json({
    ...responseFor(userId, updated),
    cancel_at_period_end: true,
    cancels_at: existing.current_period_end,
    message: 'Your plan stays active until the end of the paid period, then returns to Free.',
  });
});

billingRouter.post('/renew', (req, res) => {
  const userId = requireUser(req);
  const existing = getSubscriptionByUser(userId);
  if (existing === undefined) {
    throw new HttpError(404, 'There is no subscription to renew.', { code: 'subscription_missing' });
  }
  ensurePurchasable(existing.plan_tier);
  const cycle = readCycle((req.body as Record<string, unknown> | undefined)?.['cycle'] ?? existing.billing_cycle);
  const period = periodFor(cycle);
  updateSubscription(existing.id, {
    status: 'active',
    billing_cycle: cycle,
    current_period_start: period.start,
    current_period_end: period.end,
    cancel_at_period_end: 0,
    trial_ends_at: null,
  });
  const payment = recordInvoice({
    userId,
    subscriptionId: existing.id,
    tier: existing.plan_tier,
    cycle,
  });
  const updated = getSubscriptionByUser(userId) ?? null;
  res.json({
    ...responseFor(userId, updated),
    payment: serializePayment(payment),
    renewed: true,
    payment_mode: 'recorded',
  });
});

function serializePayment(row: ReturnType<typeof createPayment>): Record<string, unknown> {
  return {
    id: row.id,
    amount: row.amount,
    currency: row.currency,
    status: row.status,
    invoice_number: row.invoice_number ?? null,
    invoice_url: row.invoice_number === undefined ? null : `/api/billing/invoices/${row.id}`,
    paid_at: row.paid_at ?? null,
    created_at: row.created_at,
  };
}

billingRouter.get('/payments', (req, res) => {
  const userId = requireUser(req);
  const payments = listPaymentsByUser(userId);
  res.json({
    payments: payments.map((row) => serializePayment(row)),
    count: payments.length,
    notice:
      'This deployment records subscription payments locally; no card is charged because no payment provider is connected.',
  });
});

billingRouter.get('/invoices/:id', (req, res) => {
  const userId = requireUser(req);
  const payment = getPaymentForUser(req.params.id, userId);
  if (payment === undefined) throw new HttpError(404, 'Invoice not found');
  const profile = getUserBillingProfile(userId);
  if (profile === undefined) throw new HttpError(404, 'Account not found');
  const subscription = getSubscriptionByUser(userId);
  const input = {
    payment,
    email: profile.email,
    name: profile.name,
    tier: subscription?.plan_tier ?? 'free',
    cycle: subscription?.billing_cycle ?? 'monthly',
  } as const;

  if (req.query['format'] === 'pdf') {
    const pdf = invoicePdf(input);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${payment.invoice_number ?? payment.id}.pdf"`,
    );
    res.send(pdf);
    return;
  }
  res.type('html').send(invoiceHtml(input));
});
