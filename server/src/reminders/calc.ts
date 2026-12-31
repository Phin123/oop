/**
 * Works out when an item should next remind its user. Pure: no database and no clock,
 * so every rule can be tested directly.
 */
import { DateTime } from 'luxon';

export interface Schedule {
  frequency: 'interval' | 'daily' | 'weekly' | 'once';
  interval_minutes: number | null;
  local_time: string | null; // "HH:MM" or "HH:MM:SS"
  weekdays: number[] | null; // 1 = Monday ... 7 = Sunday
  once_at: string | null;
  snoozed_until: string | null;
  reminder_count: number;
  max_reminders: number | null;
  is_enabled: boolean;
  ignore_quiet_hours: boolean;
}

export interface Preferences {
  timezone: string;
  default_local_time: string;
  quiet_hours_start: string | null;
  quiet_hours_end: string | null;
  paused_until: string | null;
}

type Quiet = Pick<Preferences, 'timezone' | 'quiet_hours_start' | 'quiet_hours_end'>;

const local = (at: Date, timezone: string) => DateTime.fromJSDate(at, { zone: timezone });

function atTime(day: DateTime, time: string): DateTime {
  const [hour, minute] = time.split(':').map(Number);
  return day.set({ hour, minute, second: 0, millisecond: 0 });
}

/** First time after `after` that is `time` on the user's clock, on an allowed weekday. */
function nextLocalTime(after: Date, timezone: string, time: string, weekdays?: number[] | null): Date {
  const from = local(after, timezone);
  for (let i = 0; i <= 8; i++) {
    const day = from.startOf('day').plus({ days: i });
    const candidate = atTime(day, time);
    if (candidate.toMillis() > after.getTime() && (!weekdays || weekdays.includes(day.weekday))) {
      return candidate.toJSDate();
    }
  }
  throw new Error('No matching day: weekdays is empty');
}

/** If `at` is inside quiet hours, the moment they end; otherwise `at`. */
export function afterQuietHours(at: Date, prefs: Quiet): Date {
  const { quiet_hours_start: start, quiet_hours_end: end } = prefs;
  if (!start || !end) return at;
  const now = local(at, prefs.timezone);
  const clock = now.toFormat('HH:mm:ss');
  const [s, e] = [start.padEnd(8, ':00'), end.padEnd(8, ':00')];
  const overnight = s > e;
  const quiet = overnight ? clock >= s || clock < e : clock >= s && clock < e;
  if (!quiet) return at;
  const day = overnight && clock >= s ? now.startOf('day').plus({ days: 1 }) : now.startOf('day');
  return atTime(day, end).toJSDate();
}

/**
 * @param anchor The moment interval reminders are counted from (usually the reminder that just
 *   fired), so they do not drift when the worker runs a little late. Missed moments are skipped.
 */
export function nextReminder(s: Schedule, prefs: Preferences, now: Date, anchor: Date = now): Date | null {
  if (!s.is_enabled || (s.max_reminders !== null && s.reminder_count >= s.max_reminders)) return null;

  const pausedUntil = prefs.paused_until ? new Date(prefs.paused_until) : now;
  const start = pausedUntil > now ? pausedUntil : now;

  let next: Date;
  const snoozed = s.snoozed_until ? new Date(s.snoozed_until) : null;
  if (snoozed && snoozed > now) {
    next = snoozed > start ? snoozed : start;
  } else {
    switch (s.frequency) {
      case 'interval': {
        const step = s.interval_minutes! * 60_000;
        const steps = Math.floor((start.getTime() - anchor.getTime()) / step) + 1;
        next = new Date(anchor.getTime() + steps * step);
        break;
      }
      case 'daily':
        next = nextLocalTime(start, prefs.timezone, s.local_time!);
        break;
      case 'weekly':
        next = nextLocalTime(start, prefs.timezone, s.local_time!, s.weekdays);
        break;
      case 'once': {
        // Once the chosen moment has passed, remind daily at that time until the user acts.
        const chosen = new Date(s.once_at!);
        next = chosen > start ? chosen
          : nextLocalTime(start, prefs.timezone, local(chosen, prefs.timezone).toFormat('HH:mm'));
        break;
      }
    }
  }
  return s.ignore_quiet_hours ? next : afterQuietHours(next, prefs);
}

export const startOfLocalDay = (now: Date, timezone: string) => local(now, timezone).startOf('day').toJSDate();

/** Tomorrow at the user's usual reminder time: used for "snooze until tomorrow" and the daily limit. */
export function tomorrow(now: Date, prefs: Preferences): Date {
  const day = local(now, prefs.timezone).startOf('day').plus({ days: 1 });
  return afterQuietHours(atTime(day, prefs.default_local_time).toJSDate(), prefs);
}
