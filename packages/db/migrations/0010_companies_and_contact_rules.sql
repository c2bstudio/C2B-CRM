-- 0010 · Phase 1, sprint 1, part 1: companies, and the rules for contacts.
--
-- 1. companies: the businesses contacts work for (Document 6, section 04).
-- 2. contacts.company_id links a contact to a company of the same workspace.
-- 3. Links stay inside one workspace. Foreign-key checks do not apply
--    row-level security, so a plain reference to companies(id) or users(id)
--    would accept an id from another workspace. The keys below include
--    workspace_id: a contact's company must be in its workspace, and its owner
--    must be a member of it. When that member leaves, owner_id is cleared.
-- 4. Roles: everyone in the workspace reads contacts and companies; owners,
--    admins and members create and change them; viewers only read. Deleting a
--    row outright is for owners and admins (the app soft-deletes with
--    deleted_at). Matches apps/api/src/permissions.ts.
-- 5. Phone numbers are stored in E.164 and are unique per workspace among
--    contacts that are not deleted, like email.
--
-- No new locks. Removing a member now also clears owner_id on that member's
-- contacts and companies, inside the same delete. Code that assigns an owner
-- must take member_lock(owner) before it touches contact or company rows, the
-- same order as the removal (member_lock, then membership, then these rows);
-- otherwise a bulk reassignment and a removal can deadlock.
--
-- The API does not use contacts yet, so the stricter policies change nothing
-- for a running older version.

-- 1. companies ---------------------------------------------------------------
create table companies (
  id           uuid primary key,
  workspace_id uuid not null references workspaces (id) on delete restrict,
  name         text not null check (btrim(name) <> ''),
  domain       citext,
  phone        text check (phone ~ '^\+[1-9][0-9]{6,14}$'),
  gstin        text check (gstin ~ '^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$'),
  address      jsonb not null default '{}' check (jsonb_typeof(address) = 'object'),
  owner_id     uuid,
  custom       jsonb not null default '{}' check (jsonb_typeof(custom) = 'object'),
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  deleted_at   timestamptz,
  constraint uq_companies_ws_id unique (workspace_id, id),
  constraint fk_companies_owner foreign key (workspace_id, owner_id)
    references memberships (workspace_id, user_id) on delete set null (owner_id)
);
create index idx_companies_ws_created on companies (workspace_id, created_at desc);
create index idx_companies_ws_domain on companies (workspace_id, domain);
create index idx_companies_ws_owner on companies (workspace_id, owner_id);
create trigger trg_companies_updated before update on companies for each row execute function set_updated_at();

-- 2 and 3. contacts ---------------------------------------------------------
alter table contacts drop constraint contacts_owner_id_fkey;
alter table contacts
  add column company_id uuid,
  add constraint fk_contacts_company foreign key (workspace_id, company_id)
    references companies (workspace_id, id) on delete set null (company_id),
  add constraint fk_contacts_owner foreign key (workspace_id, owner_id)
    references memberships (workspace_id, user_id) on delete set null (owner_id),
  add constraint ck_contacts_name check (btrim(name) <> ''),
  add constraint ck_contacts_phone check (phone ~ '^\+[1-9][0-9]{6,14}$'),
  add constraint ck_contacts_custom check (jsonb_typeof(custom) = 'object'),
  add constraint ck_contacts_consent check (jsonb_typeof(consent) = 'object');
create index idx_contacts_ws_company on contacts (workspace_id, company_id);
create index idx_contacts_ws_owner on contacts (workspace_id, owner_id);

-- 5. phone ------------------------------------------------------------------
create unique index uq_contacts_ws_phone on contacts (workspace_id, phone) where deleted_at is null;

-- 4. Privileges and row-level security ----------------------------------------
grant select, insert, update, delete on companies to app_user;

alter table companies enable row level security;
alter table companies force row level security;

drop policy tenant_isolation on contacts;

create policy contacts_read on contacts for select to app_user
  using (workspace_id = app_workspace_id() and (select app_role()) is not null);
create policy contacts_insert on contacts for insert to app_user
  with check (workspace_id = app_workspace_id() and (select app_role()) in ('owner', 'admin', 'member'));
create policy contacts_update on contacts for update to app_user
  using (workspace_id = app_workspace_id() and (select app_role()) in ('owner', 'admin', 'member'))
  with check (workspace_id = app_workspace_id());
create policy contacts_delete on contacts for delete to app_user
  using (workspace_id = app_workspace_id() and (select app_role()) in ('owner', 'admin'));

create policy companies_read on companies for select to app_user
  using (workspace_id = app_workspace_id() and (select app_role()) is not null);
create policy companies_insert on companies for insert to app_user
  with check (workspace_id = app_workspace_id() and (select app_role()) in ('owner', 'admin', 'member'));
create policy companies_update on companies for update to app_user
  using (workspace_id = app_workspace_id() and (select app_role()) in ('owner', 'admin', 'member'))
  with check (workspace_id = app_workspace_id());
create policy companies_delete on companies for delete to app_user
  using (workspace_id = app_workspace_id() and (select app_role()) in ('owner', 'admin'));
