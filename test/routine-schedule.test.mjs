import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeSchedule, nextOccurrences, occurrenceKey, occurrenceDecision } from '../src/routines/schedule.ts';

const daily = { expression: '30 2 * * *', timeZone: 'Europe/Paris' };
const times = (schedule, after, count = 2) => nextOccurrences(schedule, { after, count }).map(r => r.scheduledAt);

test('five-field numeric schedules require a timezone and reject ambiguous or unsupported input', () => {
  assert.deepEqual(normalizeSchedule({ expression: '  */15   9-17 * * 1-5 ', timeZone: 'UTC' }), {
    expression: '*/15 9-17 * * 1-5', timeZone: 'UTC',
  });
  for (const expression of ['', '* * * * * *', '@daily', 'H * * * *', '0 9 * * MON', '61 * * * *', '0 0 1 * 1']) {
    assert.throws(() => normalizeSchedule({ expression, timeZone: 'UTC' }));
  }
  for (const timeZone of [undefined, '', 'Wrong/Zone', '+01:00']) {
    assert.throws(() => normalizeSchedule({ expression: '0 9 * * *', timeZone }));
  }
});

test('preview is strictly after the supplied instant and preserves local time', () => {
  const result = nextOccurrences({ expression: '0 9 * * 1-5', timeZone: 'Europe/Paris' }, { after: '2026-11-06T08:00:00Z', count: 1 });
  assert.deepEqual(result, [{ scheduledAt: '2026-11-09T08:00:00.000Z', localTime: '2026-11-09T09:00:00', timeZone: 'Europe/Paris' }]);
  assert.throws(() => nextOccurrences(daily, { after: '2026-11-09T09:00:00' }));
  assert.throws(() => nextOccurrences(daily, { after: '2026-11-09T09:00:00Z', count: 0 }));
});

test('Paris spring transition skips nonexistent local times without shifting the task', () => {
  assert.deepEqual(times(daily, '2026-03-28T01:30:00Z'), ['2026-03-30T00:30:00.000Z', '2026-03-31T00:30:00.000Z']);
});

test('Paris autumn transition runs once at the earlier instant, including restart in the repeated hour', () => {
  assert.deepEqual(times(daily, '2026-10-24T00:30:00Z'), ['2026-10-25T00:30:00.000Z', '2026-10-26T01:30:00.000Z']);
  for (const after of ['2026-10-25T00:30:00Z', '2026-10-25T01:00:00Z', '2026-10-25T01:15:00Z']) {
    assert.deepEqual(times(daily, after, 1), ['2026-10-26T01:30:00.000Z']);
  }
});

test('half-hour DST and non-DST fractional offsets resolve correctly', () => {
  assert.deepEqual(times({ expression: '15 2 * * *', timeZone: 'Australia/Lord_Howe' }, '2026-10-02T15:45:00Z'), [
    '2026-10-04T15:15:00.000Z', '2026-10-05T15:15:00.000Z',
  ]);
  assert.deepEqual(times({ expression: '0 9 * * *', timeZone: 'Asia/Kathmandu' }, '2026-11-10T00:00:00Z', 1), ['2026-11-10T03:15:00.000Z']);
});

test('month lengths and leap days are calendar-based, not fixed intervals', () => {
  assert.deepEqual(times({ expression: '0 9 31 * *', timeZone: 'UTC' }, '2026-01-31T09:00:00Z'), [
    '2026-03-31T09:00:00.000Z', '2026-05-31T09:00:00.000Z',
  ]);
  assert.deepEqual(times({ expression: '0 9 29 2 *', timeZone: 'UTC' }, '2026-11-10T00:00:00Z'), [
    '2028-02-29T09:00:00.000Z', '2032-02-29T09:00:00.000Z',
  ]);
});

test('occurrence keys normalize offsets and separate routine versions', () => {
  const a = occurrenceKey('routine_1', 1, '2026-11-10T09:00:00+01:00');
  assert.equal(a, occurrenceKey('routine_1', 1, '2026-11-10T08:00:00Z'));
  assert.notEqual(a, occurrenceKey('routine_1', 2, '2026-11-10T08:00:00Z'));
  assert.throws(() => occurrenceKey('routine_1', 1, '2026-11-10T08:00:01Z'));
});

test('misfire decisions bound catch-up and never override pause or overlap', () => {
  const at = { scheduledAt: '2026-11-10T08:00:00Z' };
  assert.equal(occurrenceDecision({ ...at, now: '2026-11-10T07:59:00Z' }), 'not_due');
  assert.equal(occurrenceDecision({ ...at, now: '2026-11-10T08:05:00Z' }), 'enqueue');
  assert.equal(occurrenceDecision({ ...at, now: '2026-11-10T08:05:01Z' }), 'skipped_misfire');
  assert.equal(occurrenceDecision({ ...at, now: '2026-11-10T09:00:00Z', misfire: 'run_latest' }), 'eligible_latest');
  assert.equal(occurrenceDecision({ ...at, now: '2026-11-11T08:00:01Z', misfire: 'run_latest' }), 'skipped_misfire');
  assert.equal(occurrenceDecision({ ...at, now: '2026-11-10T08:00:00Z', paused: true }), 'paused');
  assert.equal(occurrenceDecision({ ...at, now: '2026-11-10T08:00:00Z', overlapping: true }), 'skipped_overlap');
});
