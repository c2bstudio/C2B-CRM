-- 0003 · Security hardening from the Phase 0 audit (2026-12-06).
--
-- 1. users, agency_members and sessions get row-level security, so server code
--    running in one workspace cannot read other customers' users, password
--    hashes or sessions.
-- 2. Lookups that must run before a workspace or user is known (sign-in,
--    session check, sweep) move into narrow SECURITY DEFINER functions.
-- 3. Those functions are owned by auth_definer, a no-login role with its own
--    explicit policies. Owning them by the table owner would break on hosts
--    where the owner is not a superuser, because FORCE ROW LEVEL SECURITY
--    applies to owners too.
-- 4. crm_app, the login role the API and worker use in production, is created
--    here without a password; each environment sets one (see README).

-- Roles ---------------------------------------------------------------------
do $$
begin
  if not exists (select from pg_roles where rolname = 'auth_definer') then
    create role auth_definer nologin;
  end if;
  if not exists (select from pg_roles where rolname = 'crm_app') then
    create role crm_app nologin noinherit;
  end if;
end
$$;
grant auth_definer to current_user;        -- lets this migration hand functions to it
grant app_user, portal_user to crm_app;    -- crm_app must SET ROLE to touch any table
grant usage on schema public to auth_definer;

-- users ---------------------------------------------------------------------
-- Password hashes and MFA secrets are never selectable by the app role.
revoke all on users from app_user;
grant select (id, email, name, mfa_enabled, last_login_at, created_at, updated_at, deleted_at) on users to app_user;
grant insert on users to app_user;
grant update (name, password_hash, mfa_secret, mfa_enabled, last_login_at, deleted_at) on users to app_user;

alter table users enable row level security;
alter table users force row level security;
create policy users_visible on users for select to app_user
  using (id = app_actor_id() or id in (select user_id from memberships));   -- self, or colleagues in this workspace
create policy users_insert_self on users for insert to app_user
  with check (id = app_actor_id());
create policy users_update_self on users for update to app_user
  using (id = app_actor_id()) with check (id = app_actor_id());

-- agency_members ------------------------------------------------------------
revoke all on agency_members from app_user;
grant select, insert, delete on agency_members to app_user;
alter table agency_members enable row level security;
alter table agency_members force row level security;
create policy agency_scope on agency_members to app_user
  using (agency_id in (select agency_id from workspaces))
  with check (agency_id in (select agency_id from workspaces));

-- sessions ------------------------------------------------------------------
revoke all on sessions from app_user;
grant select, insert, delete on sessions to app_user;
alter table sessions enable row level security;
alter table sessions force row level security;
create policy own_sessions on sessions to app_user
  using (user_id = app_actor_id()) with check (user_id = app_actor_id());

-- auth_definer: the only role that sees across tenants, and only through the
-- functions below.
grant select on users, memberships, workspaces to auth_definer;
grant select, update, delete on sessions to auth_definer;
create policy auth_definer_read on users for select to auth_definer using (true);
create policy auth_definer_read on memberships for select to auth_definer using (true);
create policy auth_definer_read on workspaces for select to auth_definer using (true);
create policy auth_definer_all on sessions to auth_definer using (true) with check (true);

-- Functions -----------------------------------------------------------------
drop function if exists auth_user_workspaces(uuid);

-- Sign-in step 1: the hash for one email. Deleted users are invisible.
create function auth_find_user(p_email citext)
  returns table (id uuid, password_hash text, mfa_enabled boolean)
  language sql stable security definer
  set search_path = public, pg_temp
  as $$
    select u.id, u.password_hash, u.mfa_enabled
    from users u
    where u.email = p_email and u.deleted_at is null
  $$;

-- Sign-in step 2: workspaces of the acting user only (app.actor_id), so the
-- function cannot be used to list another user's workspaces.
create function auth_user_workspaces()
  returns table (workspace_id uuid, role text, joined_at timestamptz)
  language sql stable security definer
  set search_path = public, pg_temp
  as $$
    select m.workspace_id, m.role, m.created_at
    from memberships m
    join workspaces w on w.id = m.workspace_id and w.deleted_at is null
    where m.user_id = app_actor_id()
    order by m.created_at
  $$;

-- Every authenticated request: one round trip resolves the session, slides its
-- expiry at most once per p_refresh_after, enforces an absolute lifetime, and
-- returns nothing for deleted users, removed members or deleted workspaces.
create function auth_session(p_id text, p_refresh_after interval, p_ttl interval, p_max_age interval)
  returns table (user_id uuid, workspace_id uuid, role text)
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
  declare
    s sessions%rowtype;
  begin
    select * into s from sessions
    where id = p_id and expires_at > now() and created_at > now() - p_max_age;
    if not found then
      return;
    end if;
    if s.last_seen_at < now() - p_refresh_after then
      update sessions
        set last_seen_at = now(), expires_at = least(now() + p_ttl, s.created_at + p_max_age)
        where id = p_id;
    end if;
    return query
      select s.user_id, s.workspace_id, m.role
      from users u
      join memberships m on m.user_id = u.id and m.workspace_id = s.workspace_id
      join workspaces w on w.id = s.workspace_id and w.deleted_at is null
      where u.id = s.user_id and u.deleted_at is null;
  end
  $$;

create function auth_end_session(p_id text) returns void
  language sql volatile security definer
  set search_path = public, pg_temp
  as $$ delete from sessions where id = p_id $$;

create function auth_sweep_sessions() returns integer
  language sql volatile security definer
  set search_path = public, pg_temp
  as $$
    -- expires_at never exceeds created_at + max age (auth_session caps it), so
    -- one indexed condition covers both limits.
    with gone as (
      delete from sessions where expires_at < now() returning 1
    )
    select count(*)::int from gone
  $$;

-- Soft-deleting a user ends all their sessions immediately.
create function end_sessions_of_deleted_user() returns trigger
  language plpgsql security definer
  set search_path = public, pg_temp
  as $$
  begin
    if new.deleted_at is not null and old.deleted_at is null then
      delete from sessions where user_id = new.id;
    end if;
    return new;
  end
  $$;
create trigger trg_users_end_sessions after update of deleted_at on users
  for each row execute function end_sessions_of_deleted_user();

alter function auth_find_user(citext) owner to auth_definer;
alter function auth_user_workspaces() owner to auth_definer;
alter function auth_session(text, interval, interval, interval) owner to auth_definer;
alter function auth_end_session(text) owner to auth_definer;
alter function auth_sweep_sessions() owner to auth_definer;
alter function end_sessions_of_deleted_user() owner to auth_definer;

revoke all on function auth_find_user(citext), auth_user_workspaces(),
  auth_session(text, interval, interval, interval), auth_end_session(text),
  auth_sweep_sessions(), end_sessions_of_deleted_user() from public;
grant execute on function auth_find_user(citext), auth_user_workspaces(),
  auth_session(text, interval, interval, interval), auth_end_session(text),
  auth_sweep_sessions() to app_user;
