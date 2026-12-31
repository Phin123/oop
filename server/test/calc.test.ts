import assert from 'node:assert/strict';
import { test } from 'node:test';
import { afterQuietHours, nextReminder, type Preferences, type Schedule, tomorrow } from '../src/reminders/calc.ts';

const prefs = (p: Partial<Preferences> = {}): Preferences => ({
  timezone: 'Africa/Accra', default_local_time: '09:00:00', quiet_hours_start: '22:00:00', quiet_hours_end: '07:00:00', paused_until: null, ...p,
});
const schedule = (s: Partial<Schedule>): Schedule => ({
  frequency: 'daily', interval_minutes: null, local_time: '09:00:00', weekdays: null, once_at: null, snoozed_until: null,
  reminder_count: 0, max_reminders: null, is_enabled: true, ignore_quiet_hours: false, ...s,
});
const hourly = (s: Partial<Schedule> = {}) => schedule({ frequency: 'interval', interval_minutes: 60, local_time: null, ...s });
const at = (iso: string) => new Date(iso);
const next = (s: Schedule, p: Preferences, now: string, anchor?: string) => nextReminder(s, p, at(now), anchor ? at(anchor) : undefined)?.toISOString();

test('interval: one step after now when first set', () => {
  assert.equal(next(hourly(), prefs(), '2027-01-04T10:20:00Z'), '2027-01-04T11:20:00.000Z');
});
test('interval: counts from the reminder that fired, so a late worker causes no drift', () => {
  assert.equal(next(hourly(), prefs(), '2027-01-04T11:20:14Z', '2027-01-04T11:20:00Z'), '2027-01-04T12:20:00.000Z');
});
test('interval: after an outage there is one next reminder, not a backlog', () => {
  assert.equal(next(hourly(), prefs(), '2027-01-04T15:50:00Z', '2027-01-04T10:20:00Z'), '2027-01-04T16:20:00.000Z');
});
test('interval: an anchor in the future never pushes the reminder more than one step away', () => {
  assert.equal(next(hourly(), prefs(), '2027-01-04T10:00:00Z', '2027-01-04T15:30:00Z'), '2027-01-04T10:30:00.000Z');
});
test('every supported interval', () => {
  for (const hours of [1, 2, 4, 6]) {
    assert.equal(next(hourly({ interval_minutes: hours * 60 }), prefs(), '2027-01-04T08:00:00Z'), at(`2027-01-04T${String(8 + hours).padStart(2, '0')}:00:00Z`).toISOString());
  }
});

test('quiet hours across midnight hold a reminder until the morning', () => {
  assert.equal(next(hourly(), prefs(), '2027-01-04T21:30:00Z'), '2027-01-05T07:00:00.000Z');
  assert.equal(afterQuietHours(at('2027-01-05T03:00:00Z'), prefs()).toISOString(), '2027-01-05T07:00:00.000Z');
});
test('quiet hours start inclusive, end exclusive', () => {
  assert.equal(afterQuietHours(at('2027-01-04T22:00:00Z'), prefs()).toISOString(), '2027-01-05T07:00:00.000Z');
  assert.equal(afterQuietHours(at('2027-01-04T07:00:00Z'), prefs()).toISOString(), '2027-01-04T07:00:00.000Z');
  assert.equal(afterQuietHours(at('2027-01-04T21:59:59Z'), prefs()).toISOString(), '2027-01-04T21:59:59.000Z');
});
test('quiet hours within one day', () => {
  const siesta = prefs({ quiet_hours_start: '13:00', quiet_hours_end: '15:00' });
  assert.equal(afterQuietHours(at('2027-01-04T14:00:00Z'), siesta).toISOString(), '2027-01-04T15:00:00.000Z');
  assert.equal(afterQuietHours(at('2027-01-04T23:00:00Z'), siesta).toISOString(), '2027-01-04T23:00:00.000Z');
});
test('an item can ignore quiet hours, and quiet hours can be off', () => {
  assert.equal(next(hourly({ ignore_quiet_hours: true }), prefs(), '2027-01-04T21:30:00Z'), '2027-01-04T22:30:00.000Z');
  assert.equal(next(hourly(), prefs({ quiet_hours_start: null, quiet_hours_end: null }), '2027-01-04T21:30:00Z'), '2027-01-04T22:30:00.000Z');
});

test('daily: today if still to come, otherwise tomorrow', () => {
  assert.equal(next(schedule({}), prefs(), '2027-01-04T08:00:00Z'), '2027-01-04T09:00:00.000Z');
  assert.equal(next(schedule({}), prefs(), '2027-01-04T09:00:00Z'), '2027-01-05T09:00:00.000Z');
});
test('daily: 09:00 stays 09:00 when the clocks change', () => {
  const ny = prefs({ timezone: 'America/New_York' });
  assert.equal(next(schedule({}), ny, '2027-03-13T15:00:00Z'), '2027-03-14T13:00:00.000Z'); // spring forward
  assert.equal(next(schedule({}), ny, '2027-03-12T15:00:00Z'), '2027-03-13T14:00:00.000Z');
  assert.equal(next(schedule({}), ny, '2027-11-06T15:00:00Z'), '2027-11-07T14:00:00.000Z'); // fall back
});
test('daily: a time skipped by the clock change still fires that day, and a repeated one fires once', () => {
  const ny = prefs({ timezone: 'America/New_York', quiet_hours_start: null, quiet_hours_end: null });
  assert.equal(next(schedule({ local_time: '02:30' }), ny, '2027-03-14T05:00:00Z'), '2027-03-14T07:30:00.000Z');
  const first = next(schedule({ local_time: '01:30' }), ny, '2027-11-07T04:30:00Z')!;
  assert.equal(first, '2027-11-07T05:30:00.000Z');
  assert.equal(next(schedule({ local_time: '01:30' }), ny, first), '2027-11-08T06:30:00.000Z');
});
test('daily: uses the local date, not the UTC date', () => {
  assert.equal(next(schedule({}), prefs({ timezone: 'Pacific/Auckland' }), '2027-06-30T20:00:00Z'), '2027-06-30T21:00:00.000Z');
});

test('weekly: chosen weekdays only', () => {
  const s = schedule({ frequency: 'weekly', weekdays: [1, 4] }); // Monday, Thursday
  assert.equal(next(s, prefs(), '2027-01-04T10:00:00Z'), '2027-01-07T09:00:00.000Z');
  assert.equal(next(s, prefs(), '2027-01-07T10:00:00Z'), '2027-01-11T09:00:00.000Z');
  assert.equal(next(schedule({ frequency: 'weekly', weekdays: [1] }), prefs(), '2027-01-04T09:00:00Z'), '2027-01-11T09:00:00.000Z');
});

test('once: at the chosen moment, then daily at that local time', () => {
  const s = schedule({ frequency: 'once', once_at: '2027-02-01T14:30:00Z', local_time: null });
  assert.equal(next(s, prefs(), '2027-01-04T10:00:00Z'), '2027-02-01T14:30:00.000Z');
  assert.equal(next(s, prefs(), '2027-02-01T14:30:05Z'), '2027-02-02T14:30:00.000Z');
});

test('snooze replaces the next reminder, and an expired snooze is ignored', () => {
  assert.equal(next(schedule({ snoozed_until: '2027-01-04T18:00:00Z' }), prefs(), '2027-01-04T10:00:00Z'), '2027-01-04T18:00:00.000Z');
  assert.equal(next(schedule({ snoozed_until: '2027-01-04T18:00:00Z' }), prefs(), '2027-01-04T19:00:00Z'), '2027-01-05T09:00:00.000Z');
});
test('snooze into quiet hours waits for the morning', () => {
  assert.equal(next(schedule({ snoozed_until: '2027-01-04T23:00:00Z' }), prefs(), '2027-01-04T21:00:00Z'), '2027-01-05T07:00:00.000Z');
});
test('snooze until tomorrow uses the usual reminder time', () => {
  assert.equal(tomorrow(at('2027-01-04T10:00:00Z'), prefs()).toISOString(), '2027-01-05T09:00:00.000Z');
});

test('paused: resumes at the first normal time after the pause', () => {
  assert.equal(next(schedule({}), prefs({ paused_until: '2027-01-08T12:00:00Z' }), '2027-01-04T10:00:00Z'), '2027-01-09T09:00:00.000Z');
});
test('off, or used up: no next reminder', () => {
  assert.equal(next(schedule({ is_enabled: false }), prefs(), '2027-01-04T10:00:00Z'), undefined);
  assert.equal(next(schedule({ max_reminders: 3, reminder_count: 3 }), prefs(), '2027-01-04T10:00:00Z'), undefined);
});

test('always in the future and never in quiet hours, whatever the combination', () => {
  const zones = ['UTC', 'America/New_York', 'Asia/Kathmandu', 'Pacific/Apia', 'Europe/London', 'America/Sao_Paulo', 'Australia/Lord_Howe'];
  let seed = 7;
  const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
  const clock = () => `${String(random(24)).padStart(2, '0')}:${String(random(60)).padStart(2, '0')}`;
  for (let i = 0; i < 20_000; i++) {
    const now = new Date(Date.UTC(2027, 0, 1) + random(365 * 24 * 60) * 60_000);
    const p = prefs({ timezone: zones[random(zones.length)]!, quiet_hours_start: clock(), quiet_hours_end: clock() });
    if (p.quiet_hours_start === p.quiet_hours_end) continue;
    const s = [hourly({ interval_minutes: 15 + random(600) }), schedule({ local_time: clock() }),
      schedule({ frequency: 'weekly', local_time: clock(), weekdays: [1 + random(7)] }),
      schedule({ frequency: 'once', once_at: new Date(now.getTime() + (random(2000) - 1000) * 60_000).toISOString() })][random(4)]!;
    const result = nextReminder(s, p, now, new Date(now.getTime() - random(10_000) * 60_000))!;
    const context = JSON.stringify({ now, p, s, result });
    assert.ok(result > now, context);
    assert.equal(afterQuietHours(result, p).getTime(), result.getTime(), context);
    assert.ok(result.getTime() - now.getTime() < 9 * 86_400_000, context);
  }
});
