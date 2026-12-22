-- 0035 · Tasks and reminders (Phase 1, ticket 11).
--
-- To-dos with an optional due day or exact time, a person and a record they
-- are about. Everyone in the workspace reads them; owners, admins and members
-- change them. When a task falls due, its person gets one in-app notification.

alter table invoices add constraint uq_invoices_ws_id unique using index uq_invoices_ws_id;

create table tasks (
  id           uuid primary key,
  workspace_id uuid not null references workspaces (id) on delete restrict,
  title        text not null check (btrim(title) = title and title <> '' and char_length(title) <= 200),
  priority     text not null default 'normal' check (priority = any (array['low', 'normal', 'high'])),
  assignee_id  uuid,
  -- A whole day (the same date for everyone) or an exact moment, never both.
  due_on       date,
  due_at       timestamptz,
  contact_id   uuid,
  company_id   uuid,
  lead_id      uuid,
  deal_id      uuid,
  project_id   uuid,
  quote_id     uuid,
  invoice_id   uuid,
  done_at      timestamptz,
  -- When its reminder went out; cleared when the due time or person changes.
  reminded_at  timestamptz,
  -- Goes up with each edit (not with ticking it off), so an older copy cannot be saved over a newer one.
  revision     integer not null default 0 check (revision >= 0),
  create_hash  bytea not null check (octet_length(create_hash) = 32),
  deleted_at   timestamptz,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  constraint uq_tasks_ws_id unique (workspace_id, id),
  constraint ck_tasks_due check (num_nonnulls(due_on, due_at) <= 1),
  constraint ck_tasks_link check (num_nonnulls(contact_id, company_id, lead_id, deal_id, project_id, quote_id, invoice_id) <= 1),
  -- A removed member's tasks stay, with nobody on them.
  constraint fk_tasks_assignee foreign key (workspace_id, assignee_id) references memberships (workspace_id, user_id) on delete set null (assignee_id),
  constraint fk_tasks_contact foreign key (workspace_id, contact_id) references contacts (workspace_id, id) on delete cascade,
  constraint fk_tasks_company foreign key (workspace_id, company_id) references companies (workspace_id, id) on delete cascade,
  constraint fk_tasks_lead foreign key (workspace_id, lead_id) references leads (workspace_id, id) on delete cascade,
  constraint fk_tasks_deal foreign key (workspace_id, deal_id) references deals (workspace_id, id) on delete cascade,
  constraint fk_tasks_project foreign key (workspace_id, project_id) references projects (workspace_id, id) on delete cascade,
  constraint fk_tasks_quote foreign key (workspace_id, quote_id) references quotes (workspace_id, id) on delete cascade,
  constraint fk_tasks_invoice foreign key (workspace_id, invoice_id) references invoices (workspace_id, id) on delete cascade
);
create trigger trg_tasks_updated before update on tasks for each row execute function set_updated_at();
create index idx_tasks_ws_open on tasks (workspace_id, assignee_id) where done_at is null and deleted_at is null;
create index idx_tasks_ws_done on tasks (workspace_id, done_at desc, id desc) where done_at is not null and deleted_at is null;
create index idx_tasks_assignee on tasks (workspace_id, assignee_id);
create index idx_tasks_contact on tasks (workspace_id, contact_id) where contact_id is not null;
create index idx_tasks_company on tasks (workspace_id, company_id) where company_id is not null;
create index idx_tasks_lead on tasks (workspace_id, lead_id) where lead_id is not null;
create index idx_tasks_deal on tasks (workspace_id, deal_id) where deal_id is not null;
create index idx_tasks_project on tasks (workspace_id, project_id) where project_id is not null;
create index idx_tasks_quote on tasks (workspace_id, quote_id) where quote_id is not null;
create index idx_tasks_invoice on tasks (workspace_id, invoice_id) where invoice_id is not null;
-- What the reminder job looks through every minute, across workspaces.
create index idx_tasks_remind_at on tasks (due_at) where due_at is not null and reminded_at is null and done_at is null and deleted_at is null and assignee_id is not null;
create index idx_tasks_remind_on on tasks (due_on) where due_on is not null and reminded_at is null and done_at is null and deleted_at is null and assignee_id is not null;

grant select, insert, update (title, priority, assignee_id, due_on, due_at, done_at, reminded_at, deleted_at, revision, updated_at) on tasks to app_user;
alter table tasks enable row level security;
alter table tasks force row level security;
create policy tasks_read on tasks for select to app_user
  using (workspace_id = (select app_workspace_id()));
create policy tasks_insert on tasks for insert to app_user
  with check (workspace_id = (select app_workspace_id()) and (select app_role()) in ('owner', 'admin', 'member'));
create policy tasks_update on tasks for update to app_user
  using (workspace_id = (select app_workspace_id()) and (select app_role()) in ('owner', 'admin', 'member'))
  with check (workspace_id = (select app_workspace_id()));

create table notifications (
  id           uuid primary key,
  workspace_id uuid not null references workspaces (id) on delete restrict,
  user_id      uuid not null,
  kind         text not null check (kind = any (array['task_due'])),
  task_id      uuid not null,
  read_at      timestamptz,
  created_at   timestamptz not null default now(),
  constraint fk_notifications_user foreign key (workspace_id, user_id) references memberships (workspace_id, user_id) on delete cascade,
  constraint fk_notifications_task foreign key (workspace_id, task_id) references tasks (workspace_id, id) on delete cascade
);
create index idx_notifications_mine on notifications (workspace_id, user_id, created_at desc, id desc);
create index idx_notifications_unread on notifications (workspace_id, user_id) where read_at is null;
create index idx_notifications_task on notifications (workspace_id, task_id);

-- The app only marks them read; the reminder job makes them.
grant select, update (read_at) on notifications to app_user;
alter table notifications enable row level security;
alter table notifications force row level security;
create policy notifications_read on notifications for select to app_user
  using (workspace_id = (select app_workspace_id()) and user_id = (select app_actor_id()));
create policy notifications_update on notifications for update to app_user
  using (workspace_id = (select app_workspace_id()) and user_id = (select app_actor_id()))
  with check (workspace_id = (select app_workspace_id()) and user_id = (select app_actor_id()));

-- A time zone Postgres knows: the browser's list has a few it does not, and one
-- of those must not stop everyone else's reminders.
create function known_time_zone(p_zone text) returns text
  language plpgsql stable
  set search_path = public, pg_temp
  as $$
begin
  perform now() at time zone p_zone;
  return coalesce(p_zone, 'UTC');
exception when invalid_parameter_value then
  return 'UTC';
end $$;

-- Work done for every workspace at once runs as this role, so a request made
-- for one workspace can never start it. Only the worker's own login may take the
-- role: the API's login (crm_app) cannot, even if someone got hold of it.
do $$
begin
  if not exists (select from pg_roles where rolname = 'crm_worker') then
    create role crm_worker nologin noinherit;
  end if;
  if not exists (select from pg_roles where rolname = 'job_runner') then
    create role job_runner nologin;
  end if;
end
$$;
grant app_user, job_runner to crm_worker;
grant usage on schema public to job_runner;

-- The job queue (pg-boss) belongs to the worker's login too, which upgrades its
-- tables. An older worker made them as crm_app, the only things that login owns.
-- That worker still runs until the new one replaces it, and must go on if the
-- deploy stops here: it keeps the use of the queue until the new worker has
-- started, which then takes it away (takeOverQueue).
do $$
begin
  execute format('grant crm_app, crm_worker to %I', current_user);
  if exists (select from pg_namespace where nspname = 'pgboss') then
    reassign owned by crm_app to crm_worker;
    grant usage, create on schema pgboss to crm_app;
    grant all on all tables in schema pgboss to crm_app;
    grant all on all sequences in schema pgboss to crm_app;
    grant execute on all functions in schema pgboss to crm_app;
  else
    create schema pgboss authorization crm_worker;
  end if;
end
$$;

-- Sends the reminders that are due: at the exact time, or for a whole-day task
-- at 9 in the morning where its person is. Marking the task and making the
-- notification are one statement and rows being changed elsewhere are skipped,
-- so a restart or a second worker never sends one twice. The membership is held
-- too: removing someone holds it before their tasks, and neither may wait for the other.
create function send_task_reminders(p_limit integer) returns integer
  language sql volatile security definer
  set search_path = public, pg_temp
  as $$
    with due as (
      select t.id
      from tasks t
      join workspaces w on w.id = t.workspace_id
      join users u on u.id = t.assignee_id
      join memberships m on m.workspace_id = t.workspace_id and m.user_id = t.assignee_id
      where t.done_at is null and t.deleted_at is null and t.reminded_at is null
        and (t.due_at <= now()
          -- No zone is more than 14 hours ahead of UTC, so later days cannot be due yet.
          or (t.due_on <= (now() at time zone 'UTC')::date + 1
            and (t.due_on + time '09:00') at time zone known_time_zone(coalesce(u.timezone, w.timezone)) <= now()))
      limit least(p_limit, 1000)
      for update of t skip locked for key share of m skip locked
    ), marked as (
      update tasks t set reminded_at = now() from due where t.id = due.id
      returning t.id, t.workspace_id, t.assignee_id
    ), sent as (
      insert into notifications (id, workspace_id, user_id, kind, task_id)
      select gen_random_uuid(), m.workspace_id, m.assignee_id, 'task_due', m.id from marked m
      returning 1
    )
    select count(*)::int from sent
  $$;

grant select, update (reminded_at) on tasks to auth_definer;
-- Enough to hold a membership, and to change nothing of it.
grant update (created_at) on memberships to auth_definer;
create policy auth_definer_memberships_hold on memberships for update to auth_definer using (true) with check (false);
create policy auth_definer_tasks_read on tasks for select to auth_definer using (true);
create policy auth_definer_tasks_remind on tasks for update to auth_definer using (true) with check (true);
grant insert on notifications to auth_definer;
create policy auth_definer_notifications_insert on notifications for insert to auth_definer with check (true);

revoke all on function known_time_zone(text), send_task_reminders(integer) from public;
grant execute on function known_time_zone(text) to app_user, auth_definer;
grant execute on function send_task_reminders(integer) to job_runner;
alter function send_task_reminders(integer) owner to auth_definer;
