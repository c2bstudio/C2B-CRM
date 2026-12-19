-- 0026 · Owners and admins reset a teammate's two-factor sign-in.
--
-- For someone who lost their phone and their recovery codes. Two-factor
-- belongs to the account, not the workspace, so the caller must be an owner
-- or admin of every workspace the person is in: a workspace admin can never
-- weaken someone's sign-in for a workspace they do not run. Admins reset
-- members and viewers; owners reset anyone but themselves. The person's
-- sessions end, so the next sign-in uses the new setting. True when reset.
--
-- This is the one definer function that acts on a user id other than
-- app_actor_id(): a reviewed exception, safe because the caller must
-- outrank the person in every workspace they share and in none may the
-- person be beyond the caller's reach.

create function member_reset_mfa(p_user uuid) returns boolean
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
  declare
    caller text := (select app_role());
    target text;
  begin
    if p_user = (select app_actor_id()) or caller not in ('owner', 'admin') then return false; end if;
    -- The person's row, then their membership lock: the order sign-in and invitation accepts use, so a
    -- membership being added or changed commits before the checks below, never between them and the reset.
    perform 1 from users where id = p_user for no key update;
    perform member_lock(p_user);
    select m.role into target from memberships m where m.workspace_id = (select app_workspace_id()) and m.user_id = p_user;
    if target is null then return false; end if;
    -- The rule holds in every workspace the person is in, each with the caller's role there.
    if exists (
      select 1 from memberships m
      where m.user_id = p_user and not exists (
        select 1 from memberships mine
        where mine.user_id = (select app_actor_id()) and mine.workspace_id = m.workspace_id
          and (mine.role = 'owner' or (mine.role = 'admin' and m.role in ('member', 'viewer'))))
    ) then return false; end if;

    update users set mfa_enabled = false, mfa_secret = null, mfa_last_step = null where id = p_user;
    delete from mfa_recovery_codes where user_id = p_user;
    delete from sessions where user_id = p_user;
    return true;
  end
  $$;

grant update (mfa_enabled) on users to auth_definer;

create or replace function auth_accept_invitation(p_token_hash text, p_membership_id uuid)
  returns table (status text, workspace_id uuid, role text)
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
  declare
    inv invitations%rowtype;
    user_email citext;
  begin
    -- The person's row first, as sign-in does: a 2FA reset (member_reset_mfa)
    -- takes the same lock, so it never checks memberships while one is being added.
    select u.email into user_email from users u where u.id = app_actor_id() and u.deleted_at is null for no key update;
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

grant delete on mfa_recovery_codes to auth_definer;
grant execute on function member_lock(uuid) to auth_definer;
alter function member_reset_mfa(uuid) owner to auth_definer;
revoke all on function member_reset_mfa(uuid) from public;
grant execute on function member_reset_mfa(uuid) to app_user;
