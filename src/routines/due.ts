import type { Routine } from '../../shared/contracts/routine.ts';
import { nextOccurrences } from './schedule.ts';

const MINUTE = 60_000;
/** A downtime range is summarized; only its latest eligible occurrence can run.
 * At most 1,441 wall minutes are resolved, even after a months-long outage. */
export function dueWindow(routine: Routine, now: number) {
  const first = Date.parse(routine.nextRunAt ?? ''),
    clock = new Date(now).getTime();
  if (!Number.isFinite(clock)) throw new Error('Invalid scheduler time');
  if (!Number.isFinite(first) || first > clock) return null;
  const next = nextOccurrences(routine, { after: clock, count: 1 })[0];
  const window = routine.misfire === 'run_latest' ? 24 * 60 * MINUTE : 5 * MINUTE;
  let cursor = Math.max(first - 1, clock - window - 1),
    latest = null;
  for (let i = 0; i < 1442; i++) {
    const candidate = nextOccurrences(routine, { after: cursor, count: 1 })[0],
      at = Date.parse(candidate.scheduledAt);
    if (at > clock) break;
    latest = candidate;
    cursor = at;
  }
  // Preserve a due cursor in a repeated DST hour, where the next-occurrence
  // resolver correctly refuses to return that wall time a second time.
  if (!latest && first >= clock - window)
    latest = {
      scheduledAt: routine.nextRunAt!,
      localTime: routine.nextLocalTime ?? '',
      timeZone: routine.timeZone,
    };
  return {
    latest,
    next,
    skipped:
      first < (latest ? Date.parse(latest.scheduledAt) : Date.parse(next.scheduledAt))
        ? {
            scheduledAt: routine.nextRunAt!,
            localTime: routine.nextLocalTime ?? '',
            timeZone: routine.timeZone,
            skippedThrough: latest?.scheduledAt || new Date(clock).toISOString(),
          }
        : null,
  };
}
