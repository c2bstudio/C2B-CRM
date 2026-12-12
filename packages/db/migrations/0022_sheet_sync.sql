-- 0022 · Google Sheet sync.
--
-- A workspace can connect the Google Sheet its website already fills (through
-- the C2B Apps Script web app). The API pulls new rows in as leads every few
-- minutes and writes lead status changes back to the sheet, so the script's
-- follow-up emails stop for leads the team has already handled.
--
-- The Apps Script gives each sheet row its own id (crmRef). A lead made from a
-- row keeps it in sheet_ref, so a row comes in once, and a lead deleted here
-- stays deleted instead of returning on the next sync. sheet_status is the
-- status the sheet last had from (or gave to) the CRM; a lead whose status
-- differs is written back on the next sync.
--
-- The connection's secret is sealed with the API's encryption key; the
-- database alone never reveals it.

create table sheet_connections (
  workspace_id  uuid primary key references workspaces (id) on delete restrict,
  url           text not null check (url ~ '^https://script\.google\.com/macros/s/[A-Za-z0-9_-]{10,200}/exec$'),
  secret_sealed bytea not null check (octet_length(secret_sealed) between 29 and 1024),
  -- The member whose role the background sync acts with; it stops if they lose owner or admin.
  connected_by  uuid,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  last_sync_at  timestamptz,
  last_created  integer check (last_created >= 0),
  last_error    text check (char_length(last_error) <= 300),
  constraint fk_sheet_connections_member foreign key (workspace_id, connected_by)
    references memberships (workspace_id, user_id) on delete set null (connected_by)
);
create index idx_sheet_connections_member on sheet_connections (workspace_id, connected_by);
create trigger trg_sheet_connections_updated before update on sheet_connections for each row execute function set_updated_at();

grant select, insert, update, delete on sheet_connections to app_user;
alter table sheet_connections enable row level security;
alter table sheet_connections force row level security;
create policy sheet_connections_read on sheet_connections for select to app_user
  using (workspace_id = (select app_workspace_id()) and (select app_role()) in ('owner', 'admin'));
create policy sheet_connections_insert on sheet_connections for insert to app_user
  with check (workspace_id = (select app_workspace_id()) and (select app_role()) in ('owner', 'admin'));
create policy sheet_connections_update on sheet_connections for update to app_user
  using (workspace_id = (select app_workspace_id()) and (select app_role()) in ('owner', 'admin'))
  with check (workspace_id = (select app_workspace_id()));
create policy sheet_connections_delete on sheet_connections for delete to app_user
  using (workspace_id = (select app_workspace_id()) and (select app_role()) in ('owner', 'admin'));

alter table leads add column sheet_ref uuid;
alter table leads add column sheet_status text
  constraint leads_sheet_status_check check (sheet_status = any (array['new', 'contacted', 'qualified', 'unqualified', 'converted']));
-- Not limited to live leads: a deleted lead keeps its row's id, so the row is not brought back.
create unique index uq_leads_ws_sheet_ref on leads (workspace_id, sheet_ref) where sheet_ref is not null;
-- Leads whose status still has to be written to the sheet.
create index idx_leads_ws_sheet_pending on leads (workspace_id)
  where sheet_ref is not null and deleted_at is null and sheet_status is distinct from status;

-- The background sync runs before any workspace is known. This lists the
-- connected workspaces and the member to act as, and nothing else; the sync
-- then reads the connection under that member's role, like a request would.
grant select on sheet_connections to auth_definer;
create policy auth_definer_sheet_targets on sheet_connections for select to auth_definer using (true);

create function sheet_sync_targets() returns table (workspace_id uuid, connected_by uuid)
  language sql stable security definer
  set search_path = public, pg_temp
  as $$
    select c.workspace_id, c.connected_by
      from sheet_connections c
      join workspaces w on w.id = c.workspace_id and w.deleted_at is null
      where c.connected_by is not null
  $$;
alter function sheet_sync_targets() owner to auth_definer;
revoke all on function sheet_sync_targets() from public;
grant execute on function sheet_sync_targets() to app_user;
