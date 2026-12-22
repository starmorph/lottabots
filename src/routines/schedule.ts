import { record } from '../../shared/contracts/validation.ts';
import { CronExpressionParser } from 'cron-parser';

const HOUR = 3_600_000;
const DATE_OPTIONS: Intl.DateTimeFormatOptions = {
  calendar: 'iso8601',
  numberingSystem: 'latn',
  hourCycle: 'h23',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
};

function formatter(timeZone: unknown) {
  if (typeof timeZone !== 'string' || timeZone.length > 100 || /^[+-]/.test(timeZone)) {
    throw new Error('Choose an IANA timezone');
  }
  try {
    return new Intl.DateTimeFormat('en-GB', { ...DATE_OPTIONS, timeZone });
  } catch {
    throw new Error('Choose an IANA timezone');
  }
}

function instant(value: unknown) {
  // Do not let a server's local timezone interpret a bare date/time string.
  if (
    !(value instanceof Date) &&
    typeof value !== 'number' &&
    !(typeof value === 'string' && /T.*(?:Z|[+-]\d{2}:\d{2})$/.test(value))
  ) {
    throw new Error('An explicit timestamp with timezone is required');
  }
  const ms = new Date(value).getTime();
  if (
    !Number.isFinite(ms) ||
    new Date(ms).getUTCFullYear() < 2000 ||
    new Date(ms).getUTCFullYear() > 2100
  ) {
    throw new Error('Timestamp must be between 2000 and 2100');
  }
  return ms;
}

function wallTime(ms: number, format: Intl.DateTimeFormat) {
  const p = Object.fromEntries(format.formatToParts(ms).map(({ type, value }) => [type, value]));
  return Date.UTC(
    Number(p.year),
    Number(p.month) - 1,
    Number(p.day),
    Number(p.hour),
    Number(p.minute),
    Number(p.second),
  );
}

export function normalizeSchedule(value: unknown) {
  const input = record(value);
  if (!input || typeof input.expression !== 'string' || input.expression.length > 120) {
    throw new Error('A five-field cron expression is required');
  }
  const fields = input.expression.trim().split(/\s+/);
  // Deliberately support the standard numeric subset. No random H, aliases,
  // seconds or parser-specific operators; never silently reinterpret input.
  if (fields.length !== 5 || fields.some((field) => !/^[\d*,/-]+$/.test(field))) {
    throw new Error('Use five numeric cron fields with *, comma, range or step');
  }
  const expression = fields.join(' ');
  CronExpressionParser.parse(`0 ${expression}`, {
    strict: true,
    tz: 'UTC',
    currentDate: '2000-01-01T00:00:00Z',
  });
  const format = formatter(input.timeZone);
  return { expression, timeZone: format.resolvedOptions().timeZone };
}

/**
 * Resolve wall-clock candidates before mapping them to UTC. This avoids the
 * parser shifting a missing 02:30 to 03:30. A fold selects only the earlier UTC
 * instant, even when a preview begins during the second occurrence of the hour.
 */
function earlierInstant(wall: number, format: Intl.DateTimeFormat) {
  const offsets = new Set<number>();
  // Include offsets on both sides of DST and whole-day date-line transitions.
  for (let hours = -48; hours <= 48; hours += 12) {
    const sample = wall + hours * HOUR;
    offsets.add(wallTime(sample, format) - sample);
  }
  const matches = [...offsets]
    .map((offset) => wall - offset)
    .filter((ms) => wallTime(ms, format) === wall);
  return matches.length ? Math.min(...matches) : null;
}

/** Pure preview/resolver. No dispatch, timers, database, network or default clock. */
export function nextOccurrences(
  input: unknown,
  { after, count = 5 }: { after?: string | number | Date; count?: number } = {},
) {
  if (!Number.isInteger(count) || count < 1 || count > 20)
    throw new Error('Preview count must be 1–20');
  const schedule = normalizeSchedule(input),
    cursor = instant(after),
    format = formatter(schedule.timeZone);
  const interval = CronExpressionParser.parse(`0 ${schedule.expression}`, {
    strict: true,
    tz: 'UTC',
    currentDate: new Date(wallTime(cursor, format)),
    endDate: '2100-12-31T23:59:59Z',
  });
  const result = [];
  // An entire skipped local day can contain 1,440 minute-level occurrences.
  // Bound work for invalid/impossible requests rather than looping forever.
  for (let attempt = 0; attempt < 3000 && result.length < count; attempt++) {
    const wall = interval.next().getTime();
    const utc = earlierInstant(wall, format);
    if (utc === null || utc <= cursor) continue;
    result.push({
      scheduledAt: new Date(utc).toISOString(),
      localTime: new Date(wall).toISOString().slice(0, 19),
      timeZone: schedule.timeZone,
    });
  }
  if (result.length !== count) throw new Error('Could not resolve enough schedule occurrences');
  return result;
}

export function occurrenceKey(
  routineId: string,
  scheduleVersion: number,
  scheduledAt: string | number | Date,
) {
  if (typeof routineId !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(routineId))
    throw new Error('Invalid routine ID');
  if (!Number.isSafeInteger(scheduleVersion) || scheduleVersion < 1)
    throw new Error('Invalid schedule version');
  const ms = instant(scheduledAt);
  if (ms % 60_000) throw new Error('Occurrence must be on a minute boundary');
  return `${routineId}:${scheduleVersion}:${new Date(ms).toISOString()}`;
}

/** One occurrence's eligibility, not a catch-up loop or an enqueue guarantee. */
export function occurrenceDecision({
  scheduledAt,
  now,
  paused = false,
  overlapping = false,
  misfire = 'skip',
}: {
  scheduledAt: string | number | Date;
  now: string | number | Date;
  paused?: boolean;
  overlapping?: boolean;
  misfire?: string;
}) {
  if (!['skip', 'run_latest'].includes(misfire)) throw new Error('Unsupported misfire policy');
  if (typeof paused !== 'boolean' || typeof overlapping !== 'boolean')
    throw new Error('Invalid routine state');
  const age = instant(now) - instant(scheduledAt);
  if (paused) return 'paused';
  if (age < 0) return 'not_due';
  if (overlapping) return 'skipped_overlap';
  if (age <= 5 * 60_000) return 'enqueue';
  if (misfire === 'run_latest' && age <= 24 * HOUR) return 'eligible_latest';
  return 'skipped_misfire';
}
