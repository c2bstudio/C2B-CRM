-- 0007 · Fixes from the third review of the Phase 0 PR (2026-12-06).
--
-- 1. mfa_key_check: one value sealed with MFA_ENCRYPTION_KEY when the API
--    first starts. Later starts open it and refuse to run with a different
--    key, which would otherwise lock out every 2FA user (README: the key
--    never changes). Not tenant data: one row, no user or workspace in it.
-- 2. auth_mfa_install_secret: stores a new (sealed) TOTP secret and resets
--    the replay step, only while 2FA is off. Re-enrolling in the same 30
--    seconds as turning 2FA off no longer rejects the new secret's first
--    code, and the app role still cannot rewind the step while 2FA is on.
-- 3. auth_accept_invitation: an invitation already accepted by this same
--    person, who is still a member, reports 'already_member' instead of
--    'invalid', so a retried sign-in after a lost response opens that
--    workspace instead of saying the invitation is unavailable.

-- 1. Key check -----------------------------------------------------------------
create table mfa_key_check (
  id         smallint primary key check (id = 1),
  sealed     bytea not null,
  created_at timestamptz not null default now()
);
alter table mfa_key_check enable row level security;
alter table mfa_key_check force row level security;
grant select, insert on mfa_key_check to app_user;
create policy key_check on mfa_key_check to app_user using (true) with check (id = 1);

-- 2. Installing a secret ---------------------------------------------------------
grant update (mfa_secret) on users to auth_definer;   -- mfa_last_step was granted in 0004

create function auth_mfa_install_secret(p_sealed bytea) returns boolean
  language sql volatile security definer
  set search_path = public, pg_temp
  as $$
    with installed as (
      update users set mfa_secret = p_sealed, mfa_last_step = null
      where id = app_actor_id() and deleted_at is null and not mfa_enabled
      returning 1
    )
    select exists (select 1 from installed)
  $$;

-- 3. Retried invitation ----------------------------------------------------------
create or replace function auth_accept_invitation(p_token_hash text, p_membership_id uuid)
  returns table (status text, workspace_id uuid, role text)
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
  declare
    inv invitations%rowtype;
    user_email citext;
  begin
    select u.email into user_email from users u where u.id = app_actor_id() and u.deleted_at is null;
    select i.* into inv from invitations i
      join workspaces w on w.id = i.workspace_id and w.deleted_at is null
      where i.token_hash = p_token_hash and i.accepted_at is null and i.expires_at > now()
      for update of i;
    if not found then
      -- Already used: by this person, who is still a member? Then it worked earlier.
      select i.* into inv from invitations i
        join workspaces w on w.id = i.workspace_id and w.deleted_at is null
        where i.token_hash = p_token_hash and i.accepted_at is not null and i.expires_at > now();
      if found and user_email is not null and user_email = inv.email then
        return query select 'already_member'::text, m.workspace_id, m.role from memberships m
          where m.workspace_id = inv.workspace_id and m.user_id = app_actor_id();
        if found then return; end if;
      end if;
      return query select 'invalid'::text, null::uuid, null::text;
      return;
    end if;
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

alter function auth_mfa_install_secret(bytea) owner to auth_definer;
revoke all on function auth_mfa_install_secret(bytea) from public;
grant execute on function auth_mfa_install_secret(bytea) to app_user;
