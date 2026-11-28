/**
 * `/api/tasks`, `/api/notifications` and `/api/activity` (Sections 7, 19, 23.4).
 *
 * Contracts, validation, ownership isolation, notification preferences and the
 * Vercel route allowlist. The scheduler runs only through explicit calls here,
 * so no timer is left behind.
 */

import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { createTestServer, uniqueDbPath, jar, type CookieJar } from './helpers.ts';

process.env.DATABASE_PATH = uniqueDbPath();
process.env.AI_PROVIDER = 'mock';
process.env.BYOK_ENCRYPTION_KEY = Buffer.from(
  'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
  'base64',
).toString('base64');
process.env.ENABLE_SCHEDULED_TASKS = 'true';
process.env.CHAT_RATE_LIMIT_PER_OWNER = '1000';
process.env.CHAT_RATE_LIMIT_PER_IP = '1000';

const openServers: Array<{ close(): Promise<void> }> = [];
async function testServer() {
  const server = await createTestServer();
  openServers.push(server);
  return server;
}
after(async () => {
  await Promise.all(openServers.map((server) => server.close()));
});

let emailCounter = 0;
function nextEmail(label: string): string {
  emailCounter += 1;
  return `${label}${emailCounter}@example.com`;
}

async function signup(server: { baseUrl: string }, client: CookieJar, label = 'tasks'): Promise<void> {
  const res = await client.post('/api/auth/signup', {
    email: nextEmail(label),
    password: 'a-long-enough-password',
    name: 'Tasks Tester',
  });
  if (res.status !== 201) assert.fail(`signup failed: ${res.status} ${await res.text()}`);
}

async function expectStatus(response: Response, status: number, label = ''): Promise<void> {
  if (response.status !== status) {
    assert.fail(`${label} expected ${status}, got ${response.status}: ${await response.text()}`);
  }
}

async function json<T>(response: Response): Promise<T> {
  return (await response.json()) as T;
}

interface TaskBody {
  id: string;
  title: string;
  status: string;
  schedule_type: string;
  cron_expression?: string;
  timezone: string;
  next_run_at: string;
  notification_channels: string[];
  task_kind: string;
  last_output?: string | null;
}

const DAILY = {
  title: 'Morning review',
  prompt: 'Review the inbox and plan the day',
  scheduleType: 'daily',
  cronExpression: '08:30',
  timezone: 'Asia/Jakarta',
};

describe('task routes', () => {
  it('requires a session for every task endpoint', async () => {
    const server = await testServer();
    const anonymous = jar({ baseUrl: server.baseUrl, name: 'anonymous' });
    await expectStatus(await anonymous.get('/api/tasks'), 401, 'list unauthenticated');
    await expectStatus(
      await anonymous.post('/api/tasks', DAILY),
      401,
      'create unauthenticated',
    );
    await expectStatus(await anonymous.get('/api/notifications'), 401, 'notifications unauthenticated');
    await expectStatus(await anonymous.get('/api/activity'), 401, 'activity unauthenticated');
  });

  it('creates, lists, edits, pauses, resumes and runs a task', async () => {
    const server = await testServer();
    const client = jar({ baseUrl: server.baseUrl, name: 'owner' });
    await signup(server, client);

    const created = await client.post('/api/tasks', {
      ...DAILY,
      taskKind: 'reminder',
      notificationChannels: ['in_app', 'email'],
    });
    await expectStatus(created, 201, 'create');
    const { task } = await json<{ task: TaskBody }>(created);
    assert.equal(task.schedule_type, 'daily');
    assert.equal(task.cron_expression, '08:30');
    assert.equal(task.timezone, 'Asia/Jakarta');
    assert.deepEqual(task.notification_channels, ['in_app', 'email']);
    assert.ok(Date.parse(task.next_run_at) > Date.now(), 'next_run_at is in the future');

    const list = await client.get('/api/tasks');
    await expectStatus(list, 200, 'list');
    const listed = await json<{ tasks: TaskBody[]; total: number }>(list);
    assert.equal(listed.total, 1);
    assert.equal(listed.tasks[0]?.id, task.id);

    const patched = await client.patch(`/api/tasks/${task.id}`, { title: 'Evening review' });
    await expectStatus(patched, 200, 'patch');
    assert.equal((await json<{ task: TaskBody }>(patched)).task.title, 'Evening review');

    const paused = await client.post(`/api/tasks/${task.id}/pause`);
    await expectStatus(paused, 200, 'pause');
    assert.equal((await json<{ task: TaskBody }>(paused)).task.status, 'paused');

    const resumed = await client.post(`/api/tasks/${task.id}/resume`);
    await expectStatus(resumed, 200, 'resume');
    assert.equal((await json<{ task: TaskBody }>(resumed)).task.status, 'active');

    const ran = await client.post(`/api/tasks/${task.id}/run-now`);
    await expectStatus(ran, 200, 'run now');
    const runBody = await json<{ outcome: { status: string } }>(ran);
    assert.equal(runBody.outcome.status, 'completed');

    const executions = await client.get(`/api/tasks/${task.id}/executions`);
    await expectStatus(executions, 200, 'executions');
    assert.equal((await json<{ total: number }>(executions)).total, 1);

    const audit = await client.get(`/api/tasks/${task.id}/audit`);
    await expectStatus(audit, 200, 'audit');
    const entries = await json<{ audit: Array<{ action: string }> }>(audit);
    const actions = entries.audit.map((entry) => entry.action);
    for (const expected of ['created', 'paused', 'resumed', 'manual_run_requested', 'executed']) {
      assert.ok(actions.includes(expected), `audit is missing ${expected}`);
    }

    await expectStatus(await client.delete(`/api/tasks/${task.id}`), 204, 'delete');
    const emptied = await json<{ total: number }>(await client.get('/api/tasks'));
    assert.equal(emptied.total, 0);
  });

  it('returns a reviewable draft from a natural-language prompt', async () => {
    const server = await testServer();
    const client = jar({ baseUrl: server.baseUrl, name: 'parser' });
    await signup(server, client, 'parser');

    const res = await client.post('/api/tasks/parse-prompt', {
      text: 'Send a weekly report every Monday at 9 am Asia/Jakarta',
    });
    await expectStatus(res, 200, 'parse');
    const { draft } = await json<{
      draft: { scheduleType: string; cronExpression: string; timezone: string; taskKind: string };
    }>(res);
    assert.equal(draft.scheduleType, 'weekly');
    assert.equal(draft.cronExpression, '1 09:00');
    assert.equal(draft.timezone, 'Asia/Jakarta');
    assert.equal(draft.taskKind, 'recurring_report');
  });

  it('rejects an invalid schedule and a malformed one-time value', async () => {
    const server = await testServer();
    const client = jar({ baseUrl: server.baseUrl, name: 'invalid' });
    await signup(server, client, 'invalid');

    await expectStatus(
      await client.post('/api/tasks', { ...DAILY, cronExpression: 'not-a-time' }),
      400,
      'invalid daily',
    );
    await expectStatus(
      await client.post('/api/tasks', { ...DAILY, timezone: 'Mars/Olympus' }),
      400,
      'invalid timezone',
    );
    await expectStatus(
      await client.post('/api/tasks', {
        title: 'No date',
        prompt: 'Nothing',
        scheduleType: 'one_time',
      }),
      400,
      'missing datetime',
    );
    await expectStatus(
      await client.post('/api/tasks', { ...DAILY, taskKind: 'teleport' }),
      400,
      'invalid kind',
    );
    await expectStatus(await client.post('/api/tasks', { title: 'x' }), 400, 'missing prompt');
  });

  it('treats another account’s task as not found', async () => {
    const server = await testServer();
    const owner = jar({ baseUrl: server.baseUrl, name: 'a' });
    const stranger = jar({ baseUrl: server.baseUrl, name: 'b' });
    await signup(server, owner, 'a');
    await signup(server, stranger, 'b');

    const created = await owner.post('/api/tasks', DAILY);
    await expectStatus(created, 201, 'create');
    const { task } = await json<{ task: TaskBody }>(created);

    await expectStatus(await stranger.get(`/api/tasks/${task.id}`), 404, 'foreign get');
    await expectStatus(await stranger.patch(`/api/tasks/${task.id}`, { title: 'hijack' }), 404, 'foreign patch');
    await expectStatus(await stranger.post(`/api/tasks/${task.id}/run-now`), 404, 'foreign run');
    await expectStatus(await stranger.delete(`/api/tasks/${task.id}`), 404, 'foreign delete');
    await expectStatus(await stranger.get(`/api/tasks/${task.id}/audit`), 404, 'foreign audit');

    const own = await json<{ total: number }>(await owner.get('/api/tasks'));
    assert.equal(own.total, 1, 'the task survived the attempts');
  });
});

describe('notification routes', () => {
  it('lists, reads and deletes the notifications a task run produced', async () => {
    const server = await testServer();
    const client = jar({ baseUrl: server.baseUrl, name: 'notifications' });
    await signup(server, client, 'notifications');

    const created = await client.post('/api/tasks', DAILY);
    await expectStatus(created, 201, 'create');
    const { task } = await json<{ task: TaskBody }>(created);
    await expectStatus(await client.post(`/api/tasks/${task.id}/run-now`), 200, 'run');

    const list = await client.get('/api/notifications');
    await expectStatus(list, 200, 'list notifications');
    const listed = await json<{
      notifications: Array<{ id: string; category: string; is_read: boolean; delivery_channels: string[] }>;
      total: number;
      unread: number;
    }>(list);
    assert.ok(listed.total >= 1);
    assert.ok(listed.unread >= 1);
    assert.equal(listed.notifications[0]?.category, 'task_completed');
    assert.ok(Array.isArray(listed.notifications[0]?.delivery_channels));

    const unread = await json<{ unread: number }>(await client.get('/api/notifications/unread-count'));
    assert.ok(unread.unread >= 1);

    const id = listed.notifications[0]!.id;
    const read = await client.post(`/api/notifications/${id}/read`);
    await expectStatus(read, 200, 'mark read');
    assert.equal((await json<{ read: boolean }>(read)).read, true);

    await expectStatus(await client.delete(`/api/notifications/${id}`), 204, 'delete one');

    await expectStatus(await client.post('/api/notifications/read-all'), 200, 'mark all');
    const cleared = await json<{ deleted: number }>(await client.delete('/api/notifications'));
    assert.ok(cleared.deleted >= 0);
    assert.equal((await json<{ total: number }>(await client.get('/api/notifications'))).total, 0);
  });

  it('stores channel, category and quiet-hours preferences', async () => {
    const server = await testServer();
    const client = jar({ baseUrl: server.baseUrl, name: 'prefs' });
    await signup(server, client, 'prefs');

    const patched = await client.patch('/api/notifications/preferences', {
      channels: { in_app: true, browser_push: true, email: false },
      categories: { task_completed: false },
      quietHours: { start: '22:00', end: '07:00', timezone: 'Asia/Jakarta' },
    });
    await expectStatus(patched, 200, 'patch preferences');
    const saved = await json<{
      preferences: {
        channels: { in_app: boolean; browser_push: boolean; email: boolean };
        categories: Record<string, boolean>;
        quietHours: { start: string | null; end: string | null; timezone: string; enabled: boolean };
      };
    }>(patched);
    assert.equal(saved.preferences.channels.browser_push, true);
    assert.equal(saved.preferences.channels.email, false);
    assert.equal(saved.preferences.categories.task_completed, false);
    assert.equal(saved.preferences.quietHours.start, '22:00');
    assert.equal(saved.preferences.quietHours.enabled, true);

    const fetched = await json<typeof saved>(await client.get('/api/notifications/preferences'));
    assert.equal(fetched.preferences.quietHours.timezone, 'Asia/Jakarta');

    await expectStatus(
      await client.patch('/api/notifications/preferences', {
        quietHours: { start: '25:00', end: '07:00' },
      }),
      400,
      'invalid quiet hour',
    );
    await expectStatus(
      await client.patch('/api/notifications/preferences', {
        quietHours: { start: '22:00', end: '07:00', timezone: 'Mars/Olympus' },
      }),
      400,
      'invalid quiet timezone',
    );
    await expectStatus(
      await client.patch('/api/notifications/preferences', {}),
      400,
      'empty preferences',
    );
  });

  it('stores and removes a push subscription', async () => {
    const server = await testServer();
    const client = jar({ baseUrl: server.baseUrl, name: 'push' });
    await signup(server, client, 'push');

    const saved = await client.post('/api/notifications/subscriptions', {
      endpoint: 'https://push.example.com/subscription/abc',
      keys: { p256dh: 'p256dh-key', auth: 'auth-key' },
    });
    await expectStatus(saved, 201, 'save subscription');
    const body = await json<{ subscription: { id: string; status: string } }>(saved);
    assert.equal(body.subscription.status, 'active');

    const listed = await json<{ total: number }>(await client.get('/api/notifications/subscriptions'));
    assert.equal(listed.total, 1);

    await expectStatus(
      await client.post('/api/notifications/subscriptions', {
        endpoint: 'http://insecure.example.com/x',
        keys: { p256dh: 'k', auth: 'a' },
      }),
      400,
      'http endpoint rejected',
    );
    await expectStatus(
      await client.post('/api/notifications/subscriptions', { endpoint: 'https://x.example.com' }),
      400,
      'missing keys',
    );

    await expectStatus(
      await client.delete(`/api/notifications/subscriptions/${body.subscription.id}`),
      204,
      'delete subscription',
    );
  });

  it('keeps notifications private to their account', async () => {
    const server = await testServer();
    const owner = jar({ baseUrl: server.baseUrl, name: 'n-owner' });
    const stranger = jar({ baseUrl: server.baseUrl, name: 'n-stranger' });
    await signup(server, owner, 'n-owner');
    await signup(server, stranger, 'n-stranger');

    const created = await owner.post('/api/tasks', DAILY);
    const { task } = await json<{ task: TaskBody }>(created);
    await expectStatus(await owner.post(`/api/tasks/${task.id}/run-now`), 200, 'run');

    const mine = await json<{ notifications: Array<{ id: string }> }>(
      await owner.get('/api/notifications'),
    );
    const id = mine.notifications[0]!.id;

    await expectStatus(await stranger.post(`/api/notifications/${id}/read`), 404, 'foreign read');
    await expectStatus(await stranger.delete(`/api/notifications/${id}`), 404, 'foreign delete');
    assert.equal(
      (await json<{ total: number }>(await stranger.get('/api/notifications'))).total,
      0,
      'the stranger sees nothing',
    );
  });
});

describe('activity routes', () => {
  it('records scheduled work, filters by type and clears the feed', async () => {
    const server = await testServer();
    const client = jar({ baseUrl: server.baseUrl, name: 'activity' });
    await signup(server, client, 'activity');

    const created = await client.post('/api/tasks', DAILY);
    const { task } = await json<{ task: TaskBody }>(created);
    await expectStatus(await client.post(`/api/tasks/${task.id}/run-now`), 200, 'run');

    const list = await client.get('/api/activity');
    await expectStatus(list, 200, 'list activity');
    const body = await json<{
      events: Array<{ id: string; type: string; status: string; metadata: unknown }>;
      total: number;
      counts: { completed: number; failed: number };
    }>(list);
    assert.ok(body.total >= 1);
    assert.equal(body.events[0]?.type, 'scheduled_task');
    assert.equal(body.events[0]?.status, 'completed');
    assert.equal(typeof body.events[0]?.metadata, 'object');
    assert.ok(body.counts.completed >= 1);

    const filtered = await json<{ total: number }>(await client.get('/api/activity?type=voice'));
    assert.equal(filtered.total, 0);
    await expectStatus(await client.get('/api/activity?type=teleport'), 400, 'invalid type');

    const one = await client.get(`/api/activity/${body.events[0]!.id}`);
    await expectStatus(one, 200, 'one event');

    const cleared = await json<{ deleted: number }>(await client.delete('/api/activity'));
    assert.ok(cleared.deleted >= 1);
    assert.equal((await json<{ total: number }>(await client.get('/api/activity'))).total, 0);
  });

  it('does not expose another account’s activity', async () => {
    const server = await testServer();
    const owner = jar({ baseUrl: server.baseUrl, name: 'act-owner' });
    const stranger = jar({ baseUrl: server.baseUrl, name: 'act-stranger' });
    await signup(server, owner, 'act-owner');
    await signup(server, stranger, 'act-stranger');

    const created = await owner.post('/api/tasks', DAILY);
    const { task } = await json<{ task: TaskBody }>(created);
    await owner.post(`/api/tasks/${task.id}/run-now`);

    const mine = await json<{ events: Array<{ id: string }> }>(await owner.get('/api/activity'));
    await expectStatus(await stranger.get(`/api/activity/${mine.events[0]!.id}`), 404, 'foreign event');
    assert.equal((await json<{ total: number }>(await stranger.get('/api/activity'))).total, 0);
  });
});

describe('Vercel route allowlist', () => {
  it('routes the new families through the engine', async () => {
    process.env.DATABASE_PATH = uniqueDbPath();
    const { isEnginePath } = await import('../api/[...path].ts');
    for (const path of ['/api/tasks', '/api/tasks/x/run-now', '/api/notifications', '/api/notifications/preferences', '/api/activity']) {
      assert.equal(isEnginePath(path), true, `${path} must reach the engine`);
    }
    assert.equal(isEnginePath('/api/tasks-archive'), false);
  });
});
