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

-- Who got in through the agency. Only the agency's own way in is the agency's to
-- close: a client's people came by invitation, and no agency owner can put them out.
-- invited_by_agency: came by an invitation the agency sent. That can be the client or a helper of the agency, which
-- nobody can tell from here, so a hand-over names those who stay.
alter table memberships add column from_agency boolean not null default false, add column invited_by_agency boolean not null default false;

/** Someone the client itself gives more than the agency did is the client's from then on. */
create function client_keeps_who_it_raised() returns trigger
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
begin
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

/** Noted when it is sent: whoever sent it may join the agency, or leave it, before it is accepted. Not known counts as the agency's. */
alter table invitations add column by_agency boolean not null default false;
create function invitation_by_agency() returns trigger
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
begin
  new.by_agency := new.invited_by is null
    or exists (select from workspaces w join agency_members a on a.agency_id = w.agency_id where w.id = new.workspace_id and a.user_id = new.invited_by)
    or exists (select from memberships m where m.workspace_id = new.workspace_id and m.user_id = new.invited_by and m.from_agency);
  return new;
end $$;
create trigger trg_invitations_by_agency before insert on invitations for each row execute function invitation_by_agency();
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
    -- Then their place there, if any, before the invitation: a hand-over takes them in this order too.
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
 * owners: whom it can be handed over to, for those who may do that. invited: whom the agency invited, who go then unless they are named.
 */
create function agency_accounts() returns table (id uuid, name text, created_at timestamptz, people integer, leads integer, last_active_at timestamptz, role text, owners jsonb, invited jsonb)
  language sql stable security definer
  set search_path = public, pg_temp
  as $$
    select w.id, w.name, w.created_at,
      (select count(*)::int from memberships m where m.workspace_id = w.id),
      (select count(*)::int from leads l where l.workspace_id = w.id and l.deleted_at is null and l.created_at > now() - interval '30 days'),
      (select a.created_at from audit_logs a where a.workspace_id = w.id and a.actor_type = 'user' order by a.created_at desc limit 1),
      (select m.role from memberships m where m.workspace_id = w.id and m.user_id = app_actor_id()),
      (select coalesce(jsonb_agg(jsonb_build_object('userId', u.id, 'name', u.name, 'email', u.email) order by o.created_at, o.user_id), '[]') from memberships o join users u on u.id = o.user_id
        where o.workspace_id = w.id and o.role = 'owner' and not o.from_agency and not exists (select from agency_members a where a.agency_id = w.agency_id and a.user_id = o.user_id)
          and app_agency_role(w.agency_id) = 'owner' and exists (select from memberships me where me.workspace_id = w.id and me.user_id = app_actor_id() and me.role = 'owner')),
      (select coalesce(jsonb_agg(jsonb_build_object('userId', u.id, 'name', u.name, 'email', u.email) order by i.created_at, i.user_id), '[]') from memberships i join users u on u.id = i.user_id
        where i.workspace_id = w.id and i.invited_by_agency and not i.from_agency and not exists (select from agency_members a where a.agency_id = w.agency_id and a.user_id = i.user_id)
          and app_agency_role(w.agency_id) = 'owner' and exists (select from memberships me where me.workspace_id = w.id and me.user_id = app_actor_id() and me.role = 'owner'))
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
 * Takes someone out of the agency and every workspace it let them into, and out of
 * those the caller owns. Whoever a client invited is the client's to keep. Where they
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
      and exists (select from memberships o where o.workspace_id = w.id and o.role = 'owner' and o.user_id <> p_user and (m.from_agency or o.user_id = app_actor_id()))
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

/**
 * A client's workspace leaves the agency with all its data: it gets an agency of
 * its own, run by the owner the caller names, never one the agency brought in, and the
 * agency's people are out, also one it has let go who was the only owner, with the
 * invitations they sent and the lead intake keys they made. So is whoever the agency invited, unless the
 * caller names them in p_keep as the client's. Every
 * webhook is turned off until someone looks at its address and makes a new secret: they
 * know where it goes and what it signs with. For agency owners who are an owner there too, as a client
 * who gave the agency less has not left its setup to them. Says what stood in the way, or 'done' and the calls of its webhooks that are out.
 */
create function agency_release(p_workspace uuid, p_owner uuid, p_keep uuid[] default '{}', out said text, out calls jsonb)
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  agency uuid := my_agency();
  own uuid := gen_random_uuid();
  staff uuid[];
  -- Also those who stay: their mark is taken off below, and they may be accepting an invitation right now.
  held uuid[];
  stay uuid[] := coalesce(p_keep, '{}') || p_owner;
begin
  perform pg_advisory_xact_lock(hashtextextended('agency:' || agency::text, 0));
  if agency is null or app_agency_role(agency) is distinct from 'owner' then said := 'forbidden'; return; end if;
  -- Not a full lock: someone leaving it writes to the log of this workspace, and would wait for us while we wait for them.
  perform 1 from workspaces w where w.id = p_workspace and w.agency_id = agency and w.deleted_at is null for no key update;
  if not found then said := 'not_found'; return; end if;
  if p_workspace = app_workspace_id() then said := 'open_now'; return; end if;
  -- Before any membership, as when one is made: a webhook being saved right now is turned off below with the others.
  perform pg_advisory_xact_lock(hashtextextended('webhooks:' || p_workspace::text, 0));
  select coalesce(array_agg(m.user_id), '{}') into staff from memberships m
    where m.workspace_id = p_workspace and (m.from_agency or (m.invited_by_agency and m.user_id <> all (stay)) or exists (select from agency_members a where a.agency_id = agency and a.user_id = m.user_id));
  select staff || p_owner || coalesce(array_agg(m.user_id), '{}') into held from memberships m where m.workspace_id = p_workspace and m.invited_by_agency;
  -- In the order of everyone who changes these: the person, their membership, their keys, and the webhooks last.
  -- Everyone in one order, the client too: another agency may be handing over with the same people in other places.
  perform member_lock(x.id) from (select distinct u.id from unnest(held) u(id) order by u.id) x;
  -- Not a full lock: notices for them may be on their way, and would pass over whoever is locked.
  perform 1 from memberships m where m.workspace_id = p_workspace and m.user_id = any (held) order by m.user_id for no key update;
  if not exists (select from memberships m where m.workspace_id = p_workspace and m.user_id = app_actor_id() and m.role = 'owner') then said := 'not_owner'; return; end if;
  if not exists (select from memberships m where m.workspace_id = p_workspace and m.user_id = p_owner and m.role = 'owner' and not m.from_agency)
    or exists (select from agency_members a where a.agency_id = agency and a.user_id = p_owner) then said := 'no_owner'; return; end if;
  -- An invitation being accepted right now is waited for, and none is accepted until we are done; then who is in is read again.
  perform 1 from invitations i where i.workspace_id = p_workspace and i.accepted_at is null order by i.id for update;
  select array_agg(m.user_id) into staff from memberships m
    where m.workspace_id = p_workspace and (m.from_agency or (m.invited_by_agency and m.user_id <> all (stay)) or exists (select from agency_members a where a.agency_id = agency and a.user_id = m.user_id));
  insert into agencies (id, name) select own, w.name from workspaces w where w.id = p_workspace;
  insert into agency_members (id, agency_id, user_id, role) values (gen_random_uuid(), own, p_owner, 'owner');
  update workspaces w set agency_id = own where w.id = p_workspace;
  perform 1 from api_keys k where k.workspace_id = p_workspace and k.created_by = any (staff) order by k.id for update;
  -- Their API keys and invitations stop with their membership; webhooks would not. All of them stop, also one the
  -- client made: someone of the agency, perhaps gone by now, may have made it, seen its secret or changed where it goes.
  perform 1 from webhooks h where h.workspace_id = p_workspace and h.deleted_at is null order by h.id for update;
  update webhooks h set active = false, handed_over = true, revision = h.revision + 1 where h.workspace_id = p_workspace and h.deleted_at is null;
  delete from memberships m where m.workspace_id = p_workspace and m.user_id = any (staff);
  -- Who is left is the client's: named on the screen, or invited by it.
  update memberships m set invited_by_agency = false where m.workspace_id = p_workspace and m.invited_by_agency;
  insert into audit_logs (id, workspace_id, actor_type, actor_id, action, entity_type, entity_id)
    select gen_random_uuid(), p_workspace, 'user', app_actor_id(), 'member.removed', 'user', s.id from unnest(staff) s(id)
    union all select gen_random_uuid(), p_workspace, 'user', app_actor_id(), 'workspace.handed_over', 'user', p_owner;
  -- Anyone holding one can send leads in, also someone who has left the agency since, or whom nobody noted.
  update intake_keys k set revoked_at = now() where k.workspace_id = p_workspace and k.revoked_at is null and (k.by_agency or k.made_by is null or k.made_by = any (staff));
  select coalesce(jsonb_agg(d.claim), '[]') into calls from webhook_deliveries d where d.workspace_id = p_workspace and d.claim is not null and d.next_at > now();
  said := 'done';
end $$;

/**
 * by_agency: someone who is or was in the agency, or came in through it, knows this key, so it ends when the workspace is handed over. Its maker
 * is kept apart from created_by, which is cleared when they leave the workspace: they may join the agency after that.
 */
alter table intake_keys add column by_agency boolean not null default false, add column made_by uuid;
-- The log has every key since the first: it is written with the key, and nobody can delete from it.
update intake_keys k set made_by = coalesce(k.created_by, (select l.actor_id from audit_logs l
  where l.workspace_id = k.workspace_id and l.entity_id = k.id and l.action = 'intake_key.created' order by l.created_at limit 1));
update intake_keys k set by_agency = true where exists (select from workspaces w join agency_members a on a.agency_id = w.agency_id
  where w.id = k.workspace_id and a.user_id = k.made_by);
create index idx_intake_keys_ws_maker on intake_keys (workspace_id, made_by) where not by_agency;
create function intake_key_by_agency() returns trigger
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
begin
  -- Shared, so keys do not wait for each other, only for someone joining the agency or a hand-over.
  perform pg_advisory_xact_lock_shared(hashtextextended('agency:' || w.agency_id::text, 0)) from workspaces w where w.id = new.workspace_id;
  new.made_by := new.created_by;
  new.by_agency := exists (select from workspaces w join agency_members a on a.agency_id = w.agency_id where w.id = new.workspace_id and a.user_id = new.created_by)
    -- Someone the agency has let go, who is still the only owner here.
    or exists (select from memberships m where m.workspace_id = new.workspace_id and m.user_id = new.created_by and m.from_agency);
  return new;
end $$;
create trigger trg_intake_keys_by_agency before insert on intake_keys for each row execute function intake_key_by_agency();
create function agency_knows_keys() returns trigger
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
begin
  update intake_keys k set by_agency = true from workspaces w where w.agency_id = new.agency_id and k.workspace_id = w.id and k.made_by = new.user_id and not k.by_agency;
  return null;
end $$;
create trigger trg_agency_members_keys after insert on agency_members for each row execute function agency_knows_keys();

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
  update webhooks h set active = false, revision = h.revision + 1
    where h.workspace_id = new.workspace_id and (h.api_key_id = any (keys) or h.created_by = person) and h.active and h.deleted_at is null;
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
/** Here and not in the API, so it also holds for one from before this that is still running. */
create function webhook_answered_for() returns trigger
  language plpgsql
  set search_path = public, pg_temp
  as $$
begin
  if current_user = 'app_user' and app_actor_id() is not null then new.created_by := app_actor_id(); end if;
  return new;
end $$;
create trigger trg_webhooks_answered_for before update on webhooks for each row
  when (new.revision <> old.revision) execute function webhook_answered_for();
-- Who saved one last was only in the log until now. Where that person has left or got less, nobody answers for it:
-- it goes on as it did, as stopping it here would lose events, and the settings ask an owner or admin to look at it.
update webhooks h set created_by = (select m.user_id from memberships m where m.workspace_id = h.workspace_id and m.role = any (array['owner', 'admin'])
  and m.user_id = coalesce((select coalesce(k.created_by, l.actor_id) from audit_logs l
    left join api_keys k on l.actor_type = 'api_key' and k.workspace_id = l.workspace_id and k.id = l.actor_id where l.workspace_id = h.workspace_id and l.entity_id = h.id and l.action = 'webhook.updated'
    order by l.created_at desc, l.id desc limit 1), h.created_by)) where h.deleted_at is null;
create trigger trg_memberships_end_invitations after update of role or delete on memberships
  for each row execute function end_invitations_of_member();

-- From before a hand-over: it goes on again only with an address someone gave since and a secret made since.
alter table webhooks add column handed_over boolean not null default false,
  add constraint ck_webhooks_handed_over check (not (active and handed_over));
grant update (handed_over) on webhooks to app_user, auth_definer;
grant update (revoked_at, by_agency) on intake_keys to auth_definer;

grant insert on agencies, agency_members to auth_definer;
grant delete on agency_members, memberships, invitations, pipelines, stages to auth_definer;
create policy auth_definer_pipelines_delete on pipelines for delete to auth_definer using (true);
create policy auth_definer_stages_delete on stages for delete to auth_definer using (true);
grant update (agency_id) on workspaces to auth_definer;
grant update (role, from_agency, invited_by_agency) on memberships to auth_definer;
create policy auth_definer_agencies_insert on agencies for insert to auth_definer with check (true);
create policy auth_definer_agency_people_insert on agency_members for insert to auth_definer with check (true);
create policy auth_definer_agency_people_delete on agency_members for delete to auth_definer using (true);
create policy auth_definer_memberships_delete on memberships for delete to auth_definer using (true);
create policy auth_definer_memberships_role on memberships for update to auth_definer using (true) with check (true);
create policy auth_definer_workspaces_agency on workspaces for update to auth_definer using (true) with check (true);

alter function my_agency() owner to auth_definer;
alter function agency_accounts() owner to auth_definer;
alter function agency_people() owner to auth_definer;
alter function client_keeps_who_it_raised() owner to auth_definer;
alter function invitation_by_agency() owner to auth_definer;
alter function agency_fill_workspace() owner to auth_definer;
alter function agency_clear_pipelines() owner to auth_definer;
alter function agency_add_person(uuid, text) owner to auth_definer;
alter function agency_remove_person(uuid) owner to auth_definer;
alter function agency_release(uuid, uuid, uuid[]) owner to auth_definer;
alter function end_invitations_of_member() owner to auth_definer;
alter function intake_key_by_agency() owner to auth_definer;
alter function agency_knows_keys() owner to auth_definer;
revoke all on function invitation_by_agency(), webhook_answered_for(), intake_key_by_agency(), agency_knows_keys(), end_invitations_of_member(), client_keeps_who_it_raised(), my_agency(), agency_accounts(), agency_people(), agency_fill_workspace(), agency_clear_pipelines(), agency_add_person(uuid, text), agency_remove_person(uuid), agency_release(uuid, uuid, uuid[]) from public;
grant execute on function my_agency(), agency_accounts(), agency_people(), agency_fill_workspace(), agency_clear_pipelines(), agency_add_person(uuid, text), agency_remove_person(uuid), agency_release(uuid, uuid, uuid[]) to app_user;
