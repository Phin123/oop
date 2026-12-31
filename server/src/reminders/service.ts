import { type Tx, logActivity, many, one } from '../db.ts';
import { ApiError } from '../errors.ts';
import type { ReminderInput, SnoozeInput } from '../schemas.ts';
import { nextReminder, type Preferences, type Schedule, tomorrow } from './calc.ts';

// Everything here needs server privileges and filters by user id itself.

export interface UserPreferences extends Preferences {
  user_id: string;
  default_frequency: 'interval' | 'daily';
  default_interval_minutes: number | null;
  daily_notification_limit: number;
  notification_enabled: boolean;
  ai_processing_consent_at: string | null;
}
export interface ScheduleRow extends Schedule {
  id: string;
  saved_item_id: string;
  user_id: string;
  next_reminder_at: string | null;
  last_reminder_at: string | null;
}

export async function getPreferences(tx: Tx, userId: string): Promise<UserPreferences> {
  return (await one<UserPreferences>(tx, 'select * from public.user_preferences where user_id = $1', [userId]))!;
}

export function defaultReminder(prefs: UserPreferences): ReminderInput {
  const options = { ignore_quiet_hours: false, max_reminders: null };
  return prefs.default_frequency === 'interval'
    ? { frequency: 'interval', every_minutes: prefs.default_interval_minutes!, ...options }
    : { frequency: 'daily', at: prefs.default_local_time.slice(0, 5), ...options };
}

export async function setReminder(tx: Tx, userId: string, itemId: string, input: ReminderInput, now: Date) {
  if (input.frequency === 'once' && new Date(input.at) <= now) {
    throw new ApiError(422, 'time_in_past', 'Choose a time in the future.');
  }
  const prefs = await getPreferences(tx, userId);
  const schedule: Schedule = {
    frequency: input.frequency,
    interval_minutes: input.frequency === 'interval' ? input.every_minutes : null,
    local_time: input.frequency === 'daily' || input.frequency === 'weekly' ? input.at : null,
    weekdays: input.frequency === 'weekly' ? [...new Set(input.weekdays)].sort() : null,
    once_at: input.frequency === 'once' ? input.at : null,
    snoozed_until: null, reminder_count: 0, max_reminders: input.max_reminders,
    is_enabled: true, ignore_quiet_hours: input.ignore_quiet_hours,
  };
  await tx.query(
    `insert into public.reminder_schedules as r (saved_item_id, user_id, frequency, interval_minutes, local_time,
       weekdays, once_at, max_reminders, ignore_quiet_hours, next_reminder_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     on conflict (saved_item_id) do update set frequency = excluded.frequency,
       interval_minutes = excluded.interval_minutes, local_time = excluded.local_time,
       weekdays = excluded.weekdays, once_at = excluded.once_at, max_reminders = excluded.max_reminders,
       ignore_quiet_hours = excluded.ignore_quiet_hours, next_reminder_at = excluded.next_reminder_at,
       snoozed_until = null, reminder_count = 0, is_enabled = true`,
    [itemId, userId, schedule.frequency, schedule.interval_minutes, schedule.local_time, schedule.weekdays,
      schedule.once_at, schedule.max_reminders, schedule.ignore_quiet_hours, nextReminder(schedule, prefs, now)],
  );
  await cancelUnsent(tx, itemId);
}

export async function turnOffReminder(tx: Tx, userId: string, itemId: string) {
  await tx.query(`update public.reminder_schedules set is_enabled = false, next_reminder_at = null, snoozed_until = null
    where saved_item_id = $1 and user_id = $2`, [itemId, userId]);
  await cancelUnsent(tx, itemId);
}

/** Withdraws reminders that have fallen due but have not been handed to Apple or Google yet. */
function cancelUnsent(tx: Tx, itemId: string) {
  return tx.query(`update public.reminder_occurrences o set cancelled_at = now() from public.reminder_batches b
    where o.saved_item_id = $1 and o.cancelled_at is null and b.id = o.batch_id and b.status in ('pending', 'sending')`, [itemId]);
}

export async function snooze(tx: Tx, userId: string, itemId: string, input: SnoozeInput, now: Date) {
  const row = await one<ScheduleRow & { item_status: string }>(tx,
    `select s.*, i.status as item_status from public.reminder_schedules s join public.saved_items i on i.id = s.saved_item_id
     where s.saved_item_id = $1 and s.user_id = $2 for update of s`, [itemId, userId]);
  if (!row?.is_enabled || row.item_status !== 'active') {
    throw new ApiError(409, 'no_active_reminder', 'This item has no active reminder to snooze.');
  }
  const prefs = await getPreferences(tx, userId);
  const until = 'minutes' in input ? new Date(now.getTime() + input.minutes * 60_000)
    : 'until' in input ? new Date(input.until) : tomorrow(now, prefs);
  if (until <= now) throw new ApiError(422, 'time_in_past', 'Choose a time in the future.');
  const next = nextReminder({ ...row, snoozed_until: until.toISOString() }, prefs, now);
  await tx.query('update public.reminder_schedules set snoozed_until = $2, next_reminder_at = $3 where id = $1',
    [row.id, until, next]);
  await cancelUnsent(tx, itemId);
  await logActivity(tx, userId, itemId, 'reminder_snoozed', { until });
}

/** Recalculates after a change to preferences, or when an item becomes active again. */
export async function recalculate(tx: Tx, userId: string, now: Date, itemId: string | null = null) {
  const prefs = await getPreferences(tx, userId);
  const rows = await many<ScheduleRow>(tx,
    `select s.* from public.reminder_schedules s join public.saved_items i on i.id = s.saved_item_id
     where s.user_id = $1 and i.status = 'active' and s.is_enabled and ($2::uuid is null or i.id = $2)
     order by s.id for update of s`, [userId, itemId]);
  for (const row of rows) {
    const anchor = row.next_reminder_at ? new Date(row.next_reminder_at) : now;
    await tx.query('update public.reminder_schedules set next_reminder_at = $2 where id = $1',
      [row.id, nextReminder(row, prefs, now, anchor)]);
  }
}
