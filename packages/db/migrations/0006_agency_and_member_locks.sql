-- 0006 · Fixes from the second review of the Phase 0 PR (2026-12-06).
--
-- 1. Agency founders. The bootstrap rule let an actor make themselves owner of
--    any agency that had no members, including an existing one whose last
--    member had left. Now only an agency created in the same transaction can
--    be claimed that way, and an agency can no longer lose its last owner.
-- 2. One person's memberships change one at a time. Removing someone from a
--    workspace, moving a session into a workspace and (from the API) leaving
--    a workspace all take a transaction-scoped advisory lock on the user, so
--    a session cannot slip into a workspace while that membership is being
--    removed (escaping end_sessions_of_removed_member), and two concurrent
--    "leave" requests cannot both pass the last-workspace check.

-- Shared lock key for "this user's memberships". The API takes the same key
-- (MembersService) before reading and changing a membership.
create function member_lock(p_user uuid) returns void
  language sql volatile
  set search_path = public, pg_temp
  as $$ select pg_advisory_xact_lock(hashtextextended('member:' || p_user::text, 0)) $$;

-- 1. Agency founders -------------------------------------------------------------
grant select on agencies to auth_definer;
create policy auth_definer_read on agencies for select to auth_definer using (true);

-- True only for an agency inserted by the current transaction: now() is the
-- transaction's start time, and created_at defaults to it.
create function agency_is_new(p_agency uuid) returns boolean
  language sql stable security definer
  set search_path = public, pg_temp
  as $$ select exists (select 1 from agencies a where a.id = p_agency and a.created_at = now()) $$;

drop policy agency_members_insert on agency_members;
create policy agency_members_insert on agency_members for insert to app_user
  with check (
    (user_id = app_actor_id() and role = 'owner' and agency_is_new(agency_id) and not agency_has_members(agency_id))
    or app_agency_role(agency_id) = 'owner'
  );

-- An agency always keeps an owner, except while the agency itself is deleted.
create function keep_an_agency_owner() returns trigger
  language plpgsql security definer
  set search_path = public, pg_temp
  as $$
  begin
    if old.role = 'owner' then
      perform pg_advisory_xact_lock(hashtextextended('keep_an_agency_owner:' || old.agency_id::text, 0));
      if exists (select 1 from agencies where id = old.agency_id)
         and not exists (select 1 from agency_members where agency_id = old.agency_id and role = 'owner') then
        raise exception 'An agency needs at least one owner' using errcode = 'C2B01';
      end if;
    end if;
    return null;
  end
  $$;
create trigger trg_agency_members_keep_owner after update of role or delete on agency_members
  for each row execute function keep_an_agency_owner();

-- 2. Membership changes per user ---------------------------------------------------
create or replace function end_sessions_of_removed_member() returns trigger
  language plpgsql security definer
  set search_path = public, pg_temp
  as $$
  begin
    perform member_lock(old.user_id);
    delete from sessions where user_id = old.user_id and workspace_id = old.workspace_id;
    return null;
  end
  $$;

-- Takes the lock first, then checks membership with a fresh snapshot (each
-- statement of a volatile SQL function gets one), so a removal that committed
-- while this call waited is seen.
create or replace function auth_switch_workspace(p_session text, p_workspace uuid) returns boolean
  language sql volatile security definer
  set search_path = public, pg_temp
  as $$
    select member_lock(app_actor_id());
    with moved as (
      update sessions s set workspace_id = p_workspace
      where s.id = p_session and s.user_id = app_actor_id()
        and exists (select 1 from memberships m join workspaces w on w.id = m.workspace_id and w.deleted_at is null
                    where m.user_id = app_actor_id() and m.workspace_id = p_workspace)
      returning 1
    )
    select exists (select 1 from moved)
  $$;

alter function member_lock(uuid) owner to auth_definer;
alter function agency_is_new(uuid) owner to auth_definer;
alter function keep_an_agency_owner() owner to auth_definer;
revoke all on function member_lock(uuid), agency_is_new(uuid), keep_an_agency_owner() from public;
grant execute on function member_lock(uuid), agency_is_new(uuid) to app_user;
