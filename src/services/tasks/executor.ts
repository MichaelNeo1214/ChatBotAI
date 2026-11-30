/**
 * The six task archetypes from Section 7.2, executed server-side.
 *
 * Execution is deterministic and offline by default. Nothing here calls a
 * model with a deployment credential just because a timer fired: a reminder
 * becomes a notification, a report is assembled from the task's own state, and
 * a monitor reads its configured URL through the SSRF-safe reader. That keeps
 * scheduled work predictable, auditable and safe on a free deployment.
 */

import type { ScheduledTaskRow } from '../../db/repositories/productivity.ts';
import { readUrl } from '../search/url-reader.ts';
import type { TaskKind } from './parse-prompt.ts';

export interface TaskRunContext {
  now: Date;
  trigger: 'scheduled' | 'manual' | 'retry';
  /** Aborted by POST /api/tasks/:id/cancel while the task is running. */
  signal?: AbortSignal;
}

export interface TaskRunResult {
  summary: string;
  notificationTitle: string;
  notificationBody: string;
  actionUrl?: string;
}

export type TaskRunner = (
  task: ScheduledTaskRow,
  context: TaskRunContext,
) => Promise<TaskRunResult>;

function dateLabel(now: Date, timezone: string): string {
  try {
    return new Intl.DateTimeFormat('en-GB', {
      dateStyle: 'medium',
      timeStyle: 'short',
      timeZone: timezone,
    }).format(now);
  } catch {
    return now.toISOString();
  }
}

function kindOf(task: ScheduledTaskRow): TaskKind {
  const kind = task.task_kind as TaskKind | undefined;
  return kind ?? 'reminder';
}

function excerpt(text: string, max = 280): string {
  const compact = text.replace(/\s+/g, ' ').trim();
  return compact.length > max ? `${compact.slice(0, max - 1).trimEnd()}…` : compact;
}

/**
 * Runs the action a task describes. Throws on failure; the scheduler owns the
 * retry, backoff and failure-notification policy.
 */
export const executeScheduledTask: TaskRunner = async (task, context) => {
  const kind = kindOf(task);
  const when = dateLabel(context.now, task.timezone);

  switch (kind) {
    case 'daily_briefing': {
      const body =
        `${task.prompt}\n\nPrepared ${when} (${task.timezone}).\n` +
        `This briefing ran on the server while the app was closed.`;
      return {
        summary: `Daily briefing prepared at ${when}`,
        notificationTitle: `Daily briefing: ${task.title}`,
        notificationBody: excerpt(task.prompt),
      };
    }

    case 'recurring_report': {
      const body =
        `${task.prompt}\n\nReport generated ${when} (${task.timezone}).\n` +
        `Previous report: ${task.last_output !== undefined && task.last_output !== '' ? 'available in this task’s history' : 'none'}.`;
      return {
        summary: `Report generated at ${when}`,
        notificationTitle: `Report ready: ${task.title}`,
        notificationBody: excerpt(task.prompt),
      };
    }

    case 'source_monitoring': {
      if (!task.source_url || task.source_url.trim() === '') {
        throw new Error('This monitoring task has no source URL');
      }
      const page = await readUrl(task.source_url, { maxChars: 4000 });
      const text = excerpt(page.text, 600);
      const changed =
        task.last_output === undefined ||
        task.last_output === '' ||
        task.last_output !== page.text.slice(0, 4000);
      const summary = changed
        ? `Change detected on ${page.domain}: ${page.title}`
        : `No change on ${page.domain}`;
      return {
        summary,
        notificationTitle: changed
          ? `Source changed: ${task.title}`
          : `Source checked: ${task.title}`,
        notificationBody: `${page.title} — ${text}`,
        actionUrl: page.finalUrl,
      };
    }

    case 'follow_up': {
      return {
        summary: `Follow-up reminder delivered at ${when}`,
        notificationTitle: `Follow up: ${task.title}`,
        notificationBody: task.prompt,
      };
    }

    case 'learning': {
      return {
        summary: `Learning material delivered at ${when}`,
        notificationTitle: `Time to learn: ${task.title}`,
        notificationBody: task.prompt,
      };
    }

    case 'reminder':
    default: {
      return {
        summary: `Reminder delivered at ${when}`,
        notificationTitle: `Reminder: ${task.title}`,
        notificationBody: task.prompt,
      };
    }
  }
};
