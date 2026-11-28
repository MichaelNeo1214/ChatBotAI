/**
 * Natural-language task creation (Section 7.1: "Create scheduled task melalui
 * prompt").
 *
 * This is a deterministic parser, not a model call: the same sentence always
 * produces the same draft, it costs nothing, and it works offline. It returns a
 * draft the user reviews in the create-task modal before anything is stored —
 * the parser is allowed to be conservative, never to silently schedule the
 * wrong thing.
 *
 * The supported shapes cover the product's own examples:
 *   "Remind me to study algorithms every weekday at 8 PM Asia/Jakarta"
 *   "Give me a daily briefing every morning at 7"
 *   "Send a weekly report every Monday at 9 am"
 *   "Monitor https://example.com/pricing every 30 minutes"
 *   "Remind me to follow up in 2 hours"
 */

import { nextOccurrence, zoneParts, zonedTimeToUtc, isValidTimeZone } from './schedule.ts';

export type TaskKind =
  | 'reminder'
  | 'daily_briefing'
  | 'recurring_report'
  | 'source_monitoring'
  | 'follow_up'
  | 'learning';

export const TASK_KINDS: readonly TaskKind[] = [
  'reminder',
  'daily_briefing',
  'recurring_report',
  'source_monitoring',
  'follow_up',
  'learning',
];

export interface TaskDraft {
  title: string;
  prompt: string;
  scheduleType: 'one_time' | 'daily' | 'weekly' | 'monthly' | 'custom';
  cronExpression: string;
  timezone: string;
  taskKind: TaskKind;
  nextRunAt: string | null;
  sourceUrl?: string;
  confidence: number;
}

const WEEKDAY_WORDS: Record<string, number> = {
  sunday: 0, sun: 0,
  monday: 1, mon: 1,
  tuesday: 2, tue: 2, tues: 2,
  wednesday: 3, wed: 3,
  thursday: 4, thu: 4, thur: 4, thurs: 4,
  friday: 5, fri: 5,
  saturday: 6, sat: 6,
};

const ZONE_ALIASES: Record<string, string> = {
  wib: 'Asia/Jakarta',
  wita: 'Asia/Makassar',
  wit: 'Asia/Jayapura',
  utc: 'UTC',
  gmt: 'UTC',
  est: 'America/New_York',
  pst: 'America/Los_Angeles',
  cet: 'Europe/Paris',
};

function detectKind(text: string): TaskKind {
  const lower = text.toLowerCase();
  if (/monitor|watch .*changes|cek perubahan|memantau|pantau/.test(lower) || /https?:\/\//.test(lower)) {
    return 'source_monitoring';
  }
  if (/briefing|rangkuman berita|news summary|morning digest/.test(lower)) return 'daily_briefing';
  if (/report|laporan/.test(lower)) return 'recurring_report';
  if (/follow[- ]?up|tindak lanjut|check in/.test(lower)) return 'follow_up';
  if (/learn|study|belajar|lesson|materi|flashcard/.test(lower)) return 'learning';
  return 'reminder';
}

function detectTimeZone(text: string, fallback: string): string {
  const iana = /\b([A-Za-z]+(?:\/[A-Za-z_+-]+)+)\b/.exec(text);
  if (iana && isValidTimeZone(iana[1]!)) return iana[1]!;

  const alias = /\b(WIB|WITA|WIT|UTC|GMT|EST|PST|CET)\b/i.exec(text);
  if (alias) {
    const zone = ZONE_ALIASES[alias[1]!.toLowerCase()];
    if (zone) return zone;
  }
  return isValidTimeZone(fallback) ? fallback : 'UTC';
}

interface Clock {
  hour: number;
  minute: number;
}

function detectClock(text: string): Clock | null {
  const twelve = /\b(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/i.exec(text);
  if (twelve) {
    let hour = Number(twelve[1]);
    const minute = Number(twelve[2] ?? '0');
    if (hour < 1 || hour > 12 || minute > 59) return null;
    const meridiem = twelve[3]!.toLowerCase();
    hour = (hour % 12) + (meridiem === 'pm' ? 12 : 0);
    return { hour, minute };
  }

  const twentyFour = /\b(?:at\s+)?(\d{1,2}):(\d{2})\b/.exec(text);
  if (twentyFour) {
    const hour = Number(twentyFour[1]);
    const minute = Number(twentyFour[2]);
    if (hour > 23 || minute > 59) return null;
    return { hour, minute };
  }

  const bare = /\bat\s+(\d{1,2})\b(?!\s*(?:am|pm|:))/i.exec(text);
  if (bare) {
    const hour = Number(bare[1]);
    if (hour <= 23) return { hour, minute: 0 };
  }

  const morning = /\b(?:in the )?morning\b/i.test(text) ? { hour: 7, minute: 0 } : null;
  const evening = /\b(?:in the )?evening\b/i.test(text) ? { hour: 19, minute: 0 } : null;
  return morning ?? evening ?? null;
}

function clockText(clock: Clock): string {
  return `${String(clock.hour).padStart(2, '0')}:${String(clock.minute).padStart(2, '0')}`;
}

function detectWeekdays(text: string): number[] {
  const found: number[] = [];
  const lower = text.toLowerCase();
  for (const [word, day] of Object.entries(WEEKDAY_WORDS)) {
    if (new RegExp(`\\b${word}\\b`).test(lower) && !found.includes(day)) found.push(day);
  }
  return found;
}

interface ScheduleDraft {
  scheduleType: TaskDraft['scheduleType'];
  cronExpression: string;
  nextRunAt: string | null;
  confidence: number;
}

function scheduleFrom(text: string, timezone: string, now: Date): ScheduleDraft {
  const lower = text.toLowerCase();
  const clock = detectClock(text) ?? { hour: 9, minute: 0 };

  // "in 2 hours" / "in 30 minutes" — duration-based one-time reminder.
  const relative = /\bin\s+(\d{1,3})\s*(minute|minutes|hour|hours|day|days)\b/.exec(lower);
  if (relative) {
    const amount = Number(relative[1]);
    const unit = relative[2]!;
    const ms = unit.startsWith('minute')
      ? amount * 60_000
      : unit.startsWith('hour')
        ? amount * 3_600_000
        : amount * 86_400_000;
    const at = new Date(now.getTime() + ms).toISOString();
    return { scheduleType: 'one_time', cronExpression: at, nextRunAt: at, confidence: 0.85 };
  }

  // "every 30 minutes" / "every 2 hours" — interval custom schedule.
  const everyInterval = /\bevery\s+(\d{1,3})\s*(minute|minutes|hour|hours)\b/.exec(lower);
  if (everyInterval) {
    const amount = Number(everyInterval[1]);
    const minutes = everyInterval[2]!.startsWith('hour') ? amount * 60 : amount;
    const expression = `every:${minutes}`;
    return {
      scheduleType: 'custom',
      cronExpression: expression,
      nextRunAt: nextOccurrence({ scheduleType: 'custom', cronExpression: expression, timezone, from: now }),
      confidence: 0.9,
    };
  }

  // "every weekday" / "weekdays" → Monday–Friday at the detected time.
  if (/\b(weekdays?|every weekday)\b/.test(lower)) {
    const expression = `${clock.minute} ${clock.hour} * * 1-5`;
    return {
      scheduleType: 'custom',
      cronExpression: expression,
      nextRunAt: nextOccurrence({ scheduleType: 'custom', cronExpression: expression, timezone, from: now }),
      confidence: 0.95,
    };
  }

  const days = detectWeekdays(lower);
  if (days.length > 0 && /\bevery\b|\bweekly\b|\beach\b/.test(lower)) {
    const expression = `${days.join(',')} ${clockText(clock)}`;
    return {
      scheduleType: 'weekly',
      cronExpression: expression,
      nextRunAt: nextOccurrence({ scheduleType: 'weekly', cronExpression: expression, timezone, from: now }),
      confidence: 0.9,
    };
  }

  // "every month" / "monthly" / "on the 15th" → monthly schedule.
  const monthlyDay = /\bon the (\d{1,2})(?:st|nd|rd|th)?\b/.exec(lower);
  if (/\bevery month\b|\bmonthly\b/.test(lower) || monthlyDay) {
    const day = monthlyDay ? Number(monthlyDay[1]) : 1;
    const expression = `${day} ${clockText(clock)}`;
    return {
      scheduleType: 'monthly',
      cronExpression: expression,
      nextRunAt: nextOccurrence({ scheduleType: 'monthly', cronExpression: expression, timezone, from: now }),
      confidence: monthlyDay ? 0.9 : 0.8,
    };
  }

  // "today at 8" / "tomorrow at 8" / "tonight" — one-time schedule.
  if (/\btoday\b|\btonight\b|\btomorrow\b/.test(lower)) {
    const local = zoneParts(now, timezone);
    const offsetDays = /\btomorrow\b/.test(lower) ? 1 : 0;
    const dayBase = new Date(Date.UTC(local.year, local.month - 1, local.day + offsetDays));
    let at = zonedTimeToUtc(
      dayBase.getUTCFullYear(),
      dayBase.getUTCMonth() + 1,
      dayBase.getUTCDate(),
      clock.hour,
      clock.minute,
      timezone,
    );
    if (at.getTime() <= now.getTime()) {
      at = new Date(at.getTime() + 86_400_000);
    }
    return { scheduleType: 'one_time', cronExpression: at.toISOString(), nextRunAt: at.toISOString(), confidence: 0.85 };
  }

  // "every day" / "daily" / "each morning" / a bare time — daily schedule.
  if (/\bevery day\b|\bdaily\b|\beach day\b|\bevery morning\b|\bevery evening\b/.test(lower) || detectClock(text)) {
    const expression = clockText(clock);
    return {
      scheduleType: 'daily',
      cronExpression: expression,
      nextRunAt: nextOccurrence({ scheduleType: 'daily', cronExpression: expression, timezone, from: now }),
      confidence: detectClock(text) ? 0.85 : 0.6,
    };
  }

  // Nothing time-like was said. A reminder defaults to tomorrow at 09:00
  // rather than pretending the sentence named a schedule.
  const local = zoneParts(now, timezone);
  const dayBase = new Date(Date.UTC(local.year, local.month - 1, local.day + 1));
  const at = zonedTimeToUtc(
    dayBase.getUTCFullYear(),
    dayBase.getUTCMonth() + 1,
    dayBase.getUTCDate(),
    9,
    0,
    timezone,
  );
  return {
    scheduleType: 'one_time',
    cronExpression: at.toISOString(),
    nextRunAt: at.toISOString(),
    confidence: 0.4,
  };
}

const SCHEDULE_PHRASES = [
  /\bevery\s+(?:weekday|day|month|monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tue|wed|thu|fri|sat|sun)[^,.;]*$/i,
  /\b(?:daily|weekly|monthly|each morning|each evening|every morning|every evening)\b[^,.;]*$/i,
  /\b(?:at|by)\s+\d{1,2}(?::\d{2})?\s*(?:am|pm)?\b[^,.;]*$/i,
  /\bin\s+\d{1,3}\s*(?:minutes?|hours?|days?)\b[^,.;]*$/i,
];

function titleFrom(text: string): string {
  let title = text.trim();
  title = title.replace(/^(?:please\s+)?(?:remind me to|remind me|ingatkan saya untuk|ingatkan saya|ingatkan)\s+/i, '');
  for (const phrase of SCHEDULE_PHRASES) {
    const next = title.replace(phrase, '').trim();
    if (next !== '' && next.length >= 4) title = next;
  }
  title = title.replace(/\s+/g, ' ').replace(/[,.;:]+$/, '').trim();
  if (title === '') title = 'Scheduled reminder';
  const capped = title.length > 80 ? `${title.slice(0, 77).trimEnd()}…` : title;
  return capped.charAt(0).toUpperCase() + capped.slice(1);
}

/** Parses one natural-language sentence into a reviewable task draft. */
export function parseTaskPrompt(
  text: string,
  options: { now?: Date; timezone?: string } = {},
): TaskDraft {
  const prompt = String(text ?? '').trim();
  const now = options.now ?? new Date();
  const timezone = detectTimeZone(prompt, options.timezone ?? 'UTC');
  const schedule = scheduleFrom(prompt, timezone, now);
  const url = /\bhttps?:\/\/[^\s)]+/i.exec(prompt);
  const kind = detectKind(prompt);

  const draft: TaskDraft = {
    title: titleFrom(prompt),
    prompt,
    scheduleType: schedule.scheduleType,
    cronExpression: schedule.cronExpression,
    timezone,
    taskKind: kind,
    nextRunAt: schedule.nextRunAt,
    confidence: schedule.confidence,
  };
  // A monitor without a URL cannot do anything, so the parser says so by
  // returning the reminder archetype instead of a broken monitor.
  if (url) {
    draft.sourceUrl = url[0];
    draft.taskKind = 'source_monitoring';
  } else if (kind === 'source_monitoring') {
    draft.taskKind = 'reminder';
  }
  return draft;
}
