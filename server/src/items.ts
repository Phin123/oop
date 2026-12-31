import { enqueue } from './content/jobs.ts';
import { type Db, elevate, logActivity, many, one, type Tx } from './db.ts';
import { ApiError, notFound } from './errors.ts';
import { recalculate, snooze } from './reminders/service.ts';
import type { InteractionInput, ItemQuery, ItemSummary, PreferencesPatch } from './schemas.ts';
import type { z } from 'zod';

const SUMMARY = `select i.id, i.title, i.content_type, i.source_name, i.source_url, i.status, i.created_at, i.updated_at,
    i.completed_at, i.archived_at, i.created_at::text as sort_key, i.title_edited_by_user,
    a.organisation, a.description, coalesce(a.processing_status::text, 'pending') as processing_status,
    n.intention_text as intention, coalesce(r.snoozed_until > now(), false) as is_snoozed,
    (select count(*) from public.tasks t where t.saved_item_id = i.id and t.status <> 'cancelled') as tasks_total,
    (select count(*) from public.tasks t where t.saved_item_id = i.id and t.status = 'completed') as tasks_completed,
    case when r.id is null then null else json_build_object('frequency', r.frequency, 'every_minutes', r.interval_minutes,
      'at', to_char(r.local_time, 'HH24:MI'), 'weekdays', r.weekdays, 'once_at', r.once_at, 'next_reminder_at', r.next_reminder_at,
      'snoozed_until', r.snoozed_until, 'last_reminder_at', r.last_reminder_at, 'reminder_count', r.reminder_count,
      'max_reminders', r.max_reminders, 'is_enabled', r.is_enabled, 'ignore_quiet_hours', r.ignore_quiet_hours) end as reminder
  from public.saved_items i left join public.ai_contexts a on a.saved_item_id = i.id
  left join public.user_intentions n on n.saved_item_id = i.id
  left join public.reminder_schedules r on r.saved_item_id = i.id`;

type SummaryRow = ItemSummary & { sort_key: string };

export async function getItem(tx: Tx, id: string): Promise<ItemSummary> {
  const item = await one<SummaryRow>(tx, `${SUMMARY} where i.id = $1 and i.status <> 'deleted'`, [id]);
  if (!item) throw notFound();
  return item;
}

export function listItems(db: Db, userId: string, q: ItemQuery) {
  const where: string[] = [];
  const params: unknown[] = [];
  const add = (sql: string, value: unknown) => { params.push(value); where.push(sql.replaceAll('?', `$${params.length}`)); };

  // Named explicitly as well as by row-level security, so the index is used.
  add('i.user_id = ?', userId);
  if (q.status) add('i.status = ?', q.status);
  else where.push(`i.status <> 'deleted'`);
  if (q.category) add('i.content_type = ?', q.category);
  if (q.source) add('lower(i.source_name) = lower(?)', q.source);
  if (q.from) add('i.created_at >= ?::timestamptz', q.from);
  if (q.to) add('i.created_at < ?::timestamptz', q.to);
  for (const word of (q.q ?? '').split(/\s+/).filter(Boolean).slice(0, 8)) {
    add(`concat_ws(' ', i.title, i.source_name, i.source_url, replace(i.content_type, '_', ' '), a.generated_title,
      a.organisation, a.description, a.key_information::text, n.intention_text,
      (select string_agg(t.task_title, ' ') from public.tasks t where t.saved_item_id = i.id)) ilike ?`,
      `%${word.replace(/[\\%_]/g, '\\$&')}%`);
  }
  const due = q.due_within_hours;
  if (due !== undefined) {
    add(`i.status = 'active' and r.is_enabled and r.next_reminder_at <= now() + make_interval(hours => 1) * ?::float8`, due);
  } else if (q.cursor) {
    const [at, id] = Buffer.from(q.cursor, 'base64url').toString().split('|');
    if (!at || !/^[\d\-+:. ]{19,40}$/.test(at) || !/^[0-9a-f-]{36}$/.test(id ?? '')) {
      throw new ApiError(422, 'invalid_request', 'cursor: Not a valid cursor');
    }
    params.push(at, id);
    where.push(`(i.created_at, i.id) < ($${params.length - 1}::timestamptz, $${params.length}::uuid)`);
  }
  params.push(q.limit + 1);
  const order = due !== undefined ? 'r.next_reminder_at, i.id' : 'i.created_at desc, i.id desc';
  return db.user(userId, async (tx) => {
    const rows = await many<SummaryRow>(tx, `${SUMMARY} where ${where.join(' and ')} order by ${order} limit $${params.length}`, params);
    const items = rows.slice(0, q.limit);
    const last = items.at(-1);
    const more = rows.length > q.limit && due === undefined && last;
    return { items, next_cursor: more ? Buffer.from(`${last.sort_key}|${last.id}`).toString('base64url') : null };
  });
}

export async function itemDetail(tx: Tx, id: string) {
  const item = await getItem(tx, id);
  const context = await one<Record<string, unknown> & { extracted_metadata: { actions?: string[] }; extracted_deadline: string | null }>(tx,
    'select * from public.ai_contexts where saved_item_id = $1', [id]);
  const detail = {
    item,
    original_contents: await many(tx, `select *, file_storage_path is not null as has_file from public.original_contents
      where saved_item_id = $1 order by captured_at, id`, [id]),
    ai_context: context ? {
      ...context, extracted_actions: context.extracted_metadata.actions ?? [],
      deadline: context.extracted_deadline ? { date: context.extracted_deadline, evidence: context.deadline_evidence } : null,
    } : null,
    tasks: await many(tx, 'select * from public.tasks where saved_item_id = $1 order by sort_order, created_at, id', [id]),
    task_suggestions: await many(tx, `select * from public.task_suggestions where saved_item_id = $1 and status = 'proposed'
      order by created_at, id`, [id]),
  };
  await elevate(tx); // the job queue is not visible to users
  const busy = await one(tx, `select 1 from public.processing_jobs where saved_item_id = $1 and kind = 'suggest_tasks'
    and status in ('queued', 'running')`, [id]);
  return { ...detail, suggestions_in_progress: !!busy };
}

export async function patchItem(tx: Tx, userId: string, id: string,
  patch: { title?: string; content_type?: string; status?: string }, now: Date) {
  const before = await one<{ status: string }>(tx, 'select status from public.saved_items where id = $1 for update', [id]);
  // A deleted item can only be restored.
  if (!before || (before.status === 'deleted' && patch.status !== 'active')) throw notFound();
  await tx.query(`update public.saved_items set title = coalesce($2, title), title_edited_by_user = title_edited_by_user or $2 is not null,
      content_type = coalesce($3, content_type), content_type_edited_by_user = content_type_edited_by_user or $3 is not null,
      status = coalesce($4, status) where id = $1`, [id, patch.title ?? null, patch.content_type ?? null, patch.status ?? null]);
  await elevate(tx);
  if (patch.status && patch.status !== before.status) {
    if (patch.status === 'active') await recalculate(tx, userId, now, id);
    await logActivity(tx, userId, id, patch.status === 'active' ? 'item_reopened' : `item_${patch.status}`);
  }
}

export async function deleteItem(tx: Tx, userId: string, id: string) {
  const deleted = await one(tx, `update public.saved_items set status = 'deleted' where id = $1 and status <> 'deleted' returning id`, [id]);
  if (!deleted) throw notFound();
  await elevate(tx);
  await logActivity(tx, userId, id, 'item_deleted');
}

export async function setIntention(tx: Tx, userId: string, itemId: string, text: string | null) {
  await getItem(tx, itemId);
  if (text === null) {
    // Its unapproved suggestions go with it; approved tasks stay.
    await tx.query('delete from public.user_intentions where saved_item_id = $1', [itemId]);
  } else {
    await tx.query(`insert into public.user_intentions (saved_item_id, user_id, intention_text) values ($1, $2, $3)
      on conflict (saved_item_id) do update set intention_text = excluded.intention_text`, [itemId, userId, text]);
  }
  await elevate(tx);
  // Suggestions made for the old wording no longer apply.
  await tx.query(`delete from public.task_suggestions where saved_item_id = $1 and user_id = $2 and status = 'proposed'`, [itemId, userId]);
  await logActivity(tx, userId, itemId, text === null ? 'intention_removed' : 'intention_updated');
}

export async function requestSuggestions(tx: Tx, userId: string, itemId: string) {
  const item = await getItem(tx, itemId);
  if (!item.intention) throw new ApiError(409, 'intention_required', 'Say what you want to do with this first.');
  await requireAiPermission(tx, userId);
  await elevate(tx);
  await enqueue(tx, userId, itemId, 'suggest_tasks');
}

export async function requireAiPermission(tx: Tx, userId: string) {
  const allowed = await one(tx, 'select 1 from public.user_preferences where user_id = $1 and ai_processing_consent_at is not null', [userId]);
  if (!allowed) throw new ApiError(409, 'ai_permission_required', 'Allow AI descriptions in Settings to use this.');
}

export async function decideSuggestion(tx: Tx, userId: string, id: string, approve: boolean) {
  await elevate(tx);
  const suggestion = await one<{ saved_item_id: string; task_title: string }>(tx,
    `update public.task_suggestions s set status = $3, decided_at = now() from public.saved_items i
     where s.id = $1 and s.user_id = $2 and s.status = 'proposed' and i.id = s.saved_item_id and i.status <> 'deleted'
     returning s.saved_item_id, s.task_title`, [id, userId, approve ? 'approved' : 'rejected']);
  if (!suggestion) throw notFound('suggestion');
  if (!approve) return null;
  const task = await one(tx, `insert into public.tasks (saved_item_id, user_id, task_title, origin, suggestion_id, sort_order)
    values ($1, $2, $3, 'ai_approved', $4, (select coalesce(max(sort_order) + 1, 0) from public.tasks where saved_item_id = $1))
    returning *`, [suggestion.saved_item_id, userId, suggestion.task_title, id]);
  await logActivity(tx, userId, suggestion.saved_item_id, 'task_created', { origin: 'ai_approved' });
  return task;
}

export async function interact(tx: Tx, userId: string, id: string, input: z.output<typeof InteractionInput>, now: Date) {
  const row = await one<{ saved_item_id: string }>(tx, 'select saved_item_id from public.notification_history where id = $1', [id]);
  if (!row) throw notFound('notification');
  if (input.action === 'done') {
    // Repeating "done", or pressing it after deleting the item, changes nothing.
    const done = await one(tx, `update public.saved_items set status = 'completed' where id = $1 and status = 'active' returning id`, [row.saved_item_id]);
    await elevate(tx);
    if (done) await logActivity(tx, userId, row.saved_item_id, 'item_completed', { from: 'notification' });
  } else {
    await elevate(tx);
    if (input.action === 'snoozed') await snooze(tx, userId, row.saved_item_id, input.snooze, now);
  }
  await tx.query('update public.notification_history set interaction_status = $3, interaction_at = $4 where id = $1 and user_id = $2',
    [id, userId, input.action, now]);
}

export async function patchPreferences(tx: Tx, userId: string, patch: PreferencesPatch, now: Date) {
  const set: string[] = [];
  const params: unknown[] = [userId];
  const add = (column: string, value: unknown) => { params.push(value); set.push(`${column} = $${params.length}`); };
  if (patch.timezone) add('timezone', patch.timezone);
  if (patch.default_reminder) {
    add('default_frequency', patch.default_reminder.frequency);
    add('default_interval_minutes', patch.default_reminder.frequency === 'interval' ? patch.default_reminder.every_minutes : null);
  }
  if (patch.default_local_time) add('default_local_time', patch.default_local_time);
  if (patch.quiet_hours !== undefined) {
    add('quiet_hours_start', patch.quiet_hours?.start ?? null);
    add('quiet_hours_end', patch.quiet_hours?.end ?? null);
  }
  if (patch.daily_notification_limit) add('daily_notification_limit', patch.daily_notification_limit);
  if (patch.notification_enabled !== undefined) add('notification_enabled', patch.notification_enabled);
  if (patch.paused_until !== undefined) add('paused_until', patch.paused_until);
  if (patch.ai_processing_allowed === false) add('ai_processing_consent_at', null);
  if (patch.ai_processing_allowed === true) set.push('ai_processing_consent_at = coalesce(ai_processing_consent_at, now())');
  await tx.query(`update public.user_preferences set ${set.join(', ')} where user_id = $1`, params);

  await elevate(tx);
  if (patch.timezone || patch.quiet_hours !== undefined || patch.paused_until !== undefined || patch.notification_enabled !== undefined) {
    await recalculate(tx, userId, now);
  }
  if (patch.ai_processing_allowed !== undefined) {
    await logActivity(tx, userId, null, patch.ai_processing_allowed ? 'ai_permission_given' : 'ai_permission_withdrawn');
  }
  if (patch.ai_processing_allowed) {
    // Describe what was saved before permission was given, newest first.
    const waiting = await many<{ saved_item_id: string }>(tx, `select a.saved_item_id from public.ai_contexts a
      join public.saved_items i on i.id = a.saved_item_id where a.user_id = $1 and i.status = 'active'
        and a.processing_status = 'skipped_no_consent' order by i.created_at desc limit 50`, [userId]);
    for (const { saved_item_id } of waiting) await enqueue(tx, userId, saved_item_id, 'understand_content');
  }
}
