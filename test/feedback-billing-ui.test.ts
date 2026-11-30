import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { uniqueDbPath, type CookieJar, type TestServer } from './helpers.ts';

process.env.DATABASE_PATH = uniqueDbPath();
process.env.AI_PROVIDER = 'mock';
process.env.BYOK_ENCRYPTION_KEY = randomBytes(32).toString('base64');
process.env.CHAT_RATE_LIMIT_PER_OWNER = '1000';
process.env.CHAT_RATE_LIMIT_PER_IP = '1000';
process.env.PLATFORM_FREE_DAILY_MESSAGE_CAP = '1000';

const root = process.cwd();
const read = (relative: string): string => fs.readFileSync(path.join(root, relative), 'utf8');

let server: TestServer;
let alice: CookieJar;
let bob: CookieJar;
let aliceId = '';
let messageId = '';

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
  server = await createTestServer();
  alice = jar({ baseUrl: server.baseUrl, name: 'alice-feedback' });
  bob = jar({ baseUrl: server.baseUrl, name: 'bob-feedback' });
  aliceId = await signup(alice, 'alice-feedback@example.test');
  await signup(bob, 'bob-feedback@example.test');

  const { createConversation, addMessage } = await import('../src/db/repositories/conversations.ts');
  const conversation = createConversation({ userId: aliceId, title: 'Feedback test' });
  const message = addMessage({
    conversationId: conversation.id,
    role: 'assistant',
    content: 'An answer that will be reported.',
    modelIdentifier: 'gpt-4o',
    status: 'completed',
  });
  messageId = message.id;
});

after(async () => {
  await server?.close();
});

describe('structured feedback', () => {
  it('accepts a score, report category, reason and message id', async () => {
    const response = await alice.post('/api/feedback', {
      message_id: messageId,
      category: 'incorrect_info',
      score: 2,
      reason: 'The date was wrong',
      comment: 'It said the meeting was Tuesday.',
      page_url: '/',
    });
    assert.equal(response.status, 201, await response.clone().text());
    const body = (await response.json()) as {
      feedback: { rating: string; score: number; category: string; reason: string; message_id: string };
      privacy_notice: string;
    };
    assert.equal(body.feedback.rating, 'dislike');
    assert.equal(body.feedback.score, 2);
    assert.equal(body.feedback.category, 'incorrect_info');
    assert.equal(body.feedback.reason, 'The date was wrong');
    assert.equal(body.feedback.message_id, messageId);
    assert.match(body.privacy_notice, /not used to train/i);

    const listed = await alice.get('/api/feedback');
    assert.equal(listed.status, 200);
    const listedBody = (await listed.json()) as { feedback: Array<{ category: string }> };
    assert.ok(listedBody.feedback.some((entry) => entry.category === 'incorrect_info'));
  });

  it('supports every report category including bug and feature reports', async () => {
    for (const category of [
      'harmful_content',
      'technical_issue',
      'bug_report',
      'feature_request',
    ]) {
      const response = await alice.post('/api/feedback', {
        category,
        reason: `${category} reason`,
        ...(category === 'bug_report' ? { score: 1 } : {}),
      });
      assert.equal(response.status, 201, `${category}: ${await response.clone().text()}`);
    }
    const invalid = await alice.post('/api/feedback', { category: 'not_a_category' });
    assert.equal(invalid.status, 400);
    const empty = await alice.post('/api/feedback', {});
    assert.equal(empty.status, 400);
    const badScore = await alice.post('/api/feedback', { score: 9 });
    assert.equal(badScore.status, 400);
  });

  it('refuses a message that belongs to another account', async () => {
    const response = await bob.post('/api/feedback', {
      message_id: messageId,
      category: 'incorrect_info',
      reason: 'not mine',
    });
    assert.equal(response.status, 404);
  });

  it('reports satisfaction, categories and per-model quality', async () => {
    const { createFeedback } = await import('../src/db/repositories/feedback.ts');
    createFeedback({
      userId: aliceId,
      rating: 'like',
      score: 5,
      modelIdentifier: 'gpt-4o',
      category: 'technical_issue',
    });
    createFeedback({
      userId: aliceId,
      rating: 'like',
      score: 4,
      modelIdentifier: 'claude-sonnet',
    });

    const response = await alice.get('/api/feedback/analytics');
    assert.equal(response.status, 200);
    const body = (await response.json()) as {
      total: number;
      likes: number;
      dislikes: number;
      satisfactionRate: number;
      averageScore: number | null;
      categories: Array<{ category: string; count: number }>;
      models: Array<{ model_identifier: string; satisfaction_rate: number; total: number }>;
      privacy: { scope: string; training_opt_in: boolean; notice: string };
    };
    assert.ok(body.total >= 6);
    assert.ok(body.likes >= 2);
    assert.ok(body.dislikes >= 4);
    assert.ok(body.satisfactionRate > 0 && body.satisfactionRate < 100);
    assert.ok(body.averageScore !== null);
    assert.ok(body.categories.some((entry) => entry.category === 'incorrect_info'));
    assert.ok(body.categories.some((entry) => entry.category === 'technical_issue'));
    const model = body.models.find((entry) => entry.model_identifier === 'gpt-4o');
    assert.ok(model);
    assert.ok(model.satisfaction_rate > 0);
    assert.equal(body.privacy.scope, 'your_feedback');
    assert.equal(body.privacy.training_opt_in, false);
    assert.match(body.privacy.notice, /not shared with model providers/i);
  });

  it('isolates analytics between accounts', async () => {
    const response = await bob.get('/api/feedback/analytics');
    assert.equal(response.status, 200);
    const body = (await response.json()) as { total: number };
    assert.equal(body.total, 0);
  });

  it('requires an account', async () => {
    const response = await fetch(`${server.baseUrl}/api/feedback/analytics`);
    assert.equal(response.status, 401);
  });
});

describe('suggestion portal', () => {
  let suggestionId = '';

  it('creates and lists suggestions', async () => {
    const created = await alice.post('/api/feedback/suggestions', {
      type: 'feature',
      title: 'Add a dark calendar view',
      body: 'A month grid would help.',
    });
    assert.equal(created.status, 201, await created.clone().text());
    const body = (await created.json()) as {
      suggestion: { id: string; status: string; upvote_count: number; has_voted: boolean };
    };
    suggestionId = body.suggestion.id;
    assert.equal(body.suggestion.status, 'open');
    assert.equal(body.suggestion.upvote_count, 0);

    const invalid = await alice.post('/api/feedback/suggestions', { type: 'nope', title: 'x' });
    assert.equal(invalid.status, 400);

    const list = await bob.get('/api/feedback/suggestions');
    assert.equal(list.status, 200);
    const listed = (await list.json()) as {
      suggestions: Array<{ id: string; has_voted: boolean; title: string }>;
    };
    const row = listed.suggestions.find((entry) => entry.id === suggestionId);
    assert.ok(row);
    assert.equal(row.has_voted, false);
  });

  it('counts one upvote per account and allows removing it', async () => {
    const first = await alice.post(`/api/feedback/suggestions/${suggestionId}/vote`, {});
    assert.equal(first.status, 200);
    const firstBody = (await first.json()) as { upvote_count: number; has_voted: boolean };
    assert.equal(firstBody.upvote_count, 1);
    assert.equal(firstBody.has_voted, true);

    const duplicate = await alice.post(`/api/feedback/suggestions/${suggestionId}/vote`, {});
    assert.equal(((await duplicate.json()) as { upvote_count: number }).upvote_count, 1);

    const bobVote = await bob.post(`/api/feedback/suggestions/${suggestionId}/vote`, {});
    assert.equal(((await bobVote.json()) as { upvote_count: number }).upvote_count, 2);

    const remove = await alice.delete(`/api/feedback/suggestions/${suggestionId}/vote`);
    assert.equal(remove.status, 200);
    const removed = (await remove.json()) as { upvote_count: number; has_voted: boolean };
    assert.equal(removed.upvote_count, 1);
    assert.equal(removed.has_voted, false);

    const missing = await alice.post('/api/feedback/suggestions/does-not-exist/vote', {});
    assert.equal(missing.status, 404);
  });
});

describe('changelog', () => {
  it('shows a badge for unseen releases and clears it per account', async () => {
    const initial = await alice.get('/api/changelog');
    assert.equal(initial.status, 200);
    const initialBody = (await initial.json()) as {
      releases: Array<{ version: string }>;
      latest: { version: string };
      badge: boolean;
      unseen: boolean;
      unread_count: number;
    };
    assert.ok(initialBody.releases.length >= 2);
    assert.equal(initialBody.latest.version, '2.0.0');
    assert.equal(initialBody.badge, true);
    assert.equal(initialBody.unseen, true);
    assert.ok(initialBody.unread_count >= 1);

    const partial = await alice.post('/api/changelog/seen', { version: '1.9.0' });
    assert.equal(partial.status, 200);
    const partialBody = (await partial.json()) as {
      changelog: { badge: boolean; unread_count: number; last_seen_version: string };
    };
    assert.equal(partialBody.changelog.badge, true);
    assert.equal(partialBody.changelog.unread_count, 1);
    assert.equal(partialBody.changelog.last_seen_version, '1.9.0');

    const latest = await alice.post('/api/changelog/seen', { version: '2.0.0' });
    const latestBody = (await latest.json()) as { changelog: { badge: boolean; unread_count: number } };
    assert.equal(latestBody.changelog.badge, false);
    assert.equal(latestBody.changelog.unread_count, 0);

    const bobView = (await (await bob.get('/api/changelog')).json()) as { badge: boolean };
    assert.equal(bobView.badge, true, 'acknowledgement is per account');

    const invalid = await alice.post('/api/changelog/seen', { version: '0.0.0-nope' });
    assert.equal(invalid.status, 400);
    const guest = await fetch(`${server.baseUrl}/api/changelog/seen`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(guest.status, 401);
  });
});

describe('frontend surfaces', () => {
  const html = read('index.html');
  const integrationsJs = read('js/integrations.js');
  const billingJs = read('js/billing-feedback.js');
  const scriptJs = read('js/script.js');
  const css = read('css/style.css');
  const sw = read('sw.js');

  it('registers both scripts before script.js', () => {
    const integrationIndex = html.indexOf('<script src="js/integrations.js"');
    const billingIndex = html.indexOf('<script src="js/billing-feedback.js"');
    const scriptIndex = html.indexOf('<script src="js/script.js"');
    assert.ok(integrationIndex > 0);
    assert.ok(billingIndex > 0);
    assert.ok(scriptIndex > 0);
    assert.ok(integrationIndex < scriptIndex);
    assert.ok(billingIndex < scriptIndex);
  });

  it('precaches the new scripts and bumps the cache name', () => {
    assert.match(sw, /CACHE_NAME = 'chatbotai-static-v17'/);
    assert.match(sw, /'\/js\/integrations\.js'/);
    assert.match(sw, /'\/js\/billing-feedback\.js'/);
  });

  it('has the settings panels and account navigation entries', () => {
    for (const panel of ['integrations', 'subscription', 'help-feedback']) {
      assert.match(html, new RegExp(`data-panel="${panel}"`), panel);
      assert.match(html, new RegExp(`data-title="[^"]*"[^>]*data-panel="${panel}"`), panel);
    }
    assert.match(html, /id="menuSubscription"[\s\S]*?Subscription &amp; Usage/);
    assert.match(html, /id="menuHelpFeedback"[\s\S]*?Help &amp; Feedback/);
  });

  it('has the dashboard, plans, payments, feedback and changelog controls', () => {
    for (const id of [
      'integrationsGrid',
      'integrationModal',
      'integrationLogsList',
      'usagePrompts',
      'usageInputTokens',
      'usageOutputTokens',
      'usagePlatformTokens',
      'usageByokTokens',
      'quotaDailyBar',
      'quotaMonthlyBar',
      'plansGrid',
      'billingCycleMonthly',
      'billingCycleYearly',
      'paymentsTableBody',
      'feedbackCategory',
      'feedbackScore',
      'feedbackSubmit',
      'modelQualityList',
      'suggestionsList',
      'suggestionForm',
      'reportDrawer',
      'changelogDrawer',
      'changelogBadge',
    ]) {
      assert.match(html, new RegExp(`id="${id}"`), id);
    }
  });

  it('labels the new controls and dialogs for assistive technology', () => {
    assert.match(html, /id="integrationsGrid" aria-label="Available integrations"/);
    assert.match(html, /id="integrationModal"[\s\S]*?role="dialog" aria-modal="true"/);
    assert.match(html, /id="reportDrawer"[\s\S]*?role="dialog" aria-modal="true"/);
    assert.match(html, /id="changelogDrawer"[\s\S]*?role="dialog" aria-modal="true"/);
    assert.match(html, /<label class="feedback-label" for="feedbackCategory">/);
    assert.match(html, /id="integrationsRefresh"[\s\S]*?Refresh connections/);
    assert.match(html, /aria-label="Close changelog"/);
  });

  it('wires the panels through the settings bridge and message actions', () => {
    assert.match(scriptJs, /openPanel\('subscription'\)/);
    assert.match(scriptJs, /openPanel\('help-feedback'\)/);
    assert.match(scriptJs, /ChatBotIntegrations/);
    assert.match(scriptJs, /ChatBotBilling/);
    assert.match(scriptJs, /ChatBotFeedback/);
    assert.match(scriptJs, /data-action="report"/);
    assert.match(integrationsJs, /oauth\/start/);
    assert.match(integrationsJs, /\/permissions/);
    assert.match(billingJs, /\/usage\/dashboard/);
    assert.match(billingJs, /\/billing\/payments/);
    assert.match(billingJs, /\/feedback\/suggestions/);
    assert.match(billingJs, /\/changelog/);
  });

  it('styles the new surfaces', () => {
    for (const selector of [
      '.integration-grid',
      '.plan-grid',
      '.usage-card-grid',
      '.drawer-overlay',
      '.side-drawer',
      '.suggestion-list',
    ]) {
      assert.ok(css.includes(selector), selector);
    }
  });
});
