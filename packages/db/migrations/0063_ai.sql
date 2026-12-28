-- 0063 · AI assistant (ticket 43).
--
-- Drafts, summaries and lead scores, for workspaces that switched them on. Only
-- who asked for what is kept, never the words that went out or came back. Each
-- answer is paid from the wallet; one that never came is given back.

create table ai_settings (
  workspace_id  uuid primary key references workspaces (id) on delete restrict,
  enabled       boolean not null default false,
  -- Answers in a calendar month in India.
  monthly_limit integer not null default 200 check (monthly_limit >= 1 and monthly_limit <= 100000),
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);
create trigger trg_ai_settings_updated before update on ai_settings for each row execute function set_updated_at();

create table ai_uses (
  id           uuid primary key,
  workspace_id uuid not null references workspaces (id) on delete restrict,
  user_id      uuid,
  kind         text not null check (kind = any (array['draft', 'summary', 'score'])),
  -- The conversation, lead or contact.
  about_id     uuid not null,
  -- Of what was asked, to tell a question sent again from another one.
  asked        bytea check (octet_length(asked) = 32),
  status       text not null default 'started' check (status = any (array['started', 'done', 'failed'])),
  -- What it was paid with in the wallet's books. Ours, so an id the browser picks never leads to another payment.
  charge       uuid not null default gen_random_uuid(),
  -- An answer that got lost on its way may be asked for again without paying again, twice.
  tries        integer not null default 1 check (tries >= 1 and tries <= 3),
  -- The provider is being asked right now, since started_at.
  running      boolean not null default true,
  started_at   timestamptz not null default now(),
  created_at   timestamptz not null default now(),
  constraint uq_ai_uses_ws_id unique (workspace_id, id),
  constraint fk_ai_uses_user foreign key (workspace_id, user_id) references memberships (workspace_id, user_id) on delete set null (user_id)
);
create index idx_ai_uses_ws_created on ai_uses (workspace_id, created_at desc);
create index idx_ai_uses_user on ai_uses (workspace_id, user_id);
create index idx_ai_uses_created on ai_uses (created_at);
create index idx_ai_uses_started on ai_uses (started_at) where status = 'started';

grant select, insert (workspace_id, enabled, monthly_limit), update (enabled, monthly_limit) on ai_settings to app_user;
grant select on ai_uses to app_user;
do $$
declare t text;
begin
  foreach t in array array['ai_settings', 'ai_uses'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format('grant select, insert, update, delete on %I to auth_definer', t);
    execute format('create policy auth_definer_all on %I to auth_definer using (true) with check (true)', t);
    execute format('create policy %I on %I for select to app_user using (workspace_id = (select app_workspace_id()) and (select app_role()) is not null)', t || '_read', t);
  end loop;
end $$;
create policy ai_settings_insert on ai_settings for insert to app_user with check (workspace_id = (select app_workspace_id()) and (select app_role()) in ('owner', 'admin'));
create policy ai_settings_update on ai_settings for update to app_user using (workspace_id = (select app_workspace_id()) and (select app_role()) in ('owner', 'admin')) with check (workspace_id = (select app_workspace_id()));

/** What this workspace asked for this month, without what failed. */
create function ai_used() returns integer
  language sql stable security definer
  set search_path = public, pg_temp
  as $$ select count(*)::int from ai_uses u where u.workspace_id = app_workspace_id() and app_role() is not null and u.status <> 'failed'
    and u.created_at >= date_trunc('month', now() at time zone 'Asia/Kolkata') at time zone 'Asia/Kolkata' $$;

/** Pays for one answer. 'ok' with the payment and which try this is, which ai_end() wants back, or why not: 'off', 'limit', 'taken', 'busy', 'empty', 'capped'. */
create function ai_begin(p_id uuid, p_kind text, p_about uuid, p_paise bigint, p_asked bytea, out said text, out attempt integer, out charge uuid)
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  ws uuid := app_workspace_id();
  s ai_settings;
  u ai_uses;
begin
  said := 'off';
  if app_role() is null or app_role() <> all (array['owner', 'admin', 'member']) then return; end if;
  perform pg_advisory_xact_lock(hashtextextended('ai:' || ws::text, 0));
  -- Held, so that nothing starts any more once switching it off is saved.
  select * into s from ai_settings x where x.workspace_id = ws for share;
  if s.enabled is distinct from true then return; end if;
  select * into u from ai_uses x where x.id = p_id for update;
  if found then
    said := 'taken';
    if u.workspace_id <> ws or u.user_id is distinct from app_actor_id() or u.kind <> p_kind or u.about_id <> p_about or u.asked is distinct from p_asked or u.status = 'failed' then return; end if;
    -- One that has run for longer than an answer can take was lost with its server.
    if u.running and u.started_at > now() - interval '3 minutes' then said := 'busy'; return; end if;
    -- Free again for a day, long before its record is cleared.
    if u.tries >= 3 or u.created_at < now() - interval '1 day' then return; end if;
    -- One that is 'done' stays so: an answer was given, so a later try that fails gives nothing back.
    update ai_uses x set tries = x.tries + 1, running = true, started_at = now() where x.id = p_id returning x.tries, x.charge into attempt, charge;
    said := 'ok';
    return;
  end if;
  if ai_used() >= s.monthly_limit then said := 'limit'; return; end if;
  charge := gen_random_uuid();
  said := wallet_spend(ws, 'ai', 1, p_paise, 'ai:' || charge);
  if said <> 'ok' then charge := null; return; end if;
  insert into ai_uses (id, workspace_id, user_id, kind, about_id, asked, charge) values (p_id, ws, app_actor_id(), p_kind, p_about, p_asked, charge);
  attempt := 1;
end $$;

/**
 * How a try ended. 'done': give the answer. 'failed': there is none, and the money went back. 'kept': no answer this time,
 * but it stays paid, so asking again is free.
 * 'spent': the same, and there is no free try left.
 * 'unknown': that payment is not here. The person may have left meanwhile: the answer was still given.
 */
create function ai_end(p_id uuid, p_charge uuid, p_attempt integer, p_ok boolean) returns text
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  u ai_uses;
begin
  select * into u from ai_uses x where x.id = p_id and x.charge = p_charge and x.workspace_id = app_workspace_id() and (x.user_id = app_actor_id() or x.user_id is null) for update;
  if not found then return 'unknown'; end if;
  -- The sweep gave the money back already, so there is no answer to give.
  if u.status = 'failed' then return 'failed'; end if;
  if p_ok then
    update ai_uses x set status = 'done', running = x.running and x.tries <> p_attempt where x.id = p_id;
    return 'done';
  end if;
  -- When a newer try has it now, that one goes on.
  if u.tries = p_attempt then
    update ai_uses x set running = false, status = case when u.status = 'started' then 'failed' else u.status end where x.id = p_id;
  end if;
  -- An hour is left to ask again, so what is promised still holds when they do.
  if u.status <> 'started' or u.tries <> p_attempt then return case when u.tries < 3 and u.created_at > now() - interval '23 hours' then 'kept' else 'spent' end; end if;
  perform wallet_return('ai', 'ai:' || u.charge);
  return 'failed';
end $$;

/** For a server that stopped half way, and for what is more than a year old. */
create function ai_sweep() returns integer
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  gone uuid[];
  lost uuid;
begin
  gone := array(select x.id from ai_uses x where x.status = 'started' and x.started_at < now() - interval '10 minutes' order by x.id limit 500 for update skip locked);
  -- All wallets first and in one order: other jobs pay back to several as well.
  perform from wallets w where w.agency_id in (select l.agency_id from credit_ledger l join workspaces k on k.agency_id = l.agency_id join ai_uses x on x.workspace_id = k.id
    where x.id = any (gone) and l.reason = 'ai' and l.ref = 'ai:' || x.charge) order by w.agency_id for update;
  for lost in update ai_uses x set status = 'failed', running = false where x.id = any (gone) returning x.charge loop
    perform wallet_return('ai', 'ai:' || lost);
  end loop;
  delete from ai_uses x where x.created_at < now() - interval '13 months' and x.status <> 'started';
  return cardinality(gone);
end $$;

/** As in 0061, but with all wallets locked first, in the same order as above. */
create or replace function sms_unsure_back() returns void
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  back uuid[];
  gone uuid;
begin
  back := array(select x.id from sms_messages x where x.unsure and x.next_at < now() - interval '3 days' order by x.next_at limit 100 for update skip locked);
  perform from wallets w where w.agency_id in (select l.agency_id from credit_ledger l join workspaces k on k.agency_id = l.agency_id join sms_messages m on m.workspace_id = k.id
    where m.id = any (back) and l.reason = 'sms' and l.ref = 'sms:' || m.id) order by w.agency_id for update;
  update sms_messages m set unsure = false where m.id = any (back);
  foreach gone in array back loop
    perform wallet_return('sms', 'sms:' || gone);
  end loop;
end $$;

do $$
declare f regprocedure;
begin
  for f in select p.oid::regprocedure from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname = any (array['ai_used', 'ai_begin', 'ai_end', 'ai_sweep']) loop
    execute format('revoke all on function %s from public', f);
    execute format('alter function %s owner to auth_definer', f);
  end loop;
end $$;
grant execute on function ai_used(), ai_begin(uuid, text, uuid, bigint, bytea), ai_end(uuid, uuid, integer, boolean) to app_user;
grant execute on function ai_sweep() to job_runner;
