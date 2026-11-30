/**
 * Notification delivery rules (Sections 7.3 and 19.1).
 *
 * Every notification goes through `deliverNotification`, which applies the
 * account's channel and category preferences and its quiet hours. Quiet hours
 * never destroy a notification: the in-app copy is still written so the bell
 * and the history stay truthful, while push and email are recorded as deferred
 * for the next allowed window.
 */

import {
  createNotification,
  type NotificationRow,
} from '../db/repositories/productivity.ts';
import { findUserById } from '../db/users.ts';
import { sendEmail } from './email.ts';
import { sendPushToUser } from './notifications/push.ts';
import {
  getNotificationPreferences,
  type NotificationPreferencesRow,
} from '../db/repositories/activity.ts';
import { localTimeOf } from './tasks/schedule.ts';
import { recordActivity, type RecordActivityInput } from './activity.ts';

export type NotificationChannel = 'in_app' | 'browser_push' | 'email';

const CHANNEL_PREF: Record<NotificationChannel, keyof NotificationPreferencesRow> = {
  in_app: 'in_app',
  browser_push: 'browser_push',
  email: 'email',
};

/** True when `time` falls inside the [start, end) window, overnight included. */
export function isQuietHours(
  now: Date,
  start: string | null | undefined,
  end: string | null | undefined,
  timeZone: string,
): boolean {
  if (!start || !end) return false;
  if (!/^\d{2}:\d{2}$/.test(start) || !/^\d{2}:\d{2}$/.test(end)) return false;
  if (start === end) return true;
  const local = localTimeOf(now, timeZone);
  if (start < end) return local >= start && local < end;
  return local >= start || local < end;
}

function categoryEnabled(
  category: string,
  prefs: NotificationPreferencesRow,
): boolean {
  const key = category as keyof NotificationPreferencesRow;
  if (!(key in prefs)) return true;
  const value = prefs[key];
  return typeof value === 'number' ? value === 1 : true;
}

export interface DeliverNotificationInput {
  userId: string;
  category: string;
  title: string;
  body: string;
  actionUrl?: string;
  /** Channels to attempt; defaults to in_app only. */
  channels?: NotificationChannel[];
  now?: Date;
  /** Activity Center entry written alongside the notification. */
  activity?: Omit<RecordActivityInput, 'userId'>;
}

export interface DeliverNotificationResult {
  notification: NotificationRow | null;
  created: boolean;
  quiet: boolean;
  suppressed: NotificationChannel[];
  deferred: NotificationChannel[];
  reason?: string;
}

/**
 * Writes one notification subject to the account's preferences.
 *
 * A disabled category creates nothing at all. Quiet hours keep the in-app copy
 * and defer the interrupting channels.
 */
export function deliverNotification(
  input: DeliverNotificationInput,
): DeliverNotificationResult {
  const now = input.now ?? new Date();
  const prefs = getNotificationPreferences(input.userId);

  if (!categoryEnabled(input.category, prefs)) {
    return {
      notification: null,
      created: false,
      quiet: false,
      suppressed: [],
      deferred: [],
      reason: 'category_disabled',
    };
  }

  const requested = input.channels ?? ['in_app'];
  const quiet = isQuietHours(
    now,
    prefs.quiet_hours_start,
    prefs.quiet_hours_end,
    prefs.quiet_hours_timezone,
  );

  const allowed: NotificationChannel[] = [];
  const suppressed: NotificationChannel[] = [];
  const deferred: NotificationChannel[] = [];

  for (const channel of requested) {
    const enabled = prefs[CHANNEL_PREF[channel]] === 1;
    if (!enabled) {
      suppressed.push(channel);
      continue;
    }
    if (quiet && channel !== 'in_app') {
      deferred.push(channel);
      continue;
    }
    allowed.push(channel);
  }

  // An in-app copy is the notification history; quiet hours must not erase it.
  if (!allowed.includes('in_app') && prefs.in_app === 1) allowed.unshift('in_app');

  const notification = createNotification({
    userId: input.userId,
    category: input.category,
    title: input.title,
    body: input.body,
    ...(input.actionUrl !== undefined ? { actionUrl: input.actionUrl } : {}),
    deliveryChannels: allowed,
  });

  if (input.activity !== undefined) {
    recordActivity({ userId: input.userId, ...input.activity });
  }

  // Channels are dispatched after the in-app row exists, so the notification is
  // never lost if a transport fails. Push failures are recorded per
  // subscription; email goes through the outbox with its own retry state.
  if (allowed.includes('browser_push') && notification !== null) {
    void sendPushToUser(input.userId, {
      title: input.title,
      body: input.body,
      ...(input.actionUrl !== undefined ? { url: input.actionUrl } : {}),
      tag: `${input.category}:${notification.id}`,
    }).catch(() => undefined);
  }
  if (allowed.includes('email')) {
    const user = findUserById(input.userId);
    if (user !== undefined) {
      void sendEmail({
        to: user.email,
        subject: input.title,
        body: `${input.body}\n\n${input.actionUrl === undefined ? '' : `${input.actionUrl}\n`}`,
        category: input.category,
        userId: input.userId,
      }).catch(() => undefined);
    }
  }

  return { notification, created: true, quiet, suppressed, deferred };
}
