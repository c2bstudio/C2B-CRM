-- 0033 · Deal pipelines, stages and deals (#43 part 1).
--
-- Deals move through the stages of a pipeline. Every pipeline has exactly one
-- won stage and one lost stage (which cannot be archived), plus any number of
-- open stages. Status follows the stage kind, enforced by the API. Everyone in
-- the workspace reads all three tables; owners, admins and members write deals;
-- owners and admins manage pipelines and stages. None is hard-deleted by the app.

create table pipelines (
  id           uuid primary key,
  workspace_id uuid not null references workspaces (id) on delete restrict,
  name         citext not null check (btrim(name::text) = name::text and name::text <> '' and char_length(name::text) <= 60),
  "position"   integer not null check ("position" >= 0),
  archived_at  timestamptz,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  constraint uq_pipelines_ws_id unique (workspace_id, id)
);
create unique index uq_pipelines_ws_name on pipelines (workspace_id, name) where archived_at is null;
create index idx_pipelines_ws_position on pipelines (workspace_id, "position", created_at asc);
create trigger trg_pipelines_updated before update on pipelines for each row execute function set_updated_at();

create table stages (
  id           uuid primary key,
  workspace_id uuid not null references workspaces (id) on delete restrict,
  pipeline_id  uuid not null,
  name         text not null check (btrim(name) = name and name <> '' and char_length(name) <= 60),
  "position"   integer not null check ("position" >= 0),
  probability  smallint not null check (probability >= 0 and probability <= 100),
  kind         text not null default 'open' check (kind = any (array['open', 'won', 'lost'])),
  archived_at  timestamptz,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  constraint uq_stages_ws_id unique (workspace_id, id),
  constraint uq_stages_ws_pipeline_id unique (workspace_id, pipeline_id, id),
  constraint fk_stages_pipeline foreign key (workspace_id, pipeline_id) references pipelines (workspace_id, id) on delete restrict,
  constraint ck_stages_kind_archived check (kind = 'open' or archived_at is null)
);
create unique index uq_stages_ws_pipeline_terminal on stages (workspace_id, pipeline_id, kind) where kind <> 'open';
create index idx_stages_ws_pipeline_position on stages (workspace_id, pipeline_id, "position");
create trigger trg_stages_updated before update on stages for each row execute function set_updated_at();

create table deals (
  id             uuid primary key,
  workspace_id   uuid not null references workspaces (id) on delete restrict,
  pipeline_id    uuid not null,
  stage_id       uuid not null,
  title          text not null check (btrim(title) = title and title <> '' and char_length(title) <= 200),
  contact_id     uuid,
  company_id     uuid,
  value_paise    bigint not null default 0 check (value_paise >= 0),
  currency       char(3) not null default 'INR',
  owner_id       uuid,
  expected_close date,
  status         text not null default 'open' check (status = any (array['open', 'won', 'lost'])),
  lost_reason    text check (char_length(lost_reason) <= 500),
  won_at         timestamptz,
  lost_at        timestamptz,
  project_id     uuid,
  quote_id       uuid,
  create_hash    bytea check (octet_length(create_hash) = 32),
  revision       integer not null default 0 check (revision >= 0),
  deleted_at     timestamptz,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  constraint uq_deals_ws_id unique (workspace_id, id),
  constraint fk_deals_stage foreign key (workspace_id, pipeline_id, stage_id) references stages (workspace_id, pipeline_id, id) on delete restrict,
  constraint fk_deals_contact foreign key (workspace_id, contact_id) references contacts (workspace_id, id) on delete set null (contact_id),
  constraint fk_deals_company foreign key (workspace_id, company_id) references companies (workspace_id, id) on delete set null (company_id),
  constraint fk_deals_owner foreign key (workspace_id, owner_id) references memberships (workspace_id, user_id) on delete set null (owner_id),
  constraint fk_deals_project foreign key (workspace_id, project_id) references projects (workspace_id, id) on delete set null (project_id),
  constraint fk_deals_quote foreign key (workspace_id, quote_id) references quotes (workspace_id, id) on delete set null (quote_id),
  constraint ck_deals_won check ((status = 'won') = (won_at is not null)),
  constraint ck_deals_lost check ((status = 'lost') = (lost_at is not null)),
  constraint ck_deals_lost_reason_only check (status = 'lost' or lost_reason is null),
  constraint ck_deals_lost_reason_required check (status <> 'lost' or (lost_reason is not null and btrim(lost_reason) <> ''))
);
create index idx_deals_board on deals (workspace_id, pipeline_id, stage_id, updated_at desc, id desc) where deleted_at is null;
create index idx_deals_ws_stage on deals (workspace_id, pipeline_id, stage_id);
create index idx_deals_ws_project on deals (workspace_id, project_id);
create index idx_deals_ws_quote on deals (workspace_id, quote_id);
create index idx_deals_ws_updated on deals (workspace_id, updated_at desc, id desc) where deleted_at is null;
create index idx_deals_ws_owner on deals (workspace_id, owner_id);
create index idx_deals_ws_contact on deals (workspace_id, contact_id);
create index idx_deals_ws_company on deals (workspace_id, company_id);
create index idx_deals_ws_status_close on deals (workspace_id, status, expected_close) where deleted_at is null;
create trigger trg_deals_updated before update on deals for each row execute function set_updated_at();

-- Every workspace gets a default "Sales" pipeline when its owner membership is added,
-- so rolling deploys never leave a new workspace without one.
create function seed_default_pipeline() returns trigger
  language plpgsql security definer set search_path = public, pg_temp
  as $$
declare
  pid uuid;
begin
  perform pg_advisory_xact_lock(hashtextextended('pipelines:' || new.workspace_id::text, 0));
  if exists (select 1 from pipelines where workspace_id = new.workspace_id) then
    return null;
  end if;
  pid := gen_random_uuid();
  insert into pipelines (id, workspace_id, name, "position")
  values (pid, new.workspace_id, 'Sales', 0);
  insert into stages (id, workspace_id, pipeline_id, name, "position", probability, kind) values
    (gen_random_uuid(), new.workspace_id, pid, 'Lead in',     0,  10, 'open'),
    (gen_random_uuid(), new.workspace_id, pid, 'Qualified',   1,  25, 'open'),
    (gen_random_uuid(), new.workspace_id, pid, 'Proposal',    2,  50, 'open'),
    (gen_random_uuid(), new.workspace_id, pid, 'Negotiation', 3,  75, 'open'),
    (gen_random_uuid(), new.workspace_id, pid, 'Won',         4, 100, 'won'),
    (gen_random_uuid(), new.workspace_id, pid, 'Lost',        5,   0, 'lost');
  return null;
end $$;
alter function seed_default_pipeline() owner to auth_definer;

-- Created before the backfill so the lock on memberships prevents a race with new owners.
create trigger trg_memberships_default_pipeline
  after insert on memberships for each row
  when (new.role = 'owner')
  execute function seed_default_pipeline();

-- Backfill existing workspaces that do not have a pipeline yet, before enabling RLS.
do $$
declare
  ws record;
  pid uuid;
begin
  for ws in select id from workspaces where not exists (select 1 from pipelines p where p.workspace_id = workspaces.id) loop
    pid := gen_random_uuid();
    insert into pipelines (id, workspace_id, name, "position")
    values (pid, ws.id, 'Sales', 0);
    insert into stages (id, workspace_id, pipeline_id, name, "position", probability, kind) values
      (gen_random_uuid(), ws.id, pid, 'Lead in',     0,  10, 'open'),
      (gen_random_uuid(), ws.id, pid, 'Qualified',   1,  25, 'open'),
      (gen_random_uuid(), ws.id, pid, 'Proposal',    2,  50, 'open'),
      (gen_random_uuid(), ws.id, pid, 'Negotiation', 3,  75, 'open'),
      (gen_random_uuid(), ws.id, pid, 'Won',         4, 100, 'won'),
      (gen_random_uuid(), ws.id, pid, 'Lost',        5,   0, 'lost');
  end loop;
end $$;

grant select, insert, update (name, "position", archived_at, updated_at) on pipelines to app_user;
grant select, insert on pipelines to auth_definer;
alter table pipelines enable row level security;
alter table pipelines force row level security;
create policy pipelines_read on pipelines for select to app_user
  using (workspace_id = (select app_workspace_id()));
create policy pipelines_insert on pipelines for insert to app_user
  with check (workspace_id = (select app_workspace_id()) and (select app_role()) in ('owner', 'admin'));
create policy pipelines_update on pipelines for update to app_user
  using (workspace_id = (select app_workspace_id()) and (select app_role()) in ('owner', 'admin'))
  with check (workspace_id = (select app_workspace_id()));
create policy auth_definer_pipelines_read on pipelines for select to auth_definer using (true);
create policy auth_definer_pipelines_insert on pipelines for insert to auth_definer with check (true);

grant select, insert, update (name, "position", probability, archived_at, updated_at) on stages to app_user;
grant select, insert on stages to auth_definer;
alter table stages enable row level security;
alter table stages force row level security;
create policy stages_read on stages for select to app_user
  using (workspace_id = (select app_workspace_id()));
create policy stages_insert on stages for insert to app_user
  with check (workspace_id = (select app_workspace_id()) and (select app_role()) in ('owner', 'admin'));
create policy stages_update on stages for update to app_user
  using (workspace_id = (select app_workspace_id()) and (select app_role()) in ('owner', 'admin'))
  with check (workspace_id = (select app_workspace_id()));
create policy auth_definer_stages_read on stages for select to auth_definer using (true);
create policy auth_definer_stages_insert on stages for insert to auth_definer with check (true);

grant select, insert, update (stage_id, title, contact_id, company_id, value_paise, currency, owner_id, expected_close, status, lost_reason, won_at, lost_at, project_id, quote_id, revision, updated_at, deleted_at) on deals to app_user;
alter table deals enable row level security;
alter table deals force row level security;
create policy deals_read on deals for select to app_user
  using (workspace_id = (select app_workspace_id()));
create policy deals_insert on deals for insert to app_user
  with check (workspace_id = (select app_workspace_id()) and (select app_role()) in ('owner', 'admin', 'member'));
create policy deals_update on deals for update to app_user
  using (workspace_id = (select app_workspace_id()) and (select app_role()) in ('owner', 'admin', 'member'))
  with check (workspace_id = (select app_workspace_id()));
