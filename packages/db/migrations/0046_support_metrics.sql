-- 0046 · Help inside the app, and how the product is used (tickets 32 and 38).
--
-- One workspace runs the product. Everyone else's questions arrive in its
-- inbox with their account attached, and its owners and admins see how
-- workspaces use the product: counts, names of workspaces, never their records.

-- Set by hand, once, by whoever runs the server; nobody can reach it through the app.
create table product_operator (
  only_one          boolean primary key default true check (only_one),
  workspace_id      uuid not null references workspaces (id) on delete restrict,
  -- What people waiting for an answer are told.
  reply_within_hours integer not null default 24 check (reply_within_hours >= 1 and reply_within_hours <= 168)
);
create index idx_product_operator_ws on product_operator (workspace_id);
alter table product_operator enable row level security;
alter table product_operator force row level security;
grant select on product_operator to auth_definer;
create policy auth_definer_operator on product_operator for select to auth_definer using (true);
-- Whoever runs the migrations sets it, also where that login is not a superuser and so held to row security.
create policy product_operator_setup on product_operator to current_user using (true) with check (true);

-- Who asked, when it came from inside the app. No foreign keys: they live in another workspace.
alter table conversations
  add column customer_workspace_id uuid,
  add column customer_workspace text check (btrim(customer_workspace) <> '' and char_length(customer_workspace) <= 200),
  add column customer_user_id uuid,
  add column rating text check (rating = any (array['good', 'bad'])),
  add constraint ck_conversations_customer check (num_nonnulls(customer_workspace_id, customer_workspace, customer_user_id) = any (array[0, 3]));

alter table notifications
  drop constraint notifications_kind_check,
  drop constraint ck_notifications_about,
  add constraint notifications_kind_check check (kind = any (array['task_due', 'lead_new', 'message_new', 'support_reply'])),
  add constraint ck_notifications_about check (num_nonnulls(task_id, lead_id, conversation_id) = (case when kind = 'support_reply' then 0 else 1 end)
    and (kind = 'task_due') = (task_id is not null) and (kind = 'lead_new') = (lead_id is not null));

/** Is the current workspace the one that runs the product? */
create function is_operator() returns boolean
  language sql stable security definer
  set search_path = public, pg_temp
  as $$ select exists (select from product_operator o where o.workspace_id = app_workspace_id()) $$;

/** A visitor's token is 43 characters, so none of them can open one of these. */
create function support_token() returns bytea
  language sql stable
  set search_path = public, pg_temp
  as $$ select sha256(convert_to('support:' || app_workspace_id()::text || ':' || app_actor_id()::text, 'UTF8')) $$;

/** The help chat of the person signed in; null when there is nobody to answer, or they would answer themselves. */
create function support_chat() returns jsonb
  language sql stable security definer
  set search_path = public, pg_temp
  as $$
    select jsonb_build_object('workspaceId', o.workspace_id, 'businessName', w.name, 'replyWithinHours', o.reply_within_hours,
        'rating', (select c.rating from conversations c where c.token_hash = support_token() and c.widget_id = cw.id),
        'history', chat_history(cw.id, support_token()))
    from product_operator o join workspaces w on w.id = o.workspace_id and w.deleted_at is null
      join chat_widgets cw on cw.workspace_id = o.workspace_id and cw.enabled
    where o.workspace_id <> app_workspace_id() and app_role() is not null
  $$;

/** A question from the person signed in. Who they are comes from their session, never from what they send. */
create function support_send(p_conversation uuid, p_message uuid, p_body text) returns table (conversation_id uuid, workspace_id uuid, saved boolean)
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
#variable_conflict use_column
declare
  widget uuid;
  person users;
  asking text;
begin
  select cw.id into widget from product_operator o join chat_widgets cw on cw.workspace_id = o.workspace_id and cw.enabled
    where o.workspace_id <> app_workspace_id() and app_role() is not null;
  if not found then return; end if;
  select u.* into strict person from users u where u.id = app_actor_id();
  select left(w.name, 200) into strict asking from workspaces w where w.id = app_workspace_id();
  select s.conversation_id, s.workspace_id, s.saved into conversation_id, workspace_id, saved
    from chat_send(widget, support_token(), p_conversation, p_message, p_body, nullif(btrim(left(person.name, 100)), ''), person.email) s;
  if not found then return; end if;
  update conversations c set customer_workspace_id = app_workspace_id(), customer_workspace = asking, customer_user_id = person.id
    where c.id = conversation_id and (c.customer_workspace_id is null or c.customer_workspace <> asking);
  return next;
end $$;

/**
 * What our customers ask for help stays in the inbox. A webhook for chat messages was set up for visitors of a website,
 * and sends to whoever that person chose. The first message comes before the conversation says who asked, so its token is looked at too.
 */
create function support_stays_here() returns trigger
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
begin
  if exists (select from conversations c where c.workspace_id = new.workspace_id and c.id = (new.data ->> 'conversationId')::uuid
      and (c.customer_workspace_id is not null or c.token_hash = support_token())) then return null; end if;
  return new;
end $$;

/** False when there is no conversation to rate. */
create function support_rate(p_rating text) returns uuid
  language sql volatile security definer
  set search_path = public, pg_temp
  as $$
    update conversations c set rating = p_rating, revision = c.revision + 1
      where c.token_hash = support_token() and c.customer_user_id = app_actor_id() and app_role() is not null
        and exists (select from messages m where m.workspace_id = c.workspace_id and m.conversation_id = c.id and m.direction = 'out')
      returning c.id
  $$;

/** An answer from us shows in the asker's own notices, once until read. */
create function notify_support_reply() returns trigger
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
begin
  insert into notifications (id, workspace_id, user_id, kind)
    select gen_random_uuid(), m.workspace_id, m.user_id, 'support_reply'
    from conversations c join product_operator o on o.workspace_id = c.workspace_id
      join memberships m on m.workspace_id = c.customer_workspace_id and m.user_id = c.customer_user_id
    where c.workspace_id = new.workspace_id and c.id = new.conversation_id
      and not exists (select from notifications n where n.workspace_id = m.workspace_id and n.user_id = m.user_id and n.kind = 'support_reply' and n.read_at is null)
    for key share of m; -- waits: someone who tried to leave and could not still gets it
  return null;
end $$;

grant select on audit_logs to auth_definer;
create policy auth_definer_metrics_audit on audit_logs for select to auth_definer using (true);
create index idx_audit_logs_people on audit_logs (created_at) where actor_type = 'user';

/**
 * How workspaces use the product, for the owners and admins of the one that runs it; null for anyone else.
 * Read from the audit trail, so nothing is tracked in the browser and nothing can be blocked or counted twice.
 * shortcut: worked out on each call, keep a daily table once this takes more than a second.
 */
create function product_metrics() returns jsonb
  language sql stable security definer
  set search_path = public, pg_temp
  as $$
    with ws as materialized (
      select w.id, w.name, w.created_at,
        least((select min(f.created_at) from forms f where f.workspace_id = w.id), (select min(k.created_at) from intake_keys k where k.workspace_id = w.id),
          (select min(c.created_at) from chat_widgets c where c.workspace_id = w.id)) <= w.created_at + interval '24 hours' as activated,
        exists (select from workflows f where f.workspace_id = w.id and f.live_version is not null and f.deleted_at is null) as automated,
        (select count(*)::int from memberships m where m.workspace_id = w.id) as people
      from workspaces w where w.deleted_at is null and not exists (select from product_operator o where o.workspace_id = w.id)
    ), days as materialized (
      select a.workspace_id, a.actor_id, (a.created_at at time zone 'Asia/Kolkata')::date as day, max(a.created_at) as last_at
      from audit_logs a join ws on ws.id = a.workspace_id
      where a.actor_type = 'user' and a.created_at >= now() - interval '13 weeks' group by 1, 2, 3
    ), weeks as (
      select (date_trunc('week', now() at time zone 'Asia/Kolkata'))::date - 7 * n as starts from generate_series(0, 11) n
    ), active as (
      select distinct d.workspace_id, date_trunc('week', d.day)::date as starts from days d
      group by d.workspace_id, d.actor_id, date_trunc('week', d.day) having count(*) >= 3
    ), months as (
      select (date_trunc('month', now() at time zone 'Asia/Kolkata') - make_interval(months => n))::date as starts from generate_series(0, 5) n
    )
    select jsonb_build_object(
      'workspaces', (select count(*) from ws),
      'automated', (select count(*) from ws where automated),
      'weeks', (select jsonb_agg(jsonb_build_object('starts', w.starts, 'active', (select count(*) from active a where a.starts = w.starts),
          'workspaces', (select count(*) from ws where (ws.created_at at time zone 'Asia/Kolkata')::date < w.starts + 7)) order by w.starts desc) from weeks w),
      'months', (select jsonb_agg(jsonb_build_object('starts', m.starts, 'signedUp', g.signed_up, 'activated', g.activated, 'stillActive', g.still_active) order by m.starts desc)
        from months m cross join lateral (
          select count(*) as signed_up, count(*) filter (where ws.activated) as activated,
            count(*) filter (where exists (select from days d where d.workspace_id = ws.id and d.last_at > now() - interval '7 days')) as still_active
          from ws where date_trunc('month', ws.created_at at time zone 'Asia/Kolkata')::date = m.starts) g),
      'actions', coalesce((select jsonb_agg(jsonb_build_object('action', x.action, 'times', x.times, 'workspaces', x.places) order by x.times desc, x.action)
        from (select a.action, count(*) as times, count(distinct a.workspace_id) as places from audit_logs a join ws on ws.id = a.workspace_id
          where a.actor_type = 'user' and a.created_at > now() - interval '30 days' group by a.action order by 2 desc, 1 limit 20) x), '[]'),
      'latest', coalesce((select jsonb_agg(jsonb_build_object('id', x.id, 'name', x.name, 'createdAt', x.created_at, 'people', x.people, 'activated', coalesce(x.activated, false),
          'automated', x.automated, 'lastActiveAt', x.last_at, 'activeDays', x.active_days) order by x.last_at desc nulls last, x.id)
        from (select ws.*, d.last_at, d.active_days from ws left join lateral (
            select max(d.last_at) as last_at, count(distinct d.day) filter (where d.day > (now() at time zone 'Asia/Kolkata')::date - 7) as active_days from days d where d.workspace_id = ws.id) d on true
          order by d.last_at desc nulls last, ws.id limit 100) x), '[]'))
    where is_operator() and app_role() in ('owner', 'admin')
  $$;

alter function is_operator() owner to auth_definer;
alter function support_token() owner to auth_definer;
alter function support_chat() owner to auth_definer;
alter function support_send(uuid, uuid, text) owner to auth_definer;
alter function support_rate(text) owner to auth_definer;
alter function support_stays_here() owner to auth_definer;
alter function notify_support_reply() owner to auth_definer;
alter function product_metrics() owner to auth_definer;
create trigger trg_webhook_deliveries_support before insert on webhook_deliveries for each row when (new.event = 'message.received') execute function support_stays_here();
create trigger trg_messages_support_reply after insert on messages for each row when (new.direction = 'out') execute function notify_support_reply();
revoke all on function is_operator(), support_token(), support_chat(), support_send(uuid, uuid, text), support_rate(text), support_stays_here(), notify_support_reply(), product_metrics() from public;
grant execute on function is_operator(), support_chat(), support_send(uuid, uuid, text), support_rate(text), product_metrics() to app_user;
