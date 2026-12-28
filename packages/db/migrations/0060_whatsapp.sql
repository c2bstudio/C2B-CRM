-- 0060 · WhatsApp in the inbox (ticket 21).
--
-- One number a workspace, connected through Meta's embedded sign-up. The client
-- pays Meta for its messages directly, so nothing here touches the wallet.
--
-- Meta's rules, kept here and not only in the screens:
--  · Free text only within 24 hours of their last message (conversations.answer_until).
--  · Outside that only a template Meta approved, and only to someone who agreed
--    or wrote to us first. Someone who said STOP gets nothing until they write again.
--
-- What Meta tells us lands in channel_events and is read by the worker, so a
-- webhook that is replayed changes nothing.

-- Who may tell what Meta and MSG91 say. Each function for that wants a token made from the secret the provider signs
-- with, so the API's database login alone cannot call them to any effect. Only its hash is here; the worker puts it there.
create table provider_tokens (
  provider text not null check (provider = any (array['meta', 'msg91'])),
  hash     bytea not null check (octet_length(hash) = 32),
  seen_at  timestamptz not null default now(),
  primary key (provider, hash)
);
alter table provider_tokens enable row level security;
alter table provider_tokens force row level security;
grant select, insert, update, delete on provider_tokens to auth_definer;
create policy auth_definer_all on provider_tokens to auth_definer using (true) with check (true);

/** The worker says which one counts, again and again. Null: this provider is switched off. Not at once, as a worker from before it was switched on says so too. */
create function provider_token_seen(p_provider text, p_hash bytea) returns void
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  newest bytea := (select t.hash from provider_tokens t where t.provider = p_provider order by t.seen_at desc limit 1);
begin
  -- The day the one before still counts begins at the change, however long ago the worker last said so.
  if newest <> p_hash then update provider_tokens t set seen_at = now() where t.provider = p_provider and t.hash = newest; end if;
  delete from provider_tokens t where t.provider = p_provider and (t.hash <> p_hash and t.seen_at < now() - interval '1 day' or p_hash is null and t.seen_at < now() - interval '1 hour');
  if p_hash is not null then
    insert into provider_tokens as t (provider, hash, seen_at) values (p_provider, p_hash, clock_timestamp()) on conflict (provider, hash) do update set seen_at = excluded.seen_at;
  end if;
end $$;
/** Fails unless the token counts: the newest one, and any seen within a day, while the API and the worker get a new secret. */
create function provider_proven(p_provider text, p_token bytea) returns void
  language plpgsql stable security definer
  set search_path = public, pg_temp
  as $$
begin
  if not exists (select from provider_tokens t where t.provider = p_provider and t.hash = sha256(p_token)
      and (t.seen_at > now() - interval '1 day' or not exists (select from provider_tokens n where n.provider = p_provider and n.seen_at > t.seen_at))) then
    raise exception 'not proven to be the provider' using errcode = 'insufficient_privilege';
  end if;
end $$;

create table whatsapp_accounts (
  id           uuid primary key,
  workspace_id uuid not null references workspaces (id) on delete restrict,
  waba_id      text not null check (waba_id ~ '^[0-9]{5,30}$'),
  number_id    text not null constraint uq_whatsapp_accounts_number unique check (number_id ~ '^[0-9]{5,30}$'),
  phone        text not null check (phone ~ '^\+[1-9][0-9]{6,14}$'),
  name         text not null check (btrim(name) <> '' and char_length(name) <= 200),
  -- Meta's token and the number's PIN, sealed.
  secret       bytea not null check (octet_length(secret) >= 29 and octet_length(secret) <= 4096),
  quality      text check (quality = any (array['green', 'yellow', 'red'])),
  broken       boolean not null default false,
  created_by   uuid,
  synced_at    timestamptz,
  sync_next_at timestamptz not null default now(),
  sync_lease   integer not null default 0 check (sync_lease >= 0),
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  constraint uq_whatsapp_accounts_ws_id unique (workspace_id, id),
  constraint uq_whatsapp_accounts_ws unique (workspace_id),
  constraint fk_whatsapp_accounts_creator foreign key (workspace_id, created_by) references memberships (workspace_id, user_id) on delete set null (created_by)
);
create index idx_whatsapp_accounts_creator on whatsapp_accounts (workspace_id, created_by);
create index idx_whatsapp_accounts_waba on whatsapp_accounts (waba_id);
-- Whose number a message comes from, when it is nobody's yet.
create index idx_leads_ws_phone on leads (workspace_id, phone, created_at desc, id desc) where deleted_at is null;
create index idx_whatsapp_accounts_sync on whatsapp_accounts (sync_next_at) where not broken;
create trigger trg_whatsapp_accounts_updated before update on whatsapp_accounts for each row execute function set_updated_at();

/** The templates at Meta, as last read there. */
create table whatsapp_templates (
  id           uuid primary key,
  workspace_id uuid not null references workspaces (id) on delete restrict,
  account_id   uuid not null,
  meta_id      text not null check (meta_id ~ '^[0-9]{1,30}$'),
  name         text not null check (name ~ '^[a-z0-9_]+$' and char_length(name) <= 512),
  language     text not null check (language ~ '^[a-z]{2,3}(_[A-Z]{2,4})?$'),
  category     text not null check (category = any (array['marketing', 'utility', 'authentication'])),
  status       text not null check (status = any (array['pending', 'approved', 'rejected', 'paused', 'disabled'])),
  reason       text check (btrim(reason) <> '' and char_length(reason) <= 300),
  body         text not null check (btrim(body) <> '' and char_length(body) <= 2000),
  footer       text check (btrim(footer) <> '' and char_length(footer) <= 200),
  -- The blanks in the body, in the order they are filled.
  params       text[] not null default '{}' check (cardinality(params) <= 20),
  -- False for one with parts we cannot fill, such as a picture on top.
  usable       boolean not null,
  created_at   timestamptz not null default now(),
  constraint uq_whatsapp_templates_ws_id unique (workspace_id, id),
  constraint uq_whatsapp_templates_name unique (workspace_id, account_id, name, language),
  constraint fk_whatsapp_templates_account foreign key (workspace_id, account_id) references whatsapp_accounts (workspace_id, id) on delete cascade
);

/** Who had which number, and when. Kept for a month after: Meta may tell of something days later, or twice. */
create table whatsapp_holders (
  id           uuid primary key,
  workspace_id uuid not null references workspaces (id) on delete restrict,
  number_id    text not null check (number_id ~ '^[0-9]{5,30}$'),
  since        timestamptz not null default clock_timestamp(),
  until        timestamptz,
  constraint uq_whatsapp_holders_ws_id unique (workspace_id, id),
  constraint ck_whatsapp_holders_until check (until is null or until >= since)
);
create index idx_whatsapp_holders_number on whatsapp_holders (number_id, since);
create index idx_whatsapp_holders_until on whatsapp_holders (until) where until is not null;
-- Meta tells whole seconds, and its clock is not ours. So a number stays free for some seconds before another workspace
-- gets it, and no message can have been written to both.
create function whatsapp_just_held(p_number text, p_workspace uuid) returns boolean
  language sql volatile security definer
  set search_path = public, pg_temp
  as $$ select exists (select from whatsapp_holders h where h.number_id = p_number and h.workspace_id is distinct from p_workspace and (h.until is null or h.until > clock_timestamp() - interval '5 seconds')) $$;
create function whatsapp_holds() returns trigger
  language plpgsql security definer
  set search_path = public, pg_temp
  as $$
begin
  if tg_op <> 'INSERT' then
    update whatsapp_holders h set until = clock_timestamp() where h.workspace_id = old.workspace_id and h.number_id = old.number_id and h.until is null;
    delete from whatsapp_holders h where h.until < now() - interval '30 days';
  end if;
  if tg_op <> 'DELETE' then
    if whatsapp_just_held(new.number_id, new.workspace_id) then raise exception 'the number was just let go of' using errcode = 'unique_violation'; end if;
    insert into whatsapp_holders (id, workspace_id, number_id) values (gen_random_uuid(), new.workspace_id, new.number_id);
  end if;
  return null;
end $$;
create trigger trg_whatsapp_accounts_holds after insert or delete on whatsapp_accounts for each row execute function whatsapp_holds();
create trigger trg_whatsapp_accounts_moves after update of number_id on whatsapp_accounts for each row when (old.number_id <> new.number_id) execute function whatsapp_holds();

/** What a phone number said about messages from us. No row: they never said. */
create table channel_consents (
  id           uuid primary key,
  workspace_id uuid not null references workspaces (id) on delete restrict,
  channel      text not null check (channel = any (array['whatsapp', 'sms'])),
  phone        text not null check (phone ~ '^\+[1-9][0-9]{6,14}$'),
  state        text not null check (state = any (array['in', 'out'])),
  -- 'team': someone here noted it; 'person': they wrote START or STOP; 'provider': the network told us.
  source       text not null check (source = any (array['team', 'person', 'provider'])),
  noted_by     uuid,
  -- When it was said: a message counts as written after a no only when it is later than this. Meta tells whole seconds, so one in the same second does not.
  said_at      timestamptz not null default now(),
  -- Up with everything they or the team say, so "they agreed again" never undoes a no that was not on the screen.
  revision     integer not null default 0,
  updated_at   timestamptz not null default now(),
  created_at   timestamptz not null default now(),
  constraint uq_channel_consents_ws_id unique (workspace_id, id),
  constraint uq_channel_consents_phone unique (workspace_id, channel, phone),
  constraint fk_channel_consents_noter foreign key (workspace_id, noted_by) references memberships (workspace_id, user_id) on delete set null (noted_by)
);
create index idx_channel_consents_noter on channel_consents (workspace_id, noted_by);
create trigger trg_channel_consents_updated before update on channel_consents for each row execute function set_updated_at();

alter table conversations
  drop constraint conversations_channel_check,
  add constraint conversations_channel_check check (channel = any (array['chat', 'email', 'whatsapp'])),
  add column phone        text check (phone ~ '^\+[1-9][0-9]{6,14}$'),
  add column answer_until timestamptz,
  add constraint ck_conversations_whatsapp check ((channel = 'whatsapp') = (phone is not null) and (channel = 'whatsapp' or answer_until is null));
create unique index uq_conversations_phone on conversations (workspace_id, phone) where phone is not null;
grant insert (phone) on conversations to app_user;
-- A lead made from a conversation is linked to it.
grant update (lead_id) on conversations to app_user;

alter table messages
  -- For one made from a template: {name, language, params: [{name, text}]}.
  add column template jsonb check (jsonb_typeof(template) = 'object' and char_length(template::text) <= 20000),
  -- What was asked for when it was made, so that asking again finds it, whatever changed since.
  add column create_hash bytea check (octet_length(create_hash) = 32),
  -- The WhatsApp number it was written to go from. It never goes from another one.
  add column sent_from text check (char_length(sent_from) between 1 and 30),
  add constraint ck_messages_template check (template is null or direction = 'out');

alter table channel_events
  drop constraint channel_events_kind_check,
  add constraint channel_events_kind_check check (kind = any (array['ses', 'whatsapp']));
create index idx_channel_events_stop on channel_events (workspace_id, (payload ->> 'stop')) where payload ->> 'stop' is not null;

/** Whether this person has said no in a message that is not in the inbox yet. Ask it before looking at what they said. */
create function stop_waits(p_workspace uuid, p_phone text) returns boolean
  language sql stable security definer
  set search_path = public, pg_temp
  as $$ select exists (select from channel_events e where e.workspace_id = p_workspace and e.payload ->> 'stop' = p_phone and e.kind = 'whatsapp') $$;

alter table notifications drop constraint notifications_kind_check;
alter table notifications add constraint notifications_kind_check
  check (kind = any (array['task_due', 'lead_new', 'message_new', 'support_reply', 'booking_new', 'booking_moved', 'booking_cancelled', 'google_broken', 'whatsapp_alert']));
alter table notifications drop constraint ck_notifications_about;
alter table notifications add constraint ck_notifications_about check (
  num_nonnulls(task_id, lead_id, conversation_id, booking_id) = (case when kind = any (array['support_reply', 'google_broken', 'whatsapp_alert']) then 0 else 1 end)
  and (kind = 'task_due') = (task_id is not null) and (kind = 'lead_new') = (lead_id is not null)
  and (kind = any (array['booking_new', 'booking_moved', 'booking_cancelled'])) = (booking_id is not null));

grant select (id, workspace_id, waba_id, number_id, phone, name, quality, broken, created_by, synced_at, created_at), delete on whatsapp_accounts to app_user;
grant select, insert, delete on whatsapp_templates to app_user;
grant select, insert, update (state, source, noted_by, said_at, revision) on channel_consents to app_user;
do $$
declare t text;
begin
  foreach t in array array['whatsapp_accounts', 'whatsapp_holders', 'whatsapp_templates', 'channel_consents'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format('grant select, insert, update, delete on %I to auth_definer', t);
    execute format('create policy auth_definer_all on %I to auth_definer using (true) with check (true)', t);
    continue when t = 'whatsapp_holders'; -- nobody reads it but the functions
    execute format('create policy %I on %I for select to app_user using (workspace_id = (select app_workspace_id()) and (select app_role()) is not null)', t || '_read', t);
  end loop;
end $$;
create policy whatsapp_accounts_delete on whatsapp_accounts for delete to app_user
  using (workspace_id = (select app_workspace_id()) and (select app_role()) in ('owner', 'admin'));
create policy whatsapp_templates_insert on whatsapp_templates for insert to app_user
  with check (workspace_id = (select app_workspace_id()) and (select app_role()) in ('owner', 'admin'));
create policy whatsapp_templates_delete on whatsapp_templates for delete to app_user
  using (workspace_id = (select app_workspace_id()) and (select app_role()) in ('owner', 'admin'));
create policy channel_consents_insert on channel_consents for insert to app_user
  with check (workspace_id = (select app_workspace_id()) and source = 'team' and noted_by = (select app_actor_id()) and (select app_role()) in ('owner', 'admin', 'member'));
create policy channel_consents_update on channel_consents for update to app_user
  using (workspace_id = (select app_workspace_id()) and (select app_role()) in ('owner', 'admin', 'member'))
  with check (workspace_id = (select app_workspace_id()) and source = 'team' and noted_by = (select app_actor_id()));

drop policy conversations_insert on conversations;
create policy conversations_insert on conversations for insert to app_user
  with check (workspace_id = (select app_workspace_id()) and (select app_role()) in ('owner', 'admin', 'member') and (channel = 'whatsapp' or channel = 'email'
    and (account_id is null or exists (select from google_accounts g where g.workspace_id = conversations.workspace_id and g.id = conversations.account_id and g.user_id = (select app_actor_id())))));

/** Connects a number, or connects it again, in place of p_was (null for none). Owners and admins only; false for anyone else, and when another number is there by now. */
create function whatsapp_connect(p_id uuid, p_waba text, p_number text, p_phone text, p_name text, p_secret bytea, p_was text) returns boolean
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  ws uuid := app_workspace_id();
  had whatsapp_accounts;
begin
  if ws is null or app_role() is null or app_role() not in ('owner', 'admin') then return false; end if;
  select * into had from whatsapp_accounts a where a.workspace_id = ws for update;
  if found and had.id <> p_id then return false; end if;
  if had.number_id is distinct from p_was and had.number_id is distinct from p_number then return false; end if;
  -- The 24 hours count for the number they wrote to.
  if had.number_id is distinct from p_number then
    update conversations c set answer_until = null where c.workspace_id = ws and c.answer_until is not null;
    -- What still waits was written to go from the number before, with a template of that account.
    update messages m set delivery = 'failed', error = 'Another number was connected before this was sent.' from conversations c
      where m.workspace_id = ws and m.delivery = 'queued' and not m.sending and c.workspace_id = m.workspace_id and c.id = m.conversation_id and c.channel = 'whatsapp';
  end if;
  if had.waba_id is distinct from p_waba then
    delete from whatsapp_templates t where t.workspace_id = ws;
  end if;
  insert into whatsapp_accounts (id, workspace_id, waba_id, number_id, phone, name, secret, created_by) values (p_id, ws, p_waba, p_number, p_phone, p_name, p_secret, app_actor_id())
    on conflict (id) do update set waba_id = excluded.waba_id, number_id = excluded.number_id, phone = excluded.phone, name = excluded.name, secret = excluded.secret, broken = false, quality = null, sync_next_at = now(),
      -- What is being read with the old token no longer counts.
      sync_lease = whatsapp_accounts.sync_lease + 1
      where whatsapp_accounts.workspace_id = ws;
  return found;
end $$;

/** Keeps the number of this workspace as it is until the caller is done writing down what goes from it. Taken before the lock on a phone number. */
create function whatsapp_hold() returns void
  language sql volatile security definer
  set search_path = public, pg_temp
  as $$ select from whatsapp_accounts a where a.workspace_id = app_workspace_id() and app_role() is not null for share $$;

/** Notes which number a message is to go from, each time someone sends it or tries it again. */
create function whatsapp_sender() returns trigger
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
begin
  new.sent_from := (select a.number_id from conversations c join whatsapp_accounts a on a.workspace_id = c.workspace_id
    where c.workspace_id = new.workspace_id and c.id = new.conversation_id and c.channel = 'whatsapp');
  return new;
end $$;
-- An API from before WhatsApp would save an answer here and never send it. It is refused, not said to be saved.
create function whatsapp_unsent() returns trigger
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
begin
  if exists (select from conversations c where c.workspace_id = new.workspace_id and c.id = new.conversation_id and c.channel = 'whatsapp') then
    raise exception 'an answer on WhatsApp has to be queued' using errcode = 'check_violation';
  end if;
  return new;
end $$;
create trigger trg_messages_unsent before insert on messages for each row when (new.direction = 'out' and new.delivery is null) execute function whatsapp_unsent();
create trigger trg_messages_sender_new before insert on messages for each row when (new.delivery = 'queued') execute function whatsapp_sender();
create trigger trg_messages_sender_again before update of delivery on messages for each row when (old.delivery = 'failed' and new.delivery = 'queued') execute function whatsapp_sender();

/**
 * An account at Meta can hold the numbers of several workspaces, and has one subscription and one list of templates for all.
 * Whoever changes one of those, or connects a number, does it alone. Null while someone else is at it; otherwise the id to give back.
 */
create function whatsapp_waba_take(p_waba text) returns uuid
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  took uuid;
begin
  if app_role() is null or app_role() not in ('owner', 'admin') then return null; end if;
  -- One at a time in a workspace too: it has one number, so of two connected at once Meta would be changed for nothing.
  perform pg_advisory_xact_lock(hashtextextended('waba:' || app_workspace_id()::text, 0));
  if exists (select from account_calls c where c.workspace_id = app_workspace_id() and c.kind = 'waba' and c.until > now()) then return null; end if;
  insert into account_calls as c (workspace_id, account_id, item_id, kind, claim, until)
    values (app_workspace_id(), '00000000-0000-0000-0000-000000000000', '00000000-0000-0000-0000-000000000000', 'waba', p_waba, now() + interval '4 minutes')
    on conflict on constraint uq_account_calls_try do update set id = gen_random_uuid(), workspace_id = excluded.workspace_id, until = excluded.until where c.until <= now()
    returning c.id into took;
  return took;
end $$;
create function whatsapp_waba_give(p_id uuid) returns void
  language sql volatile security definer
  set search_path = public, pg_temp
  as $$ delete from account_calls c where c.id = p_id and c.kind = 'waba' and c.workspace_id = app_workspace_id() $$;

/** Whether no other workspace has a number in this account at Meta; asked outside a workspace, whether none has. */
create function whatsapp_waba_free(p_waba text) returns boolean
  language sql stable security definer
  set search_path = public, pg_temp
  as $$ select not exists (select from whatsapp_accounts a where a.waba_id = p_waba and a.workspace_id is distinct from app_workspace_id()) $$;

/** Whether a number can be connected here: no other workspace has it. Asked while its account is held, after Meta showed that it is the caller's. */
create function whatsapp_number_free(p_number text) returns boolean
  language sql volatile security definer
  set search_path = public, pg_temp
  as $$ select not exists (select from whatsapp_accounts a where a.number_id = p_number and a.workspace_id is distinct from app_workspace_id())
    and not whatsapp_just_held(p_number, app_workspace_id()) $$;

/** The sealed token, for owners and admins of this workspace. */
create function whatsapp_secret() returns bytea
  language sql stable security definer
  set search_path = public, pg_temp
  as $$ select a.secret from whatsapp_accounts a where a.workspace_id = app_workspace_id() and app_role() in ('owner', 'admin') $$;

/** Someone asked to look at Meta again. At most once in 20 seconds. */
create function whatsapp_sync_soon() returns void
  language sql volatile security definer
  set search_path = public, pg_temp
  as $$
    update whatsapp_accounts a set sync_next_at = greatest(now(), coalesce(a.synced_at, '-infinity') + interval '20 seconds')
      where a.workspace_id = app_workspace_id() and app_role() is not null and a.sync_next_at > now()
  $$;

create index idx_messages_wa on messages (external_id) where direction = 'out' and external_id like 'wa:%';
/**
 * Writes down what Meta told, for the worker to read. p_events: [{number, key, payload, stop, written, ref}].
 * A message goes to whoever had the number when it was written, however late or often it is told. News of one of ours
 * goes to where that was sent from.
 */
create function whatsapp_received(p_token bytea, p_events jsonb, p_wabas text[]) returns void
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  told bigint := (extract(epoch from clock_timestamp()) * 1000000)::bigint;
begin
  perform provider_proven('meta', p_token);
  update whatsapp_accounts a set sync_next_at = least(a.sync_next_at, now() + interval '10 seconds') where a.waba_id = any (p_wabas);
  insert into channel_events (id, workspace_id, kind, key, payload)
    select gen_random_uuid(), w.id, 'whatsapp', e ->> 'key',
        -- The order they were told in: Meta's own times are whole seconds.
        (e -> 'payload') || jsonb_strip_nulls(jsonb_build_object('stop', e ->> 'stop')) || jsonb_build_object('number', e ->> 'number', 'seq', told + n)
      from jsonb_array_elements(p_events) with ordinality t (e, n)
      cross join lateral (
        select case when e -> 'payload' ? 'message' then
          -- One workspace at most, see whatsapp_just_held().
          (select h.workspace_id from whatsapp_holders h where h.number_id = e ->> 'number' and h.since < to_timestamp((e ->> 'written')::bigint + 1)
            and (h.until is null or h.until >= to_timestamp((e ->> 'written')::bigint)) limit 1)
        else
          (select m.workspace_id from messages m where m.direction = 'out' and m.sent_from = e ->> 'number'
            and (m.external_id like 'wa:%' and m.external_id = 'wa:' || (e -> 'payload' -> 'status' ->> 'id') or m.id = (e ->> 'ref')::uuid) limit 1)
        end as workspace_id
      ) o join workspaces w on w.id = o.workspace_id and w.deleted_at is null
    on conflict do nothing;
end $$;

/** Numbers to read again at Meta: once an hour, or when something changed. */
create function whatsapp_sync_claim(p_limit integer) returns table (id uuid, waba_id text, number_id text, secret bytea, lease integer)
  language sql volatile security definer
  set search_path = public, pg_temp
  as $$
    with due as (
      select a.id from whatsapp_accounts a join workspaces w on w.id = a.workspace_id and w.deleted_at is null
        where not a.broken and a.sync_next_at <= now() order by a.sync_next_at limit least(p_limit, 20) for update of a skip locked
    )
    update whatsapp_accounts a set sync_lease = a.sync_lease + 1, sync_next_at = now() + interval '10 minutes' from due where a.id = due.id
      returning a.id, a.waba_id, a.number_id, a.secret, a.sync_lease
  $$;

/** Tells the owners and admins to look at the WhatsApp settings, once until they have. */
create function whatsapp_alert(p_workspace uuid) returns void
  language sql volatile security definer
  set search_path = public, pg_temp
  as $$
    insert into notifications (id, workspace_id, user_id, kind)
      select gen_random_uuid(), m.workspace_id, m.user_id, 'whatsapp_alert' from memberships m where m.workspace_id = p_workspace and m.role in ('owner', 'admin')
        and not exists (select from notifications n where n.workspace_id = m.workspace_id and n.user_id = m.user_id and n.kind = 'whatsapp_alert' and n.read_at is null)
      for key share of m skip locked
  $$;

/** Meta no longer takes the token. p_secret is the one it refused: another may have come since. */
create function whatsapp_refused(p_account uuid, p_secret bytea) returns void
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare ws uuid;
begin
  update whatsapp_accounts a set broken = true where a.id = p_account and a.secret = p_secret and not a.broken returning a.workspace_id into ws;
  if found then perform whatsapp_alert(ws); end if;
end $$;

/** How the number and its templates stand at Meta. p_templates is all of them. */
create function whatsapp_synced(p_account uuid, p_lease integer, p_number jsonb, p_templates jsonb) returns void
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  a whatsapp_accounts;
  worse boolean;
begin
  select * into a from whatsapp_accounts x where x.id = p_account and x.sync_lease = p_lease for update;
  if not found then return; end if;
  worse := p_number ->> 'quality' in ('yellow', 'red') and p_number ->> 'quality' is distinct from a.quality and not (a.quality is not distinct from 'red');
  worse := worse or exists (
    select from whatsapp_templates t join jsonb_array_elements(p_templates) n on n ->> 'name' = t.name and n ->> 'language' = t.language
      where t.workspace_id = a.workspace_id and t.account_id = a.id and t.status in ('pending', 'approved') and n ->> 'status' in ('rejected', 'paused', 'disabled'));
  update whatsapp_accounts x set quality = p_number ->> 'quality', name = coalesce(p_number ->> 'name', x.name), phone = coalesce(p_number ->> 'phone', x.phone),
      synced_at = now(), sync_next_at = now() + interval '1 hour' where x.id = a.id;
  delete from whatsapp_templates t where t.workspace_id = a.workspace_id and t.account_id = a.id
    -- One made a moment ago may not be in Meta's list yet.
    and t.created_at < now() - interval '10 minutes'
    and not exists (select from jsonb_array_elements(p_templates) n where n ->> 'name' = t.name and n ->> 'language' = t.language);
  insert into whatsapp_templates (id, workspace_id, account_id, meta_id, name, language, category, status, reason, body, footer, params, usable)
    select new_id(), a.workspace_id, a.id, n ->> 'metaId', n ->> 'name', n ->> 'language', n ->> 'category', n ->> 'status', n ->> 'reason', n ->> 'body', n ->> 'footer',
        array(select jsonb_array_elements_text(n -> 'params')), (n ->> 'usable')::boolean from jsonb_array_elements(p_templates) n
    on conflict (workspace_id, account_id, name, language) do update set meta_id = excluded.meta_id, category = excluded.category, status = excluded.status, reason = excluded.reason, body = excluded.body,
      footer = excluded.footer, params = excluded.params, usable = excluded.usable;
  if worse then perform whatsapp_alert(a.workspace_id); end if;
end $$;

/** Notes what a number said about messages from us, and when. A no always counts; a yes only when it came after the no. */
create function consent_note(p_workspace uuid, p_channel text, p_phone text, p_state text, p_source text, p_at timestamptz default clock_timestamp()) returns void
  language sql volatile security definer
  set search_path = public, pg_temp
  as $$
    insert into channel_consents as o (id, workspace_id, channel, phone, state, source, said_at) values (gen_random_uuid(), p_workspace, p_channel, p_phone, p_state, p_source, p_at)
      on conflict (workspace_id, channel, phone) do update set state = excluded.state, source = excluded.source, noted_by = null, revision = o.revision + 1,
          said_at = case when o.state = 'out' and excluded.state = 'out' then greatest(o.said_at, excluded.said_at) else excluded.said_at end
        where excluded.state = 'out' or o.state = 'in' or excluded.said_at > o.said_at
  $$;

/** Whoever says no gets nothing more, not even an answer, until they write again (whatsapp_in opens the 24 hours then) or agree again. */
create function consent_closes() returns trigger
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
begin
  update conversations c set answer_until = null where c.workspace_id = new.workspace_id and c.phone = new.phone and c.answer_until is not null;
  return null;
end $$;
create trigger trg_channel_consents_closes after insert or update of state on channel_consents for each row
  when (new.channel = 'whatsapp' and new.state = 'out') execute function consent_closes();

/** The sealed token of a workspace's number, for the worker to fetch a file with. */
create function whatsapp_token(p_workspace uuid) returns table (id uuid, number_id text, secret bytea)
  language sql stable security definer
  set search_path = public, pg_temp
  as $$ select a.id, a.number_id, a.secret from whatsapp_accounts a where a.workspace_id = p_workspace and not a.broken $$;

/** Whether a message is here already, so its files are not fetched again. */
create function message_known(p_workspace uuid, p_external text) returns boolean
  language sql stable security definer
  set search_path = public, pg_temp
  as $$ select exists (select from messages m where m.workspace_id = p_workspace and m.external_id = p_external) $$;

/**
 * Saves one message that came in. p_message: {number, external, phone, name, body, at,
 * word: 'stop' | 'start' | null, files: [{id, name, type, size}]}.
 */
create function whatsapp_in(p_workspace uuid, p_message jsonb) returns text
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  conv conversations;
  who text := p_message ->> 'phone';
  at timestamptz := least((p_message ->> 'at')::timestamptz, now());
  -- When Meta says it was written, in whole seconds. `at` is moved below to keep a chat in order, so what counts after a no goes by this.
  said timestamptz := at;
  words text := p_message ->> 'body';
  room boolean;
  ours boolean;
  contact uuid;
  lead uuid;
begin
  -- One written to the number before gives no 24 hours to answer from the present one. Held first, as sending does.
  perform 1 from whatsapp_accounts a where a.workspace_id = p_workspace and a.number_id = p_message ->> 'number' for share;
  ours := found;
  perform pg_advisory_xact_lock(hashtextextended('whatsapp:' || p_workspace::text || who, 0));
  if exists (select from messages m where m.workspace_id = p_workspace and m.external_id = p_message ->> 'external') then return 'had'; end if;
  select * into conv from conversations c where c.workspace_id = p_workspace and c.phone = who for update;
  if conv.id is null or num_nonnulls(conv.contact_id, conv.lead_id) = 0 then
    select c.id into contact from contacts c where c.workspace_id = p_workspace and c.phone = who and c.deleted_at is null limit 1 for share;
    if contact is null then
      select l.id into lead from leads l where l.workspace_id = p_workspace and l.phone = who and l.deleted_at is null order by l.created_at desc, l.id desc limit 1 for share;
    end if;
  end if;
  if conv.id is null then
    insert into conversations (id, workspace_id, channel, phone, name, contact_id, lead_id, last_message_at, created_at)
      values (new_id(), p_workspace, 'whatsapp', who, nullif(btrim(left(p_message ->> 'name', 100)), ''), contact, lead, at, at) returning * into conv;
  end if;
  -- Several in one second stay in the order they came.
  select greatest(at, max(m.created_at) + interval '1 microsecond') into at from messages m
    where m.workspace_id = p_workspace and m.conversation_id = conv.id and m.created_at >= at and m.created_at < at + interval '1 second';
  if jsonb_array_length(p_message -> 'files') > 0 then perform pg_advisory_xact_lock(hashtextextended('files:' || p_workspace::text, 0)); end if;
  select coalesce(sum(f.size_bytes), 0) + coalesce((select sum((x ->> 'size')::bigint) from jsonb_array_elements(p_message -> 'files') x), 0) <= 5368709120
    into room from files f where f.workspace_id = p_workspace and f.deleted_at is null;
  if not room and jsonb_array_length(p_message -> 'files') > 0 then
    words := left(words, 49800) || E'\n\n[Its file was not kept: your workspace has used all its space for files.]';
  end if;
  insert into messages (id, workspace_id, conversation_id, direction, body, external_id, file_ids, created_at)
    values (new_id(), p_workspace, conv.id, 'in', words, p_message ->> 'external', case when room then array(select (x ->> 'id')::uuid from jsonb_array_elements(p_message -> 'files') x) else '{}' end, at);
  if room then
    insert into files (id, workspace_id, conversation_id, name, content_type, size_bytes, status)
      select (x ->> 'id')::uuid, p_workspace, conv.id, x ->> 'name', x ->> 'type', (x ->> 'size')::bigint, 'checking' from jsonb_array_elements(p_message -> 'files') x on conflict (id) do nothing;
  end if;
  -- One read late, as its file could not be fetched at first, takes back nothing they said since, and one to the number before
  -- allows nothing for this one. A STOP always counts.
  if p_message ->> 'word' = 'stop' or p_message ->> 'word' = 'start' and ours and at >= coalesce(conv.last_inbound_at, at) then
    perform consent_note(p_workspace, 'whatsapp', who, case p_message ->> 'word' when 'stop' then 'out' else 'in' end, 'person', said);
  end if;
  update conversations c set
      preview = case when at >= c.last_message_at then left(regexp_replace(words, '\s+', ' ', 'g'), 200) else c.preview end,
      last_message_at = greatest(c.last_message_at, at), last_inbound_at = greatest(c.last_inbound_at, at),
      -- They asked us to stop: not even an answer, until they write again. One written before that, and read only now, is not "again".
      answer_until = case when at < c.last_inbound_at then c.answer_until when p_message ->> 'word' is not distinct from 'stop' then null when not ours or exists (select from channel_consents o where o.workspace_id = p_workspace and o.channel = 'whatsapp' and o.phone = who and o.state = 'out' and o.said_at >= said) then c.answer_until else greatest(c.answer_until, at + interval '24 hours') end,
      status = 'open', snoozed_until = null, name = coalesce(c.name, nullif(btrim(left(p_message ->> 'name', 100)), '')),
      contact_id = coalesce(c.contact_id, case when c.lead_id is null then contact end), lead_id = coalesce(c.lead_id, case when c.contact_id is null then lead end),
      revision = c.revision + 1
    where c.id = conv.id;
  return 'saved';
end $$;

/**
 * How far one of ours got. It only ever goes forward, as Meta may tell it out of
 * order. p_marker is our own id with the try it was, which finds one whose sending we
 * were unsure of; news of an earlier try says nothing about the present one.
 * False when it is not known (yet).
 */
create function whatsapp_status(p_workspace uuid, p_external text, p_marker uuid, p_try integer, p_status text, p_error text, p_stop boolean) returns boolean
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  m messages;
  steps text[] := array['queued', 'sent', 'delivered', 'read'];
begin
  -- In the order whatsapp_in() takes them: the account, then the person's number.
  perform 1 from whatsapp_accounts a where a.workspace_id = p_workspace for share;
  select x.* into m from messages x join conversations c on c.workspace_id = x.workspace_id and c.id = x.conversation_id and c.channel = 'whatsapp'
    where x.workspace_id = p_workspace and x.direction = 'out' and (x.external_id = p_external or (x.id = p_marker and x.lease = p_try and x.external_id is null)) limit 1 for update of x;
  if not found then return false; end if;
  if p_status = 'failed' then
    if m.delivery in ('queued', 'sent') then
      update messages x set delivery = 'failed', sending = false, error = left(coalesce(nullif(btrim(p_error), ''), 'WhatsApp could not deliver it.'), 300), external_id = p_external where x.id = m.id;
    end if;
    if p_stop then
      perform pg_advisory_xact_lock(hashtextextended('whatsapp:' || p_workspace::text || c.phone, 0)) from conversations c where c.workspace_id = p_workspace and c.id = m.conversation_id;
      perform consent_note(p_workspace, 'whatsapp', (select c.phone from conversations c where c.workspace_id = p_workspace and c.id = m.conversation_id), 'out', 'provider');
    end if;
  elsif (m.delivery = 'failed' and m.external_id is null) or array_position(steps, p_status) > array_position(steps, m.delivery) then
    update messages x set delivery = p_status, sending = false, error = null, external_id = p_external where x.id = m.id;
  end if;
  return true;
end $$;

/** Messages to send, held for longer than the slowest try. One of a conversation at a time, so they arrive in order. Never twice: see mail_out_claim. */
create function whatsapp_out_claim(p_limit integer) returns table (id uuid, workspace_id uuid, lease integer, body text, template jsonb, phone text, account_id uuid, number_id text, secret bytea,
    may text, wanted integer, files jsonb)
  language sql volatile security definer
  set search_path = public, pg_temp
  as $$
    with lost as (
      -- After a day of waiting (Meta did not let us in, or we were down) it may no longer be true: a person decides.
      update messages m set delivery = 'failed', sending = false, error = case when m.sending then 'We do not know whether this was sent. Wait a minute before trying again.' else 'It waited for more than a day, so it was not sent.' end
        where m.id in (select x.id from messages x join conversations c on c.workspace_id = x.workspace_id and c.id = x.conversation_id and c.channel = 'whatsapp'
          where x.delivery = 'queued' and (x.sending and x.next_at <= now() or x.next_at < now() - interval '1 day') order by x.next_at limit 50 for update of x skip locked)
    ), due as (
      select m.id from messages m join conversations c on c.workspace_id = m.workspace_id and c.id = m.conversation_id and c.channel = 'whatsapp'
        left join whatsapp_accounts a on a.workspace_id = m.workspace_id
        where m.delivery = 'queued' and not m.sending and m.next_at <= now() and m.next_at >= now() - interval '1 day' and a.broken is not true
          and not exists (select from messages e where e.workspace_id = m.workspace_id and e.conversation_id = m.conversation_id and e.delivery = 'queued' and (e.created_at, e.id) < (m.created_at, m.id))
        order by m.next_at limit least(p_limit, 50) for update of m skip locked
    ), taken as (
      -- One tried again is a new message at Meta: news of the old one no longer counts.
      update messages m set lease = m.lease + 1, sending = true, next_at = now() + interval '15 minutes', external_id = null from due where m.id = due.id returning m.*
    )
    select t.id, t.workspace_id, t.lease, t.body, t.template, c.phone, a.id, a.number_id, a.secret,
        case when a.id is null or exists (select from workspaces w where w.id = t.workspace_id and w.deleted_at is not null) then 'gone' when t.template is null and (c.answer_until is null or c.answer_until <= now()) then 'late'
          when t.template is not null and exists (select from channel_consents o where o.workspace_id = t.workspace_id and o.channel = 'whatsapp' and o.phone = c.phone and o.state = 'out') then 'stopped' else 'yes' end,
        cardinality(t.file_ids),
        coalesce((select jsonb_agg(jsonb_build_object('id', f.id, 'copy', f.attempts, 'name', f.name, 'type', f.content_type, 'size', f.size_bytes)) from files f
          where f.workspace_id = t.workspace_id and f.id = any (t.file_ids) and f.status = 'ready' and f.deleted_at is null), '[]'::jsonb)
      from taken t join conversations c on c.workspace_id = t.workspace_id and c.id = t.conversation_id left join whatsapp_accounts a on a.workspace_id = t.workspace_id
  $$;
/** Whether a try is still ours to make: asked right before Meta is, as loading a file takes a while. The number may be gone since, or the person may have said stop. */
create function whatsapp_out_still(p_id uuid, p_lease integer, p_account uuid, p_number text, p_secret bytea, p_out boolean) returns text
  language plpgsql volatile security definer
  set search_path = public, pg_temp set lock_timeout = '5s'
  as $$
declare
  a whatsapp_accounts;
begin
  -- Disconnecting waits for this row, or this for it.
  select x.* into a from messages m join whatsapp_accounts x on x.workspace_id = m.workspace_id where m.id = p_id and m.lease = p_lease and m.delivery = 'queued' for share of x;
  if not found then return 'no'; end if;
  if a.number_id <> p_number then return 'moved'; end if;
  if a.id is distinct from p_account or exists (select from workspaces w where w.id = a.workspace_id and w.deleted_at is not null) then return 'no'; end if;
  if not p_out then
    if a.broken or not exists (select from messages m join conversations c on c.workspace_id = m.workspace_id and c.id = m.conversation_id
        where m.id = p_id and case when m.template is null then c.answer_until > now()
          else not exists (select from channel_consents o where o.workspace_id = m.workspace_id and o.channel = 'whatsapp' and o.phone = c.phone and o.state = 'out') end) then
      return 'no';
    end if;
    if a.secret is distinct from p_secret then return 'later'; end if;
  end if;
  perform account_call(a.workspace_id, a.id, p_id, 'whatsapp', p_lease::text);
  return 'yes';
end $$;

/** Lets go of one that was not sent because of something that passes: that was no try. */
create function whatsapp_out_later(p_id uuid, p_lease integer) returns void
  language sql volatile security definer
  set search_path = public, pg_temp
  as $$
    delete from account_calls c where c.item_id = p_id and c.kind = 'whatsapp' and c.claim = p_lease::text;
    update messages m set sending = false, lease = m.lease + 1, next_at = now() where m.id = p_id and m.lease = p_lease and m.delivery = 'queued';
  $$;
/** Whether a number may still be read with: it is there, and connected as it was when this began. Notes that a call is out. */
create function whatsapp_asking(p_account uuid, p_secret bytea, p_claim uuid) returns boolean
  language plpgsql volatile security definer
  set search_path = public, pg_temp set lock_timeout = '5s'
  as $$
declare
  ws uuid;
begin
  select a.workspace_id into ws from whatsapp_accounts a where a.id = p_account and a.secret = p_secret and not a.broken for share;
  if not found then return false; end if;
  perform account_call(ws, p_account, p_account, 'whatsapp', p_claim::text);
  return true;
end $$;
create function whatsapp_asked(p_account uuid, p_claim uuid) returns void
  language sql volatile security definer
  set search_path = public, pg_temp
  as $$ delete from account_calls c where c.account_id = p_account and c.item_id = p_account and c.kind = 'whatsapp' and c.claim = p_claim::text $$;
/** What is out with the number of this workspace. Asked before another one takes its place, which waits for these. */
create function whatsapp_calls_out() returns setof uuid
  language sql stable security definer
  set search_path = public, pg_temp
  as $$
    select c.id from account_calls c join whatsapp_accounts a on a.workspace_id = c.workspace_id and a.id = c.account_id
      where c.workspace_id = app_workspace_id() and c.kind = 'whatsapp' and c.until > now()
  $$;

-- Who asks whether an account is still there never waits for long: a request, or a page someone opened, hangs on the answer.
alter function calendar_still(uuid, uuid, integer, boolean) set lock_timeout = '5s';
alter function calendar_due_still(uuid, text) set lock_timeout = '5s';
alter function mail_read_still(uuid, integer) set lock_timeout = '5s';
alter function mail_out_still(uuid, integer, uuid) set lock_timeout = '5s';

alter table account_calls drop constraint account_calls_kind_check;
alter table account_calls add constraint account_calls_kind_check check (kind = any (array['calendar', 'busy', 'mail', 'read', 'whatsapp', 'waba']));
/** As before, and also the messages that are out through a number that is disconnected. */
create or replace function webhook_calls_out(p_webhook uuid, p_claims uuid[]) returns setof uuid
  language sql stable security definer
  set search_path = public, pg_temp
  as $$
    select d.claim from webhook_deliveries d join webhooks h on h.workspace_id = d.workspace_id and h.id = d.webhook_id
      where d.workspace_id = app_workspace_id() and d.claim is not null and d.next_at > now()
        and case when p_claims is not null then d.claim = any (p_claims) when p_webhook is not null then h.id = p_webhook else not h.active or d.status <> 'pending' end
    union all
    select c.id from account_calls c where c.workspace_id = app_workspace_id() and c.until > now() and c.kind <> 'waba'
      and case when p_claims is not null then c.id = any (p_claims)
        else p_webhook is null and not exists (select from google_accounts g where g.workspace_id = c.workspace_id and g.id = c.account_id and case when c.kind in ('mail', 'read') then g.mail else g.calendar end)
          and not exists (select from whatsapp_accounts a where a.workspace_id = c.workspace_id and a.id = c.account_id) end
  $$;
create index idx_messages_queued_in on messages (workspace_id, conversation_id, created_at, id) where delivery = 'queued';

do $$
declare
  f regprocedure;
  n text;
  app text[] := array['whatsapp_connect', 'whatsapp_secret', 'whatsapp_sync_soon', 'whatsapp_waba_free', 'whatsapp_number_free', 'whatsapp_waba_take', 'whatsapp_waba_give', 'whatsapp_calls_out', 'whatsapp_hold', 'whatsapp_received'];
  own text[] := array['whatsapp_alert', 'consent_note', 'consent_closes', 'whatsapp_sender', 'whatsapp_unsent', 'stop_waits', 'whatsapp_holds', 'whatsapp_just_held', 'provider_proven'];
begin
  for f, n in select p.oid::regprocedure, p.proname from pg_proc p where p.pronamespace = 'public'::regnamespace
    and p.proname = any (app || own || array['provider_token_seen', 'whatsapp_sync_claim', 'whatsapp_refused', 'whatsapp_synced', 'whatsapp_token', 'message_known', 'whatsapp_in', 'whatsapp_status', 'whatsapp_out_claim', 'whatsapp_out_still', 'whatsapp_out_later', 'whatsapp_asking', 'whatsapp_asked']) loop
    execute format('revoke all on function %s from public', f);
    execute format('alter function %s owner to auth_definer', f);
    continue when n = any (own);
    execute format('grant execute on function %s to %I', f, case when n = any (app) then 'app_user' else 'job_runner' end);
  end loop;
end $$;
