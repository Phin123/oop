\set ON_ERROR_STOP on
set client_min_messages = notice;

create schema t;
create function t.ok(cond boolean, label text) returns void language plpgsql as $$
begin
  if cond is not true then raise exception 'FAIL: %', label; end if;
  raise notice 'ok - %', label;
end $$;
-- Passes only if the statement fails with the expected SQLSTATE.
create function t.fails(stmt text, state text, label text) returns void language plpgsql as $$
begin
  begin execute stmt;
  exception when others then
    if sqlstate = state then raise notice 'ok - %', label; return; end if;
    raise exception 'FAIL: % (got % %)', label, sqlstate, sqlerrm;
  end;
  raise exception 'FAIL: % (statement succeeded)', label;
end $$;
grant usage on schema t to public;

-- Alice (a...1) and Bob (b...1), one item each
insert into auth.users values
  ('a0000000-0000-0000-0000-000000000001', 'alice@example.test'),
  ('b0000000-0000-0000-0000-000000000001', 'bob@example.test');
select t.ok((select count(*) = 2 from public.profiles) and (select count(*) = 2 from public.user_preferences),
  'signup creates profile and preferences');

set role service_role;
insert into public.saved_items (id, user_id, client_capture_id, title) values
  ('a0000000-0000-0000-0000-000000000002', 'a0000000-0000-0000-0000-000000000001', gen_random_uuid(), 'Alice job'),
  ('b0000000-0000-0000-0000-000000000002', 'b0000000-0000-0000-0000-000000000001', '11111111-1111-1111-1111-111111111111', 'Bob job');
insert into public.original_contents (saved_item_id, user_id, kind, original_url)
  select id, user_id, 'url', 'https://example.test/job' from public.saved_items;
insert into public.ai_contexts (saved_item_id, user_id) select id, user_id from public.saved_items;
insert into public.user_intentions (saved_item_id, user_id, intention_text)
  select id, user_id, 'Apply' from public.saved_items;
insert into public.task_suggestions (saved_item_id, user_id, intention_id, task_title)
  select saved_item_id, user_id, id, 'Prepare CV' from public.user_intentions;
insert into public.tasks (saved_item_id, user_id, task_title)
  select id, user_id, 'Read requirements' from public.saved_items;
insert into public.reminder_schedules (saved_item_id, user_id, frequency, interval_minutes, next_reminder_at)
  select id, user_id, 'interval', 60, now() from public.saved_items;
insert into public.reminder_batches (user_id, kind) select id, 'item' from public.profiles;
insert into public.reminder_occurrences (batch_id, schedule_id, saved_item_id, user_id, scheduled_for)
  select b.id, s.id, s.saved_item_id, s.user_id, '2027-01-01 09:00Z'
  from public.reminder_schedules s join public.reminder_batches b using (user_id);
insert into public.devices (user_id, platform, device_identifier, push_token)
  select id, 'ios', 'install-1', 'token-' || email from public.profiles;
insert into public.notification_history (occurrence_id, saved_item_id, user_id, device_id, scheduled_at)
  select o.id, o.saved_item_id, o.user_id, d.id, o.scheduled_for
  from public.reminder_occurrences o join public.devices d using (user_id);
insert into public.activity_history (user_id, saved_item_id, activity_type)
  select user_id, id, 'item_captured' from public.saved_items;
insert into public.processing_jobs (saved_item_id, user_id, kind)
  select id, user_id, 'understand_content' from public.saved_items;
insert into public.original_contents (saved_item_id, user_id, kind, file_storage_path, mime_type, file_size)
  values ('b0000000-0000-0000-0000-000000000002', 'b0000000-0000-0000-0000-000000000001', 'image', 'bob/1', 'image/png', 9);

-- Integrity
select t.fails($q$insert into public.saved_items (user_id, client_capture_id, title) values
  ('b0000000-0000-0000-0000-000000000001', '11111111-1111-1111-1111-111111111111', 'retry')$q$,
  '23505', 'a retried capture cannot create a second item');
select t.fails($q$insert into public.reminder_occurrences (batch_id, schedule_id, saved_item_id, user_id, scheduled_for)
  select batch_id, schedule_id, saved_item_id, user_id, scheduled_for from public.reminder_occurrences limit 1$q$,
  '23505', 'the same reminder cannot fire twice');
select t.fails($q$update public.original_contents set original_url = 'https://changed.test'$q$,
  '23001', 'original content cannot be edited, even by the server');
select t.fails($q$update public.ai_contexts set extracted_deadline = '2027-02-01'$q$,
  '23514', 'an AI deadline needs source evidence');
select t.fails($q$update public.ai_contexts set processing_status = 'inaccessible', description = 'guess'$q$,
  '23514', 'inaccessible content cannot carry a description');
select t.fails($q$insert into public.task_suggestions (saved_item_id, user_id, task_title)
  select id, user_id, 'x' from public.saved_items$q$, '23502', 'no task suggestion without an intention');
select t.fails($q$insert into public.tasks (saved_item_id, user_id, task_title) values
  ('a0000000-0000-0000-0000-000000000002', 'b0000000-0000-0000-0000-000000000001', 'x')$q$,
  '23503', 'a child row cannot belong to a different user than its item');
select t.fails($q$update public.reminder_schedules set frequency = 'weekly', local_time = '09:00', weekdays = '{}'$q$,
  '23514', 'weekly reminders need a weekday');
select t.fails($q$update public.reminder_schedules set weekdays = '{8}'$q$, '23514', 'weekday must be 1-7');
select t.fails($q$update public.user_preferences set timezone = 'Mars/Base'$q$, '23514', 'timezone must exist');
select t.fails($q$insert into public.processing_jobs (saved_item_id, user_id, kind)
  select saved_item_id, user_id, kind from public.processing_jobs$q$, '23505', 'one live job per item and kind');
reset role;

-- Every table has RLS on
select t.ok((select bool_and(relrowsecurity) from pg_class
  where relnamespace = 'public'::regnamespace and relkind = 'r'), 'row level security on every table');

-- Alice's view
set role authenticated;
set request.jwt.claim.sub = 'a0000000-0000-0000-0000-000000000001';
create function pg_temp.visible(tbl text) returns void language plpgsql as $$
declare total int; own int; col text := case tbl when 'profiles' then 'id' else 'user_id' end;
begin
  execute format('select count(*), count(*) filter (where %I = auth.uid()) from public.%I', col, tbl) into total, own;
  perform t.ok(total = 1 and own = 1, 'owner sees only their own row in ' || tbl);
end $$;
select pg_temp.visible(x) from unnest(array['profiles', 'user_preferences', 'devices', 'saved_items',
  'original_contents', 'ai_contexts', 'user_intentions', 'task_suggestions', 'tasks', 'reminder_schedules',
  'reminder_batches', 'reminder_occurrences', 'notification_history', 'activity_history']) x;

select t.fails('select 1 from public.device_credentials', '42501', 'client cannot read device credentials');
select t.fails('select 1 from public.processing_jobs', '42501', 'client cannot read jobs');
select t.fails('select 1 from public.file_cleanup', '42501', 'client cannot read the file cleanup list');
select t.fails('select push_token from public.devices', '42501', 'client cannot read push tokens');
select t.fails($q$update public.ai_contexts set description = 'x'$q$, '42501', 'client cannot write AI context');
select t.fails($q$update public.saved_items set user_id = 'b0000000-0000-0000-0000-000000000001'$q$,
  '42501', 'client cannot give an item away');
select t.fails($q$insert into public.tasks (saved_item_id, user_id, task_title) values
  ('b0000000-0000-0000-0000-000000000002', 'b0000000-0000-0000-0000-000000000001', 'x')$q$,
  '42501', 'client cannot add a task as another user');
select t.fails($q$insert into public.tasks (saved_item_id, user_id, task_title) values
  ('b0000000-0000-0000-0000-000000000002', 'a0000000-0000-0000-0000-000000000001', 'x')$q$,
  '23503', 'client cannot add a task to another user''s item');
with u as (update public.saved_items set title = 'hacked'
  where id = 'b0000000-0000-0000-0000-000000000002' returning 1)
  select t.ok((select count(*) = 0 from u), 'client cannot update another user''s item');

-- Lifecycle, acting as Alice
update public.tasks set status = 'completed';
select t.ok((select completed_at is not null from public.tasks), 'completing a task stamps it');
select t.ok((select status = 'active' from public.saved_items), 'completing a task leaves the item active');
select t.ok((select next_reminder_at is not null from public.reminder_schedules), 'and its reminders running');
update public.saved_items set status = 'completed';
select t.ok((select completed_at is not null from public.saved_items), 'completing an item stamps it');
select t.ok((select next_reminder_at is null from public.reminder_schedules), 'completing an item stops its schedule');
select t.ok((select cancelled_at is not null from public.reminder_occurrences), 'and cancels a pending reminder');

reset role;
select t.ok((select title = 'Bob job' and status = 'active' from public.saved_items
  where id = 'b0000000-0000-0000-0000-000000000002'), 'Bob''s item is untouched');
select t.ok((select next_reminder_at is not null from public.reminder_schedules
  where user_id = 'b0000000-0000-0000-0000-000000000001'), 'Bob''s reminders are untouched');

set role anon;
select t.fails('select 1 from public.saved_items', '42501', 'signed-out client can read nothing');
reset role;

-- Intention removal keeps approved tasks; account deletion removes everything
update public.tasks set origin = 'ai_approved', suggestion_id = (select id from public.task_suggestions s where s.user_id = tasks.user_id);
delete from public.user_intentions where user_id = 'b0000000-0000-0000-0000-000000000001';
select t.ok((select count(*) = 1 from public.tasks where user_id = 'b0000000-0000-0000-0000-000000000001'),
  'deleting an intention keeps an approved task');
delete from auth.users;
select t.ok((select count(*) = 0 from public.saved_items) and (select count(*) = 0 from public.original_contents)
  and (select count(*) = 0 from public.notification_history) and (select count(*) = 0 from public.devices)
  and (select count(*) = 0 from public.activity_history) and (select count(*) = 0 from public.profiles),
  'deleting an account removes its rows');
select t.ok((select array_agg(file_storage_path) = '{bob/1}' from public.file_cleanup),
  'and queues its files for erasure');
