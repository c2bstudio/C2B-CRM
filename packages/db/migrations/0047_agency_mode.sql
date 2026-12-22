-- 0047 · Agency mode: client workspaces, the agency's people, snapshots (ticket 39).
--
-- A workspace has belonged to an agency since 0001. Now an agency can have many:
-- one for each client. The agency's people get an ordinary membership in each,
-- so everything that guards a workspace guards these too. Snapshots belong to
-- the agency, not to one workspace: setup to copy, never records.

create table snapshots (
  id         uuid primary key,
  agency_id  uuid not null references agencies (id) on delete cascade,
  name       text not null check (btrim(name) = name and name <> '' and char_length(name) <= 100),
  content    jsonb not null check (jsonb_typeof(content) = 'object' and char_length(content::text) <= 1000000),
  created_at timestamptz not null default now(),
  constraint uq_snapshots_agency_id unique (agency_id, id),
  constraint uq_snapshots_agency_name unique (agency_id, name)
);
create index idx_workspaces_agency_live on workspaces (agency_id, created_at) where deleted_at is null;

/** The agency of the current workspace, when the caller is one of its people. */
create function my_agency() returns uuid
  language sql stable security definer
  set search_path = public, pg_temp
  as $$
    select w.agency_id from workspaces w join agency_members a on a.agency_id = w.agency_id and a.user_id = app_actor_id()
    where w.id = app_workspace_id() and w.deleted_at is null
  $$;

grant select, insert, delete on snapshots to app_user;
alter table snapshots enable row level security;
alter table snapshots force row level security;
create policy snapshots_read on snapshots for select to app_user using (agency_id = (select my_agency()));
create policy snapshots_insert on snapshots for insert to app_user with check (agency_id = (select my_agency()));
create policy snapshots_delete on snapshots for delete to app_user using (agency_id = (select my_agency()));

/** Every workspace of the caller's agency; role is what the caller is there, null when its owner took them out. */
create function agency_accounts() returns table (id uuid, name text, created_at timestamptz, people integer, leads integer, last_active_at timestamptz, role text)
  language sql stable security definer
  set search_path = public, pg_temp
  as $$
    select w.id, w.name, w.created_at,
      (select count(*)::int from memberships m where m.workspace_id = w.id),
      (select count(*)::int from leads l where l.workspace_id = w.id and l.deleted_at is null and l.created_at > now() - interval '30 days'),
      (select a.created_at from audit_logs a where a.workspace_id = w.id and a.actor_type = 'user' order by a.created_at desc limit 1),
      (select m.role from memberships m where m.workspace_id = w.id and m.user_id = app_actor_id())
    from workspaces w where w.agency_id = my_agency() and w.deleted_at is null
    order by w.created_at, w.id
  $$;

/** Brings the agency's other people into the current workspace, once its founder has made it. */
create function agency_fill_workspace() returns void
  language sql volatile security definer
  set search_path = public, pg_temp
  as $$
    insert into memberships (id, workspace_id, user_id, role)
      select gen_random_uuid(), app_workspace_id(), a.user_id, a.role from agency_members a
      where a.agency_id = my_agency() and app_role() = 'owner'
    on conflict do nothing
  $$;

/**
 * Makes a member of the current workspace one of the agency's people. They get into
 * every workspace of the agency where the caller is an owner: a client who gave the
 * agency less has decided who gets in. Agency owners only.
 */
create function agency_add_person(p_user uuid, p_role text) returns boolean
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  agency uuid := my_agency();
begin
  if agency is null or app_agency_role(agency) is distinct from 'owner' then return false; end if;
  perform pg_advisory_xact_lock(hashtextextended('agency:' || agency::text, 0));
  perform member_lock(p_user);
  if not exists (select from memberships m where m.workspace_id = app_workspace_id() and m.user_id = p_user) then return false; end if;
  insert into agency_members (id, agency_id, user_id, role) values (gen_random_uuid(), agency, p_user, p_role) on conflict do nothing;
  insert into memberships (id, workspace_id, user_id, role)
    select gen_random_uuid(), w.id, p_user, p_role from workspaces w join memberships mine on mine.workspace_id = w.id and mine.user_id = app_actor_id() and mine.role = 'owner'
    where w.agency_id = agency and w.deleted_at is null
  on conflict (workspace_id, user_id) do update set role = excluded.role where memberships.role <> 'owner';
  return true;
end $$;

/**
 * Takes someone out of the agency and out of every workspace it has. Where they
 * were the only owner, the caller becomes one first. Agency owners only, never themselves.
 */
create function agency_remove_person(p_user uuid) returns boolean
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  agency uuid := my_agency();
begin
  if agency is null or app_agency_role(agency) is distinct from 'owner' or p_user = app_actor_id() then return false; end if;
  perform pg_advisory_xact_lock(hashtextextended('agency:' || agency::text, 0));
  perform member_lock(p_user);
  delete from agency_members a where a.agency_id = agency and a.user_id = p_user;
  if not found then return false; end if;
  insert into memberships (id, workspace_id, user_id, role)
    select gen_random_uuid(), w.id, app_actor_id(), 'owner' from workspaces w
    where w.agency_id = agency and not exists (select from memberships m where m.workspace_id = w.id and m.role = 'owner' and m.user_id <> p_user)
  on conflict (workspace_id, user_id) do update set role = 'owner';
  delete from memberships m using workspaces w where w.id = m.workspace_id and w.agency_id = agency and m.user_id = p_user;
  return true;
end $$;

/**
 * A client's workspace leaves the agency with all its data: it gets an agency of
 * its own, run by its first owner who is not the agency's, and the agency's people
 * are out. Agency owners only. Says what stood in the way, or 'done'.
 */
create function agency_release(p_workspace uuid) returns text
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  agency uuid := my_agency();
  client uuid;
  own uuid := gen_random_uuid();
begin
  if agency is null or app_agency_role(agency) is distinct from 'owner' then return 'forbidden'; end if;
  perform pg_advisory_xact_lock(hashtextextended('agency:' || agency::text, 0));
  perform 1 from workspaces w where w.id = p_workspace and w.agency_id = agency and w.deleted_at is null for update;
  if not found then return 'not_found'; end if;
  if p_workspace = app_workspace_id() then return 'open_now'; end if;
  select m.user_id into client from memberships m where m.workspace_id = p_workspace and m.role = 'owner'
    and not exists (select from agency_members a where a.agency_id = agency and a.user_id = m.user_id) order by m.created_at, m.user_id limit 1;
  if client is null then return 'no_owner'; end if;
  insert into agencies (id, name) select own, w.name from workspaces w where w.id = p_workspace;
  insert into agency_members (id, agency_id, user_id, role) values (gen_random_uuid(), own, client, 'owner');
  update workspaces w set agency_id = own where w.id = p_workspace;
  delete from memberships m where m.workspace_id = p_workspace and exists (select from agency_members a where a.agency_id = agency and a.user_id = m.user_id);
  return 'done';
end $$;

grant insert on agencies, agency_members to auth_definer;
grant delete on agency_members, memberships to auth_definer;
grant update (agency_id) on workspaces to auth_definer;
grant update (role) on memberships to auth_definer;
create policy auth_definer_agencies_insert on agencies for insert to auth_definer with check (true);
create policy auth_definer_agency_people_insert on agency_members for insert to auth_definer with check (true);
create policy auth_definer_agency_people_delete on agency_members for delete to auth_definer using (true);
create policy auth_definer_memberships_delete on memberships for delete to auth_definer using (true);
create policy auth_definer_memberships_role on memberships for update to auth_definer using (true) with check (true);
create policy auth_definer_workspaces_agency on workspaces for update to auth_definer using (true) with check (true);

alter function my_agency() owner to auth_definer;
alter function agency_accounts() owner to auth_definer;
alter function agency_fill_workspace() owner to auth_definer;
alter function agency_add_person(uuid, text) owner to auth_definer;
alter function agency_remove_person(uuid) owner to auth_definer;
alter function agency_release(uuid) owner to auth_definer;
revoke all on function my_agency(), agency_accounts(), agency_fill_workspace(), agency_add_person(uuid, text), agency_remove_person(uuid), agency_release(uuid) from public;
grant execute on function my_agency(), agency_accounts(), agency_fill_workspace(), agency_add_person(uuid, text), agency_remove_person(uuid), agency_release(uuid) to app_user;
