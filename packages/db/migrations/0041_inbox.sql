-- 0041 · Inbox and web chat (Phase 1, tickets 19 and 20).
--
-- One conversation per visitor, shared by the team: assigned, snoozed, closed,
-- with notes only the team sees. Web chat is the first channel; the others add
-- theirs to the channel check.
--
-- A visitor has no session. A random token kept by their browser, stored here
-- only as a hash, opens their own conversation and nothing else, through the
-- security-definer functions below.

create table chat_widgets (
  id           uuid primary key,
  workspace_id uuid not null references workspaces (id) on delete restrict,
  enabled      boolean not null default true,
  greeting     text not null default 'Hi! How can we help?' check (btrim(greeting) <> '' and char_length(greeting) <= 300),
  -- New conversations: for nobody yet, or for each person in turn.
  assign       text not null default 'nobody' check (assign = any (array['nobody', 'in_turn'])),
  revision     integer not null default 0 check (revision >= 0),
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  constraint uq_chat_widgets_ws_id unique (workspace_id, id),
  constraint uq_chat_widgets_ws unique (workspace_id)
);
create trigger trg_chat_widgets_updated before update on chat_widgets for each row execute function set_updated_at();

create table conversations (
  id              uuid primary key,
  workspace_id    uuid not null references workspaces (id) on delete restrict,
  channel         text not null check (channel = any (array['chat'])),
  widget_id       uuid not null,
  token_hash      bytea not null check (octet_length(token_hash) = 32),
  name            text check (btrim(name) <> '' and char_length(name) <= 100),
  email           citext check (char_length(email::text) <= 254),
  status          text not null default 'open' check (status = any (array['open', 'pending', 'snoozed', 'closed'])),
  -- A snoozed conversation counts as open again from this time on; nothing has to run for it.
  snoozed_until   timestamptz,
  assignee_id     uuid,
  assigned_at     timestamptz,
  preview         text not null default '' check (char_length(preview) <= 200),
  last_message_at timestamptz not null default now(),
  last_inbound_at timestamptz,
  revision        integer not null default 0 check (revision >= 0),
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  constraint uq_conversations_ws_id unique (workspace_id, id),
  constraint uq_conversations_token unique (token_hash),
  constraint ck_conversations_snoozed check ((status = 'snoozed') = (snoozed_until is not null)),
  constraint fk_conversations_widget foreign key (workspace_id, widget_id) references chat_widgets (workspace_id, id) on delete restrict,
  constraint fk_conversations_assignee foreign key (workspace_id, assignee_id)
    references memberships (workspace_id, user_id) on delete set null (assignee_id)
);
create index idx_conversations_ws_last on conversations (workspace_id, last_message_at desc, id desc);
create index idx_conversations_ws_status on conversations (workspace_id, status, last_message_at desc, id desc);
create index idx_conversations_ws_assignee on conversations (workspace_id, assignee_id, last_message_at desc, id desc);
create index idx_conversations_ws_widget on conversations (workspace_id, widget_id);
create index idx_conversations_ws_turn on conversations (workspace_id, assignee_id, assigned_at);
create trigger trg_conversations_updated before update on conversations for each row execute function set_updated_at();

create table messages (
  id              uuid primary key,
  workspace_id    uuid not null references workspaces (id) on delete restrict,
  conversation_id uuid not null,
  -- in: the visitor. out: the team's answer. note: for the team only.
  direction       text not null check (direction = any (array['in', 'out', 'note'])),
  author_id       uuid,
  body            text not null check (btrim(body) <> '' and char_length(body) <= 5000),
  mentions        uuid[] not null default '{}' check (cardinality(mentions) <= 20),
  created_at      timestamptz not null default now(),
  constraint uq_messages_ws_id unique (workspace_id, id),
  constraint ck_messages_author check (direction <> 'in' or author_id is null),
  constraint ck_messages_mentions check (direction = 'note' or cardinality(mentions) = 0),
  constraint fk_messages_conversation foreign key (workspace_id, conversation_id) references conversations (workspace_id, id) on delete cascade,
  constraint fk_messages_author foreign key (workspace_id, author_id)
    references memberships (workspace_id, user_id) on delete set null (author_id)
);
create index idx_messages_conversation on messages (workspace_id, conversation_id, created_at desc, id desc);
create index idx_messages_author on messages (workspace_id, author_id);

-- How far each person has read. Unread is anything the visitor wrote after it.
create table conversation_reads (
  workspace_id    uuid not null,
  conversation_id uuid not null,
  user_id         uuid not null,
  read_at         timestamptz not null,
  primary key (workspace_id, conversation_id, user_id),
  constraint fk_conversation_reads_conversation foreign key (workspace_id, conversation_id) references conversations (workspace_id, id) on delete cascade,
  constraint fk_conversation_reads_user foreign key (workspace_id, user_id) references memberships (workspace_id, user_id) on delete cascade
);
create index idx_conversation_reads_user on conversation_reads (workspace_id, user_id);

grant select, insert, update (enabled, greeting, assign, revision) on chat_widgets to app_user;
grant select, update (status, snoozed_until, assignee_id, assigned_at, preview, last_message_at, revision) on conversations to app_user;
grant select, insert on messages to app_user;
grant select, insert, update (read_at) on conversation_reads to app_user;
alter table chat_widgets enable row level security;
alter table chat_widgets force row level security;
alter table conversations enable row level security;
alter table conversations force row level security;
alter table messages enable row level security;
alter table messages force row level security;
alter table conversation_reads enable row level security;
alter table conversation_reads force row level security;

create policy chat_widgets_read on chat_widgets for select to app_user
  using (workspace_id = (select app_workspace_id()) and (select app_role()) is not null);
create policy chat_widgets_insert on chat_widgets for insert to app_user
  with check (workspace_id = (select app_workspace_id()) and (select app_role()) in ('owner', 'admin'));
create policy chat_widgets_update on chat_widgets for update to app_user
  using (workspace_id = (select app_workspace_id()) and (select app_role()) in ('owner', 'admin'))
  with check (workspace_id = (select app_workspace_id()));
create policy conversations_read on conversations for select to app_user
  using (workspace_id = (select app_workspace_id()) and (select app_role()) is not null);
create policy conversations_update on conversations for update to app_user
  using (workspace_id = (select app_workspace_id()) and (select app_role()) in ('owner', 'admin', 'member'))
  with check (workspace_id = (select app_workspace_id()));
create policy messages_read on messages for select to app_user
  using (workspace_id = (select app_workspace_id()) and (select app_role()) is not null);
create policy messages_insert on messages for insert to app_user
  with check (workspace_id = (select app_workspace_id()) and (select app_role()) in ('owner', 'admin', 'member')
    and direction in ('out', 'note') and author_id = (select app_actor_id()));
create policy conversation_reads_own on conversation_reads for all to app_user
  using (workspace_id = (select app_workspace_id()) and user_id = (select app_actor_id()) and (select app_role()) is not null)
  with check (workspace_id = (select app_workspace_id()) and user_id = (select app_actor_id()) and (select app_role()) is not null);

grant select on chat_widgets, conversations, messages to auth_definer;
grant insert, update on conversations to auth_definer;
grant insert on messages to auth_definer;
create policy auth_definer_chat_widgets on chat_widgets for select to auth_definer using (true);
create policy auth_definer_conversations on conversations for all to auth_definer using (true) with check (true);
create policy auth_definer_messages on messages for select to auth_definer using (true);
create policy auth_definer_messages_insert on messages for insert to auth_definer with check (direction = 'in');

/** What a visitor's page shows before they write; null when unknown or switched off. */
create function public_chat(p_widget uuid) returns jsonb
  language sql stable security definer
  set search_path = public, pg_temp
  as $$
    select jsonb_build_object('id', c.id, 'workspaceId', c.workspace_id, 'businessName', w.name, 'greeting', c.greeting)
    from chat_widgets c join workspaces w on w.id = c.workspace_id and w.deleted_at is null
    where c.id = p_widget and c.enabled
  $$;

/**
 * One message from a visitor: into the conversation their token opens, or a new
 * one. Opens a closed or snoozed conversation again. No row when the widget is
 * off; saved is false when the message id belongs to something else.
 */
create function chat_send(p_widget uuid, p_token_hash bytea, p_conversation uuid, p_message uuid, p_body text, p_name text, p_email citext)
  returns table (conversation_id uuid, workspace_id uuid, saved boolean)
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
#variable_conflict use_column
declare
  widget chat_widgets;
  conv conversations;
  person uuid;
  at timestamptz;
begin
  select c.* into widget from chat_widgets c join workspaces w on w.id = c.workspace_id and w.deleted_at is null
    where c.id = p_widget and c.enabled;
  if not found then return; end if;
  select c.* into conv from conversations c where c.token_hash = p_token_hash and c.widget_id = p_widget for update;
  if not found then
    if widget.assign = 'in_turn' then
      -- One at a time, or two visitors at once would both go to the same person.
      perform pg_advisory_xact_lock(hashtextextended('chat_turn:' || widget.workspace_id::text, 0));
      select m.user_id into person from memberships m
        where m.workspace_id = widget.workspace_id and m.role in ('owner', 'admin', 'member')
        order by (select max(c.assigned_at) from conversations c where c.workspace_id = m.workspace_id and c.assignee_id = m.user_id) nulls first, m.user_id
        limit 1;
    end if;
    insert into conversations (id, workspace_id, channel, widget_id, token_hash, name, email, assignee_id, assigned_at)
      values (p_conversation, widget.workspace_id, 'chat', p_widget, p_token_hash, p_name, p_email, person, case when person is not null then clock_timestamp() end)
      on conflict (token_hash) do nothing;
    select c.* into strict conv from conversations c where c.token_hash = p_token_hash and c.widget_id = p_widget for update;
  end if;
  -- Under the row's lock, so times go up in the order the messages are saved.
  at := clock_timestamp();
  insert into messages (id, workspace_id, conversation_id, direction, body, created_at)
    values (p_message, conv.workspace_id, conv.id, 'in', p_body, at) on conflict (id) do nothing;
  if found then
    update conversations c set last_message_at = at, last_inbound_at = at, preview = left(regexp_replace(p_body, '\s+', ' ', 'g'), 200),
        status = 'open', snoozed_until = null, revision = c.revision + 1, name = coalesce(c.name, p_name), email = coalesce(c.email, p_email)
      where c.id = conv.id;
    saved := true;
  else
    saved := exists (select from messages m where m.id = p_message and m.conversation_id = conv.id and m.direction = 'in' and m.body = p_body);
  end if;
  conversation_id := conv.id;
  workspace_id := conv.workspace_id;
  return next;
end $$;

/** The visitor's own conversation: its last 100 messages, never the team's notes. */
create function chat_history(p_widget uuid, p_token_hash bytea) returns jsonb
  language sql stable security definer
  set search_path = public, pg_temp
  as $$
    select jsonb_build_object('id', c.id, 'email', c.email, 'messages', coalesce((
      select jsonb_agg(jsonb_build_object('id', m.id, 'mine', m.direction = 'in', 'body', m.body, 'at', m.created_at,
          'author', (select split_part(u.name, ' ', 1) from users u where u.id = m.author_id)) order by m.created_at, m.id)
      from (select * from messages m where m.workspace_id = c.workspace_id and m.conversation_id = c.id and m.direction in ('in', 'out')
            order by m.created_at desc, m.id desc limit 100) m), '[]'))
    from conversations c join chat_widgets w on w.workspace_id = c.workspace_id and w.id = c.widget_id and w.enabled
    where c.token_hash = p_token_hash and c.widget_id = p_widget
  $$;

alter function public_chat(uuid) owner to auth_definer;
alter function chat_send(uuid, bytea, uuid, uuid, text, text, citext) owner to auth_definer;
alter function chat_history(uuid, bytea) owner to auth_definer;
revoke all on function public_chat(uuid), chat_send(uuid, bytea, uuid, uuid, text, text, citext), chat_history(uuid, bytea) from public;
grant execute on function public_chat(uuid), chat_send(uuid, bytea, uuid, uuid, text, text, citext), chat_history(uuid, bytea) to app_user;
