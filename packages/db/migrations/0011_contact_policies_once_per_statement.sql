-- 0011 · Review follow-up for 0010 (PR #4, 2026-12-06).
--
-- The contacts and companies policies called app_workspace_id() directly in
-- each row check. They now call it as (select app_workspace_id()), like
-- app_role(), so Postgres works it out once per statement. Same rules as
-- 0010; only the form of the call changes.

drop policy contacts_read on contacts;
drop policy contacts_insert on contacts;
drop policy contacts_update on contacts;
drop policy contacts_delete on contacts;
drop policy companies_read on companies;
drop policy companies_insert on companies;
drop policy companies_update on companies;
drop policy companies_delete on companies;

create policy contacts_read on contacts for select to app_user
  using (workspace_id = (select app_workspace_id()) and (select app_role()) is not null);
create policy contacts_insert on contacts for insert to app_user
  with check (workspace_id = (select app_workspace_id()) and (select app_role()) in ('owner', 'admin', 'member'));
create policy contacts_update on contacts for update to app_user
  using (workspace_id = (select app_workspace_id()) and (select app_role()) in ('owner', 'admin', 'member'))
  with check (workspace_id = (select app_workspace_id()));
create policy contacts_delete on contacts for delete to app_user
  using (workspace_id = (select app_workspace_id()) and (select app_role()) in ('owner', 'admin'));

create policy companies_read on companies for select to app_user
  using (workspace_id = (select app_workspace_id()) and (select app_role()) is not null);
create policy companies_insert on companies for insert to app_user
  with check (workspace_id = (select app_workspace_id()) and (select app_role()) in ('owner', 'admin', 'member'));
create policy companies_update on companies for update to app_user
  using (workspace_id = (select app_workspace_id()) and (select app_role()) in ('owner', 'admin', 'member'))
  with check (workspace_id = (select app_workspace_id()));
create policy companies_delete on companies for delete to app_user
  using (workspace_id = (select app_workspace_id()) and (select app_role()) in ('owner', 'admin'));
