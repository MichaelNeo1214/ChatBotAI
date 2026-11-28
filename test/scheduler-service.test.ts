/**
 * Server-side scheduler, schedule maths, parser and notification rules
 * (Sections 7.1–7.3, 19.1, 23.4).
 *
 * These tests drive `TaskScheduler` directly with an injected clock and runner,
 * so no timer is ever started except in the one lifecycle test that stops it
 * again. Every module under `src/` reads the environment at import time, so the
 * environment is configured before the first dynamic import.
 */

import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { uniqueDbPath } from './helpers.ts';

process.env.DATABASE_PATH = uniqueDbPath();
process.env.AI_PROVIDER = 'mock';
process.env.BYOK_ENCRYPTION_KEY = Buffer.from(
  'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
  'base64',
).toString('base64');
process.env.ENABLE_SCHEDULED_TASKS = 'true';
process.env.CHAT_RATE_LIMIT_PER_OWNER = '1000';
process.env.CHAT_RATE_LIMIT_PER_IP = '1000';

async function load() {
  const [
    schedule,
    parse,
    notificationService,
    schedulerModule,
    productivity,
    activityRepo,
    users,
    repoUsers,
  ] = await Promise.all([
    import('../src/services/tasks/schedule.ts'),
    import('../src/services/tasks/parse-prompt.ts'),
    import('../src/services/notifications.ts'),
    import('../src/services/tasks/scheduler.ts'),
    import('../src/db/repositories/productivity.ts'),
    import('../src/db/repositories/activity.ts'),
    import('../src/db/users.ts'),
    import('../src/db/repositories/users.ts'),
  ]);
  return {
    schedule,
    parse,
    notificationService,
    schedulerModule,
    productivity,
    activityRepo,
    users,
    repoUsers,
  };
}

type Modules = Awaited<ReturnType<typeof load>>;
let cached: Modules | undefined;
async function mods(): Promise<Modules> {
  if (cached === undefined) cached = await load();
  return cached;
}

let emailCounter = 0;
function nextEmail(label: string): string {
  emailCounter += 1;
  return `${label}${emailCounter}@example.com`;
}

const openSchedulers: Array<{ stop(): void }> = [];
after(() => {
  for (const scheduler of openSchedulers) scheduler.stop();
});

describe('schedule engine', () => {
  it('converts a daily wall-clock time in a non-UTC zone', async () => {
    const { schedule } = await mods();
    assert.equal(
      schedule.validateSchedule({
        scheduleType: 'daily',
        cronExpression: '08:30',
        timezone: 'Asia/Jakarta',
      }),
      null,
    );
    assert.equal(
      schedule.nextOccurrence({
        scheduleType: 'daily',
        cronExpression: '08:30',
        timezone: 'Asia/Jakarta',
        from: new Date('2026-01-01T00:00:00.000Z'),
      }),
      '2026-01-01T01:30:00.000Z',
    );
  });

  it('finds the next weekly and monthly occurrence', async () => {
    const { schedule } = await mods();
    assert.equal(
      schedule.nextOccurrence({
        scheduleType: 'weekly',
        cronExpression: 'mon,wed 08:30',
        timezone: 'Asia/Jakarta',
        from: new Date('2026-01-01T00:00:00.000Z'),
      }),
      '2026-01-05T01:30:00.000Z',
    );
    assert.equal(
      schedule.nextOccurrence({
        scheduleType: 'monthly',
        cronExpression: '1 09:00',
        timezone: 'UTC',
        from: new Date('2026-01-15T00:00:00.000Z'),
      }),
      '2026-02-01T09:00:00.000Z',
    );
  });

  it('supports intervals and cron with OR day semantics', async () => {
    const { schedule } = await mods();
    assert.equal(
      schedule.nextOccurrence({
        scheduleType: 'custom',
        cronExpression: 'every:30',
        timezone: 'UTC',
        from: new Date('2026-01-01T00:00:00.000Z'),
      }),
      '2026-01-01T00:30:00.000Z',
    );
    // Day-of-month 1 OR Monday: 2026-01-02 is a Friday, so Monday the 5th wins.
    assert.equal(
      schedule.nextOccurrence({
        scheduleType: 'custom',
        cronExpression: '0 9 1 * 1',
        timezone: 'UTC',
        from: new Date('2026-01-02T00:00:00.000Z'),
      }),
      '2026-01-05T09:00:00.000Z',
    );
  });

  it('rejects a malformed schedule and a past one-time instant', async () => {
    const { schedule } = await mods();
    assert.notEqual(
      schedule.validateSchedule({ scheduleType: 'daily', cronExpression: 'nope', timezone: 'UTC' }),
      null,
    );
    assert.notEqual(
      schedule.validateSchedule({ scheduleType: 'daily', cronExpression: '08:00', timezone: 'Mars/Base' }),
      null,
    );
    assert.equal(
      schedule.nextOccurrence({
        scheduleType: 'one_time',
        cronExpression: '2020-01-01T00:00:00.000Z',
        timezone: 'UTC',
      }),
      null,
    );
  });
});

describe('natural-language parser', () => {
  it('reads a weekday time and the zone from the sentence', async () => {
    const { parse } = await mods();
    const draft = parse.parseTaskPrompt(
      'Remind me to study algorithms every weekday at 8 PM Asia/Jakarta',
      { now: new Date('2026-01-01T00:00:00.000Z') },
    );
    assert.equal(draft.scheduleType, 'custom');
    assert.equal(draft.cronExpression, '0 20 * * 1-5');
    assert.equal(draft.timezone, 'Asia/Jakarta');
    assert.equal(draft.taskKind, 'learning');
    assert.match(draft.title, /algorithms/i);
  });

  it('recognises briefings, weekly reports and monitors', async () => {
    const { parse } = await mods();

    const briefing = parse.parseTaskPrompt('Give me a daily briefing every morning at 7');
    assert.equal(briefing.scheduleType, 'daily');
    assert.equal(briefing.cronExpression, '07:00');
    assert.equal(briefing.taskKind, 'daily_briefing');

    const report = parse.parseTaskPrompt('Send a weekly report every Monday at 9 am');
    assert.equal(report.scheduleType, 'weekly');
    assert.equal(report.cronExpression, '1 09:00');
    assert.equal(report.taskKind, 'recurring_report');

    const monitor = parse.parseTaskPrompt('Monitor https://example.com/pricing every 30 minutes');
    assert.equal(monitor.scheduleType, 'custom');
    assert.equal(monitor.cronExpression, 'every:30');
    assert.equal(monitor.taskKind, 'source_monitoring');
    assert.equal(monitor.sourceUrl, 'https://example.com/pricing');
  });

  it('turns a relative duration into a one-time reminder', async () => {
    const { parse } = await mods();
    const now = new Date('2026-01-01T00:00:00.000Z');
    const draft = parse.parseTaskPrompt('Remind me to follow up in 2 hours', { now });
    assert.equal(draft.scheduleType, 'one_time');
    assert.equal(draft.cronExpression, '2026-01-01T02:00:00.000Z');
    assert.equal(draft.taskKind, 'follow_up');
  });
});

describe('notification delivery rules', () => {
  it('detects an overnight quiet window in the account zone', async () => {
    const { notificationService } = await mods();
    assert.equal(
      notificationService.isQuietHours(
        new Date('2026-01-01T15:05:00.000Z'), // 22:05 in Jakarta
        '22:00',
        '07:00',
        'Asia/Jakarta',
      ),
      true,
    );
    assert.equal(
      notificationService.isQuietHours(
        new Date('2026-01-01T02:00:00.000Z'), // 09:00 in Jakarta
        '22:00',
        '07:00',
        'Asia/Jakarta',
      ),
      false,
    );
    assert.equal(notificationService.isQuietHours(new Date(), '08:00', '08:00', 'UTC'), true);
  });

  it('keeps the in-app copy and defers interrupting channels', async () => {
    const { notificationService, activityRepo, users, productivity } = await mods();
    const user = users.createUser({
      email: nextEmail('notify'),
      name: 'Notify Tester',
      passwordHash: 'hash',
    });
    activityRepo.updateNotificationPreferences(user.id, {
      in_app: 1,
      browser_push: 1,
      task_completed: 1,
      quiet_hours_start: '22:00',
      quiet_hours_end: '07:00',
      quiet_hours_timezone: 'Asia/Jakarta',
    });

    const quiet = notificationService.deliverNotification({
      userId: user.id,
      category: 'task_completed',
      title: 'Reminder',
      body: 'Stand up',
      channels: ['in_app', 'browser_push'],
      now: new Date('2026-01-01T15:05:00.000Z'),
    });
    assert.equal(quiet.created, true);
    assert.equal(quiet.quiet, true);
    assert.deepEqual(quiet.deferred, ['browser_push']);
    assert.equal(quiet.notification?.delivery_channels, JSON.stringify(['in_app']));
    assert.equal(productivity.listNotificationsByUser({ userId: user.id }).length, 1);

    activityRepo.updateNotificationPreferences(user.id, { task_completed: 0 });
    const disabled = notificationService.deliverNotification({
      userId: user.id,
      category: 'task_completed',
      title: 'Reminder',
      body: 'Stand up',
      now: new Date('2026-01-01T03:00:00.000Z'),
    });
    assert.equal(disabled.created, false);
    assert.equal(disabled.reason, 'category_disabled');
  });
});

describe('task scheduler', () => {
  it('runs a due task, reschedules it and records notification and activity', async () => {
    const { schedulerModule, productivity, activityRepo, users } = await mods();
    const user = users.createUser({
      email: nextEmail('sched'),
      name: 'Sched Tester',
      passwordHash: 'hash',
    });
    const clock = new Date();
    const task = productivity.createScheduledTask({
      userId: user.id,
      title: 'Daily standup',
      prompt: 'Stand up and stretch',
      scheduleType: 'daily',
      cronExpression: '08:30',
      timezone: 'Asia/Jakarta',
      nextRunAt: new Date(clock.getTime() - 60_000).toISOString(),
    });

    const scheduler = new schedulerModule.TaskScheduler({
      enabled: true,
      now: () => clock,
      runner: async () => ({
        summary: 'Reminder delivered',
        notificationTitle: 'Reminder: Daily standup',
        notificationBody: 'Stand up and stretch',
      }),
    });
    openSchedulers.push(scheduler);

    const outcomes = await scheduler.tick();
    const mine = outcomes.find((outcome) => outcome.taskId === task.id);
    assert.ok(mine, 'the due task was picked up by the tick');
    assert.equal(mine.status, 'completed');

    const after = productivity.getScheduledTask(task.id)!;
    assert.ok(Date.parse(after.next_run_at) > clock.getTime(), 'a recurring task is re-armed');
    assert.equal(after.status, 'active');
    assert.equal(after.last_output, 'Reminder delivered');

    const notifications = productivity.listNotificationsByUser({ userId: user.id });
    assert.equal(notifications.length, 1);
    assert.equal(notifications[0]?.category, 'task_completed');

    const activity = activityRepo.listActivityEvents({ userId: user.id });
    assert.equal(activity.length, 1);
    assert.equal(activity[0]?.type, 'scheduled_task');
  });

  it('claims one occurrence once, even when the same slot is run twice', async () => {
    const { schedulerModule, productivity, users } = await mods();
    const user = users.createUser({
      email: nextEmail('dupe'),
      name: 'Dupe Tester',
      passwordHash: 'hash',
    });
    const task = productivity.createScheduledTask({
      userId: user.id,
      title: 'Once only',
      prompt: 'Run once',
      scheduleType: 'custom',
      cronExpression: 'every:600',
      timezone: 'UTC',
      nextRunAt: new Date(Date.now() - 1000).toISOString(),
    });

    let runs = 0;
    const scheduler = new schedulerModule.TaskScheduler({
      enabled: true,
      now: () => new Date(),
      runner: async () => {
        runs += 1;
        return { summary: 'ok', notificationTitle: 'Ran', notificationBody: 'ok' };
      },
    });
    openSchedulers.push(scheduler);

    const first = await scheduler.runTask(task, 'scheduled');
    assert.equal(first.status, 'completed');
    const second = await scheduler.runTask(task, 'scheduled');
    assert.equal(second.status, 'skipped');
    assert.equal(second.reason, 'duplicate');
    assert.equal(runs, 1, 'the runner was invoked exactly once');

    const executions = productivity.listTaskExecutionsByTask(task.id);
    assert.equal(executions.length, 1);
  });

  it('retries with backoff and then succeeds', async () => {
    const { schedulerModule, productivity, users } = await mods();
    const user = users.createUser({
      email: nextEmail('retry'),
      name: 'Retry Tester',
      passwordHash: 'hash',
    });
    const task = productivity.createScheduledTask({
      userId: user.id,
      title: 'Flaky monitor',
      prompt: 'Check the source',
      scheduleType: 'daily',
      cronExpression: '09:00',
      timezone: 'UTC',
      nextRunAt: new Date(Date.now() - 1000).toISOString(),
    });
    productivity.updateScheduledTask(task.id, user.id, { max_retries: 2, backoff_seconds: 60 });

    let clock = new Date();
    let failing = true;
    const scheduler = new schedulerModule.TaskScheduler({
      enabled: true,
      now: () => clock,
      runner: async () => {
        if (failing) throw new Error('network down');
        return { summary: 'recovered', notificationTitle: 'Recovered', notificationBody: 'ok' };
      },
    });
    openSchedulers.push(scheduler);

    const first = await scheduler.runTask(task.id, 'scheduled');
    assert.equal(first.status, 'failed');
    assert.ok(first.retryScheduledFor, 'a retry instant was returned');
    const firstRetry = Date.parse(first.retryScheduledFor!);
    const pending = productivity.getScheduledTask(task.id)!;
    assert.equal(pending.status, 'active');
    assert.equal(pending.retry_count, 1);
    assert.equal(pending.last_error, 'network down');
    assert.equal(Date.parse(pending.next_run_at), firstRetry);

    const audit = productivity.listTaskAudit(task.id).map((entry) => entry.action);
    assert.ok(audit.includes('retry_scheduled'));

    clock = new Date(firstRetry + 1000);
    failing = false;
    const second = await scheduler.runTask(task.id, 'retry');
    assert.equal(second.status, 'completed');
    const recovered = productivity.getScheduledTask(task.id)!;
    assert.equal(recovered.retry_count, 0);
    assert.equal(recovered.status, 'active');
  });

  it('marks a task failed and notifies once retries are exhausted', async () => {
    const { schedulerModule, productivity, users } = await mods();
    const user = users.createUser({
      email: nextEmail('exhaust'),
      name: 'Exhaust Tester',
      passwordHash: 'hash',
    });
    const task = productivity.createScheduledTask({
      userId: user.id,
      title: 'Broken task',
      prompt: 'Never works',
      scheduleType: 'daily',
      cronExpression: '10:00',
      timezone: 'UTC',
      nextRunAt: new Date(Date.now() - 1000).toISOString(),
    });
    productivity.updateScheduledTask(task.id, user.id, { max_retries: 0, backoff_seconds: 60 });

    const scheduler = new schedulerModule.TaskScheduler({
      enabled: true,
      runner: async () => {
        throw new Error('always broken');
      },
    });
    openSchedulers.push(scheduler);

    const outcome = await scheduler.runTask(task.id, 'scheduled');
    assert.equal(outcome.status, 'failed');
    assert.equal(outcome.retryScheduledFor, undefined);
    const failed = productivity.getScheduledTask(task.id)!;
    assert.equal(failed.status, 'failed');
    assert.equal(failed.last_error, 'always broken');

    const notifications = productivity.listNotificationsByUser({ userId: user.id });
    assert.equal(notifications.length, 1);
    assert.equal(notifications[0]?.category, 'task_failed');
  });

  it('re-checks ownership and account status at execution time', async () => {
    const { schedulerModule, productivity, users, repoUsers } = await mods();
    const owner = users.createUser({
      email: nextEmail('owner'),
      name: 'Owner',
      passwordHash: 'hash',
    });
    const other = users.createUser({
      email: nextEmail('other'),
      name: 'Other',
      passwordHash: 'hash',
    });
    const task = productivity.createScheduledTask({
      userId: owner.id,
      title: 'Guarded',
      prompt: 'Owner only',
      scheduleType: 'daily',
      cronExpression: '11:00',
      timezone: 'UTC',
      nextRunAt: new Date(Date.now() - 1000).toISOString(),
    });

    let runs = 0;
    const scheduler = new schedulerModule.TaskScheduler({
      enabled: true,
      runner: async () => {
        runs += 1;
        return { summary: 'ok', notificationTitle: 'ok', notificationBody: 'ok' };
      },
    });
    openSchedulers.push(scheduler);

    const forbidden = await scheduler.runTask(task.id, 'manual', { expectedUserId: other.id });
    assert.equal(forbidden.status, 'skipped');
    assert.equal(forbidden.reason, 'forbidden');
    assert.equal(runs, 0);

    repoUsers.updateUser(owner.id, { status: 'suspended' });
    const inactive = await scheduler.runTask(task.id, 'scheduled');
    assert.equal(inactive.status, 'skipped');
    assert.equal(inactive.reason, 'owner_inactive');
    assert.equal(runs, 0);
    repoUsers.updateUser(owner.id, { status: 'active' });

    const audit = productivity.listTaskAudit(task.id).map((entry) => entry.action);
    assert.ok(audit.includes('rejected_ownership'));
    assert.ok(audit.includes('rejected_account'));
  });

  it('starts and stops its timer idempotently', async () => {
    const { schedulerModule } = await mods();
    const scheduler = new schedulerModule.TaskScheduler({ enabled: true, tickMs: 3_600_000 });
    scheduler.start();
    scheduler.start();
    scheduler.stop();
    scheduler.stop();
    openSchedulers.push(scheduler);

    const disabled = new schedulerModule.TaskScheduler({ enabled: false, tickMs: 1000 });
    disabled.start();
    disabled.stop();
    openSchedulers.push(disabled);

    const outcomes = await scheduler.tick();
    assert.ok(Array.isArray(outcomes));
  });
});
