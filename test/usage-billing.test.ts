import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { uniqueDbPath, type CookieJar, type TestServer } from './helpers.ts';

process.env.DATABASE_PATH = uniqueDbPath();
process.env.AI_PROVIDER = 'mock';
process.env.BYOK_ENCRYPTION_KEY = randomBytes(32).toString('base64');
process.env.CHAT_RATE_LIMIT_PER_OWNER = '1000';
process.env.CHAT_RATE_LIMIT_PER_IP = '1000';
process.env.PLATFORM_FREE_DAILY_MESSAGE_CAP = '2';

let server: TestServer;
let alice: CookieJar;
let bob: CookieJar;
let aliceId = '';
let newJar: typeof import('./helpers.ts').jar;

async function signup(target: CookieJar, email: string): Promise<string> {
  const response = await target.post('/api/auth/signup', {
    email,
    name: email.split('@')[0],
    password: 'CorrectHorseBatteryStaple9!',
  });
  assert.equal(response.status, 201, await response.clone().text());
  const body = (await response.json()) as { user: { id: string } };
  return body.user.id;
}

before(async () => {
  const { createTestServer, jar } = await import('./helpers.ts');
  newJar = jar;
  server = await createTestServer();
  alice = newJar({ baseUrl: server.baseUrl, name: 'alice-billing' });
  bob = newJar({ baseUrl: server.baseUrl, name: 'bob-billing' });
  aliceId = await signup(alice, 'alice-billing@example.test');
  await signup(bob, 'bob-billing@example.test');
});

after(async () => {
  await server?.close();
});

describe('plans', () => {
  it('publishes five tiers with monthly and yearly prices', async () => {
    const response = await alice.get('/api/billing/plans');
    assert.equal(response.status, 200);
    const body = (await response.json()) as {
      plans: Array<{
        tier: string;
        prices: { monthly: number; yearly: number };
        quotas: { daily_messages: number; monthly_tokens: number };
      }>;
      cycles: string[];
    };
    assert.deepEqual(
      body.plans.map((plan) => plan.tier),
      ['free', 'basic', 'pro', 'premium', 'enterprise'],
    );
    const pro = body.plans.find((plan) => plan.tier === 'pro');
    assert.ok(pro);
    assert.equal(pro.prices.monthly, 29);
    assert.equal(pro.prices.yearly, 290);
    assert.equal(pro.quotas.daily_messages, 1000);
    assert.deepEqual(body.cycles, ['monthly', 'yearly']);
    const free = body.plans.find((plan) => plan.tier === 'free');
    assert.ok(free);
    assert.equal(free.quotas.daily_messages, 2, 'free daily cap follows the deployment setting');
  });
});

describe('subscription lifecycle', () => {
  it('subscribes, upgrades, downgrades, cancels and renews with invoices', async () => {
    const fresh = newJar({ baseUrl: server.baseUrl, name: 'fresh-billing' });
    await signup(fresh, 'fresh-billing@example.test');

    const initial = await fresh.get('/api/billing/subscription');
    assert.equal(initial.status, 200);
    const initialBody = (await initial.json()) as {
      subscription: unknown;
      plan: { tier: string; name: string };
      quotas: { daily: { limit: number } };
    };
    assert.equal(initialBody.subscription, null);
    assert.equal(initialBody.plan.tier, 'free');
    assert.equal(initialBody.quotas.daily.limit, 2);

    const subscribe = await fresh.post('/api/billing/subscribe', { plan: 'basic', cycle: 'monthly' });
    assert.equal(subscribe.status, 201, await subscribe.clone().text());
    const subscribed = (await subscribe.json()) as {
      subscription: { plan_tier: string; status: string; billing_cycle: string };
      payment: { amount: number; status: string; invoice_number: string };
      payment_mode: string;
    };
    assert.equal(subscribed.subscription.plan_tier, 'basic');
    assert.equal(subscribed.subscription.status, 'active');
    assert.equal(subscribed.payment.amount, 9);
    assert.equal(subscribed.payment.status, 'paid');
    assert.equal(subscribed.payment_mode, 'recorded');
    assert.ok(subscribed.payment.invoice_number.startsWith('INV-'));

    const duplicate = await fresh.post('/api/billing/subscribe', { plan: 'basic', cycle: 'monthly' });
    assert.equal(duplicate.status, 409);

    const upgrade = await fresh.post('/api/billing/upgrade', { plan: 'pro', cycle: 'yearly' });
    assert.equal(upgrade.status, 200, await upgrade.clone().text());
    const upgraded = (await upgrade.json()) as {
      subscription: { plan_tier: string; billing_cycle: string };
      payment: { amount: number };
    };
    assert.equal(upgraded.subscription.plan_tier, 'pro');
    assert.equal(upgraded.subscription.billing_cycle, 'yearly');
    assert.equal(upgraded.payment.amount, 290);

    const notAnUpgrade = await fresh.post('/api/billing/upgrade', { plan: 'basic' });
    assert.equal(notAnUpgrade.status, 400);

    const downgrade = await fresh.post('/api/billing/downgrade', { plan: 'basic', cycle: 'monthly' });
    assert.equal(downgrade.status, 200);
    assert.equal(((await downgrade.json()) as { subscription: { plan_tier: string } }).subscription.plan_tier, 'basic');

    const cancel = await fresh.post('/api/billing/cancel', {});
    assert.equal(cancel.status, 200);
    const cancelled = (await cancel.json()) as {
      cancel_at_period_end: boolean;
      plan: { tier: string };
      subscription: { cancel_at_period_end: boolean; plan_tier: string };
    };
    assert.equal(cancelled.cancel_at_period_end, true);
    assert.equal(cancelled.plan.tier, 'basic', 'access continues until the period ends');
    assert.equal(cancelled.subscription.cancel_at_period_end, true);

    const renew = await fresh.post('/api/billing/renew', { cycle: 'monthly' });
    assert.equal(renew.status, 200);
    const renewed = (await renew.json()) as { subscription: { cancel_at_period_end: boolean }; renewed: boolean };
    assert.equal(renewed.renewed, true);
    assert.equal(renewed.subscription.cancel_at_period_end, false);

    const payments = await fresh.get('/api/billing/payments');
    assert.equal(payments.status, 200);
    const paymentBody = (await payments.json()) as {
      payments: Array<{ id: string; amount: number; invoice_number: string }>;
      notice: string;
    };
    assert.equal(paymentBody.payments.length, 4);
    assert.match(paymentBody.notice, /no card is charged|No payment provider/i);

    const invoiceId = paymentBody.payments[0]!.id;
    const html = await fresh.get(`/api/billing/invoices/${invoiceId}`);
    assert.equal(html.status, 200);
    assert.match(html.headers.get('content-type') ?? '', /text\/html/);
    const htmlText = await html.text();
    assert.match(htmlText, /ChatBotAI invoice/);
    assert.match(htmlText, new RegExp(paymentBody.payments[0]!.invoice_number));

    const pdf = await fresh.get(`/api/billing/invoices/${invoiceId}?format=pdf`);
    assert.equal(pdf.status, 200);
    assert.match(pdf.headers.get('content-type') ?? '', /application\/pdf/);
    const bytes = Buffer.from(await pdf.arrayBuffer());
    assert.equal(bytes.subarray(0, 8).toString('latin1'), '%PDF-1.4');

    const foreign = await alice.get(`/api/billing/invoices/${invoiceId}`);
    assert.equal(foreign.status, 404);
  });

  it('starts one trial per account and refuses a second', async () => {
    const trialUser = newJar({ baseUrl: server.baseUrl, name: 'trial-billing' });
    await signup(trialUser, 'trial-billing@example.test');

    const trial = await trialUser.post('/api/billing/start-trial', { plan: 'pro' });
    assert.equal(trial.status, 201, await trial.clone().text());
    const body = (await trial.json()) as {
      subscription: { status: string; plan_tier: string };
      trial_ends_at: string;
    };
    assert.equal(body.subscription.status, 'trialing');
    assert.equal(body.subscription.plan_tier, 'pro');
    assert.ok(Date.parse(body.trial_ends_at) > Date.now());

    const second = await trialUser.post('/api/billing/start-trial', { plan: 'basic' });
    assert.equal(second.status, 409);
  });

  it('refuses the free plan and enterprise self-serve purchase', async () => {
    const user = newJar({ baseUrl: server.baseUrl, name: 'purchase-rules' });
    await signup(user, 'purchase-rules@example.test');
    const free = await user.post('/api/billing/subscribe', { plan: 'free' });
    assert.equal(free.status, 400);
    const enterprise = await user.post('/api/billing/subscribe', { plan: 'enterprise' });
    assert.equal(enterprise.status, 400);
    const body = (await enterprise.json()) as { error: { code: string } };
    assert.equal(body.error.code, 'enterprise_contact_sales');
  });
});

describe('usage dashboard', () => {
  it('separates platform-free and BYOK tokens, models and quota state', async () => {
    const { createUsageLog } = await import('../src/db/repositories/billing.ts');
    createUsageLog({
      userId: aliceId,
      credentialSource: 'platform_free',
      modelIdentifier: 'openrouter/free',
      inputTokens: 100,
      outputTokens: 50,
      searchCount: 2,
    });
    createUsageLog({
      userId: aliceId,
      credentialSource: 'user_byok',
      modelIdentifier: 'gpt-4o',
      inputTokens: 300,
      outputTokens: 150,
      estimatedCostUsd: 0.003,
    });

    const response = await alice.get('/api/usage/dashboard');
    assert.equal(response.status, 200, await response.clone().text());
    const body = (await response.json()) as {
      summary: {
        prompts: number;
        inputTokens: number;
        outputTokens: number;
        searches: number;
        estimatedCostUsd: number;
      };
      bySource: Record<string, { tokens: number; prompts: number }>;
      models: Array<{ model_identifier: string; source: string }>;
      quotas: { daily: { used: number; limit: number }; monthlyTokens: { limit: number } };
      history: Array<{ source: string }>;
      daily: unknown[];
    };
    assert.equal(body.summary.prompts, 2);
    assert.equal(body.summary.inputTokens, 400);
    assert.equal(body.summary.outputTokens, 200);
    assert.equal(body.summary.searches, 2);
    assert.equal(body.bySource['platform_free']?.tokens, 150);
    assert.equal(body.bySource['user_byok']?.tokens, 450);
    assert.ok(body.models.some((model) => model.model_identifier === 'gpt-4o' && model.source === 'user_byok'));
    assert.equal(body.quotas.daily.used, 1);
    assert.ok(body.quotas.monthlyTokens.limit >= 100_000);
    assert.ok(body.history.length >= 2);
    assert.ok(Array.isArray(body.daily));
  });

  it('records BYOK turns through the shared recorder with a cost estimate', async () => {
    const { recordTurnUsage } = await import('../src/services/usage.ts');
    const before = (await (await alice.get('/api/usage/dashboard')).json()) as {
      bySource: Record<string, { tokens: number }>;
    };
    recordTurnUsage({
      userId: aliceId,
      credentialSource: 'user_byok',
      modelIdentifier: 'claude-sonnet',
      inputChars: 400,
      outputChars: 800,
    });
    const after = (await (await alice.get('/api/usage/dashboard')).json()) as {
      bySource: Record<string, { tokens: number }>;
      models: Array<{ model_identifier: string; estimated_cost_usd: number }>;
    };
    assert.equal(
      (after.bySource['user_byok']?.tokens ?? 0) - (before.bySource['user_byok']?.tokens ?? 0),
      300,
    );
    const claude = after.models.find((model) => model.model_identifier === 'claude-sonnet');
    assert.ok(claude);
    assert.ok(claude.estimated_cost_usd > 0, 'BYOK cost is estimated for display');
  });

  it('requires an account for every usage route', async () => {
    for (const path of ['/api/usage/dashboard', '/api/usage/history', '/api/usage/quotas']) {
      const response = await fetch(`${server.baseUrl}${path}`);
      assert.equal(response.status, 401, path);
    }
  });
});

describe('quota enforcement', () => {
  it('caps the platform-free daily messages but exempts BYOK turns', async () => {
    const { assertTurnQuota } = await import('../src/services/billing/quota.ts');
    const { HttpError } = await import('../src/middleware/errors.ts');
    const { createUsageLog } = await import('../src/db/repositories/billing.ts');

    for (let i = 0; i < 2; i += 1) {
      createUsageLog({
        userId: aliceId,
        credentialSource: 'platform_free',
        modelIdentifier: 'openrouter/free',
        inputTokens: 1,
        outputTokens: 1,
      });
    }

    assert.throws(
      () => assertTurnQuota({ userId: aliceId, credentialSource: 'platform_free' }),
      (error: unknown) => error instanceof HttpError && error.code === 'daily_limit_reached',
    );
    assert.doesNotThrow(() =>
      assertTurnQuota({ userId: aliceId, credentialSource: 'user_byok', modelIdentifier: 'gpt-4o' }),
    );
  });

  it('enforces a custom monthly token limit for every credential source', async () => {
    const { createSubscription, createUsageLog } = await import('../src/db/repositories/billing.ts');
    const { assertTurnQuota } = await import('../src/services/billing/quota.ts');
    const { HttpError } = await import('../src/middleware/errors.ts');

    createSubscription({
      userId: aliceId,
      planTier: 'enterprise',
      billingCycle: 'monthly',
      status: 'active',
      currentPeriodStart: '2020-01-01 00:00:00.000',
      currentPeriodEnd: '2999-01-01 00:00:00.000',
      customQuotas: { monthly_tokens: 10, daily_messages: 1000 },
    });
    createUsageLog({
      userId: aliceId,
      credentialSource: 'user_byok',
      modelIdentifier: 'gpt-4o',
      inputTokens: 20,
      outputTokens: 0,
    });

    assert.throws(
      () => assertTurnQuota({ userId: aliceId, credentialSource: 'user_byok' }),
      (error: unknown) => error instanceof HttpError && error.code === 'monthly_token_limit',
    );
  });

  it('enforces image count, file size and concurrency from the plan', async () => {
    const { assertFileQuota, assertImageQuota, concurrencyLimit, quotaSnapshot } = await import(
      '../src/services/billing/quota.ts'
    );
    const { createUsageLog } = await import('../src/db/repositories/billing.ts');
    const { HttpError } = await import('../src/middleware/errors.ts');

    const user = newJar({ baseUrl: server.baseUrl, name: 'quota-limits' });
    const userId = await signup(user, 'quota-limits@example.test');
    createUsageLog({
      userId,
      credentialSource: 'platform_free',
      modelIdentifier: 'image',
      imageCount: 10,
    });

    assert.throws(
      () => assertImageQuota(userId, 1),
      (error: unknown) => error instanceof HttpError && error.code === 'image_limit_reached',
    );
    assert.throws(
      () => assertFileQuota(userId, 9 * 1024 * 1024),
      (error: unknown) => error instanceof HttpError && error.status === 413,
    );
    assert.equal(concurrencyLimit(userId), 2);
    const snapshot = quotaSnapshot(userId);
    assert.equal(snapshot.tier, 'free');
    assert.equal(snapshot.images.limit, 10);
    assert.equal(snapshot.images.remaining, 0);
  });
});
