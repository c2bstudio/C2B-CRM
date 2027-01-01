-- 0072 · A client's workspace is handed over: it leaves the agency with all its data (ticket 39).
--
-- What decides who stays was noted since 0047: who came in through the agency (from_agency), and whom
-- it invited (invited_by_agency). Here come the hand-over itself, whose the lead intake keys are, and
-- the mark on webhooks from before it.

/**
 * Every workspace of the caller's agency; role is what the caller is there, null when its owner took them out.
 * owners: whom it can be handed over to, for those who may do that. invited: whom the agency invited, who go then unless they are named.
 */
drop function agency_accounts();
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
  -- A Google Sheet that nobody still here connected may be the agency's: nothing goes there again, also not with "Sync now".
  delete from sheet_connections c where c.workspace_id = p_workspace and c.connected_by is null;
  if found then
    insert into audit_logs (id, workspace_id, actor_type, actor_id, action, entity_type) values (gen_random_uuid(), p_workspace, 'user', app_actor_id(), 'sheet.disconnected', 'sheet_connection');
  end if;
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
update intake_keys k set by_agency = true
where exists (
  select from workspaces w
  where w.id = k.workspace_id
    and (
      exists (select from agency_members a where a.agency_id = w.agency_id and a.user_id = k.made_by)
      or exists (select from audit_logs l where l.action = 'agency.person_added' and l.entity_id = k.made_by
        and l.workspace_id in (select x.id from workspaces x where x.agency_id = w.agency_id))
    )
);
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

-- From before a hand-over: it goes on again only with an address someone gave since and a secret made since.
alter table webhooks add column handed_over boolean not null default false,
  add constraint ck_webhooks_handed_over check (not (active and handed_over));
grant update (handed_over) on webhooks to app_user, auth_definer;
grant update (revoked_at, by_agency) on intake_keys to auth_definer;


grant delete on sheet_connections to auth_definer;
create policy auth_definer_sheet_gone on sheet_connections for delete to auth_definer using (true);
grant insert on agencies to auth_definer;
create policy auth_definer_agencies_insert on agencies for insert to auth_definer with check (true);
grant update (agency_id) on workspaces to auth_definer;
create policy auth_definer_workspaces_agency on workspaces for update to auth_definer using (true) with check (true);

alter function agency_accounts() owner to auth_definer;
alter function agency_release(uuid, uuid, uuid[]) owner to auth_definer;
alter function intake_key_by_agency() owner to auth_definer;
alter function agency_knows_keys() owner to auth_definer;
revoke all on function agency_accounts(), agency_release(uuid, uuid, uuid[]), intake_key_by_agency(), agency_knows_keys() from public;
grant execute on function agency_accounts(), agency_release(uuid, uuid, uuid[]) to app_user;
