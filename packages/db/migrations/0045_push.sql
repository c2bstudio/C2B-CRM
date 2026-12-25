-- 0045 · Notices about new leads and chat messages, and push to phones.
--
-- A push says only that there is something new: the phone then asks the API,
-- signed in as its user, what it is. So the companies that carry pushes never
-- see a client's name.

alter table notifications
  alter column task_id drop not null,
  add column lead_id uuid,
  add column conversation_id uuid,
  add column pushed_at timestamptz,
  drop constraint notifications_kind_check,
  add constraint notifications_kind_check check (kind = any (array['task_due', 'lead_new', 'message_new'])),
  add constraint ck_notifications_about check (num_nonnulls(task_id, lead_id, conversation_id) = 1
    and (kind = 'task_due') = (task_id is not null) and (kind = 'lead_new') = (lead_id is not null)),
  add constraint fk_notifications_lead foreign key (workspace_id, lead_id) references leads (workspace_id, id) on delete cascade,
  add constraint fk_notifications_conversation foreign key (workspace_id, conversation_id) references conversations (workspace_id, id) on delete cascade;
-- An owner who is not a superuser is held to row security too, and would change nothing: lifted for this.
alter table notifications no force row level security;
update notifications set pushed_at = created_at; -- old ones are not news
alter table notifications force row level security;
create index idx_notifications_lead on notifications (workspace_id, lead_id) where lead_id is not null;
create index idx_notifications_conversation on notifications (workspace_id, conversation_id) where conversation_id is not null;
create index idx_notifications_to_push on notifications (created_at) where pushed_at is null;

-- One browser or phone of one person, in one workspace.
create table push_subscriptions (
  id            uuid primary key,
  workspace_id  uuid not null references workspaces (id) on delete restrict,
  user_id       uuid not null,
  endpoint      text not null check (endpoint ~ '^https://[^\s]+$' and char_length(endpoint) <= 1000),
  created_at    timestamptz not null default now(),
  constraint uq_push_subscriptions_ws_id unique (workspace_id, id),
  constraint uq_push_subscriptions_endpoint unique (workspace_id, user_id, endpoint),
  constraint fk_push_subscriptions_user foreign key (workspace_id, user_id) references memberships (workspace_id, user_id) on delete cascade
);
grant select, insert, delete on push_subscriptions to app_user;
alter table push_subscriptions enable row level security;
alter table push_subscriptions force row level security;
create policy push_subscriptions_read on push_subscriptions for select to app_user
  using (workspace_id = (select app_workspace_id()) and user_id = (select app_actor_id()));
create policy push_subscriptions_insert on push_subscriptions for insert to app_user
  with check (workspace_id = (select app_workspace_id()) and user_id = (select app_actor_id()) and (select app_role()) is not null);
create policy push_subscriptions_delete on push_subscriptions for delete to app_user
  using (workspace_id = (select app_workspace_id()) and user_id = (select app_actor_id()));

/**
 * Tells the person whose lead or conversation it is, or the owners and admins when it is nobody's; never the one who did it.
 * Whoever is being taken out right now is passed over: their notice would fail, and the lead or message with it.
 */
create function notify_people() returns trigger
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  person uuid;
begin
  if tg_table_name = 'leads' then
    insert into notifications (id, workspace_id, user_id, kind, lead_id)
      select gen_random_uuid(), m.workspace_id, m.user_id, 'lead_new', new.id from memberships m
      where m.workspace_id = new.workspace_id and m.user_id is distinct from app_actor_id()
        and (case when new.owner_id is not null then m.user_id = new.owner_id else m.role in ('owner', 'admin') end)
      for key share of m skip locked;
  else
    select c.assignee_id into person from conversations c where c.workspace_id = new.workspace_id and c.id = new.conversation_id;
    -- One until it is read: a chatty visitor is one notice, not twenty.
    insert into notifications (id, workspace_id, user_id, kind, conversation_id)
      select gen_random_uuid(), m.workspace_id, m.user_id, 'message_new', new.conversation_id from memberships m
      where m.workspace_id = new.workspace_id and (case when person is not null then m.user_id = person else m.role in ('owner', 'admin') end)
        and not exists (select from notifications n where n.workspace_id = m.workspace_id and n.user_id = m.user_id and n.conversation_id = new.conversation_id and n.read_at is null)
      for key share of m skip locked;
  end if;
  return null;
end $$;

/** Reading a conversation reads its notice, unless something came in after what was read. */
create function notice_read_with_conversation() returns trigger
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
begin
  -- A message that is being saved finishes first: it found the notice still open, and so made none of its own.
  perform 1 from conversations c where c.workspace_id = new.workspace_id and c.id = new.conversation_id for share;
  update notifications n set read_at = now()
    where n.workspace_id = new.workspace_id and n.user_id = new.user_id and n.conversation_id = new.conversation_id and n.read_at is null
      and not exists (select from messages m where m.workspace_id = new.workspace_id and m.conversation_id = new.conversation_id and m.direction = 'in' and m.created_at > new.read_at);
  return null;
end $$;

grant select, update (read_at, pushed_at) on notifications to auth_definer;
create policy auth_definer_notifications_read on notifications for select to auth_definer using (true);
create policy auth_definer_notifications_mark on notifications for update to auth_definer using (true) with check (true);
create index idx_push_subscriptions_endpoint on push_subscriptions (endpoint);
grant select, delete on push_subscriptions to auth_definer;
create policy auth_definer_push_read on push_subscriptions for select to auth_definer using (true);
create policy auth_definer_push_gone on push_subscriptions for delete to auth_definer using (true);
alter function notify_people() owner to auth_definer;
alter function notice_read_with_conversation() owner to auth_definer;
-- Lists brought in from a file or a sheet are not news about each row.
create trigger trg_leads_notify after insert on leads for each row when (new.import_ref is null and new.sheet_ref is null) execute function notify_people();
create trigger trg_messages_notify after insert on messages for each row when (new.direction = 'in') execute function notify_people();
create trigger trg_conversation_reads_notify after insert or update on conversation_reads for each row execute function notice_read_with_conversation();

/** Takes new notices and gives the devices to wake, each once. A push that gets lost is not sent again: the notice is still in the app. */
create function push_claim(p_limit integer) returns table (id uuid, endpoint text)
  language sql volatile security definer
  set search_path = public, pg_temp
  as $$
    with due as (
      select n.id from notifications n where n.pushed_at is null order by n.created_at limit least(p_limit, 1000) for update skip locked
    ), marked as (
      -- One that waited too long is done with, but is not passed off as pushed just now.
      update notifications n set pushed_at = case when n.created_at > now() - interval '1 hour' then now() else n.created_at end from due where n.id = due.id
      returning n.workspace_id, n.user_id, n.task_id, n.lead_id, n.read_at, n.created_at
    )
    -- One device can be on in several workspaces; it wakes once. Not for what the list of notices leaves out by now.
    select distinct on (s.endpoint) s.id, s.endpoint from marked m join workspaces w on w.id = m.workspace_id and w.deleted_at is null
        join push_subscriptions s on s.workspace_id = m.workspace_id and s.user_id = m.user_id
        left join leads l on l.workspace_id = m.workspace_id and l.id = m.lead_id left join tasks t on t.workspace_id = m.workspace_id and t.id = m.task_id
      where m.read_at is null and m.created_at > now() - interval '1 hour' and l.deleted_at is null and t.deleted_at is null
        and (t.id is null or (t.assignee_id = m.user_id and t.reminded_at is not null))
      order by s.endpoint, s.id
  $$;

/** The browser took its permission back, or the app was removed: nothing gets there from any workspace any more. */
create function push_gone(p_id uuid) returns void
  language sql volatile security definer
  set search_path = public, pg_temp
  as $$ delete from push_subscriptions s using push_subscriptions gone where gone.id = p_id and s.endpoint = gone.endpoint $$;

alter function push_claim(integer) owner to auth_definer;
alter function push_gone(uuid) owner to auth_definer;
revoke all on function notify_people(), notice_read_with_conversation(), push_claim(integer), push_gone(uuid) from public;
grant execute on function push_claim(integer), push_gone(uuid) to job_runner;
