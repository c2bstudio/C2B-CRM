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
  -- Names of the workflows left out when it was taken.
  skipped    text[] not null default '{}' check (cardinality(skipped) <= 1000),
  created_at timestamptz not null default now(),
  constraint uq_snapshots_agency_id unique (agency_id, id),
  constraint uq_snapshots_agency_name unique (agency_id, name)
);
create index idx_workspaces_agency_live on workspaces (agency_id, created_at) where deleted_at is null;
-- What a client workspace was asked for with, so the same request again finds it and another one is refused.
alter table workspaces add column create_hash bytea check (octet_length(create_hash) = 32);

-- Who got in through the agency. Only the agency's own way in is the agency's to
-- close: a client's people came by invitation, and no agency owner can put them out.
-- invited_by_agency: came by an invitation the agency sent. That can be the client or a helper of the agency, which
-- nobody can tell from here: they are put out with the agency only where whoever does it is an owner too.
alter table memberships add column from_agency boolean not null default false, add column invited_by_agency boolean not null default false;

/** Someone the client itself gives more than the agency did is the client's from then on. */
create function client_keeps_who_it_raised() returns trigger
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
begin
  -- Getting back what the agency gave them, after the client had lowered it, is not more: they go when the agency lets them go.
  if old.from_agency and exists (select from workspaces w join agency_members a on a.agency_id = w.agency_id and a.user_id = new.user_id where w.id = new.workspace_id
    and array_position(array['viewer', 'member', 'admin', 'owner'], new.role) <= array_position(array['viewer', 'member', 'admin', 'owner'], a.role)) then return new; end if;
  -- Someone the agency has let go, who is still an owner here, is not the client either.
  if not exists (select from workspaces w join agency_members a on a.agency_id = w.agency_id and a.user_id = app_actor_id() where w.id = new.workspace_id)
    and not exists (select from memberships m where m.workspace_id = new.workspace_id and m.user_id = app_actor_id() and m.from_agency) then
    new.from_agency := false;
    new.invited_by_agency := false;
  end if;
  return new;
end $$;
create trigger trg_memberships_raised before update of role on memberships for each row
  when ((old.from_agency or old.invited_by_agency) and array_position(array['viewer', 'member', 'admin', 'owner'], new.role) > array_position(array['viewer', 'member', 'admin', 'owner'], old.role)) execute function client_keeps_who_it_raised();

/**
 * Noted when it is sent: whoever sent it may join the agency, or leave it, before it is accepted. Not known counts as the agency's.
 * It decides the role someone gets and whose they are, so one of the agency's does not take the place of one the client has open.
 * Here and not in the API, so it also holds for one from before this that is still running.
 */
alter table invitations add column by_agency boolean not null default false;
create function invitation_by_agency() returns trigger
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
begin
  -- Held until this is saved, so that it ends with their right to invite, also when that is taken away right now.
  -- An API from before this holds its old invitation first and would wait in a circle, so it gives way at once: taking the right away goes through.
  if new.invited_by is not null then
    perform from memberships m where m.workspace_id = new.workspace_id and m.user_id = new.invited_by and m.role = any (array['owner', 'admin']) for share nowait;
    if not found then raise exception 'permission denied: may no longer invite' using errcode = 'insufficient_privilege'; end if;
  end if;
  new.by_agency := new.invited_by is null
    or exists (select from workspaces w join agency_members a on a.agency_id = w.agency_id where w.id = new.workspace_id and a.user_id = new.invited_by)
    or exists (select from memberships m where m.workspace_id = new.workspace_id and m.user_id = new.invited_by and m.from_agency);
  if new.by_agency and current_setting('app.client_invitation', true) = new.workspace_id || ' ' || lower(new.email::text) then
    raise exception 'the client has an invitation open for this address' using errcode = 'C2B07';
  end if;
  return new;
end $$;
create trigger trg_invitations_by_agency before insert on invitations for each row execute function invitation_by_agency();
/** Replacing one is a delete and an insert in one transaction; cancelling it first, in one of its own, is a choice someone made. */
create function client_invitation_taken_back() returns trigger
  language plpgsql
  set search_path = public, pg_temp
  as $$
begin
  perform set_config('app.client_invitation', old.workspace_id || ' ' || lower(old.email::text), true);
  return null;
end $$;
create trigger trg_invitations_taken_back after delete on invitations for each row
  when (not old.by_agency and old.accepted_at is null and old.expires_at > now()) execute function client_invitation_taken_back();
-- From here on they end with their sender (end_invitations_of_member). Those of people who were gone, or could no longer invite, before this end now.
delete from invitations i where i.accepted_at is null
  and not exists (select from memberships m where m.workspace_id = i.workspace_id and m.user_id = i.invited_by and m.role = any (array['owner', 'admin']));
update invitations i set by_agency = i.invited_by is null
  or exists (select from workspaces w join agency_members a on a.agency_id = w.agency_id where w.id = i.workspace_id and a.user_id = i.invited_by);
-- Whoever is in without an invitation that is known to be the client's; one from before they left and came back says nothing. Not forced for a moment, or the owner of the table could not.
alter table memberships no force row level security;
update memberships m set invited_by_agency = true
  where not exists (select from workspaces w join agency_members a on a.agency_id = w.agency_id where w.id = m.workspace_id and a.user_id = m.user_id)
    and not exists (select from invitations i join users u on u.email = i.email where i.workspace_id = m.workspace_id and u.id = m.user_id and i.accepted_at >= m.created_at and not i.by_agency);
alter table memberships force row level security;

/**
 * As before, and: whoever the client itself invited is the client's, also when the agency let them in while the
 * invitation was still open. They then have the role the client chose, not the one the agency gave, as if they had
 * accepted first. An invitation from the agency's own people changes nothing for someone who is in, and is noted on whoever it lets in.
 */
create or replace function auth_accept_invitation(p_token_hash text, p_membership_id uuid)
  returns table (status text, workspace_id uuid, role text)
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
  declare
    inv invitations%rowtype;
    user_email citext;
    had text;
    had_now text;
  begin
    -- The person's row first, as sign-in does: a 2FA reset (member_reset_mfa)
    -- takes the same lock, so it never checks memberships while one is being added.
    select u.email into user_email from users u where u.id = app_actor_id() and u.deleted_at is null for no key update;
    -- As the API does since this one: one from before it takes this only afterwards, and would wait in a circle with someone putting them out.
    perform member_lock(app_actor_id());
    -- Then their place there, if any, before the invitation, as when someone is put out.
    perform 1 from memberships m where m.user_id = app_actor_id()
      and m.workspace_id = (select i.workspace_id from invitations i where i.token_hash = p_token_hash) for no key update;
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
      begin
        select m.role into had from memberships m where m.workspace_id = inv.workspace_id and m.user_id = app_actor_id();
        update memberships m set from_agency = false, invited_by_agency = false, role = case when m.from_agency then inv.role else m.role end
          where m.workspace_id = inv.workspace_id and m.user_id = app_actor_id() and (m.from_agency or m.invited_by_agency) and not inv.by_agency
          returning m.role into had_now;
        if had_now <> had then
          insert into audit_logs (id, workspace_id, actor_type, actor_id, action, entity_type, entity_id, diff)
            values (gen_random_uuid(), inv.workspace_id, 'user', app_actor_id(), 'member.role_changed', 'user', app_actor_id(), '{"fields":["role"]}');
        end if;
      exception when sqlstate 'C2B01' then null; -- The only owner stays that, and the agency's, until there is another.
      end;
      return query select 'already_member'::text, inv.workspace_id, (select m.role from memberships m
        where m.workspace_id = inv.workspace_id and m.user_id = app_actor_id());
      return;
    end if;
    insert into memberships (id, workspace_id, user_id, role, invited_by_agency) values (p_membership_id, inv.workspace_id, app_actor_id(), inv.role, inv.by_agency);
    return query select 'joined'::text, inv.workspace_id, inv.role;
  end
  $$;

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

/**
 * Every workspace of the caller's agency; role is what the caller is there, null when its owner took them out.
 */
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

/** The agency's people, also those who are not in the workspace that is open. */
create function agency_people() returns table (user_id uuid, name text, email text, role text)
  language sql stable security definer
  set search_path = public, pg_temp
  as $$ select a.user_id, u.name, u.email::text, a.role from agency_members a join users u on u.id = a.user_id where a.agency_id = my_agency() order by a.created_at, a.id $$;

/** Brings the agency's other people into the current workspace, once its founder has made it. */
create function agency_fill_workspace() returns void
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  agency uuid := my_agency();
begin
  perform pg_advisory_xact_lock(hashtextextended('agency:' || agency::text, 0));
  -- Taken out of the agency while this waited: no workspace for them.
  if my_agency() is null then raise exception 'not in the agency' using errcode = 'insufficient_privilege'; end if;
  with let_in as (
    insert into memberships (id, workspace_id, user_id, role, from_agency)
      select gen_random_uuid(), app_workspace_id(), a.user_id, a.role, true from agency_members a
      where a.agency_id = agency and app_role() = 'owner'
    on conflict (workspace_id, user_id) do update set from_agency = true where memberships.user_id = app_actor_id()
    returning user_id)
  -- Whoever makes it is in the log as its maker.
  insert into audit_logs (id, workspace_id, actor_type, actor_id, action, entity_type, entity_id, diff)
    select gen_random_uuid(), app_workspace_id(), 'user', app_actor_id(), 'member.added', 'user', n.user_id, '{"fields":["role"]}' from let_in n where n.user_id <> app_actor_id();
end $$;

/** Takes the pipeline every workspace starts with out of one made in this very transaction, so a snapshot brings its own. */
create function agency_clear_pipelines() returns void
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
begin
  if app_role() is distinct from 'owner' or not exists (select from workspaces w where w.id = app_workspace_id() and w.created_at = now()) then return; end if;
  delete from stages s where s.workspace_id = app_workspace_id();
  delete from pipelines p where p.workspace_id = app_workspace_id();
end $$;

/**
 * Makes a member of the current workspace one of the agency's people. They get into
 * every workspace of the agency where the caller is an owner: a client who gave the
 * agency less has decided who gets in. Where they are in already they keep the role
 * they have: that one was given there, and is not the agency's to change or take back.
 * Agency owners only.
 */
create function agency_add_person(p_user uuid, p_role text) returns boolean
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  agency uuid := my_agency();
  held uuid[];
begin
  -- Locked first: an owner taken out while this waited is no owner any more.
  perform pg_advisory_xact_lock(hashtextextended('agency:' || agency::text, 0));
  if agency is null or app_agency_role(agency) is distinct from 'owner' then return false; end if;
  perform member_lock(p_user);
  if not exists (select from memberships m where m.workspace_id = app_workspace_id() and m.user_id = p_user) then return false; end if;
  insert into agency_members (id, agency_id, user_id, role) values (gen_random_uuid(), agency, p_user, p_role) on conflict do nothing;
  -- Someone who is in already keeps their role, so it never differs from what new workspaces give them.
  if not found then return exists (select from agency_members a where a.agency_id = agency and a.user_id = p_user and a.role = p_role); end if;
  -- Held until this is saved, and only these: a client may be giving the caller less right now.
  select array_agg(x.workspace_id) into held from (select mine.workspace_id from memberships mine join workspaces w on w.id = mine.workspace_id and w.agency_id = agency and w.deleted_at is null
    where mine.user_id = app_actor_id() and mine.role = 'owner' order by mine.workspace_id for share of mine) x;
  -- In the log of each: the client has to be able to see who got in, and when that ended.
  with let_in as (
    insert into memberships (id, workspace_id, user_id, role, from_agency)
      select gen_random_uuid(), h.id, p_user, p_role, true from unnest(held) h(id)
    on conflict (workspace_id, user_id) do nothing returning workspace_id)
  insert into audit_logs (id, workspace_id, actor_type, actor_id, action, entity_type, entity_id, diff)
    select gen_random_uuid(), n.workspace_id, 'user', app_actor_id(), 'member.added', 'user', p_user, '{"fields":["role"]}' from let_in n;
  return true;
end $$;

/**
 * Takes someone out of the agency and every workspace it let them into. Where the caller is
 * an owner, also whoever the agency invited; an owner the agency itself brought in has no say
 * over whom the client invited, who is the client's to keep. Where they
 * are the only owner they stay, named in `kept`: who owns a workspace is decided in it,
 * not by the agency. Agency owners only, never themselves. The webhooks they answer
 * for stop with their membership; `calls` holds the calls of those still out, by workspace.
 */
create function agency_remove_person(p_user uuid, out ok boolean, out calls jsonb, out kept text[])
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  agency uuid := my_agency();
  gone uuid[];
begin
  perform pg_advisory_xact_lock(hashtextextended('agency:' || agency::text, 0));
  if agency is null or app_agency_role(agency) is distinct from 'owner' or p_user = app_actor_id() then ok := false; return; end if;
  perform member_lock(p_user);
  delete from agency_members a where a.agency_id = agency and a.user_id = p_user;
  if not found then ok := false; return; end if;
  -- Held, and read again below: another owner may be leaving or getting less right now.
  perform from memberships o join workspaces w on w.id = o.workspace_id and w.agency_id = agency
    where o.role = 'owner' and o.user_id <> p_user and exists (select from memberships m where m.workspace_id = w.id and m.user_id = p_user) order by o.workspace_id, o.user_id for share of o;
  with out_of as (
    delete from memberships m using workspaces w where w.id = m.workspace_id and w.agency_id = agency and m.user_id = p_user
      and exists (select from memberships o where o.workspace_id = w.id and o.role = 'owner' and o.user_id <> p_user
        and (m.from_agency or (o.user_id = app_actor_id() and (m.invited_by_agency or not o.from_agency))))
    returning m.workspace_id)
  select array_agg(workspace_id) into gone from out_of;
  insert into audit_logs (id, workspace_id, actor_type, actor_id, action, entity_type, entity_id)
    select gen_random_uuid(), g.id, 'user', app_actor_id(), 'member.removed', 'user', p_user from unnest(gone) g(id);
  select coalesce(array_agg(w.name order by w.created_at, w.id), '{}') into kept from memberships m join workspaces w on w.id = m.workspace_id and w.agency_id = agency and w.deleted_at is null
    where m.user_id = p_user and m.role = 'owner' and not exists (select from memberships o where o.workspace_id = w.id and o.role = 'owner' and o.user_id <> p_user);
  -- What this change turned off: updated_at is the moment this began, and their name is gone from it by now.
  select coalesce(jsonb_object_agg(o.workspace_id, o.claims), '{}') into calls from (
    select d.workspace_id, jsonb_agg(d.claim) as claims from webhook_deliveries d join webhooks h on h.workspace_id = d.workspace_id and h.id = d.webhook_id and not h.active and h.updated_at = now()
      where d.workspace_id = any(gone) and d.claim is not null and d.next_at > now() group by d.workspace_id) o;
  ok := true;
end $$;

/** Someone who is put out, or may no longer invite, leaves no invitation open: it could be their own way back in. */
create function end_invitations_of_member() returns trigger
  language plpgsql security definer
  set search_path = public, pg_temp
  as $$
begin
  if tg_op = 'UPDATE' and new.role = any (array['owner', 'admin']) then return null; end if;
  delete from invitations i where i.workspace_id = old.workspace_id and i.invited_by = old.user_id and i.accepted_at is null;
  return null;
end $$;

/**
 * Someone who leaves, is put out or may no longer manage webhooks, on whichever way, also ends the ones they answer
 * for: those go to an address they chose and know the secret of. Who saves a webhook answers for it from then on.
 * All are locked first, in one order.
 */
create or replace function webhooks_off_with_key() returns trigger
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  keys uuid[];
  person uuid;
begin
  if tg_table_name = 'api_keys' then
    keys := array[new.id];
  else
    keys := array(select k.id from api_keys k where k.workspace_id = new.workspace_id and k.created_by = new.user_id);
    person := new.user_id;
  end if;
  perform 1 from webhooks h where h.workspace_id = new.workspace_id and (h.api_key_id = any (keys) or h.created_by = person) order by h.id for update;
  -- Nobody answers for theirs from here on, also when they get the role back: somebody has to look at it and save it.
  update webhooks h set active = false, created_by = case when h.created_by = person then null else h.created_by end, revision = h.revision + 1
    where h.workspace_id = new.workspace_id and ((h.api_key_id = any (keys) and h.active) or h.created_by = person) and h.deleted_at is null;
  return null;
end $$;
create or replace function lock_webhooks_of_leaver() returns trigger
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  keys uuid[] := array(select k.id from api_keys k where k.workspace_id = old.workspace_id and k.created_by = old.user_id order by k.id for update);
begin
  perform 1 from webhooks h where h.workspace_id = old.workspace_id and (h.created_by = old.user_id or h.api_key_id = any (keys)) order by h.id for update;
  update webhooks h set active = false, revision = h.revision + 1
    where h.workspace_id = old.workspace_id and h.created_by = old.user_id and h.active and h.deleted_at is null;
  return old;
end $$;
grant update (created_by) on webhooks to auth_definer;
/** As before, and also the calls of one that was stopped or moved and is on again by now: an API from before this looks for them only after its change is saved. */
create or replace function webhook_calls_out(p_webhook uuid, p_claims uuid[]) returns setof uuid
  language sql stable security definer
  set search_path = public, pg_temp
  as $$
    select d.claim from webhook_deliveries d join webhooks h on h.workspace_id = d.workspace_id and h.id = d.webhook_id
      where d.workspace_id = app_workspace_id() and d.claim is not null and d.next_at > now()
        and case when p_claims is not null then d.claim = any (p_claims) when p_webhook is not null then h.id = p_webhook else not h.active or d.status <> 'pending' end
  $$;
/** Here and not in the API, so it also holds for one from before this that is still running. */
create function webhook_answered_for() returns trigger
  language plpgsql
  set search_path = public, pg_temp
  as $$
begin
  if current_user = 'app_user' and app_actor_id() is not null then
    -- Held until this is saved: someone who may no longer manage webhooks right now would leave one running. At once or not at all, as for invitations.
    perform from memberships m where m.workspace_id = new.workspace_id and m.user_id = app_actor_id() and m.role = any (array['owner', 'admin']) for share nowait;
    if not found then raise exception 'permission denied: may no longer manage webhooks' using errcode = 'insufficient_privilege'; end if;
    new.created_by := app_actor_id();
  end if;
  return new;
end $$;
create trigger trg_webhooks_answered_for before update on webhooks for each row
  when (new.revision <> old.revision) execute function webhook_answered_for();
create trigger trg_webhooks_first_answered_for before insert on webhooks for each row execute function webhook_answered_for();
-- Who saved one last was only in the log until now. Where that person has left or got less, nobody answers for it:
-- it goes on as it did, as stopping it here would lose events, and the settings ask an owner or admin to look at it.
update webhooks h set created_by = (select m.user_id from memberships m where m.workspace_id = h.workspace_id and m.role = any (array['owner', 'admin'])
  and m.user_id = coalesce((select coalesce(k.created_by, l.actor_id) from audit_logs l
    left join api_keys k on l.actor_type = 'api_key' and k.workspace_id = l.workspace_id and k.id = l.actor_id where l.workspace_id = h.workspace_id and l.entity_id = h.id and l.action = 'webhook.updated'
    order by l.created_at desc, l.id desc limit 1), h.created_by)) where h.deleted_at is null;
create trigger trg_memberships_end_invitations after update of role or delete on memberships
  for each row execute function end_invitations_of_member();

grant insert on agency_members to auth_definer;
grant delete on agency_members, memberships, invitations, pipelines, stages to auth_definer;
create policy auth_definer_pipelines_delete on pipelines for delete to auth_definer using (true);
create policy auth_definer_stages_delete on stages for delete to auth_definer using (true);
grant update (role, from_agency, invited_by_agency) on memberships to auth_definer;
create policy auth_definer_agency_people_insert on agency_members for insert to auth_definer with check (true);
create policy auth_definer_agency_people_delete on agency_members for delete to auth_definer using (true);
create policy auth_definer_memberships_delete on memberships for delete to auth_definer using (true);
create policy auth_definer_memberships_role on memberships for update to auth_definer using (true) with check (true);

alter function my_agency() owner to auth_definer;
alter function agency_accounts() owner to auth_definer;
alter function agency_people() owner to auth_definer;
alter function client_keeps_who_it_raised() owner to auth_definer;
alter function invitation_by_agency() owner to auth_definer;
alter function agency_fill_workspace() owner to auth_definer;
alter function agency_clear_pipelines() owner to auth_definer;
alter function agency_add_person(uuid, text) owner to auth_definer;
alter function agency_remove_person(uuid) owner to auth_definer;
alter function end_invitations_of_member() owner to auth_definer;
revoke all on function invitation_by_agency(), client_invitation_taken_back(), webhook_answered_for(), end_invitations_of_member(), client_keeps_who_it_raised(), my_agency(), agency_accounts(), agency_people(), agency_fill_workspace(), agency_clear_pipelines(), agency_add_person(uuid, text), agency_remove_person(uuid) from public;
grant execute on function my_agency(), agency_accounts(), agency_people(), agency_fill_workspace(), agency_clear_pipelines(), agency_add_person(uuid, text), agency_remove_person(uuid) to app_user;
