-- 0017 · Phase 1, sprint 2, part 1: projects and milestones.
--
-- Delivery after a deal is won (Document 6, Projects & client portal). A
-- project belongs to a contact and moves through planning, active, on hold
-- and done. Milestones break it into weighted steps; progress is the done
-- share of the weights, worked out by the API whenever milestones change and
-- stored on the project so lists need no join. client_visible marks the
-- milestones a client will see once the portal exists.
--
-- Same rules as contacts: everyone reads; owners, admins and members write;
-- only owners and admins delete projects outright (the app soft-deletes).
-- Members may delete milestones, which are part of a project's plan.
-- Milestones go with their project. A contact with projects cannot be
-- removed outright (Document 6: projects restrict contact deletion).

create table projects (
  id           uuid primary key,
  workspace_id uuid not null references workspaces (id) on delete restrict,
  name         text not null check (btrim(name) <> '' and char_length(name) <= 200),
  contact_id   uuid,
  status       text not null default 'planning' check (status in ('planning', 'active', 'on_hold', 'done')),
  progress     smallint not null default 0 check (progress between 0 and 100),
  start_on     date,
  due_on       date,
  notes        text check (char_length(notes) <= 5000),
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  deleted_at   timestamptz,
  constraint uq_projects_ws_id unique (workspace_id, id),
  constraint fk_projects_contact foreign key (workspace_id, contact_id) references contacts (workspace_id, id),
  constraint ck_projects_dates check (due_on is null or start_on is null or due_on >= start_on)
);
create index idx_projects_ws_created on projects (workspace_id, created_at desc);
create index idx_projects_ws_status on projects (workspace_id, status, created_at desc) where deleted_at is null;
create index idx_projects_ws_contact on projects (workspace_id, contact_id);
create index idx_projects_name_trgm on projects using gin (name gin_trgm_ops) where deleted_at is null;
create trigger trg_projects_updated before update on projects for each row execute function set_updated_at();

create table milestones (
  id             uuid primary key,
  workspace_id   uuid not null references workspaces (id) on delete restrict,
  project_id     uuid not null,
  name           text not null check (btrim(name) <> '' and char_length(name) <= 200),
  position       integer not null check (position >= 0),
  weight         smallint not null default 1 check (weight between 1 and 100),
  due_on         date,
  done_at        timestamptz,
  client_visible boolean not null default false,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  constraint fk_milestones_project foreign key (workspace_id, project_id)
    references projects (workspace_id, id) on delete cascade
);
create index idx_milestones_project on milestones (workspace_id, project_id, position);
create trigger trg_milestones_updated before update on milestones for each row execute function set_updated_at();

grant select, insert, update, delete on projects, milestones to app_user;
alter table projects enable row level security;
alter table projects force row level security;
alter table milestones enable row level security;
alter table milestones force row level security;

create policy projects_read on projects for select to app_user
  using (workspace_id = (select app_workspace_id()) and (select app_role()) is not null);
create policy projects_insert on projects for insert to app_user
  with check (workspace_id = (select app_workspace_id()) and (select app_role()) in ('owner', 'admin', 'member'));
create policy projects_update on projects for update to app_user
  using (workspace_id = (select app_workspace_id()) and (select app_role()) in ('owner', 'admin', 'member'))
  with check (workspace_id = (select app_workspace_id()));
create policy projects_delete on projects for delete to app_user
  using (workspace_id = (select app_workspace_id()) and (select app_role()) in ('owner', 'admin'));

create policy milestones_read on milestones for select to app_user
  using (workspace_id = (select app_workspace_id()) and (select app_role()) is not null);
create policy milestones_insert on milestones for insert to app_user
  with check (workspace_id = (select app_workspace_id()) and (select app_role()) in ('owner', 'admin', 'member'));
create policy milestones_update on milestones for update to app_user
  using (workspace_id = (select app_workspace_id()) and (select app_role()) in ('owner', 'admin', 'member'))
  with check (workspace_id = (select app_workspace_id()));
create policy milestones_delete on milestones for delete to app_user
  using (workspace_id = (select app_workspace_id()) and (select app_role()) in ('owner', 'admin', 'member'));
