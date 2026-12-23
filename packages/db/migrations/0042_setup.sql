-- 0042 · Sample data (Phase 2, ticket 30).
--
-- Which records are samples, so taking them away again never touches a real
-- one. Starter sets for an industry need no table: they are matched by name.

create table sample_records (
  workspace_id uuid not null references workspaces (id) on delete restrict,
  entity       text not null check (entity = any (array['company', 'contact', 'lead', 'deal', 'project', 'task'])),
  record_id    uuid not null,
  created_at   timestamptz not null default now(),
  primary key (workspace_id, entity, record_id)
);

grant select, insert, delete on sample_records to app_user;
alter table sample_records enable row level security;
alter table sample_records force row level security;
create policy sample_records_read on sample_records for select to app_user
  using (workspace_id = (select app_workspace_id()) and (select app_role()) is not null);
create policy sample_records_insert on sample_records for insert to app_user
  with check (workspace_id = (select app_workspace_id()) and (select app_role()) in ('owner', 'admin'));
create policy sample_records_delete on sample_records for delete to app_user
  using (workspace_id = (select app_workspace_id()) and (select app_role()) in ('owner', 'admin'));
