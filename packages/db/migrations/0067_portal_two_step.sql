-- 0067 · Optional two-factor sign-in for the client portal (ticket 28).
--
-- The database itself refuses a session without a fresh code once it is on, so
-- neither a password alone nor a reset link gets past it. A client who loses
-- the phone asks the business, which can turn it off.

alter table portal_users
  add column mfa_secret    bytea check (octet_length(mfa_secret) between 29 and 200),
  add column mfa_on_at     timestamptz,
  add column mfa_last_step bigint,   -- a code works once
  add constraint ck_portal_users_mfa check (mfa_secret is not null or (mfa_on_at is null and mfa_last_step is null));

-- The team sees whether it is on and may clear it; the secret it never reads.
grant select (mfa_on_at), update (mfa_secret, mfa_on_at, mfa_last_step) on portal_users to app_user;
create function guard_portal_mfa() returns trigger
  language plpgsql volatile
  set search_path = public, pg_temp
  as $$
begin
  if current_user = 'app_user' and (new.mfa_secret is not null or new.mfa_on_at is not null) then
    raise exception 'the team may only turn two-factor sign-in off' using errcode = '42501';
  end if;
  return new;
end $$;
create trigger trg_portal_users_mfa before update of mfa_secret, mfa_on_at, mfa_last_step on portal_users for each row execute function guard_portal_mfa();

/** As in 0043; another address surely means another person, so the code app of the one before goes too. */
create or replace function forget_portal_password() returns trigger
  language plpgsql
  set search_path = public, pg_temp
  as $$
begin
  new.password_hash := null;
  new.password_set_at := null;
  new.holder := old.holder + 1;
  if new.email is distinct from old.email then
    new.mfa_secret := null;
    new.mfa_on_at := null;
    new.mfa_last_step := null;
  end if;
  return new;
end $$;

drop function portal_find_user(uuid, citext);
/** For sign-in: one row when this person may sign in here, with the sealed secret when a code is needed too. */
create function portal_find_user(p_workspace uuid, p_email citext) returns table (id uuid, password_hash text, mfa_secret bytea)
  language sql stable security definer
  set search_path = public, pg_temp
  as $$
    select u.id, u.password_hash, case when u.mfa_on_at is not null then u.mfa_secret end from portal_users u
      join contacts c on c.workspace_id = u.workspace_id and c.id = u.contact_id and c.deleted_at is null
      join workspaces w on w.id = u.workspace_id and w.deleted_at is null
      where u.workspace_id = p_workspace and u.email = p_email and u.disabled_at is null and u.password_hash is not null
  $$;

/** Opens a session, only while the password and secret that were checked are still the current ones. p_step: when the code was made. */
create function portal_start_session(p_user uuid, p_password_hash text, p_token bytea, p_mfa_secret bytea, p_step bigint) returns boolean
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  u portal_users;
begin
  select * into u from portal_users t where t.id = p_user and t.password_hash = p_password_hash and t.disabled_at is null
    and exists (select from contacts c where c.workspace_id = t.workspace_id and c.id = t.contact_id and c.deleted_at is null) for update;
  if not found then return false; end if;
  if u.mfa_on_at is not null then
    if (u.mfa_secret = p_mfa_secret and p_step > coalesce(u.mfa_last_step, -1)) is not true then return false; end if;
    update portal_users set mfa_last_step = p_step where id = u.id;
  end if;
  delete from portal_sessions s where s.workspace_id = u.workspace_id and s.portal_user_id = u.id and s.expires_at < now();
  insert into portal_sessions (token_hash, workspace_id, portal_user_id, expires_at) values (p_token, u.workspace_id, u.id, now() + interval '30 days');
  update portal_users set last_sign_in_at = now() where id = u.id;
  return true;
end $$;

/** Spends a link: sets the password and ends older sessions. Opens a new one too, unless a code is needed for that. No row when the link no longer works. */
create function portal_spend_link(p_link bytea, p_password_hash text, p_token bytea) returns table (workspace_id uuid, signed_in boolean)
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  u portal_users;
begin
  select t.* into u from portal_users t where t.link_hash = p_link and t.link_expires_at > now() and t.disabled_at is null for update;
  if not found or not exists (select from portal_open_link(p_link)) then return; end if;
  update portal_users t set password_hash = p_password_hash, password_set_at = now(), link_hash = null, link_expires_at = null where t.id = u.id;
  insert into audit_logs (id, workspace_id, actor_type, actor_id, action, entity_type, entity_id, diff)
    values (gen_random_uuid(), u.workspace_id, 'portal_user', u.id, 'contact.portal_password_set', 'contact', u.contact_id, '{"fields": ["password"]}');
  return query select u.workspace_id, portal_start_session(u.id, p_password_hash, p_token, null, null);
end $$;

-- The API from before this is still running while it is replaced: it asks these, and cannot get past a code.
create or replace function portal_start_session(p_user uuid, p_password_hash text, p_token bytea) returns boolean
  language sql volatile security definer
  set search_path = public, pg_temp
  as $$ select portal_start_session(p_user, p_password_hash, p_token, null, null) $$;
create or replace function portal_use_link(p_link bytea, p_password_hash text, p_token bytea) returns uuid
  language sql volatile security definer
  set search_path = public, pg_temp
  as $$ select s.workspace_id from portal_spend_link(p_link, p_password_hash, p_token) s $$;

/** The signed-in client's own setup: started when there is a secret, on when there is a time. */
create function portal_mfa() returns table (email text, business text, secret bytea, on_at timestamptz)
  language sql stable security definer
  set search_path = public, pg_temp
  as $$
    select u.email::text, w.name, u.mfa_secret, u.mfa_on_at from portal_users u join workspaces w on w.id = u.workspace_id
      where u.id = app_actor_id() and u.workspace_id = app_workspace_id() and u.contact_id = app_portal_contact()
  $$;

/** A new secret, not yet in use. False when two-factor sign-in is already on. */
create function portal_mfa_start(p_secret bytea) returns boolean
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
begin
  update portal_users u set mfa_secret = p_secret, mfa_last_step = null
    where u.id = app_actor_id() and u.workspace_id = app_workspace_id() and u.contact_id = app_portal_contact() and u.mfa_on_at is null;
  return found;
end $$;

/** Turns it on or off, with a code made from the secret that is stored now and not used before. */
create function portal_mfa_turn(p_on boolean, p_secret bytea, p_step bigint) returns boolean
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  contact uuid;
begin
  update portal_users u set mfa_secret = case when p_on then u.mfa_secret end, mfa_on_at = case when p_on then now() end, mfa_last_step = case when p_on then p_step end
    where u.id = app_actor_id() and u.workspace_id = app_workspace_id() and u.contact_id = app_portal_contact()
      and (u.mfa_on_at is null) = p_on and u.mfa_secret = p_secret and p_step > coalesce(u.mfa_last_step, -1)
    returning u.contact_id into contact;
  if not found then return false; end if;
  insert into audit_logs (id, workspace_id, actor_type, actor_id, action, entity_type, entity_id)
    values (gen_random_uuid(), app_workspace_id(), 'portal_user', app_actor_id(), case when p_on then 'contact.portal_mfa_on' else 'contact.portal_mfa_off' end, 'contact', contact);
  return true;
end $$;

revoke all on function guard_portal_mfa(), portal_find_user(uuid, citext), portal_start_session(uuid, text, bytea, bytea, bigint), portal_spend_link(bytea, text, bytea),
  portal_mfa(), portal_mfa_start(bytea), portal_mfa_turn(boolean, bytea, bigint) from public;
grant execute on function portal_find_user(uuid, citext), portal_start_session(uuid, text, bytea, bytea, bigint), portal_spend_link(bytea, text, bytea) to app_user;
grant execute on function portal_mfa(), portal_mfa_start(bytea), portal_mfa_turn(boolean, bytea, bigint) to portal_user;
alter function portal_find_user(uuid, citext) owner to auth_definer;
alter function portal_start_session(uuid, text, bytea, bytea, bigint) owner to auth_definer;
alter function portal_spend_link(bytea, text, bytea) owner to auth_definer;
alter function portal_mfa() owner to auth_definer;
alter function portal_mfa_start(bytea) owner to auth_definer;
alter function portal_mfa_turn(boolean, bytea, bigint) owner to auth_definer;
