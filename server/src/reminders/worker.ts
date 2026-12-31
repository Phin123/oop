import { DateTime } from 'luxon';
import { type Db, logActivity, many, one, type Tx } from '../db.ts';
import { afterQuietHours, nextReminder, startOfLocalDay, tomorrow } from './calc.ts';
import { type MessageItem, reminderMessage } from './message.ts';
import type { PushSender, SendResult } from './sender.ts';
import { recalculate, type ScheduleRow, type UserPreferences } from './service.ts';

/** This many items due together become one summary. */
export const DIGEST_FROM = 4;
const LEASE_SECONDS = 60;
const MAX_ATTEMPTS = 5;

/** Turns due schedules into batches to send. Safe to run in several workers at once. */
export async function collectDue(db: Db, now: Date): Promise<number> {
  const users = await db.server((tx) => many<{ user_id: string }>(tx,
    `select user_id from public.reminder_schedules where is_enabled and next_reminder_at <= $1
     group by user_id order by min(next_reminder_at) limit 500`, [now]));
  let batches = 0;
  for (const { user_id } of users) batches += await db.server((tx) => collectForUser(tx, user_id, now));
  return batches;
}

async function collectForUser(tx: Tx, userId: string, now: Date): Promise<number> {
  // Locking the preferences row gives one worker at a time the user's daily limit.
  const prefs = await one<UserPreferences>(tx,
    'select * from public.user_preferences where user_id = $1 for update skip locked', [userId]);
  if (!prefs) return 0;
  const due = await many<ScheduleRow>(tx,
    `select s.* from public.reminder_schedules s join public.saved_items i on i.id = s.saved_item_id
     where s.user_id = $1 and s.is_enabled and s.next_reminder_at <= $2 and i.status = 'active'
     order by s.last_reminder_at nulls first, s.next_reminder_at, s.id for update of s`, [userId, now]);

  const reschedule = (row: ScheduleRow, next: Date | null) =>
    tx.query('update public.reminder_schedules set next_reminder_at = $2 where id = $1', [row.id, next]);

  if (!prefs.notification_enabled || (prefs.paused_until && new Date(prefs.paused_until) > now)) {
    for (const row of due) await reschedule(row, nextReminder(row, prefs, now, new Date(row.next_reminder_at!)));
    return 0;
  }

  const eligible: ScheduleRow[] = [];
  const quietEnds = afterQuietHours(now, prefs);
  for (const row of due) {
    if (quietEnds > now && !row.ignore_quiet_hours) await reschedule(row, quietEnds);
    else eligible.push(row);
  }

  const { used } = (await one<{ used: number }>(tx, `select count(*) as used from public.reminder_batches
    where user_id = $1 and fired_at >= $2 and status not in ('suppressed', 'cancelled')`,
    [userId, startOfLocalDay(now, prefs.timezone)]))!;
  const remaining = Math.max(0, prefs.daily_notification_limit - used);

  const groups = eligible.length >= DIGEST_FROM ? [eligible] : eligible.map((row) => [row]);
  for (const group of groups.slice(remaining)) {
    for (const row of group) await reschedule(row, tomorrow(now, prefs));
  }
  const sending = groups.slice(0, remaining);
  for (const group of sending) {
    const batch = (await one<{ id: string }>(tx,
      'insert into public.reminder_batches (user_id, kind, fired_at) values ($1, $2, $3) returning id',
      [userId, group.length > 1 ? 'digest' : 'item', now]))!;
    for (const row of group) {
      await tx.query(`insert into public.reminder_occurrences (batch_id, schedule_id, saved_item_id, user_id, scheduled_for)
        values ($1, $2, $3, $4, $5) on conflict (schedule_id, scheduled_for) do nothing`, [batch.id, row.id, row.saved_item_id, userId, row.next_reminder_at]);
      const after = { ...row, snoozed_until: null, reminder_count: row.reminder_count + 1 };
      await tx.query(`update public.reminder_schedules set next_reminder_at = $2, last_reminder_at = $3,
        reminder_count = $4, snoozed_until = null where id = $1`,
        [row.id, nextReminder(after, prefs, now, new Date(row.next_reminder_at!)), now, after.reminder_count]);
    }
  }
  return sending.length;
}

interface Batch { id: string; user_id: string; kind: 'item' | 'digest'; attempts: number; fired_at: string }
interface BatchItem extends MessageItem { occurrence_id: string; item_id: string; scheduled_for: string }
interface Delivery { device_id: string; platform: 'ios' | 'android'; push_token: string; notification_id: string }

/** Sends one waiting batch. Returns false when there is nothing to send. */
export async function sendNext(db: Db, sender: PushSender, now: Date): Promise<boolean> {
  const batch = await db.server((tx) => one<Batch>(tx,
    `update public.reminder_batches set status = 'sending', attempts = attempts + 1,
       lease_until = $1::timestamptz + make_interval(secs => ${LEASE_SECONDS})
     where id = (select id from public.reminder_batches where status in ('pending', 'sending')
       and (lease_until is null or lease_until <= $1) order by fired_at limit 1 for update skip locked)
     returning *`, [now]));
  if (!batch) return false;

  const plan = await db.server((tx) => prepare(tx, batch));
  if (!plan) return true;

  const { title, body } = reminderMessage(plan.items);
  const single = batch.kind === 'item';
  const results = await Promise.all(plan.deliveries.map(async (d): Promise<[Delivery, SendResult]> => {
    try {
      return [d, await sender.send({
        platform: d.platform, token: d.push_token, title, body, replacementKey: batch.id,
        notificationId: single ? d.notification_id : null, itemId: single ? plan.items[0].item_id : null,
      })];
    } catch (error) {
      return [d, { ok: false, reason: 'temporary', error: (error as Error).message }];
    }
  }));

  await db.server((tx) => record(tx, batch, plan.items, results, now));
  return true;
}

/** Rechecks that the reminder is still wanted, and lists the devices that have not had it yet. */
async function prepare(tx: Tx, batch: Batch): Promise<{ items: [BatchItem, ...BatchItem[]]; deliveries: Delivery[] } | null> {
  const finish = async (status: string, reason: string) => {
    await tx.query('update public.reminder_batches set status = $2, status_reason = $3, lease_until = null where id = $1',
      [batch.id, status, reason]);
    return null;
  };
  const rows = await many<BatchItem & { created_at: string; timezone: string }>(tx,
    `select o.id as occurrence_id, o.scheduled_for, i.id as item_id, i.title, i.title_edited_by_user, i.content_type,
       i.source_name, i.created_at, a.organisation, n.intention_text as intention, p.timezone,
       coalesce(a.processing_status = 'inaccessible', false) as unreadable
     from public.reminder_occurrences o join public.saved_items i on i.id = o.saved_item_id
     join public.user_preferences p on p.user_id = i.user_id
     left join public.ai_contexts a on a.saved_item_id = i.id left join public.user_intentions n on n.saved_item_id = i.id
     where o.batch_id = $1 and o.cancelled_at is null and i.status = 'active' order by o.scheduled_for, o.id`, [batch.id]);
  const [first, ...rest] = rows.map((r) => ({
    ...r, saved_on: DateTime.fromISO(r.created_at, { zone: r.timezone }).setLocale('en-GB').toFormat('d LLLL'),
  }));
  if (!first) return finish('cancelled', 'no_longer_needed');

  const devices = await many<{ id: string }>(tx, `select id from public.devices where user_id = $1
    and push_token is not null and notification_permission_status in ('granted', 'provisional')`, [batch.user_id]);
  if (devices.length === 0) return finish('suppressed', 'no_permitted_device');

  const items: [BatchItem, ...BatchItem[]] = [first, ...rest];
  for (const item of items) {
    await tx.query(`insert into public.notification_history
        (occurrence_id, saved_item_id, user_id, device_id, notification_type, scheduled_at)
      select $1, $2, $3, unnest($4::uuid[]), $5, $6 on conflict (occurrence_id, device_id) do nothing`,
      [item.occurrence_id, item.item_id, batch.user_id, devices.map((d) => d.id), batch.kind, item.scheduled_for]);
  }
  const deliveries = await many<Delivery>(tx,
    `select h.id as notification_id, d.id as device_id, d.platform, d.push_token
     from public.notification_history h join public.devices d on d.id = h.device_id
     where h.occurrence_id = $1 and h.delivery_status = 'queued' and d.push_token is not null`, [first.occurrence_id]);
  return { items, deliveries };
}

async function record(tx: Tx, batch: Batch, items: BatchItem[], results: [Delivery, SendResult][], now: Date) {
  // If the lease ran out and another worker took over, its result stands.
  const mine = await one(tx, `select 1 from public.reminder_batches where id = $1 and status = 'sending' and attempts = $2 for update`,
    [batch.id, batch.attempts]);
  if (!mine) return;

  const occurrences = items.map((i) => i.occurrence_id);
  let retry = false;
  for (const [d, r] of results) {
    const temporary = !r.ok && r.reason === 'temporary';
    const giveUp = temporary && batch.attempts >= MAX_ATTEMPTS;
    retry ||= temporary && !giveUp;
    const status = r.ok ? 'submitted' : giveUp ? 'failed' : temporary ? 'queued' : 'rejected';
    await tx.query(`update public.notification_history set delivery_status = $3, sent_at = $4,
        provider_message_id = $5, provider_error = $6 where occurrence_id = any($1) and device_id = $2`,
      [occurrences, d.device_id, status, r.ok ? now : null, r.ok ? r.providerId : null, r.ok ? null : r.error.slice(0, 500)]);
    if (!r.ok && r.reason === 'invalid_token') {
      // Only if unchanged: the app may have registered a new token meanwhile.
      await tx.query('update public.devices set push_token = null where id = $1 and push_token = $2', [d.device_id, d.push_token]);
    }
  }
  if (retry) {
    await tx.query(`update public.reminder_batches set status = 'pending',
        lease_until = $2::timestamptz + make_interval(secs => 15 * power(2, attempts - 1)) where id = $1`, [batch.id, now]);
    return;
  }
  const { reached } = (await one<{ reached: boolean }>(tx, `select exists (select 1 from public.notification_history
    where occurrence_id = any($1) and delivery_status = 'submitted') as reached`, [occurrences]))!;
  await tx.query('update public.reminder_batches set status = $2, lease_until = null where id = $1',
    [batch.id, reached ? 'submitted' : 'failed']);
  if (reached) for (const item of items) await logActivity(tx, batch.user_id, item.item_id, 'reminder_submitted');
}

/** Safety net: an active item with its reminder on must always have a next reminder. */
export async function repairSchedules(db: Db, now: Date): Promise<number> {
  const rows = await db.server((tx) => many<{ user_id: string; saved_item_id: string }>(tx,
    `select s.user_id, s.saved_item_id from public.reminder_schedules s join public.saved_items i on i.id = s.saved_item_id
     where s.is_enabled and s.next_reminder_at is null and i.status = 'active'
       and (s.max_reminders is null or s.reminder_count < s.max_reminders) limit 500`));
  for (const r of rows) await db.server((tx) => recalculate(tx, r.user_id, now, r.saved_item_id));
  return rows.length;
}
