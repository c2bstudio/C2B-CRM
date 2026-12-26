-- 0049 · Segments (Phase 3, first part of ticket 37).
--
-- A saved group of contacts, kept as rules and worked out each time it is used,
-- so it is never out of date. The API checks the rules (segmentRules in
-- @c2b/schemas) and refuses one whose tag or field is gone rather than guess.

create table segments (
  id uuid primary key,
  workspace_id uuid not null references workspaces (id) on delete restrict,
  name text not null check (btrim(name) = name and name <> '' and char_length(name) <= 100),
  rules jsonb not null check (jsonb_typeof(rules) = 'object' and char_length(rules::text) <= 20000 and coalesce(rules ->> 'match' = any (array['all', 'any']), false) and case when jsonb_typeof(rules -> 'conditions') = 'array' then jsonb_array_length(rules -> 'conditions') >= 1 and jsonb_array_length(rules -> 'conditions') <= 10 else false end),
  revision integer not null default 0 check (revision >= 0),
  created_by uuid,
  deleted_at timestamptz,
  -- What the create asked for: it is told from another one with the same id also after a change.
  create_hash bytea check (octet_length(create_hash) = 32),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint uq_segments_ws_id unique (workspace_id, id),
  constraint fk_segments_creator foreign key (workspace_id, created_by)
    references memberships (workspace_id, user_id) on delete set null (created_by)
);
create unique index uq_segments_ws_name on segments (workspace_id, lower(name)) where deleted_at is null;
create index idx_segments_creator on segments (workspace_id, created_by);
create trigger trg_segments_updated before update on segments for each row execute function set_updated_at();

grant select, insert, update (name, rules, revision, deleted_at) on segments to app_user;
alter table segments enable row level security;
alter table segments force row level security;
create policy segments_read on segments for select to app_user
  using (workspace_id = (select app_workspace_id()) and (select app_role()) is not null);
create policy segments_insert on segments for insert to app_user
  with check (workspace_id = (select app_workspace_id()) and (select app_role()) in ('owner', 'admin', 'member')
    and created_by = (select app_actor_id()));
create policy segments_update on segments for update to app_user
  using (workspace_id = (select app_workspace_id()) and (select app_role()) in ('owner', 'admin', 'member'))
  with check (workspace_id = (select app_workspace_id()));
