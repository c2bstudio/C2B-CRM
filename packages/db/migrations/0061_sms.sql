-- 0061 · SMS in India, by the rules of its DLT registers (ticket 35).
--
-- Every business registers itself, its sender id and each text with a telecom
-- operator first. Here a workspace names its sender id and entity id, whoever
-- runs the server adds those at the provider (MSG91) and says so, and only then
-- can texts be added and sent. There is no free text: only registered templates.
--
-- An SMS costs money each time. The wallet pays when it is written, in the same
-- transaction, and gets the money back when it does not go out.

create table sms_senders (
  id           uuid primary key,
  workspace_id uuid not null references workspaces (id) on delete restrict,
  header       text not null check (header ~ '^([A-Z]{6}|[0-9]{6})$'),
  entity_id    text not null check (entity_id ~ '^[0-9]{10,25}$'),
  -- Set by whoever runs the server, once it is added at the provider.
  ready_at     timestamptz,
  created_by   uuid,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  constraint uq_sms_senders_ws_id unique (workspace_id, id),
  constraint uq_sms_senders_ws unique (workspace_id),
  constraint fk_sms_senders_creator foreign key (workspace_id, created_by) references memberships (workspace_id, user_id) on delete set null (created_by)
);
create index idx_sms_senders_creator on sms_senders (workspace_id, created_by);
create index idx_sms_senders_waiting on sms_senders (updated_at) where ready_at is null;
create trigger trg_sms_senders_updated before update on sms_senders for each row execute function set_updated_at();

create table sms_templates (
  id           uuid primary key,
  workspace_id uuid not null references workspaces (id) on delete restrict,
  sender_id    uuid not null,
  name         text not null check (btrim(name) <> '' and char_length(name) <= 100),
  kind         text not null check (kind = any (array['service', 'promotional'])),
  dlt_id       text not null check (dlt_id ~ '^[0-9]{10,25}$'),
  -- Its id at the provider.
  provider_id  text not null check (btrim(provider_id) <> '' and char_length(provider_id) <= 100),
  -- Word for word as registered, blanks as {#var#}.
  body         text not null check (btrim(body) <> '' and char_length(body) <= 1000),
  blanks       integer not null check (blanks >= 0 and blanks <= 20),
  created_at   timestamptz not null default now(),
  constraint uq_sms_templates_ws_id unique (workspace_id, id),
  constraint uq_sms_templates_dlt unique (workspace_id, sender_id, dlt_id),
  constraint fk_sms_templates_sender foreign key (workspace_id, sender_id) references sms_senders (workspace_id, id) on delete cascade
);

create table sms_messages (
  id           uuid primary key,
  workspace_id uuid not null references workspaces (id) on delete restrict,
  template_id  uuid,
  contact_id   uuid,
  lead_id      uuid,
  author_id    uuid,
  phone        text not null check (phone ~ '^\+91[6-9][0-9]{9}$'),
  body         text not null check (btrim(body) <> '' and char_length(body) <= 2000),
  params       text[] not null default '{}' check (cardinality(params) <= 20),
  -- What it counts as: one SMS is 160 letters, or 70 in Hindi and the like.
  parts        integer not null check (parts >= 1 and parts <= 30),
  cost_paise   bigint not null check (cost_paise > 0),
  status       text not null default 'queued' check (status = any (array['queued', 'sent', 'delivered', 'failed'])),
  error        text check (btrim(error) <> '' and char_length(error) <= 300),
  request_id   text check (char_length(request_id) <= 100),
  tries        integer not null default 0 check (tries >= 0),
  -- Which worker has it: only ever goes up, so one that comes back late changes nothing.
  lease        integer not null default 0 check (lease >= 0),
  -- MSG91 is being asked. Still so when it is due again: the worker stopped half way, and it may have gone out.
  held         boolean not null default false,
  -- Nobody knows whether it went out. Its price stays taken until the provider tells, or three days have gone by.
  unsure       boolean not null default false,
  next_at      timestamptz not null default now(),
  sent_at      timestamptz,
  created_at   timestamptz not null default now(),
  constraint uq_sms_messages_ws_id unique (workspace_id, id),
  constraint ck_sms_messages_about check (num_nonnulls(contact_id, lead_id) <= 1),
  constraint ck_sms_messages_failed check ((status = 'failed') = (error is not null)),
  constraint ck_sms_messages_unsure check (not unsure or status = 'failed'),
  constraint fk_sms_messages_template foreign key (workspace_id, template_id) references sms_templates (workspace_id, id) on delete set null (template_id),
  constraint fk_sms_messages_contact foreign key (workspace_id, contact_id) references contacts (workspace_id, id) on delete set null (contact_id),
  constraint fk_sms_messages_lead foreign key (workspace_id, lead_id) references leads (workspace_id, id) on delete set null (lead_id),
  constraint fk_sms_messages_author foreign key (workspace_id, author_id) references memberships (workspace_id, user_id) on delete set null (author_id)
);
create index idx_sms_messages_due on sms_messages (next_at) where status = 'queued';
create index idx_sms_messages_unsure on sms_messages (next_at) where unsure;
create index idx_sms_messages_ws on sms_messages (workspace_id, created_at desc, id desc);
create index idx_sms_messages_contact on sms_messages (workspace_id, contact_id, created_at desc, id desc) where contact_id is not null;
create index idx_sms_messages_lead on sms_messages (workspace_id, lead_id, created_at desc, id desc) where lead_id is not null;
create index idx_sms_messages_template on sms_messages (workspace_id, template_id);
create index idx_sms_messages_author on sms_messages (workspace_id, author_id);
create index idx_sms_messages_phone on sms_messages (phone, created_at desc);

grant select on sms_senders, sms_templates, sms_messages to app_user;
grant insert, delete on sms_templates to app_user;
grant insert (id, workspace_id, template_id, contact_id, lead_id, author_id, phone, body, params, parts, cost_paise, next_at, created_at) on sms_messages to app_user;
do $$
declare t text;
begin
  foreach t in array array['sms_senders', 'sms_templates', 'sms_messages'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format('grant select, insert, update, delete on %I to auth_definer', t);
    execute format('create policy auth_definer_all on %I to auth_definer using (true) with check (true)', t);
    execute format('create policy %I on %I for select to app_user using (workspace_id = (select app_workspace_id()) and (select app_role()) is not null)', t || '_read', t);
  end loop;
end $$;
create policy sms_templates_insert on sms_templates for insert to app_user
  with check (workspace_id = (select app_workspace_id()) and (select app_role()) in ('owner', 'admin')
    and exists (select from sms_senders s where s.workspace_id = sms_templates.workspace_id and s.id = sms_templates.sender_id and s.ready_at is not null));
create policy sms_templates_delete on sms_templates for delete to app_user
  using (workspace_id = (select app_workspace_id()) and (select app_role()) in ('owner', 'admin'));
create policy sms_messages_insert on sms_messages for insert to app_user
  with check (workspace_id = (select app_workspace_id()) and author_id = (select app_actor_id()) and (select app_role()) in ('owner', 'admin', 'member'));

/** Names the sender id, or another one. The texts belong to the old one, so they go. Owners and admins only; null for anyone else. False when it is not the one they saw any more. */
create function sms_sender_save(p_id uuid, p_header text, p_entity text, p_seen_header text, p_seen_entity text) returns boolean
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  ws uuid := app_workspace_id();
  now_there text;
begin
  if ws is null or app_role() is null or app_role() not in ('owner', 'admin') then return null; end if;
  perform pg_advisory_xact_lock(hashtextextended('sms_sender:' || ws::text, 0));
  if exists (select from sms_senders s where s.workspace_id = ws and s.header = p_header and s.entity_id = p_entity) then return true; end if;
  select s.header || ' ' || s.entity_id into now_there from sms_senders s where s.workspace_id = ws;
  if now_there is distinct from p_seen_header || ' ' || p_seen_entity then return false; end if;
  delete from sms_templates t where t.workspace_id = ws;
  update sms_senders s set header = p_header, entity_id = p_entity, ready_at = null, created_by = app_actor_id() where s.workspace_id = ws;
  if not found then insert into sms_senders (id, workspace_id, header, entity_id, created_by) values (p_id, ws, p_header, p_entity, app_actor_id()); end if;
  return true;
end $$;

/** Sender ids that wait to be added at the provider, for the owners and admins of the workspace that runs the product; null for anyone else. */
create function sms_senders_waiting() returns jsonb
  language sql stable security definer
  set search_path = public, pg_temp
  as $$
    select coalesce((select jsonb_agg(jsonb_build_object('workspaceId', x.id, 'workspace', x.name, 'header', x.header, 'entityId', x.entity_id, 'since', x.updated_at) order by x.updated_at)
      from (select w.id, w.name, s.header, s.entity_id, s.updated_at from sms_senders s join workspaces w on w.id = s.workspace_id and w.deleted_at is null
        where s.ready_at is null order by s.updated_at limit 100) x), '[]')
    where is_operator() and app_role() in ('owner', 'admin')
  $$;

/** It is added. p_header and p_entity: what they saw, as it may have changed since. */
create function sms_sender_ready(p_workspace uuid, p_header text, p_entity text) returns boolean
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
begin
  if not is_operator() or app_role() is null or app_role() not in ('owner', 'admin') then return false; end if;
  update sms_senders s set ready_at = now() where s.workspace_id = p_workspace and s.header = p_header and s.entity_id = p_entity and s.ready_at is null;
  return found;
end $$;

/** When it may go out: advertising only from 10 in the morning to 9 in the evening. */
create function sms_time(p_kind text) returns timestamptz
  language sql stable
  set search_path = public, pg_temp
  as $$
    select case when p_kind <> 'promotional' or extract(hour from local) between 10 and 20 then now()
        when extract(hour from local) < 10 then (date_trunc('day', local) + interval '10 hours') at time zone 'Asia/Kolkata'
        else (date_trunc('day', local) + interval '34 hours') at time zone 'Asia/Kolkata' end
      from (select now() at time zone 'Asia/Kolkata' as local) x
  $$;

grant execute on function sms_time(text) to app_user, auth_definer;

/** Messages that are due, for five minutes. One that may have gone out already is not among them (sms_settle). */
create function sms_claim(p_limit integer) returns table (id uuid, lease integer, phone text, params text[], template text)
  language sql volatile security definer
  set search_path = public, pg_temp
  as $$
    with due as (
      select m.id from sms_messages m where m.status = 'queued' and not m.held and m.next_at <= now()
        -- Advertising that is tried again late waits for the morning.
        and (sms_time('promotional') <= now() or not exists (select from sms_templates t where t.workspace_id = m.workspace_id and t.id = m.template_id and t.kind = 'promotional'))
      order by m.next_at limit least(p_limit, 200) for update skip locked
    ), taken as (
      update sms_messages m set tries = m.tries + 1, lease = m.lease + 1, next_at = now() + interval '5 minutes' from due where m.id = due.id returning m.*
    )
    select h.id, h.lease, h.phone, h.params, t.provider_id from taken h left join sms_templates t on t.workspace_id = h.workspace_id and t.id = h.template_id
  $$;

/** How a try went: 'sent', 'retry', 'failed' or 'unsure'. What did not go out is paid back. */
create function sms_done(p_id uuid, p_lease integer, p_result text, p_request text, p_error text) returns void
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  waits interval[] := array['1 minute', '5 minutes', '30 minutes', '2 hours'];
  tried integer;
  over boolean;
begin
  select m.tries into tried from sms_messages m where m.id = p_id and m.status = 'queued' and m.lease = p_lease for update;
  if not found then return; end if;
  over := p_result = any (array['failed', 'unsure']) or p_result = 'retry' and tried > cardinality(waits);
  update sms_messages m set held = false, unsure = p_result = 'unsure',
      status = case when p_result = 'sent' then 'sent' when over then 'failed' else 'queued' end,
      sent_at = case when p_result = 'sent' then now() end, request_id = coalesce(p_request, m.request_id),
      error = case when over then left(coalesce(nullif(btrim(p_error), ''), 'It could not be sent.'), 300) end,
      next_at = case when p_result = 'retry' and not over then now() + waits[tried] else m.next_at end
    where m.id = p_id;
  if over and p_result <> 'unsure' then perform wallet_return('sms', 'sms:' || p_id); end if;
end $$;

/**
 * The provider tells how far one got: 'sent', 'delivered', 'failed', or 'rejected' when it
 * never left and so cost nothing. It only goes forward. p_blocked: the number wants no SMS at all.
 */
create function sms_told(p_token bytea, p_id uuid, p_phone text, p_status text, p_error text, p_blocked boolean) returns void
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  m sms_messages;
begin
  perform provider_proven('msg91', p_token);
  select * into m from sms_messages x where x.id = p_id and x.phone = p_phone for update;
  if not found then return; end if;
  if p_blocked then perform consent_note(m.workspace_id, 'sms', m.phone, 'out', 'provider'); end if;
  if m.status = 'delivered' or m.status = 'failed' and p_status <> 'delivered' and not m.unsure then return; end if;
  update sms_messages x set unsure = false,
      status = case p_status when 'rejected' then 'failed' else p_status end, sent_at = coalesce(x.sent_at, now()),
      error = case when p_status = any (array['failed', 'rejected']) then left(coalesce(nullif(btrim(p_error), ''), 'It was not delivered.'), 300) end
    where x.id = m.id;
  if p_status = 'rejected' then perform wallet_return('sms', 'sms:' || p_id); end if;
end $$;

/** Pays back what may have gone out, once the provider has said nothing about it for three days. */
create function sms_unsure_back() returns void
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  gone uuid;
begin
  for gone in update sms_messages m set unsure = false
      where m.id in (select x.id from sms_messages x where x.unsure and x.next_at < now() - interval '3 days' order by x.next_at limit 100 for update skip locked) returning m.id loop
    perform wallet_return('sms', 'sms:' || gone);
  end loop;
end $$;

/**
 * Someone wrote STOP to the number we all share: it counts for everyone who sent them something in the last 90 days.
 * One that was cancelled counts too: we cannot always tell that it never left, and a no too many does less harm.
 * There is no such thing for START: we are not told when it was written, so an old one could take back a newer STOP.
 */
create function sms_stop(p_token bytea, p_phone text) returns integer
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  ws uuid;
  n integer := 0;
begin
  perform provider_proven('msg91', p_token);
  for ws in select distinct m.workspace_id from sms_messages m where m.phone = p_phone and m.created_at > now() - interval '90 days' loop
    perform consent_note(ws, 'sms', p_phone, 'out', 'person');
    n := n + 1;
  end loop;
  return n;
end $$;

do $$
declare
  f regprocedure;
  n name;
  app name[] := array['sms_sender_save', 'sms_senders_waiting', 'sms_sender_ready', 'sms_told', 'sms_stop'];
begin
  for f, n in select p.oid::regprocedure, p.proname from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname = any (app || array['sms_claim', 'sms_done', 'sms_unsure_back']) loop
    execute format('revoke all on function %s from public', f);
    execute format('alter function %s owner to auth_definer', f);
    execute format('grant execute on function %s to %I', f, case when n = any (app) then 'app_user' else 'job_runner' end);
  end loop;
end $$;
