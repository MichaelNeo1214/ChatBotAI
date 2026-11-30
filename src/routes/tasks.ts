/**
 * Server-side scheduled tasks and reminders (Sections 7 and 23.4).
 *
 *   GET    /api/tasks                       list (optional ?status=)
 *   POST   /api/tasks                       structured-form creation
 *   POST   /api/tasks/parse-prompt          natural-language draft
 *   GET    /api/tasks/:id                   one task
 *   PATCH  /api/tasks/:id                   edit
 *   DELETE /api/tasks/:id                   delete
 *   POST   /api/tasks/:id/pause             pause
 *   POST   /api/tasks/:id/resume            resume and re-arm
 *   POST   /api/tasks/:id/run-now           manual execution
 *   GET    /api/tasks/:id/executions        execution history
 *   GET    /api/tasks/:id/audit             Section 23.4 audit trail
 *
 * Every route is account-scoped: a task id that belongs to someone else is a
 * 404, never a 403 that would confirm the id exists.
 */

import { Router } from 'express';
import type { Request } from 'express';
import { config } from '../config.ts';
import {
  appendTaskAudit,
  cancelRunningTaskExecutions,
  createScheduledTask,
  deleteScheduledTask,
  getScheduledTaskForUser,
  listScheduledTasksByUser,
  listTaskAudit,
  listTaskExecutionsByTask,
  updateScheduledTask,
  type ScheduledTaskRow,
} from '../db/repositories/productivity.ts';
import { getUserSettings } from '../db/repositories/users.ts';
import { HttpError, badRequest, notFound } from '../middleware/errors.ts';
import { rateLimit } from '../middleware/rate-limit.ts';
import { parseTaskPrompt, TASK_KINDS, type TaskKind } from '../services/tasks/parse-prompt.ts';
import {
  SCHEDULE_TYPES,
  isValidTimeZone,
  nextOccurrence,
  validateSchedule,
  zonedTimeToUtc,
  type ScheduleType,
} from '../services/tasks/schedule.ts';
import { getTaskScheduler } from '../services/tasks/scheduler.ts';

export const tasksRouter = Router();

const LIMITER = rateLimit({
  windowMs: 60_000,
  max: 120,
  code: 'rate_limited',
  message: 'Too many task requests. Please wait a moment.',
});

const STATUSES: readonly ScheduledTaskRow['status'][] = [
  'active',
  'paused',
  'completed',
  'failed',
];

const CHANNELS = ['in_app', 'browser_push', 'email'] as const;

function requireUser(req: Request): string {
  const userId = req.userId;
  if (!userId) throw new HttpError(401, 'Sign in required', { code: 'auth_required' });
  return userId;
}

function requireFeature(): void {
  if (!config.featureFlags.scheduledTasks) {
    throw new HttpError(403, 'Scheduled tasks are disabled on this deployment.', {
      code: 'scheduled_tasks_disabled',
    });
  }
}

function bodyOf(req: Request): Record<string, unknown> {
  const body = req.body;
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return {};
  return body as Record<string, unknown>;
}

function queryString(req: Request, key: string): string | undefined {
  const value = req.query[key];
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && typeof value[0] === 'string') return value[0];
  return undefined;
}

function optionalString(body: Record<string, unknown>, key: string, max = 500): string | undefined {
  const value = body[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw badRequest(`"${key}" must be a string when provided`);
  const trimmed = value.trim();
  if (trimmed === '') return undefined;
  if (trimmed.length > max) throw badRequest(`"${key}" must be at most ${max} characters`);
  return trimmed;
}

function requiredString(body: Record<string, unknown>, key: string, max = 500): string {
  const value = optionalString(body, key, max);
  if (value === undefined) throw badRequest(`"${key}" is required`);
  return value;
}

function positiveInteger(value: unknown, key: string, max: number): number | undefined {
  if (value === undefined || value === null) return undefined;
  const parsed = typeof value === 'string' ? Number.parseInt(value, 10) : Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > max) {
    throw badRequest(`"${key}" must be an integer between 1 and ${max}`);
  }
  return parsed;
}

/** One task as the UI reads it: raw row plus the fields it renders. */
function publicTask(task: ScheduledTaskRow) {
  let channels: string[] = ['in_app'];
  try {
    const parsed: unknown = JSON.parse(task.notification_channels);
    if (Array.isArray(parsed)) channels = parsed.filter((value) => typeof value === 'string');
  } catch {
    // A malformed JSON cell falls back to in-app only.
  }
  return {
    ...task,
    notification_channels: channels,
    source_url: task.source_url ?? null,
    last_output: task.last_output ?? null,
    last_error: task.last_error ?? null,
    due: Date.parse(task.next_run_at) <= Date.now(),
  };
}

function publicExecution(execution: ReturnType<typeof listTaskExecutionsByTask>[number]) {
  return { ...execution };
}

/**
 * Turns the body's schedule fields into the stored expression.
 *
 * A `datetime-local` value has no offset, so a one-time task reads it as a
 * wall-clock time in the task's own timezone — exactly what the user saw in
 * the form. An explicit ISO instant is honoured as written.
 */
function resolveExpression(
  body: Record<string, unknown>,
  scheduleType: ScheduleType,
  timezone: string,
): string {
  const expression =
    optionalString(body, 'cronExpression', 120) ??
    optionalString(body, 'datetime', 64) ??
    optionalString(body, 'at', 64) ??
    '';

  if (scheduleType !== 'one_time') return expression;
  if (expression === '') throw badRequest('A one-time task needs a date and time');

  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(expression)) {
    const [datePart, timePart] = expression.split('T') as [string, string];
    const [year, month, day] = datePart.split('-').map(Number) as [number, number, number];
    const [hour, minute] = timePart.split(':').map(Number) as [number, number];
    return zonedTimeToUtc(year, month, day, hour, minute, timezone).toISOString();
  }

  const parsed = Date.parse(expression);
  if (Number.isNaN(parsed)) throw badRequest('"datetime" must be an ISO date and time');
  return new Date(parsed).toISOString();
}

function timezoneFor(req: Request, body: Record<string, unknown>): string {
  const requested = optionalString(body, 'timezone', 80);
  if (requested !== undefined) {
    if (!isValidTimeZone(requested)) throw badRequest('"timezone" must be a valid IANA timezone');
    return requested;
  }
  // The account's own zone is the right default; UTC only when it is unset.
  const settings = req.userId ? getUserSettings(req.userId) : undefined;
  const fallback = settings?.timezone ?? 'UTC';
  return isValidTimeZone(fallback) ? fallback : 'UTC';
}

function parseChannels(body: Record<string, unknown>): string[] | undefined {
  const raw = body['notificationChannels'];
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) throw badRequest('"notificationChannels" must be an array');
  const channels = raw.filter(
    (value): value is string => typeof value === 'string' && (CHANNELS as readonly string[]).includes(value),
  );
  return channels.length > 0 ? channels : ['in_app'];
}

function parseKind(body: Record<string, unknown>): TaskKind | undefined {
  const raw = optionalString(body, 'taskKind', 40);
  if (raw === undefined) return undefined;
  if (!TASK_KINDS.includes(raw as TaskKind)) {
    throw badRequest(`"taskKind" must be one of ${TASK_KINDS.join(', ')}`);
  }
  return raw as TaskKind;
}

tasksRouter.get('/', LIMITER, (req, res, next) => {
  try {
    requireFeature();
    const userId = requireUser(req);
    const status = queryString(req, 'status');
    if (status !== undefined && !STATUSES.includes(status as ScheduledTaskRow['status'])) {
      throw badRequest(`"status" must be one of ${STATUSES.join(', ')}`);
    }
    const tasks = listScheduledTasksByUser(
      userId,
      status === undefined ? undefined : (status as ScheduledTaskRow['status']),
    ).map(publicTask);
    res.json({
      tasks,
      total: tasks.length,
      counts: {
        active: tasks.filter((task) => task.status === 'active').length,
        paused: tasks.filter((task) => task.status === 'paused').length,
        completed: tasks.filter((task) => task.status === 'completed').length,
        failed: tasks.filter((task) => task.status === 'failed').length,
      },
    });
  } catch (error) {
    next(error);
  }
});

tasksRouter.post('/parse-prompt', LIMITER, (req, res, next) => {
  try {
    requireFeature();
    requireUser(req);
    const body = bodyOf(req);
    const text = requiredString(body, 'text', 2000);
    const timezone = timezoneFor(req, body);
    const draft = parseTaskPrompt(text, { timezone });
    res.json({ draft });
  } catch (error) {
    next(error);
  }
});

tasksRouter.post('/', LIMITER, (req, res, next) => {
  try {
    requireFeature();
    const userId = requireUser(req);
    const body = bodyOf(req);

    const title = requiredString(body, 'title', 120);
    const prompt = requiredString(body, 'prompt', 2000);
    const scheduleTypeRaw = optionalString(body, 'scheduleType', 20) ?? 'one_time';
    if (!SCHEDULE_TYPES.includes(scheduleTypeRaw as ScheduleType)) {
      throw badRequest(`"scheduleType" must be one of ${SCHEDULE_TYPES.join(', ')}`);
    }
    const scheduleType = scheduleTypeRaw as ScheduleType;
    const timezone = timezoneFor(req, body);
    const cronExpression = resolveExpression(body, scheduleType, timezone);

    const problem = validateSchedule({ scheduleType, cronExpression, timezone });
    if (problem !== null) throw badRequest(problem);

    const nextRunAt = nextOccurrence({ scheduleType, cronExpression, timezone });
    if (nextRunAt === null) throw badRequest('That schedule has no future occurrence');

    const kind = parseKind(body);
    const sourceUrl = optionalString(body, 'sourceUrl', 2048);
    if (sourceUrl !== undefined) {
      let parsed: URL;
      try {
        parsed = new URL(sourceUrl);
      } catch {
        throw badRequest('"sourceUrl" must be an http(s) URL');
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw badRequest('"sourceUrl" must be an http(s) URL');
      }
    }

    const task = createScheduledTask({
      userId,
      title,
      prompt,
      scheduleType,
      cronExpression,
      timezone,
      nextRunAt,
      ...(parseChannels(body) !== undefined ? { notificationChannels: parseChannels(body)! } : {}),
      ...(kind !== undefined ? { taskKind: kind } : {}),
      ...(sourceUrl !== undefined ? { sourceUrl } : {}),
      ...(optionalString(body, 'conversationId', 64) !== undefined
        ? { conversationId: optionalString(body, 'conversationId', 64)! }
        : {}),
    });

    const maxRetries = positiveInteger(body['maxRetries'], 'maxRetries', 10);
    const backoffSeconds = positiveInteger(body['backoffSeconds'], 'backoffSeconds', 86_400);
    if (maxRetries !== undefined || backoffSeconds !== undefined) {
      updateScheduledTask(task.id, userId, {
        ...(maxRetries !== undefined ? { max_retries: maxRetries } : {}),
        ...(backoffSeconds !== undefined ? { backoff_seconds: backoffSeconds } : {}),
      });
    }

    appendTaskAudit({
      userId,
      taskId: task.id,
      action: 'created',
      detail: { scheduleType, timezone, nextRunAt },
    });

    const created = getScheduledTaskForUser(task.id, userId)!;
    res.status(201).json({ task: publicTask(created) });
  } catch (error) {
    next(error);
  }
});

tasksRouter.get('/:id', LIMITER, (req, res, next) => {
  try {
    requireFeature();
    const userId = requireUser(req);
    const task = getScheduledTaskForUser(req.params['id'] as string, userId);
    if (!task) throw notFound('Task not found');
    res.json({ task: publicTask(task) });
  } catch (error) {
    next(error);
  }
});

tasksRouter.patch('/:id', LIMITER, (req, res, next) => {
  try {
    requireFeature();
    const userId = requireUser(req);
    const taskId = req.params['id'] as string;
    const existing = getScheduledTaskForUser(taskId, userId);
    if (!existing) throw notFound('Task not found');

    const body = bodyOf(req);
    const fields: Parameters<typeof updateScheduledTask>[2] = {};

    const title = optionalString(body, 'title', 120);
    if (title !== undefined) fields.title = title;
    const prompt = optionalString(body, 'prompt', 2000);
    if (prompt !== undefined) fields.prompt = prompt;

    const scheduleTypeRaw = optionalString(body, 'scheduleType', 20);
    if (scheduleTypeRaw !== undefined && !SCHEDULE_TYPES.includes(scheduleTypeRaw as ScheduleType)) {
      throw badRequest(`"scheduleType" must be one of ${SCHEDULE_TYPES.join(', ')}`);
    }

    const scheduleChanged =
      scheduleTypeRaw !== undefined ||
      body['cronExpression'] !== undefined ||
      body['datetime'] !== undefined ||
      body['at'] !== undefined ||
      body['timezone'] !== undefined;

    if (scheduleChanged) {
      const scheduleType = (scheduleTypeRaw ?? existing.schedule_type) as ScheduleType;
      const timezone = timezoneFor(req, {
        ...body,
        ...(body['timezone'] === undefined ? { timezone: existing.timezone } : {}),
      });
      const cronExpression =
        body['cronExpression'] !== undefined || body['datetime'] !== undefined || body['at'] !== undefined
          ? resolveExpression(body, scheduleType, timezone)
          : (existing.cron_expression ?? '');

      const problem = validateSchedule({ scheduleType, cronExpression, timezone });
      if (problem !== null) throw badRequest(problem);
      const nextRunAt = nextOccurrence({ scheduleType, cronExpression, timezone });
      if (nextRunAt === null) throw badRequest('That schedule has no future occurrence');

      fields.schedule_type = scheduleType;
      fields.cron_expression = cronExpression;
      fields.timezone = timezone;
      fields.next_run_at = nextRunAt;
      fields.status = 'active';
    }

    const channels = parseChannels(body);
    if (channels !== undefined) fields.notification_channels = channels;
    const maxRetries = positiveInteger(body['maxRetries'], 'maxRetries', 10);
    if (maxRetries !== undefined) fields.max_retries = maxRetries;
    const backoffSeconds = positiveInteger(body['backoffSeconds'], 'backoffSeconds', 86_400);
    if (backoffSeconds !== undefined) fields.backoff_seconds = backoffSeconds;

    if (Object.keys(fields).length === 0) throw badRequest('No recognized task fields provided');

    if (!updateScheduledTask(taskId, userId, fields)) throw notFound('Task not found');
    appendTaskAudit({ userId, taskId, action: 'updated', detail: { fields: Object.keys(fields) } });

    res.json({ task: publicTask(getScheduledTaskForUser(taskId, userId)!) });
  } catch (error) {
    next(error);
  }
});

tasksRouter.delete('/:id', LIMITER, (req, res, next) => {
  try {
    requireFeature();
    const userId = requireUser(req);
    const taskId = req.params['id'] as string;
    if (!getScheduledTaskForUser(taskId, userId)) throw notFound('Task not found');
    appendTaskAudit({ userId, taskId, action: 'deleted' });
    deleteScheduledTask(taskId, userId);
    res.status(204).end();
  } catch (error) {
    next(error);
  }
});

tasksRouter.post('/:id/pause', LIMITER, (req, res, next) => {
  try {
    requireFeature();
    const userId = requireUser(req);
    const taskId = req.params['id'] as string;
    const task = getScheduledTaskForUser(taskId, userId);
    if (!task) throw notFound('Task not found');
    updateScheduledTask(taskId, userId, { status: 'paused' });
    appendTaskAudit({ userId, taskId, action: 'paused' });
    res.json({ task: publicTask(getScheduledTaskForUser(taskId, userId)!) });
  } catch (error) {
    next(error);
  }
});

tasksRouter.post('/:id/resume', LIMITER, (req, res, next) => {
  try {
    requireFeature();
    const userId = requireUser(req);
    const taskId = req.params['id'] as string;
    const task = getScheduledTaskForUser(taskId, userId);
    if (!task) throw notFound('Task not found');

    // Resuming a task whose slot passed must not fire immediately; it re-arms
    // at the next real occurrence.
    let nextRunAt = task.next_run_at;
    if (Date.parse(nextRunAt) <= Date.now()) {
      const next = nextOccurrence({
        scheduleType: task.schedule_type,
        cronExpression: task.cron_expression ?? '',
        timezone: task.timezone,
      });
      if (next === null) {
        throw badRequest('This one-time task has already passed; edit it to pick a new time');
      }
      nextRunAt = next;
    }

    updateScheduledTask(taskId, userId, {
      status: 'active',
      next_run_at: nextRunAt,
      retry_count: 0,
    });
    appendTaskAudit({ userId, taskId, action: 'resumed', detail: { nextRunAt } });
    res.json({ task: publicTask(getScheduledTaskForUser(taskId, userId)!) });
  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/tasks/:id/cancel
 *
 * Aborts a running execution through the scheduler's AbortController and marks
 * both the execution and the task. Cancelling an idle task pauses it; the
 * durable update means an execution never stays `running` after this returns.
 */
tasksRouter.post('/:id/cancel', LIMITER, (req, res, next) => {
  try {
    requireFeature();
    const userId = requireUser(req);
    const taskId = req.params['id'] as string;
    if (!getScheduledTaskForUser(taskId, userId)) throw notFound('Task not found');

    const scheduler = getTaskScheduler();
    const aborted = scheduler.cancel(taskId);
    const cancelledExecutions = cancelRunningTaskExecutions(taskId);

    updateScheduledTask(taskId, userId, { status: 'paused' });
    appendTaskAudit({
      userId,
      taskId,
      action: 'cancel_requested',
      detail: { aborted, cancelledExecutions },
    });

    res.json({
      cancelled: true,
      aborted,
      cancelledExecutions,
      task: publicTask(getScheduledTaskForUser(taskId, userId)!),
    });
  } catch (error) {
    next(error);
  }
});

tasksRouter.post('/:id/run-now', LIMITER, async (req, res, next) => {
  try {
    requireFeature();
    const userId = requireUser(req);
    const taskId = req.params['id'] as string;
    const task = getScheduledTaskForUser(taskId, userId);
    if (!task) throw notFound('Task not found');

    appendTaskAudit({ userId, taskId, action: 'manual_run_requested' });
    const outcome = await getTaskScheduler().runTask(task, 'manual', { expectedUserId: userId });
    res.json({
      outcome,
      task: publicTask(getScheduledTaskForUser(taskId, userId)!),
    });
  } catch (error) {
    next(error);
  }
});

tasksRouter.get('/:id/executions', LIMITER, (req, res, next) => {
  try {
    requireFeature();
    const userId = requireUser(req);
    const taskId = req.params['id'] as string;
    if (!getScheduledTaskForUser(taskId, userId)) throw notFound('Task not found');
    const executions = listTaskExecutionsByTask(taskId).map(publicExecution);
    res.json({ executions, total: executions.length });
  } catch (error) {
    next(error);
  }
});

tasksRouter.get('/:id/audit', LIMITER, (req, res, next) => {
  try {
    requireFeature();
    const userId = requireUser(req);
    const taskId = req.params['id'] as string;
    if (!getScheduledTaskForUser(taskId, userId)) throw notFound('Task not found');
    const entries = listTaskAudit(taskId).map((entry) => ({
      ...entry,
      detail: (() => {
        try {
          return JSON.parse(entry.detail) as unknown;
        } catch {
          return {};
        }
      })(),
    }));
    res.json({ audit: entries, total: entries.length });
  } catch (error) {
    next(error);
  }
});
