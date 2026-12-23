-- 0071 · The second sign-in step as a code on WhatsApp, for people who are not owners or admins.
--
-- users.mfa_enabled still says whether there is a second step. It is an
-- authenticator app (mfa_secret) or a WhatsApp number (mfa_phone), never both.
-- Codes are stored as an HMAC made by the API, last ten minutes and work once.
-- Guessing is stopped by the API's limit on second-factor tries.

alter table users add column mfa_phone text check (mfa_phone ~ '^\+[1-9][0-9]{6,14}$');
alter table users add constraint ck_users_mfa_phone check (mfa_phone is null or (mfa_enabled and mfa_secret is null));
grant update (mfa_phone) on users to auth_definer;

-- The one code a person was last sent. The app role reaches it only through the functions below.
create table mfa_phone_codes (
  user_id       uuid primary key references users (id) on delete cascade,
  phone         text not null check (phone ~ '^\+[1-9][0-9]{6,14}$'),
  code_hash     text check (code_hash ~ '^[0-9a-f]{64}$'),   -- null once used
  sent_at       timestamptz,                                 -- null when it could not be sent
  expires_at    timestamptz not null,
  sends         integer not null default 1 check (sends >= 1),
  first_sent_at timestamptz not null default now()           -- start of the hour the sends are counted in
);
alter table mfa_phone_codes enable row level security;
alter table mfa_phone_codes force row level security;
grant select, insert, update, delete on mfa_phone_codes to auth_definer;
create policy auth_definer_all on mfa_phone_codes to auth_definer using (true) with check (true);

drop function auth_mfa_state();
create function auth_mfa_state() returns table (secret bytea, enabled boolean, phone text)
  language sql stable security definer
  set search_path = public, pg_temp
  as $$ select u.mfa_secret, u.mfa_enabled, u.mfa_phone from users u where u.id = app_actor_id() and u.deleted_at is null $$;

/** Owners and admins, of a workspace or an agency, keep to an authenticator app. */
create function auth_needs_app() returns boolean
  language sql stable security definer
  set search_path = public, pg_temp
  as $$
    select exists (select from memberships m where m.user_id = app_actor_id() and m.role in ('owner', 'admin'))
        or exists (select from agency_members a where a.user_id = app_actor_id() and a.role in ('owner', 'admin'))
  $$;

/**
 * Keeps a new code for the acting user, to be sent to `phone`: the number already in use, or p_phone while
 * turning this on. Outcome: sent; wait (the last one, under a minute old, still works); limit (five in an hour);
 * admin, on, off (not for this person as things are).
 */
create function auth_phone_code_put(p_phone text, p_hash text) returns table (outcome text, phone text)
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  u users%rowtype;
  c mfa_phone_codes%rowtype;
  target text;
begin
  -- The same lock as turning the second step on and off, and signing in.
  select x.* into u from users x where x.id = app_actor_id() and x.deleted_at is null for no key update;
  if u.id is null then return query select 'off', null::text; return; end if;
  if u.mfa_enabled and (u.mfa_phone is null or p_phone is not null) then return query select 'on', null::text; return; end if;
  target := coalesce(u.mfa_phone, p_phone);
  if target is null then return query select 'off', null::text; return; end if;
  if not u.mfa_enabled and auth_needs_app() then return query select 'admin', null::text; return; end if;

  select x.* into c from mfa_phone_codes x where x.user_id = u.id;
  if c.phone = target and c.code_hash is not null and c.sent_at > now() - interval '1 minute' then
    return query select 'wait', target; return;
  end if;
  if c.first_sent_at > now() - interval '1 hour' and c.sends >= 5 then return query select 'limit', target; return; end if;

  insert into mfa_phone_codes as k (user_id, phone, code_hash, sent_at, expires_at)
    values (u.id, target, p_hash, now(), now() + interval '10 minutes')
    on conflict (user_id) do update set phone = excluded.phone, code_hash = excluded.code_hash, sent_at = excluded.sent_at, expires_at = excluded.expires_at,
      sends = case when k.first_sent_at > now() - interval '1 hour' then k.sends + 1 else 1 end,
      first_sent_at = case when k.first_sent_at > now() - interval '1 hour' then k.first_sent_at else now() end;
  return query select 'sent', target;
end $$;

/** WhatsApp did not take it, so the next one need not wait a minute. It still counts towards the hour. */
create function auth_phone_code_unsent(p_hash text) returns void
  language sql volatile security definer
  set search_path = public, pg_temp
  as $$ update mfa_phone_codes set sent_at = null, code_hash = null where user_id = app_actor_id() and code_hash = p_hash $$;

/** Spends the code sent to the number in use. False if wrong, used or too old. */
create function auth_phone_code_use(p_hash text) returns boolean
  language sql volatile security definer
  set search_path = public, pg_temp
  as $$
    with used as (
      update mfa_phone_codes c set code_hash = null
      from users u
      where c.user_id = app_actor_id() and c.code_hash = p_hash and c.expires_at > now()
        and u.id = c.user_id and u.deleted_at is null and u.mfa_enabled and u.mfa_phone = c.phone
      returning 1
    )
    select exists (select 1 from used)
  $$;

/** Turns WhatsApp codes on for the number the code went to. False if the code is wrong, or this person may not. */
create function auth_phone_on(p_hash text) returns boolean
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare target text;
begin
  perform from users where id = app_actor_id() and deleted_at is null and not mfa_enabled for no key update;
  if not found or auth_needs_app() then return false; end if;
  update mfa_phone_codes c set code_hash = null
    where c.user_id = app_actor_id() and c.code_hash = p_hash and c.expires_at > now() returning c.phone into target;
  if target is null then return false; end if;
  update users set mfa_enabled = true, mfa_phone = target, mfa_secret = null, mfa_last_step = null where id = app_actor_id();
  return true;
end $$;

/** Turns WhatsApp codes off. The API has checked a code first. */
create function auth_phone_off() returns void
  language sql volatile security definer
  set search_path = public, pg_temp
  as $$ update users set mfa_enabled = false, mfa_phone = null where id = app_actor_id() and mfa_phone is not null $$;

-- As in 0026, and the WhatsApp number goes too.
create or replace function member_reset_mfa(p_user uuid) returns boolean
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

    update users set mfa_enabled = false, mfa_secret = null, mfa_last_step = null, mfa_phone = null where id = p_user;
    delete from mfa_phone_codes where user_id = p_user;
    delete from mfa_recovery_codes where user_id = p_user;
    delete from sessions where user_id = p_user;
    return true;
  end
  $$;

alter function auth_mfa_state() owner to auth_definer;
alter function auth_needs_app() owner to auth_definer;
alter function auth_phone_code_put(text, text) owner to auth_definer;
alter function auth_phone_code_unsent(text) owner to auth_definer;
alter function auth_phone_code_use(text) owner to auth_definer;
alter function auth_phone_on(text) owner to auth_definer;
alter function auth_phone_off() owner to auth_definer;
revoke all on function auth_mfa_state(), auth_needs_app(), auth_phone_code_put(text, text), auth_phone_code_unsent(text),
  auth_phone_code_use(text), auth_phone_on(text), auth_phone_off() from public;
grant execute on function auth_mfa_state(), auth_phone_code_put(text, text), auth_phone_code_unsent(text),
  auth_phone_code_use(text), auth_phone_on(text), auth_phone_off() to app_user;
