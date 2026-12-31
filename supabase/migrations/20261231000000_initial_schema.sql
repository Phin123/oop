-- Oop: initial schema (PRD section 14). Rationale and deviations: docs/ARCHITECTURE.md section 4.
-- Target: Supabase, PostgreSQL 15+.

create type public.item_status as enum ('active', 'completed', 'archived', 'deleted');
create type public.capture_kind as enum ('url', 'text', 'image', 'document');
create type public.processing_status as enum
  ('pending', 'processing', 'completed', 'inaccessible', 'skipped_no_consent', 'failed');
create type public.task_status as enum ('pending', 'in_progress', 'completed', 'cancelled');
create type public.task_origin as enum ('manual', 'ai_approved');
create type public.suggestion_status as enum ('proposed', 'approved', 'rejected');
create type public.reminder_frequency as enum ('interval', 'daily', 'weekly', 'once');
create type public.batch_status as enum
  ('pending', 'sending', 'submitted', 'suppressed', 'cancelled', 'failed');
create type public.delivery_status as enum ('queued', 'submitted', 'rejected', 'failed');
create type public.interaction_status as enum ('none', 'opened', 'done', 'snoozed', 'dismissed');
create type public.job_status as enum ('queued', 'running', 'succeeded', 'failed');

-- ---------------------------------------------------------------- account
create table public.profiles (              -- PRD 14.1 "Users"
  id uuid primary key references auth.users (id) on delete cascade,
  email text not null,
  full_name text check (char_length(full_name) <= 200),
  account_status text not null default 'active'
    check (account_status in ('active', 'suspended', 'pending_deletion')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.user_preferences (
  user_id uuid primary key references public.profiles (id) on delete cascade,
  timezone text not null default 'UTC',
  default_frequency public.reminder_frequency not null default 'daily',
  default_interval_minutes integer check (default_interval_minutes between 15 and 43200),
  default_local_time time not null default '09:00',
  quiet_hours_start time default '22:00',
  quiet_hours_end time default '07:00',
  daily_notification_limit integer not null default 12
    check (daily_notification_limit between 1 and 100),
  notification_enabled boolean not null default true,
  paused_until timestamptz,
  ai_processing_consent_at timestamptz,     -- null = never send content to an AI provider
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check ((quiet_hours_start is null) = (quiet_hours_end is null)),
  check (quiet_hours_start is distinct from quiet_hours_end or quiet_hours_start is null),
  check ((default_frequency = 'interval') = (default_interval_minutes is not null)),
  check (default_frequency <> 'once')
);

create table public.devices (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles (id) on delete cascade,
  platform text not null check (platform in ('ios', 'android')),
  device_identifier text not null,          -- random per-install id, not a hardware id
  push_token text unique,                   -- one owner at a time, even on a shared phone
  notification_permission_status text not null default 'not_determined'
    check (notification_permission_status in ('not_determined', 'granted', 'provisional', 'denied')),
  last_active_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  unique (user_id, device_identifier),
  unique (id, user_id)
);

-- Capture-only credential used by the Share Extension. Never visible to clients.
create table public.device_credentials (
  device_id uuid primary key references public.devices (id) on delete cascade,
  token_hash bytea not null unique,         -- SHA-256 of a random 256-bit token
  created_at timestamptz not null default now(),
  revoked_at timestamptz
);

-- ---------------------------------------------------------------- items
create table public.saved_items (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles (id) on delete cascade,
  client_capture_id uuid not null,          -- made on the device; retries reuse it
  title text not null check (char_length(title) between 1 and 500),
  title_edited_by_user boolean not null default false,
  content_type text not null default 'other' check (content_type in
    ('job_opportunity', 'scholarship', 'article', 'course', 'event', 'product',
     'business_opportunity', 'document', 'other')),
  content_type_edited_by_user boolean not null default false,
  source_name text,
  source_url text,
  normalised_url text,                      -- duplicate hint only
  status public.item_status not null default 'active',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  completed_at timestamptz,
  archived_at timestamptz,
  deleted_at timestamptz,
  unique (user_id, client_capture_id),
  unique (id, user_id)
);
create index on public.saved_items (user_id, status, created_at desc);
create index on public.saved_items (user_id, normalised_url) where normalised_url is not null;
create index on public.saved_items (deleted_at) where status = 'deleted';

-- Children point at (item, user) together, so a row can never belong to a
-- different user than its item.
create table public.original_contents (
  id uuid primary key default gen_random_uuid(),
  saved_item_id uuid not null,
  user_id uuid not null,
  kind public.capture_kind not null,
  original_url text,
  raw_text text,
  file_storage_path text unique,
  mime_type text,
  file_size bigint check (file_size between 1 and 26214400),
  source_metadata jsonb not null default '{}',
  captured_at timestamptz not null default now(),
  foreign key (saved_item_id, user_id) references public.saved_items (id, user_id) on delete cascade,
  check (case kind
    when 'url' then original_url is not null
    when 'text' then raw_text is not null
    else file_storage_path is not null and mime_type is not null and file_size is not null end)
);
-- Several rows per item: a blocked link can gain a screenshot or pasted text later.
create index on public.original_contents (saved_item_id);

create table public.ai_contexts (
  id uuid primary key default gen_random_uuid(),
  saved_item_id uuid not null unique,
  user_id uuid not null,
  generated_title text,
  organisation text,
  description text,
  extracted_metadata jsonb not null default '{}',
  key_information jsonb not null default '[]' check (jsonb_typeof(key_information) = 'array'),
  extracted_deadline date,
  deadline_evidence text,                   -- the exact source words the date came from
  processing_status public.processing_status not null default 'pending',
  processing_error text,
  model_version text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (saved_item_id, user_id) references public.saved_items (id, user_id) on delete cascade,
  check (extracted_deadline is null or deadline_evidence is not null),
  check (processing_status not in ('inaccessible', 'skipped_no_consent') or description is null)
);

create table public.user_intentions (
  id uuid primary key default gen_random_uuid(),
  saved_item_id uuid not null unique,
  user_id uuid not null,
  intention_text text not null check (char_length(btrim(intention_text)) between 1 and 1000),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, user_id),
  foreign key (saved_item_id, user_id) references public.saved_items (id, user_id) on delete cascade
);

-- A suggestion cannot exist without a stated intention, and is not a task until approved.
create table public.task_suggestions (
  id uuid primary key default gen_random_uuid(),
  saved_item_id uuid not null,
  user_id uuid not null,
  intention_id uuid not null,
  task_title text not null check (char_length(btrim(task_title)) between 1 and 300),
  status public.suggestion_status not null default 'proposed',
  created_at timestamptz not null default now(),
  decided_at timestamptz,
  unique (id, user_id),
  foreign key (saved_item_id, user_id) references public.saved_items (id, user_id) on delete cascade,
  foreign key (intention_id, user_id) references public.user_intentions (id, user_id) on delete cascade
);
create index on public.task_suggestions (saved_item_id);
create index on public.task_suggestions (intention_id);

create table public.tasks (
  id uuid primary key default gen_random_uuid(),
  saved_item_id uuid not null,
  user_id uuid not null,
  task_title text not null check (char_length(btrim(task_title)) between 1 and 300),
  task_description text check (char_length(task_description) <= 5000),
  status public.task_status not null default 'pending',
  due_date date,
  sort_order integer not null default 0,
  origin public.task_origin not null default 'manual',
  suggestion_id uuid unique,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  completed_at timestamptz,
  foreign key (saved_item_id, user_id) references public.saved_items (id, user_id) on delete cascade,
  foreign key (suggestion_id, user_id) references public.task_suggestions (id, user_id)
    on delete set null (suggestion_id),
  check (suggestion_id is null or origin = 'ai_approved')
);
create index on public.tasks (saved_item_id, sort_order);
create index on public.tasks (user_id, status, due_date);

-- ---------------------------------------------------------------- reminders
create table public.reminder_schedules (
  id uuid primary key default gen_random_uuid(),
  saved_item_id uuid not null unique,
  user_id uuid not null,
  frequency public.reminder_frequency not null,
  interval_minutes integer check (interval_minutes between 15 and 43200),
  local_time time,                          -- wall-clock time in the user's timezone
  weekdays smallint[],                      -- ISO: 1 = Monday ... 7 = Sunday
  once_at timestamptz,
  next_reminder_at timestamptz,             -- null = nothing scheduled
  snoozed_until timestamptz,
  last_reminder_at timestamptz,
  reminder_count integer not null default 0,
  max_reminders integer check (max_reminders > 0),   -- null = until the user acts
  is_enabled boolean not null default true,
  ignore_quiet_hours boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, user_id),
  foreign key (saved_item_id, user_id) references public.saved_items (id, user_id) on delete cascade,
  check (case frequency
    when 'interval' then interval_minutes is not null
    when 'daily' then local_time is not null
    when 'weekly' then local_time is not null and coalesce(cardinality(weekdays), 0) > 0
    when 'once' then once_at is not null end),
  check (weekdays <@ array[1,2,3,4,5,6,7]::smallint[])
);
create index on public.reminder_schedules (next_reminder_at)
  where is_enabled and next_reminder_at is not null;

-- One row per notification the user gets: a single item, or a summary of several.
-- The daily limit counts these.
create table public.reminder_batches (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles (id) on delete cascade,
  kind text not null check (kind in ('item', 'digest')),
  fired_at timestamptz not null default now(),
  status public.batch_status not null default 'pending',
  status_reason text,
  lease_until timestamptz,                  -- while pending: do not try before this time
  attempts integer not null default 0,
  unique (id, user_id)
);
create index on public.reminder_batches (fired_at) where status in ('pending', 'sending');
create index on public.reminder_batches (user_id, fired_at desc);

-- One row per moment a reminder falls due. The unique key is what prevents duplicates.
create table public.reminder_occurrences (
  id uuid primary key default gen_random_uuid(),
  batch_id uuid not null,
  schedule_id uuid not null,
  saved_item_id uuid not null,
  user_id uuid not null,
  scheduled_for timestamptz not null,
  cancelled_at timestamptz,
  created_at timestamptz not null default now(),
  unique (schedule_id, scheduled_for),
  unique (id, user_id),
  foreign key (batch_id, user_id) references public.reminder_batches (id, user_id) on delete cascade,
  foreign key (schedule_id, user_id) references public.reminder_schedules (id, user_id) on delete cascade,
  foreign key (saved_item_id, user_id) references public.saved_items (id, user_id) on delete cascade
);
create index on public.reminder_occurrences (batch_id);
create index on public.reminder_occurrences (saved_item_id);

create table public.notification_history (  -- one row per occurrence per device
  id uuid primary key default gen_random_uuid(),
  occurrence_id uuid not null,
  saved_item_id uuid not null,
  user_id uuid not null,
  device_id uuid,
  notification_type text not null default 'item' check (notification_type in ('item', 'digest')),
  scheduled_at timestamptz not null,
  sent_at timestamptz,
  delivery_status public.delivery_status not null default 'queued',
  provider_message_id text,
  provider_error text,
  interaction_status public.interaction_status not null default 'none',
  interaction_at timestamptz,
  created_at timestamptz not null default now(),
  unique (occurrence_id, device_id),
  foreign key (occurrence_id, user_id) references public.reminder_occurrences (id, user_id) on delete cascade,
  foreign key (saved_item_id, user_id) references public.saved_items (id, user_id) on delete cascade,
  foreign key (device_id, user_id) references public.devices (id, user_id) on delete set null (device_id)
);
create index on public.notification_history (user_id, created_at desc);
create index on public.notification_history (saved_item_id);
create index on public.notification_history (device_id);

-- ---------------------------------------------------------------- operations
create table public.activity_history (
  id bigint generated always as identity primary key,
  user_id uuid not null references public.profiles (id) on delete cascade,
  saved_item_id uuid references public.saved_items (id) on delete cascade,
  activity_type text not null,
  activity_description text,
  metadata jsonb not null default '{}',
  created_at timestamptz not null default now()
);
create index on public.activity_history (user_id, created_at desc);
create index on public.activity_history (saved_item_id);

create table public.processing_jobs (
  id uuid primary key default gen_random_uuid(),
  saved_item_id uuid not null,
  user_id uuid not null,
  kind text not null check (kind in ('understand_content', 'suggest_tasks')),
  status public.job_status not null default 'queued',
  attempts integer not null default 0,
  run_after timestamptz not null default now(),
  lease_until timestamptz,
  last_error text,
  run_again boolean not null default false, -- content was added while this job was running
  used_ai_at timestamptz,                   -- counts towards the user's daily AI allowance
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (saved_item_id, user_id) references public.saved_items (id, user_id) on delete cascade
);
create index on public.processing_jobs (user_id, used_ai_at) where used_ai_at is not null;
create unique index on public.processing_jobs (saved_item_id, kind) where status in ('queued', 'running');
create index on public.processing_jobs (run_after) where status in ('queued', 'running');

-- Files to erase from storage. An upload is listed here before it starts and unlisted once its
-- capture is saved, so an abandoned upload is always cleaned up. No link to users, because
-- rows must outlive the account they came from.
create table public.file_cleanup (
  file_storage_path text primary key,
  delete_after timestamptz not null default now()
);
create index on public.file_cleanup (delete_after);

-- ---------------------------------------------------------------- triggers
create function public.touch_updated_at() returns trigger
language plpgsql set search_path = '' as $$
begin new.updated_at := now(); return new; end $$;

do $$
declare t text;
begin
  foreach t in array array['profiles', 'user_preferences', 'saved_items', 'ai_contexts',
    'user_intentions', 'tasks', 'reminder_schedules', 'processing_jobs'] loop
    execute format('create trigger touch before update on public.%I
      for each row execute function public.touch_updated_at()', t);
  end loop;
end $$;

create function public.handle_new_user() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  insert into public.profiles (id, email) values (new.id, coalesce(new.email, ''));
  insert into public.user_preferences (user_id) values (new.id);
  return new;
end $$;
create trigger on_auth_user_created after insert on auth.users
  for each row execute function public.handle_new_user();

create function public.check_timezone() returns trigger
language plpgsql set search_path = '' as $$
begin
  if not exists (select 1 from pg_catalog.pg_timezone_names where name = new.timezone) then
    raise exception 'unknown timezone: %', new.timezone using errcode = 'check_violation';
  end if;
  return new;
end $$;
create trigger check_timezone before insert or update of timezone on public.user_preferences
  for each row execute function public.check_timezone();

-- Originals can be added or deleted, never edited: applies to every role, workers included.
create function public.reject_update() returns trigger
language plpgsql set search_path = '' as $$
begin raise exception 'original content is immutable' using errcode = 'restrict_violation'; end $$;
create trigger immutable before update on public.original_contents
  for each row execute function public.reject_update();

create function public.queue_file_cleanup() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  insert into public.file_cleanup (file_storage_path) values (old.file_storage_path) on conflict do nothing;
  return old;
end $$;
create trigger queue_file_cleanup after delete on public.original_contents
  for each row when (old.file_storage_path is not null)
  execute function public.queue_file_cleanup();

create function public.stamp_item_status() returns trigger
language plpgsql set search_path = '' as $$
begin
  new.completed_at := case when new.status = 'completed' then now() end;
  new.archived_at  := case when new.status = 'archived' then now() end;
  new.deleted_at   := case when new.status = 'deleted' then now() end;
  return new;
end $$;
create trigger stamp_status before update of status on public.saved_items
  for each row when (old.status is distinct from new.status)
  execute function public.stamp_item_status();

-- However an item leaves 'active', its reminders stop in the same transaction.
create function public.stop_reminders() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  update public.reminder_schedules set next_reminder_at = null, snoozed_until = null
    where saved_item_id = new.id;
  update public.reminder_occurrences o set cancelled_at = now()
    from public.reminder_batches b
    where o.saved_item_id = new.id and o.cancelled_at is null
      and b.id = o.batch_id and b.status in ('pending', 'sending');
  return new;
end $$;
create trigger stop_reminders after update of status on public.saved_items
  for each row when (old.status = 'active' and new.status <> 'active')
  execute function public.stop_reminders();

create function public.stamp_task_status() returns trigger
language plpgsql set search_path = '' as $$
begin
  new.completed_at := case when new.status <> 'completed' then null
                           when tg_op = 'UPDATE' and old.status = 'completed' then old.completed_at
                           else now() end;
  return new;
end $$;
create trigger stamp_status before insert or update on public.tasks
  for each row execute function public.stamp_task_status();

-- ---------------------------------------------------------------- access control
-- Supabase grants everything to anon and authenticated by default. Start from nothing.
revoke all on all tables in schema public from anon, authenticated;
revoke all on all sequences in schema public from anon, authenticated;
revoke execute on all functions in schema public from public, anon, authenticated;

do $$
declare t text;
begin
  for t in select tablename from pg_catalog.pg_tables where schemaname = 'public' loop
    execute format('alter table public.%I enable row level security', t);
  end loop;
  foreach t in array array['user_preferences', 'devices', 'saved_items', 'original_contents',
    'ai_contexts', 'user_intentions', 'task_suggestions', 'tasks', 'reminder_schedules',
    'reminder_batches', 'reminder_occurrences', 'notification_history', 'activity_history'] loop
    execute format('create policy owner_only on public.%I for all to authenticated
      using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()))', t);
  end loop;
end $$;
create policy owner_only on public.profiles for all to authenticated
  using (id = (select auth.uid())) with check (id = (select auth.uid()));
-- device_credentials, processing_jobs and file_cleanup have no policy and no grant: server only.

grant select on public.profiles, public.user_preferences, public.saved_items,
  public.original_contents, public.ai_contexts, public.user_intentions, public.task_suggestions,
  public.tasks, public.reminder_schedules, public.reminder_batches, public.reminder_occurrences,
  public.notification_history, public.activity_history to authenticated;
grant select (id, user_id, platform, device_identifier, notification_permission_status,
  last_active_at, created_at) on public.devices to authenticated;

grant update (full_name) on public.profiles to authenticated;
grant update (timezone, default_frequency, default_interval_minutes, default_local_time,
  quiet_hours_start, quiet_hours_end, daily_notification_limit, notification_enabled,
  paused_until, ai_processing_consent_at) on public.user_preferences to authenticated;
grant update (title, title_edited_by_user, content_type, content_type_edited_by_user, status) on public.saved_items to authenticated;
grant insert (saved_item_id, user_id, intention_text), update (intention_text), delete
  on public.user_intentions to authenticated;
grant insert (saved_item_id, user_id, task_title, task_description, status, due_date, sort_order),
  update (task_title, task_description, status, due_date, sort_order), delete
  on public.tasks to authenticated;
-- Captures, scheduling, suggestion approval and device registration touch several tables
-- or need server-side calculation, so they go through the API only.
