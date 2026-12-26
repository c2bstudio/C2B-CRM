-- 0057 · Sign-up (ticket 33): a confirmed email address, and one trial of a paid plan.
--
-- Until an owner has confirmed their address, a workspace writes to nobody:
-- a made-up account must not send email in our name.

alter table users add column email_verified_at timestamptz;
-- People from before this were let in without it.
update users set email_verified_at = created_at;
grant select (email_verified_at) on users to app_user;
drop policy users_insert_self on users;
create policy users_insert_self on users for insert to app_user
  with check (id = app_actor_id() and email_verified_at is null);

-- Got a link to confirm their address when they signed up, so they are held to it. The version before this one sends
-- none, and may still be serving people while this one starts.
alter table users add column must_confirm boolean not null default false;
grant update (must_confirm) on users to auth_definer;
grant select (must_confirm) on users to app_user;

/** Whether a workspace has an owner who confirmed their address, or never had to. */
create function owner_confirmed(p_workspace uuid) returns boolean
  language sql stable security definer
  set search_path = public, pg_temp
  as $$
    select exists (select from memberships m join users u on u.id = m.user_id
      where m.workspace_id = p_workspace and m.role = 'owner' and u.deleted_at is null
        and (u.email_verified_at is not null or not u.must_confirm))
  $$;

alter table agencies add column trial_done boolean not null default false,
  add constraint ck_agencies_trial_done check (not trial_done or trial_plan is not null);
create index idx_agencies_trial on agencies (trial_ends_at) where trial_plan is not null and not trial_done;

create table email_verifications (
  id           uuid primary key,
  workspace_id uuid not null references workspaces (id) on delete cascade,
  user_id      uuid not null references users (id) on delete cascade,
  token_hash   text not null unique check (token_hash ~ '^[0-9a-f]{64}$'),
  expires_at   timestamptz not null,
  created_at   timestamptz not null default now(),
  constraint uq_email_verifications_ws_id unique (workspace_id, id),
  constraint ck_email_verifications_expiry check (expires_at > created_at and expires_at <= created_at + interval '1 hour')
);
create index idx_email_verifications_user on email_verifications (user_id);
create index idx_email_verifications_ws on email_verifications (workspace_id);
alter table email_verifications enable row level security;
alter table email_verifications force row level security;
grant select, insert, delete on email_verifications to auth_definer;
create policy auth_definer_email_verifications on email_verifications for all to auth_definer using (true) with check (true);
grant update (email_verified_at) on users to auth_definer;
grant update (trial_done) on agencies to auth_definer;

alter table emails drop constraint emails_kind_check;
alter table emails add constraint emails_kind_check
  check (kind = any (array['invitation', 'password_reset', 'portal_link', 'document', 'booking', 'booking_reminder', 'workflow', 'billing', 'verify_email']));

/** Fourteen days of Growth for an account that never had a trial or a plan. */
create function trial_begin() returns void
  language sql volatile security definer
  set search_path = public, pg_temp
  as $$
    update agencies a set trial_plan = 'growth', trial_ends_at = now() + interval '14 days'
      from agency_members g
      where g.agency_id = a.id and g.user_id = app_actor_id() and g.role = 'owner' and a.trial_plan is null and a.plan = 'free'
  $$;

/** Queues a link for the signed-in person to confirm their address: sent, done (confirmed already) or wait (three links are out). */
create function verify_email_start(p_token_hash text, p_id uuid, p_email_id uuid, p_subject text, p_content jsonb) returns text
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  u users;
begin
  select x.* into u from users x where x.id = app_actor_id() and x.deleted_at is null for no key update;
  if not found or app_role() is null then return 'done'; end if;
  if u.email_verified_at is not null then return 'done'; end if;
  delete from email_verifications v where v.user_id = u.id and v.expires_at <= now();
  if (select count(*) from email_verifications v where v.user_id = u.id) >= 3 then return 'wait'; end if;
  insert into email_verifications (id, workspace_id, user_id, token_hash, expires_at) values (p_id, app_workspace_id(), u.id, p_token_hash, now() + interval '1 hour');
  insert into emails (id, workspace_id, kind, to_email, subject, content) values (p_email_id, app_workspace_id(), 'verify_email', u.email, p_subject, p_content);
  -- Signing up right now, not someone from before who asks for a link.
  update users x set must_confirm = true where x.id = u.id and x.created_at = now();
  return 'sent';
end $$;

/** Confirms the address a link was sent to, spends the person's links and starts their trial. */
create function verify_email(p_token_hash text, p_ip inet) returns boolean
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  person uuid;
  workspace uuid;
begin
  select v.user_id into person from email_verifications v where v.token_hash = p_token_hash;
  if not found then return false; end if;
  perform from users u where u.id = person and u.deleted_at is null for no key update;
  if not found then return false; end if;
  select v.workspace_id into workspace from email_verifications v where v.token_hash = p_token_hash and v.expires_at > now();
  if not found then return false; end if;
  update users u set email_verified_at = now() where u.id = person and u.email_verified_at is null;
  delete from email_verifications v where v.user_id = person;
  perform set_config('app.actor_id', person::text, true);
  perform trial_begin();
  insert into audit_logs (id, workspace_id, actor_type, actor_id, action, entity_type, entity_id, ip)
    values (gen_random_uuid(), workspace, 'user', person, 'email.confirmed', 'user', person, p_ip);
  return true;
end $$;

/**
 * No owner has confirmed an address: what a person sends is refused, what the system would send is dropped.
 * What a visitor is told about their meeting waits instead, until emails_let_go or email_expire: at most ten for one address.
 */
create function emails_need_owner() returns trigger
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  starts timestamptz;
begin
  if new.kind = any (array['password_reset', 'verify_email', 'billing']) or new.status <> 'pending' or owner_confirmed(new.workspace_id) then return new; end if;
  if new.created_by is not null then
    raise exception using errcode = 'CP002', message = 'Confirm your own email address first. The link is in the email we sent you when you signed up.';
  end if;
  if new.kind = any (array['booking', 'booking_reminder']) then
    select b.starts_at into starts from bookings b where b.workspace_id = new.workspace_id and b.id = new.about_id and b.starts_at > now();
    if found and (select count(*) from emails e where e.to_email = new.to_email and e.kind = new.kind and e.status = 'pending' and e.next_at > now() + interval '1 day') < 10 then
      new.next_at := starts + interval '1 day'; -- after the meeting: by then email_expire has dropped it
      return new;
    end if;
  end if;
  new.status := 'suppressed';
  new.content := null;
  return new;
end $$;
create trigger trg_emails_need_owner before insert on emails for each row execute function emails_need_owner();

/** An owner has confirmed their address, or one who had became an owner: what visitors were to hear about their meetings goes out. */
create function emails_let_go(p_workspaces uuid[]) returns void
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  x record;
  ready uuid[] := array(select w from unnest(p_workspaces) w where owner_confirmed(w));
  locked text[] := '{}';
begin
  -- The locks of booking_email, in one order over all the workspaces: what goes out to an address is counted one at a time.
  for x in select distinct lower(e.to_email::text) as who from emails e join bookings b on b.workspace_id = e.workspace_id and b.id = e.about_id
      where e.workspace_id = any (ready) and e.status = 'pending' and e.kind = any (array['booking', 'booking_reminder']) and e.next_at = b.starts_at + interval '1 day' order by 1 loop
    perform pg_advisory_xact_lock(hashtextextended('booking-email:' || x.who, 0));
    locked := locked || x.who;
  end loop;
  -- One whose meeting is being changed right now, or whose address was not there to lock, is left to emails_catch_up.
  for x in select e.id, e.workspace_id, e.kind, e.to_email, b.starts_at, b.ends_at from emails e join bookings b on b.workspace_id = e.workspace_id and b.id = e.about_id
      where e.workspace_id = any (ready) and e.status = 'pending' and e.kind = any (array['booking', 'booking_reminder']) and e.next_at = b.starts_at + interval '1 day'
        and lower(e.to_email::text) = any (locked)
      order by e.id for update of e skip locked loop
    -- Several held for days would all arrive at once: past what booking_email allows in a day, the rest wait for emails_catch_up.
    if x.kind = 'booking' and x.ends_at > now() and (select count(*) filter (where e.workspace_id = x.workspace_id) >= 10 or count(*) >= 30 from emails e where e.to_email = x.to_email and e.kind = 'booking'
        and ((e.status = 'sent' and e.sent_at > now() - interval '1 day') or (e.status = 'pending' and e.next_at < now() + interval '1 day' and e.id <> x.id))) then
      continue;
    end if;
    -- Nothing about a meeting that is over, no reminder within a day of the confirmation, and never more of them than booking_email allows.
    if x.ends_at <= now() or (x.kind = 'booking_reminder' and (x.starts_at <= now() + interval '25 hours'
      or (select count(*) filter (where e.workspace_id = x.workspace_id) >= 10 or count(*) >= 30 from emails e where e.to_email = x.to_email and e.kind = 'booking_reminder' and e.status in ('pending', 'sent')
        and e.next_at > x.starts_at - interval '2 days' and e.next_at < x.starts_at))) then
      update emails e set status = 'cancelled', content = null where e.id = x.id;
    else
      update emails e set next_at = case when x.kind = 'booking_reminder' then x.starts_at - interval '24 hours' else now() end where e.id = x.id;
    end if;
  end loop;
end $$;
/** Lets go of what was queued at the very moment an owner confirmed: neither of the two saw the other. */
create function emails_catch_up() returns void
  language sql volatile security definer
  set search_path = public, pg_temp
  as $$
    select emails_let_go(array(select distinct e.workspace_id from emails e join bookings b on b.workspace_id = e.workspace_id and b.id = e.about_id
      where e.status = 'pending' and e.kind = any (array['booking', 'booking_reminder']) and e.next_at = b.starts_at + interval '1 day'))
  $$;
create function emails_owner_confirmed() returns trigger
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
begin
  if tg_table_name = 'memberships' then
    perform emails_let_go(array[new.workspace_id]);
  else
    perform emails_let_go(array(select m.workspace_id from memberships m where m.user_id = new.id and m.role = 'owner'));
  end if;
  return null;
end $$;
create trigger trg_users_confirmed after update of email_verified_at on users for each row when (old.email_verified_at is null and new.email_verified_at is not null) execute function emails_owner_confirmed();
create trigger trg_memberships_owner_emails after insert or update of role on memberships for each row when (new.role = 'owner') execute function emails_owner_confirmed();

/** Trials that are over: back to the paid or Free plan, once, with word to the owners. */
create function trials_end() returns integer
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  a record;
  n integer := 0;
begin
  if not limits_on() then return 0; end if;
  for a in select x.id, x.plan from agencies x where x.trial_plan is not null and not x.trial_done and x.trial_ends_at <= now() order by x.trial_ends_at limit 100 for update skip locked loop
    update agencies x set trial_done = true where x.id = a.id;
    perform plan_fit(a.id); -- to the plan they pay for as well: the trial's was larger
    if a.plan = 'free' then
      perform billing_tell(a.id, 'Your trial has ended', 'You are on the Free plan now. All your records are kept; workflows past its limit are switched off. Choose a plan to go on as before.');
    end if;
    n := n + 1;
  end loop;
  return n;
end $$;

-- A link to confirm an address is good for an hour, and its email no longer.
create or replace function email_expire() returns void
  language sql volatile security definer
  set search_path = public, pg_temp
  as $$
    update emails e set status = 'cancelled', content = null
      where e.status = 'pending' and e.next_at <= now()
        and (e.next_at < now() - interval '3 days' or (e.kind = 'password_reset' and e.created_at <= now() - interval '30 minutes')
          or (e.kind = 'verify_email' and e.created_at <= now() - interval '1 hour')
          or (e.kind = 'booking_reminder' and exists (select from bookings b where b.workspace_id = e.workspace_id and b.id = e.about_id and b.starts_at <= now()))
          or (e.kind = 'booking' and exists (select from bookings b where b.workspace_id = e.workspace_id and b.id = e.about_id and b.ends_at <= now()))
          or (e.kind = 'invitation' and e.about_id is not null
            and not exists (select from invitations i where i.workspace_id = e.workspace_id and i.id = e.about_id and i.accepted_at is null and i.expires_at > now()))
          or (e.kind = 'document' and exists (select from document_links l
            left join invoices i on i.workspace_id = l.workspace_id and i.id = l.invoice_id left join quotes q on q.workspace_id = l.workspace_id and q.id = l.quote_id
            where l.workspace_id = e.workspace_id and l.id = e.about_id and (l.revoked_at is not null or l.expires_at <= now() or i.deleted_at is not null or q.deleted_at is not null)))
          or (e.kind = 'portal_link' and e.about_id is not null
            and (not exists (select from portal_users u where u.workspace_id = e.workspace_id and u.contact_id = e.about_id and u.email = e.to_email and u.disabled_at is null and u.link_expires_at > now())
              or exists (select from emails n where n.workspace_id = e.workspace_id and n.about_id = e.about_id and n.kind = 'portal_link' and n.created_at > e.created_at)))
          or (e.kind = 'workflow' and (exists (select from leads l where l.workspace_id = e.workspace_id and l.id in (e.about_id, e.person_id) and l.deleted_at is not null)
            or exists (select from contacts c where c.workspace_id = e.workspace_id and c.id in (e.about_id, e.person_id) and c.deleted_at is not null)))
          or exists (select from workspaces w where w.id = e.workspace_id and w.deleted_at is not null))
  $$;

create or replace function email_sweep() returns integer
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  gone integer;
begin
  delete from password_resets r where r.expires_at <= now();
  delete from email_verifications v where v.expires_at <= now();
  delete from emails e where e.created_at < now() - interval '1 year' and e.status <> 'pending';
  get diagnostics gone = row_count;
  return gone;
end $$;

revoke all on function owner_confirmed(uuid), trial_begin(), verify_email_start(text, uuid, uuid, text, jsonb), verify_email(text, inet), emails_need_owner(), emails_let_go(uuid[]), emails_catch_up(), emails_owner_confirmed(), trials_end() from public;
grant execute on function trial_begin(), verify_email_start(text, uuid, uuid, text, jsonb), verify_email(text, inet) to app_user, auth_definer;
grant execute on function trials_end(), emails_catch_up() to job_runner;
alter function owner_confirmed(uuid) owner to auth_definer;
alter function trial_begin() owner to auth_definer;
alter function verify_email_start(text, uuid, uuid, text, jsonb) owner to auth_definer;
alter function verify_email(text, inet) owner to auth_definer;
alter function emails_need_owner() owner to auth_definer;
alter function emails_let_go(uuid[]) owner to auth_definer;
alter function emails_catch_up() owner to auth_definer;
alter function emails_owner_confirmed() owner to auth_definer;
alter function trials_end() owner to auth_definer;
