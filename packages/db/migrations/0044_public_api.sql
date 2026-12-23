-- 0044 · Keys for the public API, and webhooks.
--
-- A key acts as the person who made it, with the role they have now, narrowed
-- by its scopes. When they leave the workspace the key stops working.
--
-- A webhook tells another system that something happened. The change and the
-- delivery it causes are saved together, so none is lost; the worker sends
-- them. The signing secret is worked out from a server key and is not stored.

alter table api_keys
  add constraint uq_api_keys_ws_id unique (workspace_id, id),
  add constraint api_keys_name_check check (btrim(name) <> '' and name = btrim(name) and char_length(name) <= 60),
  add constraint api_keys_prefix_check check (char_length(prefix) >= 5 and char_length(prefix) <= 20),
  add constraint api_keys_key_hash_check check (key_hash ~ '^[0-9a-f]{64}$'),
  add constraint api_keys_scopes_check check (cardinality(scopes) >= 1 and cardinality(scopes) <= 40 and array_position(scopes, null) is null);
create index idx_api_keys_ws on api_keys (workspace_id, created_at desc, id desc);
create index idx_api_keys_created_by on api_keys (created_by) where created_by is not null;

revoke all on api_keys from app_user;
grant select, insert, update (revoked_at) on api_keys to app_user;
drop policy tenant_isolation on api_keys;
create policy api_keys_read on api_keys for select to app_user
  using (workspace_id = (select app_workspace_id()) and (select app_role()) in ('owner', 'admin'));
create policy api_keys_insert on api_keys for insert to app_user
  with check (workspace_id = (select app_workspace_id()) and created_by = (select app_actor_id()) and (select app_role()) in ('owner', 'admin'));
create policy api_keys_revoke on api_keys for update to app_user
  using (workspace_id = (select app_workspace_id()) and (select app_role()) in ('owner', 'admin'))
  with check (workspace_id = (select app_workspace_id()));

create function api_keys_revoke_once() returns trigger
  language plpgsql
  set search_path = public, pg_temp
  as $$
  begin
    if old.revoked_at is not null and new.revoked_at is distinct from old.revoked_at then
      raise exception 'an API key cannot be un-revoked' using errcode = 'check_violation';
    end if;
    return new;
  end
  $$;
create trigger trg_api_keys_revoke_once before update of revoked_at on api_keys
  for each row execute function api_keys_revoke_once();

/** Who a key acts as, or nothing when it is revoked or its person has left. */
create function api_key_open(p_hash text) returns table (key_id uuid, workspace_id uuid, user_id uuid, role text, scopes text[])
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
#variable_conflict use_column
begin
  return query select k.id, k.workspace_id, m.user_id, m.role, k.scopes
    from api_keys k
    join workspaces w on w.id = k.workspace_id and w.deleted_at is null
    join memberships m on m.workspace_id = k.workspace_id and m.user_id = k.created_by
    where k.key_hash = p_hash and k.revoked_at is null;
  -- At most once a minute, so a busy key does not rewrite its row on every call.
  update api_keys k set last_used_at = now()
    where k.key_hash = p_hash and k.revoked_at is null and (k.last_used_at is null or k.last_used_at < now() - interval '1 minute');
end $$;
grant select, update (last_used_at) on api_keys to auth_definer;
create policy auth_definer_api_keys_read on api_keys for select to auth_definer using (true);
create policy auth_definer_api_keys_used on api_keys for update to auth_definer using (true) with check (true);
alter function api_key_open(text) owner to auth_definer;
revoke all on function api_key_open(text) from public;
grant execute on function api_key_open(text) to app_user;

/** A person who leaves takes their keys with them: coming back later does not bring the keys back. */
create function revoke_keys_of_leaver() returns trigger
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
begin
  update api_keys k set revoked_at = now() where k.workspace_id = old.workspace_id and k.created_by = old.user_id and k.revoked_at is null;
  return null;
end $$;
grant update (revoked_at) on api_keys to auth_definer;
alter function revoke_keys_of_leaver() owner to auth_definer;
revoke all on function revoke_keys_of_leaver() from public;
create trigger trg_memberships_revoke_keys after delete on memberships for each row execute function revoke_keys_of_leaver();

-- Webhooks ----------------------------------------------------------------------

create table webhooks (
  id             uuid primary key,
  workspace_id   uuid not null references workspaces (id) on delete restrict,
  url            text not null check (url ~ '^https://[^\s]+$' and char_length(url) <= 500),
  events         text[] not null check (cardinality(events) >= 1 and cardinality(events) <= 40 and array_position(events, null) is null),
  active         boolean not null default true,
  -- Turned off by itself, after a day of nothing but failures.
  gave_up_at     timestamptz,
  failing_since  timestamptz,
  -- A new secret is a new number; the secret itself is never here.
  secret_version integer not null default 1 check (secret_version >= 1),
  created_by     uuid,
  create_hash    bytea not null check (octet_length(create_hash) = 32),
  revision       integer not null default 0 check (revision >= 0),
  deleted_at     timestamptz,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  constraint uq_webhooks_ws_id unique (workspace_id, id),
  constraint ck_webhooks_gave_up check (gave_up_at is null or not active),
  constraint fk_webhooks_created_by foreign key (workspace_id, created_by)
    references memberships (workspace_id, user_id) on delete set null (created_by)
);
create trigger trg_webhooks_updated before update on webhooks for each row execute function set_updated_at();
create index idx_webhooks_live on webhooks (workspace_id, created_at desc, id desc) where deleted_at is null;
create index idx_webhooks_created_by on webhooks (workspace_id, created_by) where created_by is not null;

create table webhook_deliveries (
  id           uuid primary key,
  workspace_id uuid not null references workspaces (id) on delete restrict,
  webhook_id   uuid not null,
  -- The same for every webhook that hears of it, and on every retry.
  event_id     uuid not null,
  event        text not null check (btrim(event) <> '' and char_length(event) <= 60),
  data         jsonb not null check (jsonb_typeof(data) = 'object'),
  status       text not null default 'pending' check (status = any (array['pending', 'sent', 'failed'])),
  attempts     integer not null default 0 check (attempts >= 0),
  next_at      timestamptz not null default now(),
  last_status  integer check (last_status >= 100 and last_status <= 599),
  last_error   text check (char_length(last_error) <= 60),
  sent_at      timestamptz,
  created_at   timestamptz not null default now(),
  constraint uq_webhook_deliveries_ws_id unique (workspace_id, id),
  constraint ck_webhook_deliveries_sent check ((status = 'sent') = (sent_at is not null)),
  constraint fk_webhook_deliveries_webhook foreign key (workspace_id, webhook_id) references webhooks (workspace_id, id) on delete cascade
);
create index idx_webhook_deliveries_log on webhook_deliveries (workspace_id, webhook_id, created_at desc, id desc);
create index idx_webhook_deliveries_due on webhook_deliveries (webhook_id, next_at) where status = 'pending';
create index idx_webhook_deliveries_old on webhook_deliveries (created_at);

grant select, insert, update (url, events, active, gave_up_at, failing_since, secret_version, revision, deleted_at, updated_at) on webhooks to app_user;
grant select, insert, update (status, attempts, next_at, sent_at) on webhook_deliveries to app_user;
alter table webhooks enable row level security;
alter table webhooks force row level security;
alter table webhook_deliveries enable row level security;
alter table webhook_deliveries force row level security;
create policy webhooks_read on webhooks for select to app_user
  using (workspace_id = (select app_workspace_id()) and (select app_role()) in ('owner', 'admin'));
create policy webhooks_insert on webhooks for insert to app_user
  with check (workspace_id = (select app_workspace_id()) and created_by = (select app_actor_id()) and (select app_role()) in ('owner', 'admin'));
create policy webhooks_update on webhooks for update to app_user
  using (workspace_id = (select app_workspace_id()) and (select app_role()) in ('owner', 'admin'))
  with check (workspace_id = (select app_workspace_id()));
create policy webhook_deliveries_read on webhook_deliveries for select to app_user
  using (workspace_id = (select app_workspace_id()) and (select app_role()) in ('owner', 'admin'));
-- By hand only a test can be sent; real events come from the triggers below.
create policy webhook_deliveries_test on webhook_deliveries for insert to app_user
  with check (workspace_id = (select app_workspace_id()) and event = 'ping' and (select app_role()) in ('owner', 'admin'));
create policy webhook_deliveries_again on webhook_deliveries for update to app_user
  using (workspace_id = (select app_workspace_id()) and (select app_role()) in ('owner', 'admin'))
  with check (workspace_id = (select app_workspace_id()));

grant select, update (active, gave_up_at, failing_since, revision) on webhooks to auth_definer;
grant select, insert, delete, update (status, attempts, next_at, last_status, last_error, sent_at) on webhook_deliveries to auth_definer;
create policy auth_definer_webhooks_read on webhooks for select to auth_definer using (true);
create policy auth_definer_webhooks_update on webhooks for update to auth_definer using (true) with check (true);
create policy auth_definer_webhook_deliveries on webhook_deliveries for all to auth_definer using (true) with check (true);

/** What waits for a webhook that is turned off or removed is not sent later as if it were news. */
create function webhook_stopped() returns trigger
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
begin
  update webhook_deliveries d set status = 'failed', last_error = 'turned_off'
    where d.workspace_id = new.workspace_id and d.webhook_id = new.id and d.status = 'pending';
  return null;
end $$;
alter function webhook_stopped() owner to auth_definer;
create trigger trg_webhooks_stopped after update on webhooks for each row
  when ((old.active and not new.active) or (old.deleted_at is null and new.deleted_at is not null)) execute function webhook_stopped();

/** Turns a change into one delivery for each webhook that asked for it. */
create function webhooks_on_change() returns trigger
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  name text;
  data jsonb;
  event uuid := gen_random_uuid();
begin
  case tg_table_name
    when 'leads' then
      name := case when tg_op = 'INSERT' then 'lead.created' else 'lead.status_changed' end;
      data := jsonb_build_object('id', new.id, 'name', new.name, 'email', new.email, 'phone', new.phone, 'companyName', new.company_name,
        'source', new.source, 'status', new.status, 'score', new.score, 'ownerId', new.owner_id, 'createdAt', new.created_at);
    when 'contacts' then
      name := 'contact.created';
      data := jsonb_build_object('id', new.id, 'name', new.name, 'email', new.email, 'phone', new.phone, 'companyId', new.company_id,
        'source', new.source, 'ownerId', new.owner_id, 'createdAt', new.created_at);
    when 'deals' then
      name := case when tg_op = 'INSERT' then 'deal.created' when new.status <> old.status and new.status <> 'open' then 'deal.' || new.status
        when new.stage_id <> old.stage_id then 'deal.stage_changed' end;
      data := jsonb_build_object('id', new.id, 'title', new.title, 'status', new.status, 'pipelineId', new.pipeline_id, 'stageId', new.stage_id,
        'valuePaise', new.value_paise, 'currency', new.currency, 'contactId', new.contact_id, 'companyId', new.company_id, 'ownerId', new.owner_id, 'createdAt', new.created_at);
    when 'quotes' then
      name := 'proposal.' || new.status;
      data := jsonb_build_object('id', new.id, 'number', new.number, 'title', new.title, 'status', new.status, 'contactId', new.contact_id,
        'totalPaise', new.total_paise, 'currency', new.currency, 'validUntil', new.valid_until, 'createdAt', new.created_at);
    when 'invoices' then
      name := 'invoice.' || new.status;
      data := jsonb_build_object('id', new.id, 'fy', new.fy, 'seq', new.seq, 'title', new.title, 'status', new.status, 'contactId', new.contact_id, 'projectId', new.project_id,
        'totalPaise', new.total_paise, 'currency', new.currency, 'dueOn', new.due_on, 'createdAt', new.created_at);
    when 'projects' then
      name := 'project.completed';
      data := jsonb_build_object('id', new.id, 'name', new.name, 'status', new.status, 'contactId', new.contact_id, 'createdAt', new.created_at);
    when 'tasks' then
      name := case when tg_op = 'INSERT' then 'task.created' else 'task.completed' end;
      data := jsonb_build_object('id', new.id, 'title', new.title, 'priority', new.priority, 'assigneeId', new.assignee_id, 'doneAt', new.done_at, 'createdAt', new.created_at);
    when 'messages' then
      name := 'message.received';
      data := jsonb_build_object('id', new.id, 'conversationId', new.conversation_id, 'body', new.body, 'createdAt', new.created_at);
  end case;
  if name is null then return null; end if;
  insert into webhook_deliveries (id, workspace_id, webhook_id, event_id, event, data)
    select gen_random_uuid(), h.workspace_id, h.id, event, name, data from webhooks h
    where h.workspace_id = new.workspace_id and h.active and h.deleted_at is null and name = any (h.events);
  return null;
end $$;
alter function webhooks_on_change() owner to auth_definer;
-- A file of old records brought in is not news about each of them.
create trigger trg_leads_webhooks after insert on leads for each row when (new.import_ref is null) execute function webhooks_on_change();
create trigger trg_leads_status_webhooks after update of status on leads for each row
  when (old.status is distinct from new.status and new.deleted_at is null) execute function webhooks_on_change();
create trigger trg_contacts_webhooks after insert on contacts for each row when (new.import_ref is null) execute function webhooks_on_change();
create trigger trg_deals_webhooks after insert on deals for each row execute function webhooks_on_change();
create trigger trg_deals_moved_webhooks after update of stage_id, status on deals for each row
  when ((old.stage_id <> new.stage_id or old.status <> new.status) and new.deleted_at is null) execute function webhooks_on_change();
create trigger trg_quotes_webhooks after update of status on quotes for each row
  when (old.status <> new.status and new.status <> 'draft' and new.deleted_at is null) execute function webhooks_on_change();
create trigger trg_invoices_webhooks after update of status on invoices for each row
  when (old.status <> new.status and new.status <> 'draft' and new.deleted_at is null) execute function webhooks_on_change();
create trigger trg_projects_webhooks after update of status on projects for each row
  when (old.status <> 'done' and new.status = 'done' and new.deleted_at is null) execute function webhooks_on_change();
create trigger trg_tasks_webhooks after insert on tasks for each row execute function webhooks_on_change();
create trigger trg_tasks_done_webhooks after update of done_at on tasks for each row
  when (old.done_at is null and new.done_at is not null and new.deleted_at is null) execute function webhooks_on_change();
create trigger trg_messages_webhooks after insert on messages for each row when (new.direction = 'in') execute function webhooks_on_change();

/**
 * Takes deliveries that are due and holds them for two minutes: a worker that
 * stops half way leaves them for the next. At most five a webhook, so a slow
 * address does not hold up the others.
 */
create function webhook_claim(p_limit integer)
  returns table (id uuid, webhook_id uuid, url text, secret_version integer, event_id uuid, event text, data jsonb, created_at timestamptz, attempt integer)
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
#variable_conflict use_column
begin
  return query
    with due as (
      select d.id, h.url, h.secret_version from webhooks h join workspaces w on w.id = h.workspace_id and w.deleted_at is null cross join lateral (
        select x.id, x.next_at from webhook_deliveries x where x.webhook_id = h.id and x.status = 'pending' and x.next_at <= now()
          order by x.next_at limit 5 for update skip locked) d
      where h.active and h.deleted_at is null order by d.next_at limit least(p_limit, 100)
    )
    update webhook_deliveries d set attempts = d.attempts + 1, next_at = now() + interval '2 minutes'
      from due where d.id = due.id
      returning d.id, d.webhook_id, due.url, due.secret_version, d.event_id, d.event, d.data, d.created_at, d.attempts;
end $$;

/** Notes how a delivery went. Retries go on for a bit over a day; a webhook that only failed for a day is turned off and its person told. */
create function webhook_finish(p_id uuid, p_attempt integer, p_status integer, p_error text) returns void
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  d webhook_deliveries;
  h webhooks;
  waits interval[] := array['1 minute', '5 minutes', '30 minutes', '2 hours', '5 hours', '8 hours', '10 hours'];
  ok boolean := p_error is null and p_status between 200 and 299;
  person uuid;
begin
  -- The webhook first: turning it off by hand takes its lock before its deliveries'.
  select w.* into h from webhooks w where w.id = (select x.webhook_id from webhook_deliveries x where x.id = p_id) for update;
  select x.* into d from webhook_deliveries x where x.id = p_id and x.status = 'pending' and x.attempts = p_attempt for update;
  if not found then return; end if; -- sent again or turned off meanwhile
  update webhook_deliveries x set last_status = p_status, last_error = case when not ok then left(p_error, 60) end,
      status = case when ok then 'sent' when d.attempts > cardinality(waits) then 'failed' else 'pending' end,
      sent_at = case when ok then now() end,
      next_at = case when ok or d.attempts > cardinality(waits) then x.next_at else now() + waits[d.attempts] end
    where x.id = d.id;
  if ok then
    if h.failing_since is not null then update webhooks w set failing_since = null where w.id = h.id; end if;
  elsif h.failing_since is null then
    update webhooks w set failing_since = now() where w.id = h.id;
  elsif h.active and h.failing_since < now() - interval '24 hours' then
    update webhooks w set active = false, gave_up_at = now(), revision = w.revision + 1 where w.id = h.id;
    select m.user_id into person from memberships m where m.workspace_id = h.workspace_id and (m.user_id = h.created_by or m.role = 'owner')
      order by (m.user_id = h.created_by) desc nulls last, m.created_at limit 1;
    insert into tasks (id, workspace_id, title, priority, assignee_id, due_at, create_hash)
      values (gen_random_uuid(), h.workspace_id, left('Webhook turned off after a day of failures: ' || split_part(h.url, '/', 3), 200), 'high', person, now(), sha256(d.id::text::bytea));
  end if;
end $$;

/** The log goes back 30 days. */
create function webhook_sweep() returns integer
  language sql volatile security definer
  set search_path = public, pg_temp
  as $$
    with gone as (delete from webhook_deliveries where created_at < now() - interval '30 days' returning 1) select count(*)::int from gone
  $$;

alter function webhook_claim(integer) owner to auth_definer;
alter function webhook_finish(uuid, integer, integer, text) owner to auth_definer;
alter function webhook_sweep() owner to auth_definer;
revoke all on function webhook_stopped(), webhooks_on_change(), webhook_claim(integer), webhook_finish(uuid, integer, integer, text), webhook_sweep() from public;
grant execute on function webhook_claim(integer), webhook_finish(uuid, integer, integer, text), webhook_sweep() to job_runner;
