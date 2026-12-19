-- 0027 · Custom fields (Phase 1, ticket 6).
--
-- Each workspace defines its own fields for contacts, companies and leads.
-- Values live in the record's `custom` jsonb, keyed by the field's key; the
-- API checks them against the definitions. Definitions are never deleted,
-- only archived, so stored values always keep their meaning. Everyone in the
-- workspace reads the definitions; owners and admins manage them.

alter table leads add column custom jsonb not null default '{}'
  constraint leads_custom_check check (jsonb_typeof(custom) = 'object');

create table custom_fields (
  id           uuid primary key,
  workspace_id uuid not null references workspaces (id) on delete restrict,
  entity       text not null check (entity in ('contact', 'company', 'lead')),
  key          text not null check (key ~ '^[a-z][a-z0-9_]{0,39}$'),
  label        text not null check (btrim(label) <> '' and char_length(label) <= 80),
  type         text not null check (type in ('text', 'number', 'date', 'select', 'checkbox')),
  options      jsonb not null default '[]' check (jsonb_typeof(options) = 'array' and jsonb_array_length(options) <= 50),
  position     integer not null default 0 check (position >= 0),
  archived_at  timestamptz,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  constraint uq_custom_fields_ws_id unique (workspace_id, id),
  constraint uq_custom_fields_ws_entity_key unique (workspace_id, entity, key)
);
create index idx_custom_fields_ws_entity on custom_fields (workspace_id, entity, position);
create trigger trg_custom_fields_updated before update on custom_fields for each row execute function set_updated_at();

-- The key and type never change: stored values are read by them.
grant select, insert, update (label, options, position, archived_at) on custom_fields to app_user;
alter table custom_fields enable row level security;
alter table custom_fields force row level security;
create policy custom_fields_read on custom_fields for select to app_user
  using (workspace_id = (select app_workspace_id()));
create policy custom_fields_insert on custom_fields for insert to app_user
  with check (workspace_id = (select app_workspace_id()) and (select app_role()) in ('owner', 'admin'));
create policy custom_fields_update on custom_fields for update to app_user
  using (workspace_id = (select app_workspace_id()) and (select app_role()) in ('owner', 'admin'))
  with check (workspace_id = (select app_workspace_id()));
