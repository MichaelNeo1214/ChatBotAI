/**
 * Server-side task scheduler and worker (Sections 7 and 23.4).
 *
 * The browser is never the clock. `TaskScheduler.tick()` reads due rows from
 * SQLite, claims each occurrence through a UNIQUE idempotency key, re-checks
 * permission at execution time, runs the task, and writes the outcome, retry
 * state, notification and audit entry.
 *
 * Lifecycle: `src/index.ts` starts one scheduler after the HTTP server is
 * listening and stops it on shutdown. Tests construct their own scheduler and
 * drive `tick()`/`runTask()` directly, so no timer is ever left running.
 */

import { config } from '../../config.ts';
import { findUserById } from '../../db/repositories/users.ts';
import {
  appendTaskAudit,
  claimTaskExecution,
  countRunningTaskExecutions,
  getScheduledTask,
  listDueScheduledTasks,
  recordTaskRun,
  updateTaskExecution,
  type ScheduledTaskRow,
} from '../../db/repositories/productivity.ts';
import { deliverNotification } from '../notifications.ts';
import { executeScheduledTask, type TaskRunContext, type TaskRunner } from './executor.ts';
import { nextOccurrence } from './schedule.ts';

export type TaskTrigger = 'scheduled' | 'manual' | 'retry';

export interface TaskRunOutcome {
  status: 'completed' | 'failed' | 'skipped' | 'cancelled';
  taskId: string;
  executionId?: string;
  reason?: string;
  retryScheduledFor?: string;
}

export interface TaskSchedulerOptions {
  enabled?: boolean;
  tickMs?: number;
  now?: () => Date;
  runner?: TaskRunner;
  log?: (message: string) => void;
}

function notificationChannels(task: ScheduledTaskRow): Array<'in_app' | 'browser_push' | 'email'> {
  const allowed = new Set(['in_app', 'browser_push', 'email']);
  try {
    const parsed: unknown = JSON.parse(task.notification_channels);
    if (!Array.isArray(parsed)) return ['in_app'];
    const channels = parsed.filter(
      (value): value is 'in_app' | 'browser_push' | 'email' =>
        typeof value === 'string' && allowed.has(value),
    );
    return channels.length > 0 ? channels : ['in_app'];
  } catch {
    return ['in_app'];
  }
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim() !== '') return error.message;
  return 'The scheduled task failed';
}

export class TaskScheduler {
  private timer: ReturnType<typeof setInterval> | undefined;
  private ticking = false;
  /**
   * Live execution controllers, keyed by task id.
   *
   * `cancel()` aborts the signal the runner received, which is what makes
   * POST /api/tasks/:id/cancel take effect mid-flight instead of only marking a
   * row for the next tick to notice.
   */
  private readonly controllers = new Map<string, AbortController>();
  private readonly options: Required<Pick<TaskSchedulerOptions, 'enabled' | 'tickMs' | 'now' | 'runner'>>;

  constructor(options: TaskSchedulerOptions = {}) {
    this.options = {
      enabled: options.enabled ?? config.featureFlags.scheduledTasks,
      tickMs: options.tickMs ?? 30_000,
      now: options.now ?? (() => new Date()),
      runner: options.runner ?? executeScheduledTask,
    };
    this.log = options.log ?? ((message: string) => console.log(`[scheduler] ${message}`));
  }

  private readonly log: (message: string) => void;

  /** Starts the polling loop. Disabled deployments start nothing. */
  start(): void {
    if (this.timer !== undefined || !this.options.enabled) return;
    this.timer = setInterval(() => {
      void this.tick();
    }, this.options.tickMs);
    // A scheduler timer must never keep the process (or a test runner) alive.
    (this.timer as unknown as { unref?: () => void }).unref?.();
    this.log(`started (every ${this.options.tickMs} ms)`);
  }

  stop(): void {
    if (this.timer === undefined) return;
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Read-only state for the admin monitoring dashboard. */
  status(): { enabled: boolean; running: boolean; ticking: boolean; tick_ms: number } {
    return {
      enabled: this.options.enabled,
      running: this.timer !== undefined,
      ticking: this.ticking,
      tick_ms: this.options.tickMs,
    };
  }

  /**
   * Aborts a running execution of `taskId`.
   *
   * Returns false when nothing is running, which the route reports rather than
   * pretending a cancel happened.
   */
  cancel(taskId: string): boolean {
    const controller = this.controllers.get(taskId);
    if (controller === undefined) return false;
    controller.abort();
    return true;
  }

  /** True while this process is executing `taskId`. */
  isRunning(taskId: string): boolean {
    return this.controllers.has(taskId);
  }

  /** One pass over every due task. Sequential: predictable DB and log order. */
  async tick(): Promise<TaskRunOutcome[]> {
    if (this.ticking) return [];
    this.ticking = true;
    const outcomes: TaskRunOutcome[] = [];
    try {
      for (const task of listDueScheduledTasks()) {
        outcomes.push(await this.runTask(task, 'scheduled'));
      }
    } catch (error) {
      this.log(`tick failed: ${errorMessage(error)}`);
    } finally {
      this.ticking = false;
    }
    return outcomes;
  }

  /**
   * Runs one task occurrence.
   *
   * `expectedUserId` is supplied by the API so a manual run is authorised
   * against the signed-in account, not merely against the task row.
   */
  async runTask(
    taskOrId: ScheduledTaskRow | string,
    trigger: TaskTrigger = 'scheduled',
    permissions: { expectedUserId?: string } = {},
  ): Promise<TaskRunOutcome> {
    const task =
      typeof taskOrId === 'string' ? getScheduledTask(taskOrId) : taskOrId;
    if (!task) return { status: 'skipped', taskId: String(taskOrId), reason: 'not_found' };

    // 1. Feature flag: a disabled deployment must not execute queued work.
    if (!config.featureFlags.scheduledTasks) {
      return { status: 'skipped', taskId: task.id, reason: 'feature_disabled' };
    }

    // 2. Ownership at execution time.
    if (permissions.expectedUserId !== undefined && task.user_id !== permissions.expectedUserId) {
      appendTaskAudit({
        taskId: task.id,
        action: 'rejected_ownership',
        detail: { attemptedBy: permissions.expectedUserId },
      });
      return { status: 'skipped', taskId: task.id, reason: 'forbidden' };
    }

    // 3. Account status: a suspended or deleted account must not run work.
    const user = findUserById(task.user_id);
    if (!user || user.status !== 'active') {
      const reason = !user ? 'owner_missing' : 'owner_inactive';
      recordTaskRun({ id: task.id, status: 'failed', lastError: reason, retryCount: task.retry_count });
      appendTaskAudit({ taskId: task.id, userId: task.user_id, action: 'rejected_account', detail: { reason } });
      return { status: 'skipped', taskId: task.id, reason };
    }

    // 4. A scheduled pass only runs an active, due task.
    const now = this.options.now();
    if (trigger === 'scheduled') {
      if (task.status !== 'active') return { status: 'skipped', taskId: task.id, reason: 'not_active' };
      if (Date.parse(task.next_run_at) > now.getTime()) {
        return { status: 'skipped', taskId: task.id, reason: 'not_due' };
      }
    }
    if (trigger === 'manual' && (task.status === 'failed' || task.status === 'completed')) {
      // Run Now on a finished task is still allowed; it only re-arms the row
      // when the trigger succeeds. Nothing is lost by trying.
    }

    // 5. Execution limit: one live attempt per task.
    if (countRunningTaskExecutions(task.id) > 0) {
      return { status: 'skipped', taskId: task.id, reason: 'already_running' };
    }

    const target = task.next_run_at;
    const attempt = task.retry_count + 1;
    const idempotencyKey =
      trigger === 'manual'
        ? `${task.id}:manual:${now.toISOString()}`
        : trigger === 'retry'
          ? `${task.id}:${target}:retry:${attempt}`
          : `${task.id}:${target}`;

    // 6. Idempotent claim. The loser of a concurrent race stops here.
    const claimed = claimTaskExecution({
      taskId: task.id,
      idempotencyKey,
      ...(trigger !== 'manual' ? { scheduledFor: target } : {}),
      attemptNumber: attempt,
    });
    if (!claimed.created) {
      return {
        status: 'skipped',
        taskId: task.id,
        executionId: claimed.execution.id,
        reason: 'duplicate',
      };
    }

    const execution = claimed.execution;
    const startedAt = now.toISOString();
    updateTaskExecution(execution.id, { status: 'running', started_at: startedAt });

    const controller = new AbortController();
    this.controllers.set(task.id, controller);
    const context: TaskRunContext = { now, trigger, signal: controller.signal };

    try {
      const result = await this.options.runner(task, context);
      // A runner that ignores the signal must not overwrite a cancelled row.
      if (controller.signal.aborted) throw new Error('cancelled');
      const finishedAt = this.options.now().toISOString();

      let nextRunAt: string | undefined;
      let status: ScheduledTaskRow['status'] = 'completed';
      if (task.schedule_type !== 'one_time') {
        const next = nextOccurrence({
          scheduleType: task.schedule_type,
          cronExpression: task.cron_expression ?? '',
          timezone: task.timezone,
          from: new Date(finishedAt),
        });
        if (next !== null) {
          status = 'active';
          nextRunAt = next;
        }
      }

      updateTaskExecution(execution.id, {
        status: 'completed',
        finished_at: finishedAt,
        output_summary: result.summary,
      });
      recordTaskRun({
        id: task.id,
        lastRunAt: finishedAt,
        retryCount: 0,
        lastOutput: result.summary,
        lastError: null,
        status,
        ...(nextRunAt !== undefined ? { nextRunAt } : {}),
      });

      deliverNotification({
        userId: task.user_id,
        category: 'task_completed',
        title: result.notificationTitle,
        body: result.notificationBody,
        ...(result.actionUrl !== undefined ? { actionUrl: result.actionUrl } : {}),
        channels: notificationChannels(task),
        now: new Date(finishedAt),
        activity: {
          type: 'scheduled_task',
          title: `${task.title} ran`,
          status: 'completed',
          entityType: 'scheduled_task',
          entityId: task.id,
          ...(result.actionUrl !== undefined ? { actionUrl: result.actionUrl } : {}),
          metadata: { trigger, summary: result.summary },
        },
      });

      appendTaskAudit({
        taskId: task.id,
        userId: task.user_id,
        action: 'executed',
        detail: { trigger, executionId: execution.id, status: 'completed' },
      });

      return { status: 'completed', taskId: task.id, executionId: execution.id };
    } catch (error) {
      if (controller.signal.aborted) {
        const finishedAt = this.options.now().toISOString();
        updateTaskExecution(execution.id, {
          status: 'cancelled',
          finished_at: finishedAt,
          error_message: 'Cancelled by the user',
        });
        recordTaskRun({
          id: task.id,
          lastRunAt: finishedAt,
          status: 'paused',
          retryCount: task.retry_count,
          lastError: 'Cancelled by the user',
        });
        appendTaskAudit({
          taskId: task.id,
          userId: task.user_id,
          action: 'cancelled',
          detail: { trigger, executionId: execution.id },
        });
        return { status: 'cancelled', taskId: task.id, executionId: execution.id, reason: 'cancelled' };
      }

      const message = errorMessage(error);
      const finishedAt = this.options.now().toISOString();
      const failedAttempt = task.retry_count + 1;

      updateTaskExecution(execution.id, {
        status: 'failed',
        finished_at: finishedAt,
        error_message: message,
        attempt_number: failedAttempt,
      });

      if (failedAttempt <= task.max_retries) {
        const backoffMs = task.backoff_seconds * 1000 * Math.pow(2, failedAttempt - 1);
        const retryAt = new Date(new Date(finishedAt).getTime() + backoffMs).toISOString();
        recordTaskRun({
          id: task.id,
          lastRunAt: finishedAt,
          status: 'active',
          retryCount: failedAttempt,
          nextRunAt: retryAt,
          lastError: message,
        });
        appendTaskAudit({
          taskId: task.id,
          userId: task.user_id,
          action: 'retry_scheduled',
          detail: { attempt: failedAttempt, retryAt, error: message },
        });
        return {
          status: 'failed',
          taskId: task.id,
          executionId: execution.id,
          reason: message,
          retryScheduledFor: retryAt,
        };
      }

      recordTaskRun({
        id: task.id,
        lastRunAt: finishedAt,
        status: 'failed',
        retryCount: failedAttempt,
        lastError: message,
      });
      deliverNotification({
        userId: task.user_id,
        category: 'task_failed',
        title: `Task failed: ${task.title}`,
        body: `${message}. It was retried ${task.max_retries} time(s) and is now paused as failed.`,
        channels: notificationChannels(task),
        now: new Date(finishedAt),
        activity: {
          type: 'scheduled_task',
          title: `${task.title} failed`,
          status: 'failed',
          entityType: 'scheduled_task',
          entityId: task.id,
          metadata: { trigger, error: message },
        },
      });
      appendTaskAudit({
        taskId: task.id,
        userId: task.user_id,
        action: 'failed',
        detail: { attempt: failedAttempt, error: message },
      });

      return {
        status: 'failed',
        taskId: task.id,
        executionId: execution.id,
        reason: message,
      };
    } finally {
      this.controllers.delete(task.id);
    }
  }
}

let shared: TaskScheduler | undefined;

/** The process-wide scheduler, created on first use. */
export function getTaskScheduler(): TaskScheduler {
  if (shared === undefined) shared = new TaskScheduler();
  return shared;
}
