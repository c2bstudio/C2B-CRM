-- 0004 · Roles in the database, invitations, workspace switching and 2FA.
--
-- 1. Closes the two gaps from the Phase 0 security review: a workspace could be
--    attached to any agency, and any code in a workspace could grant any role.
--    Role rules are now enforced by row-level security as well as by the API's
--    permission service, so a bug in one is caught by the other.
-- 2. Invitations are accepted and sessions switched only through narrow
--    SECURITY DEFINER functions.
-- 3. TOTP two-factor sign-in: replay protection and one-time recovery codes.

-- Helpers -------------------------------------------------------------------
-- Run as auth_definer so policies can ask about the caller's role without
-- policies on memberships recursing into themselves. Policies call them as
-- (select fn()) so Postgres evaluates them once per statement, not per row.

-- The caller's role in the current workspace, or null if not a member.
create function app_role() returns text
  language sql stable security definer
  set search_path = public, pg_temp
  as $$
    select m.role from memberships m
    where m.workspace_id = app_workspace_id() and m.user_id = app_actor_id()
  $$;

-- The caller's role in an agency, or null.
create function app_agency_role(p_agency uuid) returns text
  language sql stable security definer
  set search_path = public, pg_temp
  as $$
    select a.role from agency_members a where a.agency_id = p_agency and a.user_id = app_actor_id()
  $$;

create function agency_has_members(p_agency uuid) returns boolean
  language sql stable security definer
  set search_path = public, pg_temp
  as $$ select exists (select 1 from agency_members where agency_id = p_agency) $$;

create function workspace_has_members(p_workspace uuid) returns boolean
  language sql stable security definer
  set search_path = public, pg_temp
  as $$ select exists (select 1 from memberships where workspace_id = p_workspace) $$;

grant select on agency_members to auth_definer;
create policy auth_definer_read on agency_members for select to auth_definer using (true);

-- agency_members --------------------------------------------------------------
-- Before: anyone in a workspace could add any user to the agency, as owner.
-- Now: the founder adds themselves to a brand-new agency; after that only an
-- agency owner adds or removes agency members.
drop policy agency_scope on agency_members;
create policy agency_members_read on agency_members for select to app_user
  using (agency_id in (select agency_id from workspaces));
create policy agency_members_insert on agency_members for insert to app_user
  with check (
    (user_id = app_actor_id() and role = 'owner' and not agency_has_members(agency_id))
    or app_agency_role(agency_id) = 'owner'
  );
create policy agency_members_delete on agency_members for delete to app_user
  using (agency_id in (select agency_id from workspaces) and app_agency_role(agency_id) = 'owner');

-- agencies --------------------------------------------------------------------
-- Before: any member of any workspace could rename the agency or change its
-- white-label settings. Now only agency owners and admins.
drop policy agency_update on agencies;
create policy agency_update on agencies for update to app_user
  using (id in (select agency_id from workspaces) and app_agency_role(id) in ('owner', 'admin'));

-- workspaces ------------------------------------------------------------------
-- Before: a new workspace only had to match app.workspace_id, so it could name
-- any agency. Now the caller must be an owner or admin of that agency.
drop policy tenant_isolation on workspaces;
create policy workspace_read on workspaces for select to app_user
  using (id = app_workspace_id());
create policy workspace_insert on workspaces for insert to app_user
  with check (id = app_workspace_id() and app_agency_role(agency_id) in ('owner', 'admin'));
create policy workspace_update on workspaces for update to app_user
  using (id = app_workspace_id() and (select app_role()) in ('owner', 'admin'))
  with check (id = app_workspace_id());

-- memberships -----------------------------------------------------------------
-- Read: everyone in the workspace. Insert: only the founding owner of a new
-- workspace (everyone else joins through an invitation). Change or remove:
-- owners and admins, and only owners can touch or create owners. Anyone may
-- remove themselves (leave).
drop policy tenant_isolation on memberships;
create policy membership_read on memberships for select to app_user
  using (workspace_id = app_workspace_id());
create policy membership_founder on memberships for insert to app_user
  with check (
    workspace_id = app_workspace_id() and user_id = app_actor_id() and role = 'owner'
    and not workspace_has_members(workspace_id)
    and app_agency_role((select w.agency_id from workspaces w where w.id = workspace_id)) in ('owner', 'admin')
  );
create policy membership_update on memberships for update to app_user
  using (
    workspace_id = app_workspace_id() and (select app_role()) in ('owner', 'admin')
    and (role <> 'owner' or (select app_role()) = 'owner')
  )
  with check (workspace_id = app_workspace_id() and (role <> 'owner' or (select app_role()) = 'owner'));
create policy membership_delete on memberships for delete to app_user
  using (
    workspace_id = app_workspace_id() and (
      user_id = app_actor_id()
      or ((select app_role()) in ('owner', 'admin') and (role <> 'owner' or (select app_role()) = 'owner'))
    )
  );

-- A workspace always keeps at least one owner. Skipped while the workspace
-- itself is being deleted (its memberships cascade).
create function keep_an_owner() returns trigger
  language plpgsql security definer
  set search_path = public, pg_temp
  as $$
  begin
    if old.role = 'owner'
       and exists (select 1 from workspaces where id = old.workspace_id)
       and not exists (select 1 from memberships where workspace_id = old.workspace_id and role = 'owner') then
      raise exception 'A workspace needs at least one owner' using errcode = 'C2B01';
    end if;
    return null;
  end
  $$;
create trigger trg_memberships_keep_owner after update of role or delete on memberships
  for each row execute function keep_an_owner();

-- Removing someone from a workspace signs them out of it immediately.
create function end_sessions_of_removed_member() returns trigger
  language plpgsql security definer
  set search_path = public, pg_temp
  as $$
  begin
    delete from sessions where user_id = old.user_id and workspace_id = old.workspace_id;
    return null;
  end
  $$;
create trigger trg_memberships_end_sessions after delete on memberships
  for each row execute function end_sessions_of_removed_member();

-- invitations -----------------------------------------------------------------
drop policy tenant_isolation on invitations;
create policy invitation_admin on invitations to app_user
  using (workspace_id = app_workspace_id() and (select app_role()) in ('owner', 'admin'))
  with check (workspace_id = app_workspace_id() and (select app_role()) in ('owner', 'admin'));
create unique index uq_invitations_pending on invitations (workspace_id, email) where accepted_at is null;

grant select, update on invitations to auth_definer;
grant insert on memberships to auth_definer;
create policy auth_definer_all on invitations to auth_definer using (true) with check (true);
create policy auth_definer_insert on memberships for insert to auth_definer with check (true);

-- What the invitation page shows before the invitee signs in.
create function auth_invitation_preview(p_token_hash text)
  returns table (workspace_id uuid, workspace_name text, inviter_name text, email citext, role text,
                 expires_at timestamptz, account_exists boolean)
  language sql stable security definer
  set search_path = public, pg_temp
  as $$
    select i.workspace_id, w.name, u.name, i.email, i.role, i.expires_at,
           exists (select 1 from users x where x.email = i.email and x.deleted_at is null)
    from invitations i
    join workspaces w on w.id = i.workspace_id and w.deleted_at is null
    left join users u on u.id = i.invited_by
    where i.token_hash = p_token_hash and i.accepted_at is null and i.expires_at > now()
  $$;

-- Accepts an invitation for the acting user (app.actor_id). The invitation's
-- email must be the user's email. Returns the workspace and a status.
create function auth_accept_invitation(p_token_hash text, p_membership_id uuid)
  returns table (status text, workspace_id uuid, role text)
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
  declare
    inv invitations%rowtype;
    user_email citext;
  begin
    select i.* into inv from invitations i
      join workspaces w on w.id = i.workspace_id and w.deleted_at is null
      where i.token_hash = p_token_hash and i.accepted_at is null and i.expires_at > now()
      for update of i;
    if not found then
      return query select 'invalid'::text, null::uuid, null::text;
      return;
    end if;
    select u.email into user_email from users u where u.id = app_actor_id() and u.deleted_at is null;
    if user_email is null or user_email <> inv.email then
      return query select 'email_mismatch'::text, null::uuid, null::text;
      return;
    end if;
    update invitations set accepted_at = now() where id = inv.id;
    if exists (select 1 from memberships m where m.workspace_id = inv.workspace_id and m.user_id = app_actor_id()) then
      return query select 'already_member'::text, inv.workspace_id, (select m.role from memberships m
        where m.workspace_id = inv.workspace_id and m.user_id = app_actor_id());
      return;
    end if;
    insert into memberships (id, workspace_id, user_id, role) values (p_membership_id, inv.workspace_id, app_actor_id(), inv.role);
    return query select 'joined'::text, inv.workspace_id, inv.role;
  end
  $$;

-- Moves the caller's session to another workspace they belong to.
create function auth_switch_workspace(p_session text, p_workspace uuid) returns boolean
  language sql volatile security definer
  set search_path = public, pg_temp
  as $$
    with moved as (
      update sessions s set workspace_id = p_workspace
      where s.id = p_session and s.user_id = app_actor_id()
        and exists (select 1 from memberships m join workspaces w on w.id = m.workspace_id and w.deleted_at is null
                    where m.user_id = app_actor_id() and m.workspace_id = p_workspace)
      returning 1
    )
    select exists (select 1 from moved)
  $$;

-- The workspace switcher needs names, which row-level security hides for
-- workspaces other than the current one.
drop function auth_user_workspaces();
create function auth_user_workspaces()
  returns table (workspace_id uuid, name text, role text, joined_at timestamptz)
  language sql stable security definer
  set search_path = public, pg_temp
  as $$
    select m.workspace_id, w.name, m.role, m.created_at
    from memberships m
    join workspaces w on w.id = m.workspace_id and w.deleted_at is null
    where m.user_id = app_actor_id()
    order by m.created_at
  $$;

-- Two-factor sign-in ----------------------------------------------------------
alter table users add column mfa_last_step bigint;   -- last accepted TOTP time step: a code works once

create table mfa_recovery_codes (
  id         uuid primary key,
  user_id    uuid not null references users (id) on delete cascade,
  code_hash  text not null,                   -- SHA-256; codes are random, 50 bits each
  used_at    timestamptz,
  created_at timestamptz not null default now(),
  unique (user_id, code_hash)
);
alter table mfa_recovery_codes enable row level security;
alter table mfa_recovery_codes force row level security;
grant select (id, user_id, used_at, created_at), insert, delete on mfa_recovery_codes to app_user;
create policy own_codes on mfa_recovery_codes to app_user
  using (user_id = app_actor_id()) with check (user_id = app_actor_id());

grant update (mfa_last_step) on users to auth_definer;   -- select was granted in 0003
grant select, update on mfa_recovery_codes to auth_definer;
create policy auth_definer_update on users for update to auth_definer using (true) with check (true);
create policy auth_definer_all on mfa_recovery_codes to auth_definer using (true) with check (true);

-- The acting user's encrypted TOTP secret. app_user can never select it directly.
create function auth_mfa_state()
  returns table (secret bytea, enabled boolean)
  language sql stable security definer
  set search_path = public, pg_temp
  as $$ select u.mfa_secret, u.mfa_enabled from users u where u.id = app_actor_id() and u.deleted_at is null $$;

-- Records a TOTP time step as used. False if it (or a later one) was used: replay.
create function auth_mfa_consume_step(p_step bigint) returns boolean
  language sql volatile security definer
  set search_path = public, pg_temp
  as $$
    with used as (
      update users set mfa_last_step = p_step
      where id = app_actor_id() and (mfa_last_step is null or mfa_last_step < p_step)
      returning 1
    )
    select exists (select 1 from used)
  $$;

-- Spends one recovery code. False if unknown or already used.
create function auth_mfa_use_recovery_code(p_hash text) returns boolean
  language sql volatile security definer
  set search_path = public, pg_temp
  as $$
    with used as (
      update mfa_recovery_codes set used_at = now()
      where user_id = app_actor_id() and code_hash = p_hash and used_at is null
      returning 1
    )
    select exists (select 1 from used)
  $$;

-- Ownership and access --------------------------------------------------------
alter function app_role() owner to auth_definer;
alter function app_agency_role(uuid) owner to auth_definer;
alter function agency_has_members(uuid) owner to auth_definer;
alter function workspace_has_members(uuid) owner to auth_definer;
alter function keep_an_owner() owner to auth_definer;
alter function end_sessions_of_removed_member() owner to auth_definer;
alter function auth_invitation_preview(text) owner to auth_definer;
alter function auth_accept_invitation(text, uuid) owner to auth_definer;
alter function auth_switch_workspace(text, uuid) owner to auth_definer;
alter function auth_user_workspaces() owner to auth_definer;
alter function auth_mfa_state() owner to auth_definer;
alter function auth_mfa_consume_step(bigint) owner to auth_definer;
alter function auth_mfa_use_recovery_code(text) owner to auth_definer;

revoke all on function app_role(), app_agency_role(uuid), agency_has_members(uuid), workspace_has_members(uuid),
  keep_an_owner(), end_sessions_of_removed_member(), auth_invitation_preview(text), auth_accept_invitation(text, uuid),
  auth_switch_workspace(text, uuid), auth_user_workspaces(), auth_mfa_state(), auth_mfa_consume_step(bigint),
  auth_mfa_use_recovery_code(text) from public;
grant execute on function app_role(), app_agency_role(uuid), agency_has_members(uuid), workspace_has_members(uuid),
  auth_invitation_preview(text), auth_accept_invitation(text, uuid), auth_switch_workspace(text, uuid),
  auth_user_workspaces(), auth_mfa_state(), auth_mfa_consume_step(bigint), auth_mfa_use_recovery_code(text)
  to app_user;
