/**
 * Timezone-accurate schedule maths for server-side tasks (Section 7.1).
 *
 * A scheduled task is stored as a schedule type plus a compact expression and
 * an IANA timezone. `next_run_at` is always an ISO UTC instant, so the worker
 * can compare it with `now` without knowing anything about the user's zone.
 *
 * The conversion is done with `Intl.DateTimeFormat` rather than a date library:
 * the runtimes this project targets (Node 22+, Workers) all ship full ICU data,
 * and a fixed-offset guess would silently drift by an hour across a DST change.
 *
 * Expression grammar, by type:
 *   one_time  ISO-8601 instant              2026-11-27T09:00:00.000Z
 *   daily     HH:MM                         20:00
 *   weekly    DAY[,DAY] HH:MM               mon,wed,fri 08:30 / 1,3,5 08:30
 *   monthly   DOM[,DOM] HH:MM               1 09:00 / 1,15 09:00
 *   custom    five-field cron               0 20 * * 1-5
 *             or an interval               every:30  (minutes)
 */

export type ScheduleType = 'one_time' | 'daily' | 'weekly' | 'monthly' | 'custom';

export const SCHEDULE_TYPES: readonly ScheduleType[] = [
  'one_time',
  'daily',
  'weekly',
  'monthly',
  'custom',
];

const WEEKDAY_NAMES = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const;

export function isValidTimeZone(timeZone: string): boolean {
  if (typeof timeZone !== 'string' || timeZone.trim() === '') return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone }).format(new Date());
    return true;
  } catch {
    return false;
  }
}

interface ZoneParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

/** Wall-clock fields of `date` in `timeZone`. */
export function zoneParts(date: Date, timeZone: string): ZoneParts {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
  const values: Record<string, string> = {};
  for (const part of formatter.formatToParts(date)) {
    if (part.type !== 'literal') values[part.type] = part.value;
  }
  // `hour12: false` can still render midnight as 24 in some ICU versions.
  const hour = Number(values['hour'] ?? '0') % 24;
  return {
    year: Number(values['year'] ?? '1970'),
    month: Number(values['month'] ?? '1'),
    day: Number(values['day'] ?? '1'),
    hour,
    minute: Number(values['minute'] ?? '0'),
    second: Number(values['second'] ?? '0'),
  };
}

/** The UTC instant for a wall-clock time in `timeZone`. */
export function zonedTimeToUtc(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string,
): Date {
  const target = Date.UTC(year, month - 1, day, hour, minute, 0);
  let instant = target;
  // Two passes settle the offset even when the guess lands on the other side
  // of a DST transition; the third is a no-op in every normal case.
  for (let pass = 0; pass < 3; pass += 1) {
    const local = zoneParts(new Date(instant), timeZone);
    const asIfUtc = Date.UTC(
      local.year,
      local.month - 1,
      local.day,
      local.hour,
      local.minute,
      local.second,
    );
    instant = target - (asIfUtc - instant);
  }
  return new Date(instant);
}

/** Local `HH:MM` for a Date in a zone, used by quiet hours. */
export function localTimeOf(date: Date, timeZone: string): string {
  const parts = zoneParts(date, timeZone);
  return `${String(parts.hour).padStart(2, '0')}:${String(parts.minute).padStart(2, '0')}`;
}

function parseClock(raw: string): { hour: number; minute: number } | null {
  const match = /^(\d{1,2}):(\d{2})$/.exec(raw.trim());
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) return null;
  if (!Number.isInteger(minute) || minute < 0 || minute > 59) return null;
  return { hour, minute };
}

function parseDayList(raw: string): number[] | null {
  const days: number[] = [];
  for (const piece of raw.split(',')) {
    const token = piece.trim().toLowerCase();
    if (token === '') return null;
    let day = WEEKDAY_NAMES.indexOf(token as (typeof WEEKDAY_NAMES)[number]);
    if (day === -1 && /^[0-7]$/.test(token)) day = Number(token) % 7;
    if (day === -1) return null;
    if (!days.includes(day)) days.push(day);
  }
  return days.length > 0 ? days : null;
}

function parseNumberList(raw: string, min: number, max: number): number[] | null {
  const values: number[] = [];
  for (const piece of raw.split(',')) {
    const token = piece.trim();
    if (!/^\d+$/.test(token)) return null;
    const value = Number(token);
    if (value < min || value > max) return null;
    if (!values.includes(value)) values.push(value);
  }
  return values.length > 0 ? values : null;
}

/** One parsed cron field: the set of values it allows. */
function cronField(raw: string, min: number, max: number): Set<number> | null {
  const allowed = new Set<number>();
  for (const piece of raw.split(',')) {
    const token = piece.trim();
    if (token === '') return null;
    const [rangePart, stepPart] = token.split('/');
    const step = stepPart === undefined ? 1 : Number(stepPart);
    if (!Number.isInteger(step) || step < 1) return null;

    let start: number;
    let end: number;
    if (rangePart === '*') {
      start = min;
      end = max;
    } else if (rangePart !== undefined && rangePart.includes('-')) {
      const [a, b] = rangePart.split('-');
      start = Number(a);
      end = Number(b);
    } else {
      start = Number(rangePart);
      end = rangePart === String(start) && stepPart !== undefined ? max : start;
    }
    if (!Number.isInteger(start) || !Number.isInteger(end)) return null;
    if (start < min || end > max || start > end) return null;
    for (let value = start; value <= end; value += step) allowed.add(value);
  }
  return allowed.size > 0 ? allowed : null;
}

interface ParsedCron {
  minutes: Set<number>;
  hours: Set<number>;
  daysOfMonth: Set<number>;
  months: Set<number>;
  daysOfWeek: Set<number>;
  /** dom and dow are both restricted: cron semantics treat that as OR. */
  domRestricted: boolean;
  dowRestricted: boolean;
}

function parseCron(expression: string): ParsedCron | null {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) return null;
  const [minuteRaw, hourRaw, domRaw, monthRaw, dowRaw] = fields as [
    string,
    string,
    string,
    string,
    string,
  ];
  const minutes = cronField(minuteRaw, 0, 59);
  const hours = cronField(hourRaw, 0, 23);
  const daysOfMonth = cronField(domRaw, 1, 31);
  const months = cronField(monthRaw, 1, 12);
  const rawDow = cronField(dowRaw, 0, 7);
  if (!minutes || !hours || !daysOfMonth || !months || !rawDow) return null;
  const daysOfWeek = new Set([...rawDow].map((day) => (day === 7 ? 0 : day)));
  return {
    minutes,
    hours,
    daysOfMonth,
    months,
    daysOfWeek,
    domRestricted: domRaw.trim() !== '*',
    dowRestricted: dowRaw.trim() !== '*',
  };
}

function cronMatches(cron: ParsedCron, date: Date, timeZone: string): boolean {
  const parts = zoneParts(date, timeZone);
  if (!cron.minutes.has(parts.minute)) return false;
  if (!cron.hours.has(parts.hour)) return false;
  if (!cron.months.has(parts.month)) return false;
  const dow = new Date(Date.UTC(parts.year, parts.month - 1, parts.day)).getUTCDay();
  const domMatch = cron.daysOfMonth.has(parts.day);
  const dowMatch = cron.daysOfWeek.has(dow);
  if (cron.domRestricted && cron.dowRestricted) return domMatch || dowMatch;
  return domMatch && dowMatch;
}

/** Human-readable validation error, or null when the schedule is usable. */
export function validateSchedule(input: {
  scheduleType: ScheduleType;
  cronExpression?: string | null;
  timezone: string;
  from?: Date;
}): string | null {
  if (!SCHEDULE_TYPES.includes(input.scheduleType)) {
    return `"scheduleType" must be one of ${SCHEDULE_TYPES.join(', ')}`;
  }
  if (!isValidTimeZone(input.timezone)) return '"timezone" must be a valid IANA timezone';
  const expression = (input.cronExpression ?? '').trim();
  const now = input.from ?? new Date();

  switch (input.scheduleType) {
    case 'one_time': {
      const at = Date.parse(expression);
      if (Number.isNaN(at)) return 'A one-time task needs an ISO date and time';
      if (at <= now.getTime()) return 'The scheduled time must be in the future';
      return null;
    }
    case 'daily': {
      if (!parseClock(expression)) return 'A daily task needs a time such as 20:00';
      return null;
    }
    case 'weekly': {
      const match = /^(.+?)\s+(\d{1,2}:\d{2})$/.exec(expression);
      if (!match || !parseDayList(match[1]!) || !parseClock(match[2]!)) {
        return 'A weekly task needs days and a time, e.g. "mon,wed 08:30"';
      }
      return null;
    }
    case 'monthly': {
      const match = /^(.+?)\s+(\d{1,2}:\d{2})$/.exec(expression);
      if (!match) {
        const clock = parseClock(expression);
        return clock ? null : 'A monthly task needs a day and a time, e.g. "1 09:00"';
      }
      if (!parseNumberList(match[1]!, 1, 31) || !parseClock(match[2]!)) {
        return 'A monthly task needs a day between 1 and 31 and a time, e.g. "1 09:00"';
      }
      return null;
    }
    case 'custom': {
      if (expression === '') return 'A custom task needs a cron expression or "every:<minutes>"';
      const interval = /^(?:every|interval):(\d+)$/i.exec(expression);
      if (interval) {
        const minutes = Number(interval[1]);
        if (!Number.isInteger(minutes) || minutes < 1) {
          return 'The interval must be at least one minute';
        }
        return null;
      }
      return parseCron(expression) === null
        ? 'A custom task needs a five-field cron expression or "every:<minutes>"'
        : null;
    }
    default:
      return 'Unknown schedule type';
  }
}

/**
 * The next UTC instant this schedule fires strictly after `from`.
 * Returns null for a one-time task whose moment has already passed.
 */
export function nextOccurrence(input: {
  scheduleType: ScheduleType;
  cronExpression?: string | null;
  timezone: string;
  from?: Date;
}): string | null {
  const from = input.from ?? new Date();
  const expression = (input.cronExpression ?? '').trim();
  const timeZone = input.timezone;

  if (validateSchedule({ ...input, from: new Date(0) }) !== null) return null;

  if (input.scheduleType === 'one_time') {
    const at = Date.parse(expression);
    return at > from.getTime() ? new Date(at).toISOString() : null;
  }

  const local = zoneParts(from, timeZone);
  const baseDay = new Date(Date.UTC(local.year, local.month - 1, local.day));

  if (input.scheduleType === 'daily') {
    const clock = parseClock(expression)!;
    for (let add = 0; add <= 2; add += 1) {
      const day = new Date(baseDay.getTime() + add * 86_400_000);
      const candidate = zonedTimeToUtc(
        day.getUTCFullYear(),
        day.getUTCMonth() + 1,
        day.getUTCDate(),
        clock.hour,
        clock.minute,
        timeZone,
      );
      if (candidate.getTime() > from.getTime()) return candidate.toISOString();
    }
    return null;
  }

  if (input.scheduleType === 'weekly') {
    const match = /^(.+?)\s+(\d{1,2}:\d{2})$/.exec(expression)!;
    const days = parseDayList(match[1]!)!;
    const clock = parseClock(match[2]!)!;
    for (let add = 0; add <= 14; add += 1) {
      const day = new Date(baseDay.getTime() + add * 86_400_000);
      const dow = day.getUTCDay();
      if (!days.includes(dow)) continue;
      const candidate = zonedTimeToUtc(
        day.getUTCFullYear(),
        day.getUTCMonth() + 1,
        day.getUTCDate(),
        clock.hour,
        clock.minute,
        timeZone,
      );
      if (candidate.getTime() > from.getTime()) return candidate.toISOString();
    }
    return null;
  }

  if (input.scheduleType === 'monthly') {
    const match = /^(.+?)\s+(\d{1,2}:\d{2})$/.exec(expression);
    const days = match ? parseNumberList(match[1]!, 1, 31)! : [1];
    const clock = parseClock((match ? match[2] : expression)!)!;
    for (let monthOffset = 0; monthOffset <= 24; monthOffset += 1) {
      const monthStart = new Date(
        Date.UTC(local.year, local.month - 1 + monthOffset, 1),
      );
      const year = monthStart.getUTCFullYear();
      const month = monthStart.getUTCMonth() + 1;
      const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
      for (const day of days) {
        if (day > daysInMonth) continue;
        const candidate = zonedTimeToUtc(year, month, day, clock.hour, clock.minute, timeZone);
        if (candidate.getTime() > from.getTime()) return candidate.toISOString();
      }
    }
    return null;
  }

  // custom
  const interval = /^(?:every|interval):(\d+)$/i.exec(expression);
  if (interval) {
    const minutes = Number(interval[1]);
    return new Date(from.getTime() + minutes * 60_000).toISOString();
  }

  const cron = parseCron(expression)!;
  // A one-minute walk is exact and simple; the cap keeps a never-matching
  // expression from spinning: a year is far beyond any useful schedule.
  const limit = from.getTime() + 366 * 86_400_000;
  let cursor = new Date(Math.floor(from.getTime() / 60_000) * 60_000 + 60_000);
  while (cursor.getTime() <= limit) {
    if (cronMatches(cron, cursor, timeZone)) return cursor.toISOString();
    cursor = new Date(cursor.getTime() + 60_000);
  }
  return null;
}
