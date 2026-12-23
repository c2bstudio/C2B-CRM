-- 0040 · Workflows: when something happens to a record, take these steps (Phase 1, ticket 22).
--
-- A workflow has a draft anyone in charge edits, and published versions that
-- never change. Triggers on the record tables start a run of each live version
-- that listens. A run carries the steps still to do, so editing or publishing
-- again never touches one already going, and a worker can stop and restart at
-- any point: a step's change and the move to the next step are one
-- transaction (packages/db/src/workflow-engine.ts).
--
-- Loops: a run remembers the workflows that led to it (chain), and a change
-- made by a run never starts a workflow already in its chain. So a chain of
-- workflows ends, whatever they do to each other.

create table workflows (
  id           uuid primary key,
  workspace_id uuid not null references workspaces (id) on delete restrict,
  name         text not null check (btrim(name) = name and name <> '' and char_length(name) <= 100),
  -- The draft: what starts it and what it does. The API checks both before they are published.
  trigger      jsonb not null check (jsonb_typeof(trigger) = 'object'),
  steps        jsonb not null check (jsonb_typeof(steps) = 'array' and jsonb_array_length(steps) <= 30),
  -- The version that listens; none while it is off.
  live_version integer,
  last_version integer not null default 0 check (last_version >= 0),
  revision     integer not null default 0 check (revision >= 0),
  create_hash  bytea not null check (octet_length(create_hash) = 32),
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  deleted_at   timestamptz,
  constraint uq_workflows_ws_id unique (workspace_id, id),
  constraint ck_workflows_live check (live_version is null or (live_version >= 1 and live_version <= last_version and deleted_at is null))
);
create index idx_workflows_ws_created on workflows (workspace_id, created_at desc) where deleted_at is null;
create trigger trg_workflows_updated before update on workflows for each row execute function set_updated_at();

create table workflow_versions (
  id            uuid primary key,
  workspace_id  uuid not null references workspaces (id) on delete restrict,
  workflow_id   uuid not null,
  version       integer not null check (version >= 1),
  trigger_kind  text not null check (trigger_kind = any (array['lead_created', 'form_submitted', 'lead_status', 'lead_tagged', 'contact_tagged', 'deal_stage', 'deal_won', 'quote_sent', 'project_done', 'invoice_overdue'])),
  -- Only this status, stage, tag or form; any when null.
  trigger_match text check (char_length(trigger_match) <= 100),
  steps         jsonb not null check (jsonb_typeof(steps) = 'array' and jsonb_array_length(steps) >= 1 and jsonb_array_length(steps) <= 30),
  -- Its runs act as this member, with the rights they have at the time.
  published_by  uuid,
  created_at    timestamptz not null default now(),
  constraint uq_workflow_versions_ws_id unique (workspace_id, id),
  constraint uq_workflow_versions_number unique (workspace_id, workflow_id, version),
  constraint fk_workflow_versions_workflow foreign key (workspace_id, workflow_id) references workflows (workspace_id, id) on delete cascade,
  constraint fk_workflow_versions_publisher foreign key (workspace_id, published_by) references memberships (workspace_id, user_id) on delete set null (published_by)
);
create index idx_workflow_versions_trigger on workflow_versions (workspace_id, trigger_kind);
create index idx_workflow_versions_publisher on workflow_versions (workspace_id, published_by);

create table workflow_runs (
  id           uuid primary key,
  workspace_id uuid not null references workspaces (id) on delete restrict,
  workflow_id  uuid not null,
  version      integer not null,
  subject_type text not null check (subject_type = any (array['lead', 'contact', 'deal', 'quote', 'project', 'invoice'])),
  subject_id   uuid not null,
  -- What started it; the same event never starts a workflow twice.
  event_key    text not null check (event_key <> '' and char_length(event_key) <= 200),
  chain        uuid[] not null default '{}',
  status       text not null default 'waiting' check (status = any (array['waiting', 'done', 'failed', 'stopped'])),
  -- The steps still to do, first one next.
  todo         jsonb not null check (jsonb_typeof(todo) = 'array'),
  due_at       timestamptz not null default now(),
  -- Failed tries of the step that is next.
  attempts     integer not null default 0 check (attempts >= 0),
  -- A worker holds it until then; lease counts the times it was taken, so a slow worker cannot write over a newer one.
  locked_until timestamptz,
  lease        integer not null default 0,
  steps_done   integer not null default 0 check (steps_done >= 0),
  error        text check (char_length(error) <= 300),
  created_at   timestamptz not null default now(),
  finished_at  timestamptz,
  constraint uq_workflow_runs_ws_id unique (workspace_id, id),
  constraint uq_workflow_runs_event unique (workspace_id, workflow_id, event_key),
  constraint ck_workflow_runs_finished check ((status = 'waiting') = (finished_at is null)),
  constraint fk_workflow_runs_version foreign key (workspace_id, workflow_id, version) references workflow_versions (workspace_id, workflow_id, version) on delete cascade
);
create index idx_workflow_runs_due on workflow_runs (due_at) where status = 'waiting';
create index idx_workflow_runs_open on workflow_runs (workspace_id, workflow_id, status) where status in ('waiting', 'failed');
create index idx_workflow_runs_ws_workflow on workflow_runs (workspace_id, workflow_id, created_at desc, id desc);

create table workflow_run_steps (
  workspace_id uuid not null,
  run_id       uuid not null,
  n            integer not null check (n >= 1),
  step_id      text not null check (char_length(step_id) <= 40),
  kind         text not null check (char_length(kind) <= 40),
  outcome      text not null check (outcome = any (array['done', 'failed'])),
  detail       text check (char_length(detail) <= 300),
  at           timestamptz not null default now(),
  primary key (workspace_id, run_id, n),
  constraint fk_workflow_run_steps_run foreign key (workspace_id, run_id) references workflow_runs (workspace_id, id) on delete cascade
);

-- Everyone sees them; owners and admins change them. Runs are only read: the functions below write them.
grant select, insert, update (name, trigger, steps, live_version, last_version, revision, deleted_at) on workflows to app_user;
grant select, insert on workflow_versions to app_user;
grant select on workflow_runs, workflow_run_steps to app_user;
alter table workflows enable row level security;
alter table workflows force row level security;
alter table workflow_versions enable row level security;
alter table workflow_versions force row level security;
alter table workflow_runs enable row level security;
alter table workflow_runs force row level security;
alter table workflow_run_steps enable row level security;
alter table workflow_run_steps force row level security;
create policy workflows_read on workflows for select to app_user using (workspace_id = (select app_workspace_id()) and (select app_role()) is not null);
create policy workflows_insert on workflows for insert to app_user
  with check (workspace_id = (select app_workspace_id()) and (select app_role()) in ('owner', 'admin'));
create policy workflows_update on workflows for update to app_user
  using (workspace_id = (select app_workspace_id()) and (select app_role()) in ('owner', 'admin'))
  with check (workspace_id = (select app_workspace_id()));
create policy workflow_versions_read on workflow_versions for select to app_user using (workspace_id = (select app_workspace_id()) and (select app_role()) is not null);
create policy workflow_versions_insert on workflow_versions for insert to app_user
  with check (workspace_id = (select app_workspace_id()) and published_by = (select app_actor_id()) and (select app_role()) in ('owner', 'admin'));
create policy workflow_runs_read on workflow_runs for select to app_user using (workspace_id = (select app_workspace_id()) and (select app_role()) is not null);
create policy workflow_run_steps_read on workflow_run_steps for select to app_user using (workspace_id = (select app_workspace_id()) and (select app_role()) is not null);

grant select on workflows, workflow_versions to auth_definer;
grant select, insert, update on workflow_runs to auth_definer;
grant select, insert on workflow_run_steps to auth_definer;
create policy auth_definer_workflows on workflows for select to auth_definer using (true);
create policy auth_definer_workflow_versions on workflow_versions for select to auth_definer using (true);
create policy auth_definer_workflow_runs on workflow_runs for all to auth_definer using (true) with check (true);
create policy auth_definer_workflow_run_steps on workflow_run_steps for all to auth_definer using (true) with check (true);

/** The workflows that led to the change being made now; set by the engine only. */
create function workflow_chain() returns uuid[]
  language sql stable
  set search_path = public, pg_temp
  as $$ select coalesce(nullif(current_setting('app.workflow_chain', true), ''), '{}')::uuid[] $$;

/** Starts a run of every live workflow that listens for this. plpgsql keeps its plan, which matters on every lead that comes in. */
create function start_workflow_runs(p_workspace uuid, p_kind text, p_match text, p_type text, p_subject uuid, p_key text) returns integer
  language plpgsql volatile
  set search_path = public, pg_temp
  as $$
declare
  made integer;
begin
  insert into workflow_runs (id, workspace_id, workflow_id, version, subject_type, subject_id, event_key, chain, todo)
    select gen_random_uuid(), w.workspace_id, w.id, v.version, p_type, p_subject, p_key, workflow_chain() || w.id, v.steps
    from workflow_versions v
    join workflows w on w.workspace_id = v.workspace_id and w.id = v.workflow_id and w.live_version = v.version and w.deleted_at is null
    where v.workspace_id = p_workspace and v.trigger_kind = p_kind and (v.trigger_match is null or v.trigger_match = p_match)
      and w.id <> all (workflow_chain())
    on conflict (workspace_id, workflow_id, event_key) do nothing;
  get diagnostics made = row_count;
  return made;
end $$;

/** One function for every table that starts workflows. */
create function workflows_on_change() returns trigger
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
begin
  case tg_table_name
    when 'leads' then
      if tg_op = 'INSERT' then
        -- A file of old leads must not set off a follow-up for each.
        if new.import_ref is null then
          perform start_workflow_runs(new.workspace_id, 'lead_created', null, 'lead', new.id, new.id::text);
        end if;
        if new.form_id is not null then
          perform start_workflow_runs(new.workspace_id, 'form_submitted', new.form_id::text, 'lead', new.id, new.id::text);
        end if;
      else
        perform start_workflow_runs(new.workspace_id, 'lead_status', new.status, 'lead', new.id, gen_random_uuid()::text);
      end if;
    when 'deals' then
      if tg_argv[0] = 'won' then
        perform start_workflow_runs(new.workspace_id, 'deal_won', null, 'deal', new.id, gen_random_uuid()::text);
      else
        perform start_workflow_runs(new.workspace_id, 'deal_stage', new.stage_id::text, 'deal', new.id, gen_random_uuid()::text);
      end if;
    when 'quotes' then
      perform start_workflow_runs(new.workspace_id, 'quote_sent', null, 'quote', new.id, gen_random_uuid()::text);
    when 'projects' then
      perform start_workflow_runs(new.workspace_id, 'project_done', null, 'project', new.id, gen_random_uuid()::text);
    when 'lead_tags' then
      perform start_workflow_runs(new.workspace_id, 'lead_tagged', new.tag_id::text, 'lead', new.lead_id, gen_random_uuid()::text);
    when 'contact_tags' then
      perform start_workflow_runs(new.workspace_id, 'contact_tagged', new.tag_id::text, 'contact', new.contact_id, gen_random_uuid()::text);
  end case;
  return null;
end $$;
create trigger trg_leads_workflows after insert on leads for each row execute function workflows_on_change();
create trigger trg_leads_status_workflows after update of status on leads for each row
  when (old.status is distinct from new.status and new.deleted_at is null) execute function workflows_on_change();
create trigger trg_deals_workflows after update of stage_id on deals for each row
  when (old.stage_id is distinct from new.stage_id and new.deleted_at is null) execute function workflows_on_change();
create trigger trg_deals_won_workflows after update of status on deals for each row
  when (old.status <> 'won' and new.status = 'won' and new.deleted_at is null) execute function workflows_on_change('won');
create trigger trg_quotes_workflows after update of status on quotes for each row
  when (old.status = 'draft' and new.status = 'sent' and new.deleted_at is null) execute function workflows_on_change();
create trigger trg_projects_workflows after update of status on projects for each row
  when (old.status <> 'done' and new.status = 'done' and new.deleted_at is null) execute function workflows_on_change();
create trigger trg_lead_tags_workflows after insert on lead_tags for each row execute function workflows_on_change();
create trigger trg_contact_tags_workflows after insert on contact_tags for each row execute function workflows_on_change();

/**
 * Invoices that went past their due date in the workspace's own time zone, once
 * for each due date. Only the last 7 days, so switching a workflow on does not
 * chase every old invoice at once.
 */
create function start_overdue_workflow_runs() returns integer
  language sql volatile security definer
  set search_path = public, pg_temp
  as $$
    select coalesce(sum(start_workflow_runs(i.workspace_id, 'invoice_overdue', null, 'invoice', i.id, i.id || ':' || i.due_on)), 0)::int
    from (select distinct v.workspace_id from workflow_versions v
          join workflows w on w.workspace_id = v.workspace_id and w.id = v.workflow_id and w.live_version = v.version
          where v.trigger_kind = 'invoice_overdue') l
    join workspaces w on w.id = l.workspace_id and w.deleted_at is null
    cross join lateral (select (now() at time zone known_time_zone(w.timezone))::date as today) t
    join invoices i on i.workspace_id = l.workspace_id and i.status = 'sent' and i.deleted_at is null
      and i.due_on < t.today and i.due_on >= t.today - 7
  $$;

/**
 * Takes the runs that are due for a worker, for 5 minutes. At most 50 of one
 * workspace a call, so a long queue in one never holds up the others.
 */
create function claim_workflow_runs(p_limit integer)
  returns table (id uuid, workspace_id uuid, workflow_id uuid, actor_id uuid, lease integer)
  language sql volatile security definer
  set search_path = public, pg_temp
  as $$
    -- A run that began while its workflow was being deleted was not there yet for the delete to stop.
    with orphans as (
      update workflow_runs r set status = 'stopped', finished_at = now(), locked_until = null
      from workflows w
      where w.workspace_id = r.workspace_id and w.id = r.workflow_id and w.deleted_at is not null and r.status = 'waiting' and r.due_at <= now()
    ), due as (
      select r.id, row_number() over (partition by r.workspace_id order by r.due_at, r.id) as nth, r.due_at
      from workflow_runs r join workflows w on w.workspace_id = r.workspace_id and w.id = r.workflow_id and w.deleted_at is null
      where r.status = 'waiting' and r.due_at <= now() and (r.locked_until is null or r.locked_until < now())
    ), taken as (
      select r.id from workflow_runs r
      where r.id in (select d.id from due d where d.nth <= 50 order by d.nth, d.due_at limit least(p_limit, 500))
        -- Looked at again under the lock: another worker may have taken it meanwhile.
        and r.status = 'waiting' and r.due_at <= now() and (r.locked_until is null or r.locked_until < now())
      for update skip locked
    )
    update workflow_runs r set locked_until = now() + interval '5 minutes', lease = r.lease + 1
    from taken, workflow_versions v
    where r.id = taken.id and v.workspace_id = r.workspace_id and v.workflow_id = r.workflow_id and v.version = r.version
    returning r.id, r.workspace_id, r.workflow_id, v.published_by, r.lease
  $$;

/** The run a worker holds, locked until its step is written; nothing once it is stopped, its workflow is deleted or another worker has it. */
create function hold_workflow_run(p_run uuid, p_lease integer)
  returns table (todo jsonb, subject_type text, subject_id uuid, attempts integer, chain uuid[])
  language sql volatile security definer
  set search_path = public, pg_temp
  as $$
    select r.todo, r.subject_type, r.subject_id, r.attempts, r.chain from workflow_runs r
    where r.id = p_run and r.lease = p_lease and r.status = 'waiting'
      and exists (select from workflows w where w.workspace_id = r.workspace_id and w.id = r.workflow_id and w.deleted_at is null)
    for update
  $$;

/** Writes what a step did and what is left. The step's own change is in the same transaction. */
create function advance_workflow_run(p_run uuid, p_step text, p_kind text, p_detail text, p_todo jsonb, p_due timestamptz) returns void
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  r workflow_runs;
begin
  update workflow_runs t set todo = p_todo, steps_done = t.steps_done + 1, attempts = 0, error = null,
      due_at = coalesce(p_due, now()), locked_until = case when p_due is null then t.locked_until end,
      status = case when p_todo = '[]'::jsonb then 'done' else 'waiting' end,
      finished_at = case when p_todo = '[]'::jsonb then now() end
    where t.id = p_run and t.status = 'waiting' returning t.* into strict r;
  insert into workflow_run_steps (workspace_id, run_id, n, step_id, kind, outcome, detail)
    select r.workspace_id, r.id, coalesce(max(s.n), 0) + 1, p_step, p_kind, 'done', left(p_detail, 300)
    from workflow_run_steps s where s.workspace_id = r.workspace_id and s.run_id = r.id;
end $$;

/** A step that failed: tried again after 1 and then 5 minutes, unless trying again cannot help. */
create function fail_workflow_run(p_run uuid, p_lease integer, p_step text, p_kind text, p_error text, p_final boolean) returns void
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  r workflow_runs;
begin
  update workflow_runs t set attempts = t.attempts + 1, error = left(p_error, 300), locked_until = null,
      due_at = now() + case when t.attempts = 0 then interval '1 minute' else interval '5 minutes' end,
      status = case when p_final or t.attempts >= 2 then 'failed' else 'waiting' end,
      finished_at = case when p_final or t.attempts >= 2 then now() end
    where t.id = p_run and t.lease = p_lease and t.status = 'waiting' returning t.* into r;
  if not found then return; end if;   -- stopped, or another worker has it now
  insert into workflow_run_steps (workspace_id, run_id, n, step_id, kind, outcome, detail)
    select r.workspace_id, r.id, coalesce(max(s.n), 0) + 1, p_step, p_kind, 'failed', left(p_error, 300)
    from workflow_run_steps s where s.workspace_id = r.workspace_id and s.run_id = r.id;
end $$;

/** Owners and admins stop a waiting run. False when it had finished, or is not theirs. */
create function stop_workflow_run(p_run uuid) returns boolean
  language sql volatile security definer
  set search_path = public, pg_temp
  as $$
    with stopped as (
      update workflow_runs r set status = 'stopped', finished_at = now(), locked_until = null
      where r.id = p_run and r.status = 'waiting' and r.workspace_id = app_workspace_id() and app_role() in ('owner', 'admin')
      returning 1)
    select exists (select from stopped)
  $$;

/** A deleted workflow stops where it is; one that is only switched off lets its runs finish. */
create function workflows_stop_runs() returns trigger
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
begin
  update workflow_runs r set status = 'stopped', finished_at = now(), locked_until = null
    where r.workspace_id = new.workspace_id and r.workflow_id = new.id and r.status = 'waiting';
  return null;
end $$;
create trigger trg_workflows_deleted after update of deleted_at on workflows for each row
  when (old.deleted_at is null and new.deleted_at is not null) execute function workflows_stop_runs();

revoke all on function workflows_stop_runs(), workflow_chain(), start_workflow_runs(uuid, text, text, text, uuid, text), workflows_on_change(), start_overdue_workflow_runs(),
  claim_workflow_runs(integer), hold_workflow_run(uuid, integer), advance_workflow_run(uuid, text, text, text, jsonb, timestamptz),
  fail_workflow_run(uuid, integer, text, text, text, boolean), stop_workflow_run(uuid) from public;
grant execute on function workflow_chain(), start_workflow_runs(uuid, text, text, text, uuid, text) to auth_definer;
grant execute on function start_overdue_workflow_runs(), claim_workflow_runs(integer), hold_workflow_run(uuid, integer),
  advance_workflow_run(uuid, text, text, text, jsonb, timestamptz), fail_workflow_run(uuid, integer, text, text, text, boolean) to job_runner;
grant execute on function stop_workflow_run(uuid) to app_user;
alter function workflows_on_change() owner to auth_definer;
alter function workflows_stop_runs() owner to auth_definer;
alter function start_overdue_workflow_runs() owner to auth_definer;
alter function claim_workflow_runs(integer) owner to auth_definer;
alter function hold_workflow_run(uuid, integer) owner to auth_definer;
alter function advance_workflow_run(uuid, text, text, text, jsonb, timestamptz) owner to auth_definer;
alter function fail_workflow_run(uuid, integer, text, text, text, boolean) owner to auth_definer;
alter function stop_workflow_run(uuid) owner to auth_definer;
