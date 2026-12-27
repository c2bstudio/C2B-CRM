-- 0059 · Email in the inbox (ticket 18).
--
-- Two ways in: a person's own Gmail (google_accounts.mail), read by the worker
-- through Google's history ids, and one address a workspace that Amazon SES
-- takes mail for, to forward to. Both end in mail_in(), the only way a received
-- email is written.
--
-- Everyone in the workspace reads the inbox, so of a person's own mailbox only
-- mail with someone who is a contact or lead comes in, unless they choose all.
-- Only the words of an email are kept, never its HTML, so nothing in it can run.
--
-- An answer is a message with delivery 'queued'; the worker sends it.

alter table google_accounts
  add column mail         boolean not null default false,
  add column mail_all     boolean not null default false,
  -- Where the next reading goes on from; null: from the beginning.
  add column mail_history text check (mail_history ~ '^[0-9]{1,20}$'),
  -- The next page of the first reading ('' is its first); null once that is done.
  add column mail_page    text check (char_length(mail_page) <= 500),
  add column mail_lease   integer not null default 0 check (mail_lease >= 0),
  add column mail_tries   integer not null default 0 check (mail_tries >= 0),
  add column mail_next_at timestamptz not null default now(),
  add column mail_at      timestamptz,
  add constraint ck_google_accounts_use check (calendar or mail);
create index idx_google_accounts_mail on google_accounts (mail_next_at) where mail and not broken;
grant select (mail, mail_all, mail_at, mail_page), insert (mail, mail_all), update (mail, mail_all, mail_history, mail_page, mail_next_at) on google_accounts to app_user;

/** Connected again, or told to read more: a reading begun before that says nothing about where to go on. */
create function mail_restart() returns trigger
  language plpgsql
  set search_path = public, pg_temp
  as $$ begin new.mail_lease := old.mail_lease + 1; return new; end $$;
create trigger trg_google_accounts_restart before update on google_accounts for each row
  when ((new.refresh_token, new.mail, new.mail_all) is distinct from (old.refresh_token, old.mail, old.mail_all)) execute function mail_restart();

/** The address people forward their mail to: <local>@ the server's mail domain. */
create table mail_addresses (
  workspace_id uuid primary key references workspaces (id) on delete restrict,
  local        text not null constraint uq_mail_addresses_local unique check (local ~ '^[a-z0-9]{12,32}$'),
  created_at   timestamptz not null default now()
);

alter table conversations
  alter column widget_id drop not null,
  alter column token_hash drop not null,
  drop constraint conversations_channel_check,
  add constraint conversations_channel_check check (channel = any (array['chat', 'email'])),
  add column account_id uuid,
  -- The address of ours it came to.
  add column mailbox    citext check (char_length(mailbox::text) <= 254),
  -- The thread's name at the other side.
  add column thread_key text check (char_length(thread_key) >= 1 and char_length(thread_key) <= 200),
  add column subject    text check (char_length(subject) <= 300),
  add column contact_id uuid,
  add column lead_id    uuid,
  add constraint ck_conversations_chat check ((channel = 'chat') = (widget_id is not null) and (channel = 'chat') = (token_hash is not null)),
  add constraint ck_conversations_mail check ((channel = 'email') = (mailbox is not null) and (channel = 'email' or account_id is null)),
  add constraint ck_conversations_who check (num_nonnulls(contact_id, lead_id) <= 1),
  add constraint fk_conversations_account foreign key (workspace_id, account_id) references google_accounts (workspace_id, id) on delete set null (account_id),
  -- Erasing a person erases what was written with them.
  add constraint fk_conversations_contact foreign key (workspace_id, contact_id) references contacts (workspace_id, id) on delete cascade,
  add constraint fk_conversations_lead foreign key (workspace_id, lead_id) references leads (workspace_id, id) on delete cascade;
create unique index uq_conversations_thread on conversations (workspace_id, account_id, thread_key) where account_id is not null;
create index idx_conversations_contact on conversations (workspace_id, contact_id, last_message_at desc) where contact_id is not null;
create index idx_conversations_lead on conversations (workspace_id, lead_id, last_message_at desc) where lead_id is not null;
create index idx_conversations_mail_with on conversations (workspace_id, email, last_message_at desc) where channel = 'email';

alter table messages
  drop constraint messages_body_check,
  add constraint messages_body_check check (btrim(body) <> '' and char_length(body) <= 50000),
  -- Who wrote it, when that can be someone else than the conversation is with.
  add column sender      text check (btrim(sender) <> '' and char_length(sender) <= 320),
  -- Its id at the other side, so one that is told twice is saved once.
  add column external_id text check (char_length(external_id) >= 1 and char_length(external_id) <= 300),
  -- The Message-ID header: answers name it.
  add column rfc_id      text check (char_length(rfc_id) <= 500),
  add column delivery    text check (delivery = any (array['queued', 'sent', 'delivered', 'read', 'failed'])),
  add column error       text check (btrim(error) <> '' and char_length(error) <= 300),
  -- Files of this workspace that came or go with it.
  add column file_ids    uuid[] not null default '{}' check (cardinality(file_ids) <= 10),
  -- Who it goes to, as it was when written: the conversation can turn to someone else before it is sent.
  add column to_email    citext check (char_length(to_email::text) <= 254),
  -- Who had us send it from the workspace's address, for the limits of a day. Not a link: leaving does not start the count again.
  add column sent_by     uuid,
  -- A worker has it in hand. One that never said how it went may have sent it.
  add column sending     boolean not null default false,
  add column lease       integer not null default 0 check (lease >= 0),
  add column tries       integer not null default 0 check (tries >= 0),
  add column next_at     timestamptz not null default now(),
  -- For the limits of a day: when it was last asked for, and how often since a day before that. Trying again is asking again.
  add column asked_at    timestamptz not null default now(),
  add column asked       integer not null default 1 check (asked >= 1),
  add constraint ck_messages_delivery check (direction = 'out' or delivery is null),
  add constraint ck_messages_error check (error is null or delivery is not distinct from 'failed');
create unique index uq_messages_external on messages (workspace_id, external_id) where external_id is not null;
create index idx_messages_rfc on messages (workspace_id, rfc_id) where rfc_id is not null;
create index idx_messages_queued on messages (next_at) where delivery = 'queued';
-- A bounce names only the id SES gave.
create index idx_messages_ses on messages (external_id) where direction = 'out' and external_id like 'ses:%';

create index idx_messages_sent_day on messages (workspace_id, asked_at) where sent_by is not null;
create index idx_messages_sender_day on messages (sent_by, asked_at) where sent_by is not null;
create index idx_messages_sent_to on messages (to_email, asked_at) where sent_by is not null;

/** Webhooks were set up for what website visitors write: a customer's question to us stays here, and so does people's email. */
create or replace function support_stays_here() returns trigger
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
begin
  if exists (select from conversations c where c.workspace_id = new.workspace_id and c.id = (new.data ->> 'conversationId')::uuid
      and (c.customer_workspace_id is not null or c.token_hash = support_token() or c.channel <> 'chat')) then return null; end if;
  return new;
end $$;

-- Mail that is days old is no news: the first reading of a mailbox stays quiet.
drop trigger trg_messages_webhooks on messages;
create trigger trg_messages_webhooks after insert on messages for each row
  when (new.direction = 'in' and new.created_at > now() - interval '1 day') execute function webhooks_on_change();
drop trigger trg_messages_notify on messages;
create trigger trg_messages_notify after insert on messages for each row
  when (new.direction = 'in' and new.created_at > now() - interval '1 day') execute function notify_people();

alter table files
  add column conversation_id uuid,
  drop constraint ck_files_record,
  add constraint ck_files_record check (num_nonnulls(contact_id, company_id, lead_id, project_id, expense_id, conversation_id) = 1),
  add constraint fk_files_conversation foreign key (workspace_id, conversation_id) references conversations (workspace_id, id) on delete cascade;
create index idx_files_conversation on files (workspace_id, conversation_id, created_at desc, id desc) where conversation_id is not null;
grant insert (conversation_id) on files to app_user;

/** Answers kept to be used again. */
create table saved_replies (
  id           uuid primary key,
  workspace_id uuid not null references workspaces (id) on delete restrict,
  name         text not null check (btrim(name) = name and name <> '' and char_length(name) <= 100),
  body         text not null check (btrim(body) <> '' and char_length(body) <= 5000),
  create_hash  bytea not null check (octet_length(create_hash) = 32),
  revision     integer not null default 0 check (revision >= 0),
  created_by   uuid,
  deleted_at   timestamptz,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  constraint uq_saved_replies_ws_id unique (workspace_id, id),
  constraint fk_saved_replies_creator foreign key (workspace_id, created_by) references memberships (workspace_id, user_id) on delete set null (created_by)
);
create unique index uq_saved_replies_name on saved_replies (workspace_id, lower(name)) where deleted_at is null;
create index idx_saved_replies_creator on saved_replies (workspace_id, created_by);
create trigger trg_saved_replies_updated before update on saved_replies for each row execute function set_updated_at();

/** Something another service told us that takes a while to read; gone once read. */
create table channel_events (
  id           uuid primary key,
  workspace_id uuid not null references workspaces (id) on delete restrict,
  kind         text not null check (kind = any (array['ses'])),
  -- Told twice, kept once.
  key          text not null check (char_length(key) >= 1 and char_length(key) <= 300),
  payload      jsonb not null check (jsonb_typeof(payload) = 'object' and char_length(payload::text) <= 200000),
  lease        integer not null default 0 check (lease >= 0),
  next_at      timestamptz not null default now(),
  created_at   timestamptz not null default now(),
  constraint uq_channel_events_ws_id unique (workspace_id, id),
  constraint uq_channel_events_key unique (workspace_id, kind, key)
);
create index idx_channel_events_due on channel_events (kind, next_at);

/**
 * Whether mail for workspaces really gets here. Each part (Amazon taking it, the bucket, the notice, the worker's right to
 * read) can be missing without the others knowing, so the worker mails itself once a day. No address is given out without.
 */
create table mail_intake (
  only_one     boolean primary key default true check (only_one),
  -- What was tried: another domain or bucket has to prove itself again.
  setup        text not null default '' check (char_length(setup) <= 400),
  domain       text not null default '' check (char_length(domain) <= 190),
  -- The address of the last try, known to nobody else, and where Amazon put that mail.
  local        text check (local ~ '^[a-z0-9]{32}$'),
  object       text check (char_length(object) >= 1 and char_length(object) <= 1024),
  asked_at     timestamptz,
  proven_until timestamptz
);
insert into mail_intake default values;

grant select on mail_addresses to app_user;
grant insert (workspace_id, local) on mail_addresses to app_user;
grant select, insert, update (name, body, revision, deleted_at) on saved_replies to app_user;
grant insert (id, workspace_id, channel, account_id, mailbox, thread_key, subject, email, name, contact_id, lead_id, assignee_id, assigned_at, status, preview, last_message_at) on conversations to app_user;
grant update (delivery, error, tries, next_at) on messages to app_user;
do $$
declare t text;
begin
  foreach t in array array['mail_addresses', 'saved_replies', 'channel_events', 'mail_intake'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format('grant select, insert, update, delete on %I to auth_definer', t);
    execute format('create policy auth_definer_all on %I to auth_definer using (true) with check (true)', t);
  end loop;
end $$;
create policy mail_addresses_read on mail_addresses for select to app_user
  using (workspace_id = (select app_workspace_id()) and (select app_role()) is not null);
create policy mail_addresses_insert on mail_addresses for insert to app_user
  with check (workspace_id = (select app_workspace_id()) and (select app_role()) in ('owner', 'admin'));
create policy saved_replies_read on saved_replies for select to app_user
  using (workspace_id = (select app_workspace_id()) and (select app_role()) is not null);
create policy saved_replies_insert on saved_replies for insert to app_user
  with check (workspace_id = (select app_workspace_id()) and created_by = (select app_actor_id()) and (select app_role()) in ('owner', 'admin', 'member'));
create policy saved_replies_update on saved_replies for update to app_user
  using (workspace_id = (select app_workspace_id()) and (select app_role()) in ('owner', 'admin', 'member'))
  with check (workspace_id = (select app_workspace_id()));
-- A new email someone writes: from their own mailbox, or from the workspace's address.
create policy conversations_insert on conversations for insert to app_user
  with check (workspace_id = (select app_workspace_id()) and (select app_role()) in ('owner', 'admin', 'member') and channel = 'email'
    and (account_id is null or exists (select from google_accounts g where g.workspace_id = conversations.workspace_id and g.id = conversations.account_id and g.user_id = (select app_actor_id()))));
-- One that failed may be tried again.
create policy messages_retry on messages for update to app_user
  using (workspace_id = (select app_workspace_id()) and (select app_role()) in ('owner', 'admin', 'member') and delivery = 'failed')
  with check (workspace_id = (select app_workspace_id()) and delivery = 'queued');

grant update, delete on messages to auth_definer;
grant delete on conversations to auth_definer;
drop policy auth_definer_messages on messages;
drop policy auth_definer_messages_insert on messages;
create policy auth_definer_messages on messages for all to auth_definer using (true) with check (true);

/** Mailboxes to read next, held for five minutes. */
create function mail_claim(p_limit integer) returns table (id uuid, workspace_id uuid, user_id uuid, email text, refresh_token bytea, history text, page text, all_mail boolean, lease integer, tries integer)
  language sql volatile security definer
  set search_path = public, pg_temp
  as $$
    with due as (
      select g.id from google_accounts g join workspaces w on w.id = g.workspace_id and w.deleted_at is null
        where g.mail and not g.broken and g.mail_next_at <= now() order by g.mail_next_at limit least(p_limit, 20) for update of g skip locked
    )
    update google_accounts g set mail_lease = g.mail_lease + 1, mail_next_at = now() + interval '5 minutes'
      from due where g.id = due.id returning g.id, g.workspace_id, g.user_id, g.email::text, g.refresh_token, g.mail_history, g.mail_page, g.mail_all, g.mail_lease, g.mail_tries
  $$;

/** Whether the mailbox may still be read by the worker that has it in hand. As calendar_still(). */
create function mail_read_still(p_account uuid, p_lease integer) returns boolean
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  ws uuid;
begin
  select g.workspace_id into ws from google_accounts g where g.id = p_account and g.mail and not g.broken and g.mail_lease = p_lease for share;
  if not found then return false; end if;
  perform account_call(ws, p_account, p_account, 'read', p_lease::text);
  return true;
end $$;

/** Where the reading got to; p_history null leaves it as it was, after trouble. */
create function mail_read(p_account uuid, p_lease integer, p_history text, p_page text, p_again boolean) returns void
  language sql volatile security definer
  set search_path = public, pg_temp
  as $$
    delete from account_calls c where c.account_id = p_account and c.item_id = p_account and c.kind = 'read' and c.claim = p_lease::text;
    update google_accounts g set mail_history = coalesce(p_history, g.mail_history), mail_page = case when p_history is null then g.mail_page else p_page end,
        mail_tries = case when p_history is null then g.mail_tries + 1 else 0 end, mail_at = case when p_history is null then g.mail_at else now() end,
        mail_next_at = now() + case when p_history is null then least(interval '1 hour', interval '30 seconds' * power(2, least(g.mail_tries, 7))) when p_again then interval '5 seconds' else interval '25 seconds' end
      where g.id = p_account and g.mail_lease = p_lease and g.mail
  $$;

/** Which of these messages belong in the inbox: [{id, thread, people: [address], by: [address], ours}] in, ids out. `by`: who wrote it, or who the owner wrote to. One already there does not, unless its Message-ID is still to be learnt. */
create function mail_wanted(p_account uuid, p_messages jsonb) returns table (id text)
  language sql stable security definer
  set search_path = public, pg_temp
  as $$
    select m ->> 'id' from google_accounts g cross join jsonb_array_elements(p_messages) m
    where g.id = p_account and not exists (select from messages x where x.workspace_id = g.workspace_id and x.external_id = lower(g.email::text) || ':' || (m ->> 'id') and x.rfc_id is not null)
      and (g.mail_all or (m ->> 'ours')::boolean
        -- An answer by someone who was written to from here, or what the owner wrote to them: not what others wrote with them in copy.
        or exists (select from conversations c join messages x on x.workspace_id = c.workspace_id and x.conversation_id = c.id
          where c.workspace_id = g.workspace_id and c.account_id = g.id and c.thread_key = m ->> 'thread' and x.to_email in (select p::citext from jsonb_array_elements_text(m -> 'by') p))
        or exists (select from contacts c where c.workspace_id = g.workspace_id and c.deleted_at is null and c.email in (select p::citext from jsonb_array_elements_text(m -> 'people') p))
        or exists (select from leads l where l.workspace_id = g.workspace_id and l.deleted_at is null and l.email in (select p::citext from jsonb_array_elements_text(m -> 'people') p)))
  $$;

/** A v7 id, like newId() in the API: rows made here are named in links and sent back like any other. */
create function new_id() returns uuid
  language sql volatile
  as $$
    select encode(set_bit(set_bit(overlay(uuid_send(gen_random_uuid())
      placing substring(int8send((extract(epoch from clock_timestamp()) * 1000)::bigint) from 3) from 1 for 6), 52, 1), 53, 1), 'hex')::uuid
  $$;

/** What an email is about, without the Re: and Fwd: in front. */
create function mail_topic(p_subject text) returns text
  language sql immutable
  as $$ select btrim(regexp_replace(lower(coalesce(p_subject, '')), '^(\s*(re|fw|fwd)\s*:)+', '')) $$;

/** A mailbox that is connected again goes on in the conversations it had. What still waited there is not sent: it was written before, maybe by someone else's leave. */
create function mail_again() returns trigger
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
begin
  -- The emails first, as noting how one went takes them in that order.
  update messages m set delivery = 'failed', sending = false,
      error = case when m.sending then 'We do not know whether this was sent. Look in your sent mail before trying again.' else 'The mailbox was disconnected before this was sent.' end
    from conversations c where c.workspace_id = new.workspace_id and c.channel = 'email' and c.account_id is null and c.mailbox = new.email
      and m.workspace_id = c.workspace_id and m.conversation_id = c.id and m.delivery = 'queued';
  update conversations c set account_id = new.id
    from (select distinct on (x.thread_key) x.id from conversations x where x.workspace_id = new.workspace_id and x.channel = 'email' and x.account_id is null
        and x.mailbox = new.email and x.thread_key is not null order by x.thread_key, x.last_message_at desc) had
    where c.id = had.id;
  return null;
end $$;
create trigger trg_google_accounts_again after insert on google_accounts for each row execute function mail_again();

/**
 * Saves one email that came in, or that its owner sent from Gmail itself: 'saved',
 * or 'had' when it is there already. p_account is null for the workspace's own
 * address. p_mail: {external, thread, rfc, refs, mine, name, email, sender,
 * subject, body, at, marker, lease, files: [{id, name, type, size}]}.
 */
create function mail_in(p_workspace uuid, p_account uuid, p_mail jsonb) returns text
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  conv conversations;
  box citext;
  owner uuid;
  with_email citext := nullif(p_mail ->> 'email', '');
  mine boolean := (p_mail ->> 'mine')::boolean;
  at timestamptz := least((p_mail ->> 'at')::timestamptz, now());
  fresh boolean := (p_mail ->> 'at')::timestamptz > now() - interval '1 day';
  words text := p_mail ->> 'body';
  message uuid := new_id();
  room boolean;
  contact uuid;
  lead uuid;
begin
  if p_account is null then
    select a.local::citext into box from mail_addresses a where a.workspace_id = p_workspace;
    box := coalesce(nullif(p_mail ->> 'box', ''), box);
  else
    select g.email, g.user_id into box, owner from google_accounts g where g.workspace_id = p_workspace and g.id = p_account and g.mail;
  end if;
  if box is null then return 'had'; end if;
  if owner is not null then
    -- The person before the conversation, as removing them does. Their account goes with them.
    perform member_lock(owner);
    -- Turned off, narrowed to people we know or connected again while a worker was reading: what it still holds is not
    -- saved, and the next reading looks at it with the settings of now.
    perform from google_accounts g where g.id = p_account and g.mail and (p_mail ->> 'lease' is null or g.mail_lease = (p_mail ->> 'lease')::int) for share;
    if not found then return 'had'; end if;
  end if;
  perform pg_advisory_xact_lock(hashtextextended('mail:' || p_workspace::text || coalesce(p_account::text, ''), 0));
  -- One we sent ourselves comes back from Gmail with our mark on it.
  if p_mail ->> 'marker' is not null and p_account is not null then
    update messages m set delivery = 'sent', sending = false, error = null, external_id = p_mail ->> 'external', rfc_id = p_mail ->> 'rfc'
      from conversations c where m.workspace_id = p_workspace and m.id = (p_mail ->> 'marker')::uuid and m.direction = 'out' and (m.external_id is null or m.external_id = p_mail ->> 'external')
        and c.workspace_id = m.workspace_id and c.id = m.conversation_id and c.account_id = p_account
      returning c.* into conv;
    if found then
      update conversations c set thread_key = p_mail ->> 'thread' where c.id = conv.id and c.thread_key is null;
      return 'had';
    end if;
  end if;
  if exists (select from messages m where m.workspace_id = p_workspace and m.external_id = p_mail ->> 'external') then return 'had'; end if;

  if p_account is not null then
    select c.* into conv from conversations c where c.workspace_id = p_workspace and c.account_id = p_account and c.thread_key = p_mail ->> 'thread' for update;
  else
    select c.* into conv from conversations c where c.workspace_id = p_workspace and c.channel = 'email' and c.account_id is null and c.mailbox = box
        and c.id in (select m.conversation_id from messages m where m.workspace_id = p_workspace and m.rfc_id in (select jsonb_array_elements_text(p_mail -> 'refs')))
      order by c.last_message_at desc limit 1 for update;
    if not found then
      -- Some mail programs name nothing: the same person about the same thing.
      select c.* into conv from conversations c where c.workspace_id = p_workspace and c.channel = 'email' and c.account_id is null and c.mailbox = box and c.email = with_email
          and c.last_message_at > now() - interval '30 days' and mail_topic(c.subject) = mail_topic(p_mail ->> 'subject') and mail_topic(p_mail ->> 'subject') <> ''
        order by c.last_message_at desc limit 1 for update;
    end if;
  end if;
  if conv.id is null or num_nonnulls(conv.contact_id, conv.lead_id) = 0 then
    select c.id into contact from contacts c where c.workspace_id = p_workspace and c.email = with_email and c.deleted_at is null limit 1 for share;
    if contact is null then
      select l.id into lead from leads l where l.workspace_id = p_workspace and l.email = with_email and l.deleted_at is null order by l.created_at desc, l.id desc limit 1 for share;
    end if;
  end if;
  if conv.id is null then
    insert into conversations (id, workspace_id, channel, account_id, mailbox, thread_key, subject, email, name, contact_id, lead_id, assignee_id, assigned_at, status, last_message_at, created_at)
      values (new_id(), p_workspace, 'email', p_account, box, p_mail ->> 'thread', p_mail ->> 'subject', with_email, nullif(btrim(left(p_mail ->> 'name', 100)), ''), contact, lead,
        owner, case when owner is not null then at end, case when not fresh then 'closed' when mine then 'pending' else 'open' end, at, at)
      returning * into conv;
  end if;

  -- Two at once must not both take the last of the space.
  if jsonb_array_length(p_mail -> 'files') > 0 then perform pg_advisory_xact_lock(hashtextextended('files:' || p_workspace::text, 0)); end if;
  select coalesce(sum(f.size_bytes), 0) + coalesce((select sum((x ->> 'size')::bigint) from jsonb_array_elements(p_mail -> 'files') x), 0) <= 5368709120
    into room from files f where f.workspace_id = p_workspace and f.deleted_at is null;
  if not room and jsonb_array_length(p_mail -> 'files') > 0 then
    words := left(words, 49800) || E'\n\n[Its files were not kept: your workspace has used all its space for files.]';
  end if;
  insert into messages (id, workspace_id, conversation_id, direction, author_id, sender, body, external_id, rfc_id, delivery, file_ids, created_at)
    values (message, p_workspace, conv.id, case when mine then 'out' else 'in' end, case when mine then owner end, nullif(btrim(left(p_mail ->> 'sender', 320)), ''), words,
      p_mail ->> 'external', p_mail ->> 'rfc', case when mine then 'sent' end,
      case when room then array(select (x ->> 'id')::uuid from jsonb_array_elements(p_mail -> 'files') x) else '{}' end, at);
  if room then
    insert into files (id, workspace_id, conversation_id, name, content_type, size_bytes, status)
      select (x ->> 'id')::uuid, p_workspace, conv.id, x ->> 'name', x ->> 'type', (x ->> 'size')::bigint, 'checking' from jsonb_array_elements(p_mail -> 'files') x
      on conflict (id) do nothing;
  end if;
  update conversations c set
      preview = case when at >= c.last_message_at then left(regexp_replace(words, '\s+', ' ', 'g'), 200) else c.preview end,
      last_message_at = greatest(c.last_message_at, at),
      last_inbound_at = case when not mine and fresh then greatest(c.last_inbound_at, at) else c.last_inbound_at end,
      status = case when not mine and fresh then 'open' else c.status end,
      snoozed_until = case when not mine and fresh then null else c.snoozed_until end,
      email = case when mine then coalesce(c.email, with_email) else coalesce(with_email, c.email) end,
      name = coalesce(c.name, nullif(btrim(left(p_mail ->> 'name', 100)), '')),
      contact_id = coalesce(c.contact_id, case when c.lead_id is null then contact end), lead_id = coalesce(c.lead_id, case when c.contact_id is null then lead end),
      revision = c.revision + 1
    where c.id = conv.id;
  return 'saved';
end $$;

/** Emails to send, held for longer than the slowest try. Never twice: one whose worker was lost may have gone, so a person decides. */
create function mail_out_claim(p_limit integer) returns table (id uuid, workspace_id uuid, conversation_id uuid, lease integer, body text, author text, business text, account_id uuid, refresh_token bytea,
    mailbox text, thread text, subject text, to_email text, to_name text, refs text[], stopped boolean, wanted integer, files jsonb)
  language sql volatile security definer
  set search_path = public, pg_temp
  as $$
    with stuck as (
      select m.id, case when not m.sending then 'Google no longer lets us in. Connect it again in Settings.'
          when g.id is null then 'We do not know whether this was sent. Ask before sending it again.' else 'We do not know whether this was sent. Look in your sent mail before trying again.' end as why
        from messages m join conversations c on c.workspace_id = m.workspace_id and c.id = m.conversation_id and c.channel = 'email'
        left join google_accounts g on g.workspace_id = c.workspace_id and g.id = c.account_id
        where m.delivery = 'queued' and m.next_at <= now() and (m.sending or not g.mail or g.broken) order by m.next_at limit 50 for update of m skip locked
    ), lost as (
      update messages m set delivery = 'failed', sending = false, error = stuck.why from stuck where m.id = stuck.id
    ), due as (
      select m.id from messages m join conversations c on c.workspace_id = m.workspace_id and c.id = m.conversation_id and c.channel = 'email'
        join workspaces w on w.id = m.workspace_id and w.deleted_at is null
        left join google_accounts g on g.workspace_id = c.workspace_id and g.id = c.account_id
        where m.delivery = 'queued' and not m.sending and m.next_at <= now() and (g.id is null or (g.mail and not g.broken))
        order by m.next_at limit least(p_limit, 50) for update of m skip locked
    ), taken as (
      update messages m set lease = m.lease + 1, sending = true, next_at = now() + interval '15 minutes' from due where m.id = due.id returning m.*
    )
    select t.id, t.workspace_id, t.conversation_id, t.lease, t.body, u.name, w.name, g.id, g.refresh_token, c.mailbox::text, c.thread_key, coalesce(c.subject, ''), t.to_email::text, case when c.email = t.to_email then c.name end,
        array(select x.rfc_id from messages x where x.workspace_id = t.workspace_id and x.conversation_id = t.conversation_id and x.rfc_id is not null order by x.created_at desc, x.id desc limit 10),
        c.account_id is null and email_stopped(t.workspace_id, t.to_email, false), cardinality(t.file_ids),
        coalesce((select jsonb_agg(jsonb_build_object('id', f.id, 'copy', f.attempts, 'name', f.name, 'type', f.content_type, 'size', f.size_bytes)) from files f
          where f.workspace_id = t.workspace_id and f.id = any (t.file_ids) and f.status = 'ready' and f.deleted_at is null), '[]'::jsonb)
      from taken t join conversations c on c.workspace_id = t.workspace_id and c.id = t.conversation_id
      join workspaces w on w.id = t.workspace_id
      left join users u on u.id = t.author_id
      left join google_accounts g on g.workspace_id = c.workspace_id and g.id = c.account_id
  $$;

/** Whether a try is still ours to make: asked right before each request, as the mailbox may have been disconnected since. As calendar_still(). */
create function mail_out_still(p_id uuid, p_lease integer, p_account uuid) returns boolean
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  ws uuid;
begin
  perform from google_accounts g where g.id = p_account and g.mail and not g.broken for share;
  if not found and p_account is not null then return false; end if;
  -- Looked up after the account is held.
  select m.workspace_id into ws from messages m join conversations c on c.workspace_id = m.workspace_id and c.id = m.conversation_id
    where m.id = p_id and m.lease = p_lease and m.delivery = 'queued' and c.account_id is not distinct from p_account;
  if not found then return false; end if;
  if p_account is not null then
    perform account_call(ws, p_account, p_id, 'mail', p_lease::text);
  end if;
  return true;
end $$;

/** As before, and also what is being asked of Google for an account that is gone or turned off: every way out of a workspace waits for both. */
create or replace function webhook_calls_out(p_webhook uuid, p_claims uuid[]) returns setof uuid
  language sql stable security definer
  set search_path = public, pg_temp
  as $$
    select d.claim from webhook_deliveries d join webhooks h on h.workspace_id = d.workspace_id and h.id = d.webhook_id
      where d.workspace_id = app_workspace_id() and d.claim is not null and d.next_at > now()
        and case when p_claims is not null then d.claim = any (p_claims) when p_webhook is not null then h.id = p_webhook else not h.active or d.status <> 'pending' end
    union all
    select c.id from account_calls c where c.workspace_id = app_workspace_id() and c.until > now()
      and case when p_claims is not null then c.id = any (p_claims)
        else p_webhook is null and not exists (select from google_accounts g where g.workspace_id = c.workspace_id and g.id = c.account_id and case when c.kind in ('mail', 'read') then g.mail else g.calendar end) end
  $$;

/** How it went: 'sent', 'failed' (for good) or 'retry' (for about an hour). Used by every channel. */
create function message_out_done(p_id uuid, p_lease integer, p_result text, p_external text, p_rfc text, p_thread text, p_error text) returns void
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  m messages;
  waits interval[] := array['30 seconds', '2 minutes', '10 minutes', '20 minutes', '30 minutes'];
begin
  delete from account_calls c where c.item_id = p_id and c.claim = p_lease::text;
  select * into m from messages x where x.id = p_id for update;
  -- Our own mail can come back from Gmail before we hear that it went.
  if not found or m.lease <> p_lease or m.delivery <> 'queued' then return; end if;
  if p_result = 'sent' then
    update messages x set delivery = 'sent', sending = false, external_id = p_external, rfc_id = p_rfc where x.id = p_id;
    update conversations c set thread_key = p_thread where c.workspace_id = m.workspace_id and c.id = m.conversation_id and c.thread_key is null and p_thread is not null;
  elsif p_result = 'failed' or m.tries >= cardinality(waits) then
    update messages x set delivery = 'failed', sending = false, error = left(coalesce(nullif(btrim(p_error), ''), 'It could not be sent.'), 300) where x.id = p_id;
  else
    update messages x set sending = false, tries = x.tries + 1, next_at = now() + waits[x.tries + 1] where x.id = p_id;
  end if;
end $$;

/**
 * Mail from the workspace's own address goes out in our name, so an owner has to be known first, and a day has its limits
 * (as in email_limit): all workspaces share one sender, and anyone may sign up and write to any address. Also notes who it goes to.
 * One that is tried again counts again. From someone's own Gmail only they send.
 */
create function mail_needs_owner() returns trigger
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  ours boolean;
  account uuid;
begin
  -- Held (as whoever writes to it holds it): disconnecting takes the mailbox off it, and connecting puts one on, maybe someone else's.
  select case when tg_op = 'INSERT' then c.email else new.to_email end, c.account_id is null, c.account_id into new.to_email, ours, account
    from conversations c where c.workspace_id = new.workspace_id and c.id = new.conversation_id and c.channel = 'email' for no key update;
  if account is not null and not exists (select from google_accounts g where g.id = account and g.user_id = app_actor_id()) then
    raise exception using errcode = 'CP004', message = 'This mailbox was connected by someone else in the meantime. Load the conversation again.';
  end if;
  new.sent_by := case when ours then app_actor_id() end;
  if ours is not true then return new; end if;
  if not owner_confirmed(new.workspace_id) then
    raise exception using errcode = 'CP002', message = 'Confirm your own email address first. The link is in the email we sent you when you signed up.';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('answers:' || new.workspace_id::text, 0));
  perform pg_advisory_xact_lock(hashtextextended('answers-by:' || new.sent_by::text, 0));
  perform pg_advisory_xact_lock(hashtextextended('answers-to:' || lower(new.to_email::text), 0));
  if (select coalesce(sum(m.asked) filter (where m.workspace_id = new.workspace_id or m.sent_by = new.sent_by), 0) >= 20 or coalesce(sum(m.asked), 0) >= 60 from messages m
      where m.to_email = new.to_email and m.sent_by is not null and m.asked_at > now() - interval '1 day')
    or greatest((select sum(m.asked) from messages m where m.workspace_id = new.workspace_id and m.sent_by is not null and m.asked_at > now() - interval '1 day'),
      (select sum(m.asked) from messages m where m.sent_by = new.sent_by and m.asked_at > now() - interval '1 day')) >= 200 then
    raise exception using errcode = 'CP003', message = 'A limit on emails in a day was reached. Try again tomorrow, or write from your own Gmail.';
  end if;
  if tg_op = 'UPDATE' then
    new.asked := case when old.asked_at > now() - interval '1 day' then old.asked + 1 else 1 end;
    new.asked_at := now();
  end if;
  return new;
end $$;
create trigger trg_messages_again before update of delivery on messages for each row when (old.delivery = 'failed' and new.delivery = 'queued') execute function mail_needs_owner();
create trigger trg_messages_need_owner before insert on messages for each row when (new.delivery = 'queued') execute function mail_needs_owner();

/** As before, and also for what was written in the inbox. */
create or replace function email_feedback(p_provider text, p_email citext, p_reason text, p_id uuid default null) returns boolean
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  known boolean;
begin
  if p_reason not in ('bounce', 'complaint') then return false; end if;
  with about as (
    select e.workspace_id from emails e where (e.provider_id = p_provider or e.id = p_id) and e.to_email = p_email
    union
    select c.workspace_id from messages m join conversations c on c.workspace_id = m.workspace_id and c.id = m.conversation_id
      where m.direction = 'out' and ((m.external_id like 'ses:%' and m.external_id = 'ses:' || p_provider) or m.id = p_id) and m.to_email = p_email
  ), stopped as (
    insert into email_suppressions (id, workspace_id, email, reason) select gen_random_uuid(), a.workspace_id, p_email, p_reason from about a on conflict do nothing
  )
  select exists (select from about) into known;
  if p_reason = 'bounce' then
    update messages m set delivery = 'failed', error = 'It came back: this address does not take mail.'
      where m.direction = 'out' and ((m.external_id like 'ses:%' and m.external_id = 'ses:' || p_provider) or m.id = p_id) and m.to_email = p_email;
  end if;
  return known;
end $$;

/** SES took mail for these addresses: one event for each workspace among them. Answers how many. Our own trial mail is noted apart. */
create function ses_received(p_locals text[], p_key text, p_payload jsonb) returns integer
  language sql volatile security definer
  set search_path = public, pg_temp
  as $$
    with trial as (
      update mail_intake i set object = p_payload ->> 'object' where i.local = any (p_locals)
    ), made as (
      insert into channel_events (id, workspace_id, kind, key, payload)
        select gen_random_uuid(), a.workspace_id, 'ses', p_key, p_payload || jsonb_build_object('local', a.local) from mail_addresses a join workspaces w on w.id = a.workspace_id and w.deleted_at is null
        where a.local = any (p_locals) on conflict do nothing returning 1
    ) select count(*)::int from made
  $$;

create function channel_event_claim(p_kind text, p_limit integer) returns table (id uuid, workspace_id uuid, payload jsonb, lease integer)
  language sql volatile security definer
  set search_path = public, pg_temp
  as $$
    with due as (
      select e.id from channel_events e where e.kind = p_kind and e.next_at <= now() order by e.next_at limit least(p_limit, 50) for update skip locked
    )
    update channel_events e set lease = e.lease + 1, next_at = now() + least(interval '6 hours', interval '2 minutes' * power(2, least(e.lease, 8)))
      from due where e.id = due.id returning e.id, e.workspace_id, e.payload, e.lease
  $$;
/** Read. One that cannot be read is tried for as long as the bucket keeps it: 31 days, and a day for Amazon to clear it. */
create function channel_event_done(p_id uuid, p_lease integer) returns void
  language sql volatile security definer
  set search_path = public, pg_temp
  as $$ delete from channel_events e where e.id = p_id and e.lease = p_lease $$;
create function channel_event_sweep() returns integer
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare n integer;
begin
  delete from channel_events e where e.created_at < now() - interval '32 days';
  get diagnostics n = row_count;
  -- Also when Google was turned off on this server: no token is kept for longer than it is of use.
  perform calendar_leftover_sweep();
  delete from account_calls c where c.until < now();
  return n;
end $$;
/** How many emails to this workspace came in that we could not read yet. */
create function mail_waiting() returns integer
  language sql stable security definer
  set search_path = public, pg_temp
  as $$ select count(*)::int from channel_events e where e.workspace_id = app_workspace_id() and app_role() is not null and e.kind = 'ses' and e.created_at < now() - interval '10 minutes' $$;

/** The address to send the next trial mail to, when one is due: a proof counts for two days and is renewed after one. */
create function mail_trial_due(p_setup text, p_domain text) returns text
  language sql volatile security definer
  set search_path = public, pg_temp
  as $$
    update mail_intake i set setup = p_setup, domain = p_domain, local = replace(gen_random_uuid()::text, '-', ''), object = null, asked_at = now(),
        proven_until = case when i.setup = p_setup then i.proven_until end
      where i.setup <> p_setup or ((i.proven_until is null or i.proven_until < now() + interval '1 day') and (i.asked_at is null or i.asked_at < now() - interval '15 minutes'))
      returning i.local
  $$;
/** Where the trial mail is, once Amazon told us. One that cannot be read within the hour gives way to another. */
create function mail_trial_there(p_setup text) returns table (local text, object text)
  language sql stable security definer
  set search_path = public, pg_temp
  as $$ select i.local, i.object from mail_intake i where i.setup = p_setup and i.object is not null and i.asked_at > now() - interval '1 hour' $$;
/** The worker read it back: mail gets here. */
create function mail_trial_done(p_local text) returns void
  language sql volatile security definer
  set search_path = public, pg_temp
  as $$ update mail_intake i set proven_until = now() + interval '2 days', local = null, object = null where i.local = p_local $$;
create function mail_intake_works(p_domain text) returns boolean
  language sql stable security definer
  set search_path = public, pg_temp
  as $$ select coalesce((select i.domain = p_domain and i.proven_until > now() from mail_intake i), false) $$;

do $$
declare f regprocedure;
begin
  for f in select p.oid::regprocedure from pg_proc p where p.pronamespace = 'public'::regnamespace
    and p.proname = any (array['mail_claim', 'mail_read', 'mail_wanted', 'mail_in', 'mail_out_claim', 'message_out_done', 'ses_received', 'channel_event_claim', 'channel_event_done', 'channel_event_sweep', 'mail_needs_owner', 'mail_again',
      'mail_out_still', 'mail_read_still', 'mail_waiting', 'mail_trial_due', 'mail_trial_there', 'mail_trial_done', 'mail_intake_works']) loop
    execute format('revoke all on function %s from public', f);
    execute format('alter function %s owner to auth_definer', f);
    continue when f::text like 'mail_needs_owner%' or f::text like 'mail_again%';
    execute format('grant execute on function %s to %I', f, case when f::text ~ '^(ses_received|mail_waiting|mail_intake_works)' then 'app_user' else 'job_runner' end);
  end loop;
end $$;
