-- 0001 · Tenancy, identity and the first tenant table (contacts).
-- Source of truth for the schema; src/schema.ts mirrors it for typed queries,
-- and test/schema-sync.test.ts fails if the two drift apart.

create extension if not exists citext;

-- Roles ---------------------------------------------------------------------
-- app_user and portal_user hold table privileges but cannot log in. The API
-- logs in as crm_app (created per environment, NOINHERIT) and must
-- SET LOCAL ROLE inside a transaction to touch any table: forgetting the
-- tenant helper fails with "permission denied" instead of leaking data.
do $$
begin
  if not exists (select from pg_roles where rolname = 'app_user') then
    create role app_user nologin;
  end if;
  if not exists (select from pg_roles where rolname = 'portal_user') then
    create role portal_user nologin;
  end if;
end
$$;

grant usage on schema public to app_user, portal_user;

-- Request context, set by withTenant() with SET LOCAL semantics.
create or replace function app_workspace_id() returns uuid
  language sql stable
  as $$ select nullif(current_setting('app.workspace_id', true), '')::uuid $$;

create or replace function app_actor_id() returns uuid
  language sql stable
  as $$ select nullif(current_setting('app.actor_id', true), '')::uuid $$;

create or replace function set_updated_at() returns trigger
  language plpgsql
  as $$ begin new.updated_at = now(); return new; end $$;

-- Platform ------------------------------------------------------------------
create table agencies (
  id          uuid primary key,
  name        text not null,
  plan        text not null default 'free'
              check (plan in ('free', 'starter', 'growth', 'pro', 'agency')),
  status      text not null default 'active' check (status in ('active', 'suspended', 'closed')),
  billing_ref text unique,
  white_label jsonb not null default '{}',
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

create table users (
  id            uuid primary key,
  email         citext not null unique,
  name          text not null,
  password_hash text,
  mfa_secret    bytea,
  mfa_enabled   boolean not null default false,
  last_login_at timestamptz,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  deleted_at    timestamptz
);

create table agency_members (
  id         uuid primary key,
  agency_id  uuid not null references agencies (id) on delete cascade,
  user_id    uuid not null references users (id) on delete restrict,
  role       text not null check (role in ('owner', 'admin')),
  created_at timestamptz not null default now(),
  unique (agency_id, user_id)
);

create table workspaces (
  id         uuid primary key,
  agency_id  uuid not null references agencies (id) on delete restrict,
  name       text not null,
  slug       text not null unique,
  timezone   text not null default 'Asia/Kolkata',
  locale     text not null default 'en-IN',
  currency   char(3) not null default 'INR',
  settings   jsonb not null default '{}',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz
);
create index idx_workspaces_agency_id on workspaces (agency_id);

create table memberships (
  id           uuid primary key,
  workspace_id uuid not null references workspaces (id) on delete cascade,
  user_id      uuid not null references users (id) on delete restrict,
  role         text not null check (role in ('owner', 'admin', 'member', 'viewer')),
  permissions  jsonb not null default '{}',
  created_at   timestamptz not null default now(),
  constraint uq_memberships_ws_user unique (workspace_id, user_id)
);
create index idx_memberships_user_id on memberships (user_id);

create table invitations (
  id           uuid primary key,
  workspace_id uuid not null references workspaces (id) on delete cascade,
  email        citext not null,
  role         text not null check (role in ('admin', 'member', 'viewer')),
  token_hash   text not null unique,
  invited_by   uuid references users (id) on delete set null,
  expires_at   timestamptz not null,
  accepted_at  timestamptz,
  created_at   timestamptz not null default now()
);

create table sessions (
  id           text primary key,              -- SHA-256 of the cookie token
  user_id      uuid not null references users (id) on delete cascade,
  workspace_id uuid references workspaces (id) on delete cascade,
  expires_at   timestamptz not null,
  ip           inet,
  user_agent   text,
  created_at   timestamptz not null default now(),
  last_seen_at timestamptz not null default now()
);
create index idx_sessions_expires_at on sessions (expires_at);
create index idx_sessions_user_id on sessions (user_id);

create table api_keys (
  id           uuid primary key,
  workspace_id uuid not null references workspaces (id) on delete cascade,
  name         text not null,
  prefix       text not null,
  key_hash     text not null unique,
  scopes       text[] not null default '{}',
  created_by   uuid references users (id) on delete set null,
  last_used_at timestamptz,
  revoked_at   timestamptz,
  created_at   timestamptz not null default now()
);

create table audit_logs (
  id          uuid primary key,
  workspace_id uuid not null references workspaces (id) on delete restrict,
  actor_type  text not null check (actor_type in ('user', 'portal_user', 'api_key', 'system')),
  actor_id    uuid,
  action      text not null,
  entity_type text,
  entity_id   uuid,
  diff        jsonb,
  ip          inet,
  created_at  timestamptz not null default now()
);
create index idx_audit_logs_ws_created on audit_logs (workspace_id, created_at desc);

-- CRM: the first tenant table, used by the isolation tests from day one.
create table contacts (
  id           uuid primary key,
  workspace_id uuid not null references workspaces (id) on delete restrict,
  name         text not null,
  email        citext,
  phone        text,
  owner_id     uuid references users (id) on delete set null,
  source       text,
  custom       jsonb not null default '{}',
  consent      jsonb not null default '{}',
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  deleted_at   timestamptz
);
create unique index uq_contacts_ws_email on contacts (workspace_id, email) where deleted_at is null;
create index idx_contacts_ws_created on contacts (workspace_id, created_at desc);

create trigger trg_agencies_updated before update on agencies for each row execute function set_updated_at();
create trigger trg_users_updated before update on users for each row execute function set_updated_at();
create trigger trg_workspaces_updated before update on workspaces for each row execute function set_updated_at();
create trigger trg_contacts_updated before update on contacts for each row execute function set_updated_at();

-- Privileges ----------------------------------------------------------------
grant select, insert, update on agencies, workspaces to app_user;
grant select, insert, update, delete on users, agency_members, memberships, invitations,
  sessions, api_keys, contacts to app_user;
grant select, insert on audit_logs to app_user;          -- append-only

-- Row-level security --------------------------------------------------------
-- Tenant tables: visible only inside the current workspace.
alter table workspaces enable row level security;
alter table workspaces force row level security;
create policy tenant_isolation on workspaces to app_user
  using (id = app_workspace_id())
  with check (id = app_workspace_id());

alter table agencies enable row level security;
alter table agencies force row level security;
create policy agency_of_workspace on agencies for select to app_user
  using (id in (select agency_id from workspaces));       -- workspaces is already filtered
create policy agency_insert on agencies for insert to app_user with check (true);
create policy agency_update on agencies for update to app_user
  using (id in (select agency_id from workspaces));

alter table memberships enable row level security;
alter table memberships force row level security;
create policy tenant_isolation on memberships to app_user
  using (workspace_id = app_workspace_id())
  with check (workspace_id = app_workspace_id());

alter table invitations enable row level security;
alter table invitations force row level security;
create policy tenant_isolation on invitations to app_user
  using (workspace_id = app_workspace_id())
  with check (workspace_id = app_workspace_id());

alter table api_keys enable row level security;
alter table api_keys force row level security;
create policy tenant_isolation on api_keys to app_user
  using (workspace_id = app_workspace_id())
  with check (workspace_id = app_workspace_id());

alter table audit_logs enable row level security;
alter table audit_logs force row level security;
create policy tenant_isolation on audit_logs to app_user
  using (workspace_id = app_workspace_id())
  with check (workspace_id = app_workspace_id());

alter table contacts enable row level security;
alter table contacts force row level security;
create policy tenant_isolation on contacts to app_user
  using (workspace_id = app_workspace_id())
  with check (workspace_id = app_workspace_id());

-- users, agency_members and sessions are not tenant-scoped (one person, many
-- workspaces; sessions are looked up before a workspace is known). The API
-- reaches them only through the auth service.
