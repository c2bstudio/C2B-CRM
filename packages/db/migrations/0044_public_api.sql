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

-- What a create was asked to make, so its id sent again with something else is
-- refused, as for contacts since 0023. Rows from before have none.
alter table leads    add column create_hash bytea check (octet_length(create_hash) = 32);
alter table quotes   add column create_hash bytea check (octet_length(create_hash) = 32);
alter table projects add column create_hash bytea check (octet_length(create_hash) = 32);
alter table invoices add column create_hash bytea check (octet_length(create_hash) = 32);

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
  -- The secrets from this one on sign too until then, so the receiver has time to change over.
  old_secret_version integer check (old_secret_version >= 1),
  old_secret_until   timestamptz,
  created_by     uuid,
  -- The key that set it up, the only one that may change it: it ends with that key, until a person saves it and makes it theirs.
  api_key_id     uuid,
  create_hash    bytea not null check (octet_length(create_hash) = 32),
  revision       integer not null default 0 check (revision >= 0),
  deleted_at     timestamptz,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  constraint uq_webhooks_ws_id unique (workspace_id, id),
  constraint ck_webhooks_gave_up check (gave_up_at is null or not active),
  constraint ck_webhooks_old_secret check ((old_secret_version is null) = (old_secret_until is null) and (old_secret_version is null or old_secret_version < secret_version)),
  constraint fk_webhooks_api_key foreign key (workspace_id, api_key_id) references api_keys (workspace_id, id) on delete set null (api_key_id),
  constraint fk_webhooks_created_by foreign key (workspace_id, created_by)
    references memberships (workspace_id, user_id) on delete set null (created_by)
);
create trigger trg_webhooks_updated before update on webhooks for each row execute function set_updated_at();
create index idx_webhooks_live on webhooks (workspace_id, created_at desc, id desc) where deleted_at is null;
create index idx_webhooks_created_by on webhooks (workspace_id, created_by) where created_by is not null;
create index idx_webhooks_api_key on webhooks (workspace_id, api_key_id) where api_key_id is not null;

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
  -- Where the last call went: the webhook may have moved since.
  sent_to      text check (char_length(sent_to) <= 500),
  -- And the secret that signed it: how it went says nothing about a newer one.
  secret_version integer check (secret_version >= 1),
  sent_at      timestamptz,
  -- Set while a call is out, new for every call: only the call that has it may say how it went.
  claim        uuid,
  created_at   timestamptz not null default now(),
  constraint uq_webhook_deliveries_ws_id unique (workspace_id, id),
  constraint ck_webhook_deliveries_sent check ((status = 'sent') = (sent_at is not null)),
  constraint fk_webhook_deliveries_webhook foreign key (workspace_id, webhook_id) references webhooks (workspace_id, id) on delete cascade
);
create index idx_webhook_deliveries_log on webhook_deliveries (workspace_id, webhook_id, created_at desc, id desc);
create index idx_webhook_deliveries_due on webhook_deliveries (webhook_id, next_at) where status = 'pending';
create index idx_webhook_deliveries_old on webhook_deliveries (created_at);
create index idx_webhook_deliveries_out on webhook_deliveries (webhook_id) where claim is not null;

grant select, insert, update (url, events, active, gave_up_at, failing_since, secret_version, old_secret_version, old_secret_until, api_key_id, revision, deleted_at, updated_at) on webhooks to app_user;
grant select, insert, update (status, attempts, next_at, sent_at, claim) on webhook_deliveries to app_user;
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
grant select, insert, delete, update (status, attempts, next_at, last_status, last_error, sent_to, secret_version, sent_at, claim) on webhook_deliveries to auth_definer;
create policy auth_definer_webhooks_read on webhooks for select to auth_definer using (true);
create policy auth_definer_webhooks_update on webhooks for update to auth_definer using (true) with check (true);
create policy auth_definer_webhook_deliveries on webhook_deliveries for all to auth_definer using (true) with check (true);

/**
 * What waits for a webhook that is turned off or removed is not sent later as
 * if it were news, and what waits for one address never goes to another: who
 * changes the address may not be allowed to read it. A call that is out right
 * now may have arrived, so it counts as unknown until it reports. One that was
 * tried before keeps the reason it failed.
 */
create function webhook_stopped() returns trigger
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
begin
  update webhook_deliveries d set status = 'failed',
      last_error = case when d.claim is not null then 'unknown' when d.last_error is not null then d.last_error when new.active and new.deleted_at is null then 'moved' else 'turned_off' end
    where d.workspace_id = new.workspace_id and d.webhook_id = new.id and d.status = 'pending';
  return null;
end $$;
alter function webhook_stopped() owner to auth_definer;
create trigger trg_webhooks_stopped after update on webhooks for each row
  when ((old.active and not new.active) or (old.deleted_at is null and new.deleted_at is not null) or old.url <> new.url) execute function webhook_stopped();

/**
 * A key takes along the webhooks it set up when it is revoked, when its person
 * leaves, and when they may no longer manage webhooks: they would go on sending
 * what nobody answers for. Several are always locked in the order of their ids.
 */
create function webhooks_off_with_key() returns trigger
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  keys uuid[];
begin
  if tg_table_name = 'api_keys' then
    keys := array[new.id];
  else
    keys := array(select k.id from api_keys k where k.workspace_id = new.workspace_id and k.created_by = new.user_id);
  end if;
  perform 1 from webhooks h where h.workspace_id = new.workspace_id and h.api_key_id = any (keys) order by h.id for update;
  update webhooks h set active = false, revision = h.revision + 1
    where h.workspace_id = new.workspace_id and h.api_key_id = any (keys) and h.active and h.deleted_at is null;
  return null;
end $$;
alter function webhooks_off_with_key() owner to auth_definer;
revoke all on function webhooks_off_with_key() from public;
create trigger trg_api_keys_webhooks after update of revoked_at on api_keys for each row
  when (old.revoked_at is null and new.revoked_at is not null) execute function webhooks_off_with_key();
/** Someone who leaves takes several keys along, and their own webhooks lose their name: all of those rows are locked first, in one order. */
create function lock_webhooks_of_leaver() returns trigger
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  keys uuid[] := array(select k.id from api_keys k where k.workspace_id = old.workspace_id and k.created_by = old.user_id order by k.id for update);
begin
  perform 1 from webhooks h where h.workspace_id = old.workspace_id and (h.created_by = old.user_id or h.api_key_id = any (keys)) order by h.id for update;
  return old;
end $$;
alter function lock_webhooks_of_leaver() owner to auth_definer;
revoke all on function lock_webhooks_of_leaver() from public;
create trigger trg_memberships_lock_webhooks before delete on memberships for each row execute function lock_webhooks_of_leaver();
create trigger trg_memberships_webhooks after update of role on memberships for each row
  when (old.role in ('owner', 'admin') and new.role not in ('owner', 'admin')) execute function webhooks_off_with_key();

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
  -- Held until this is saved: a webhook moved or turned off meanwhile waits, and then finds this one to cancel.
  insert into webhook_deliveries (id, workspace_id, webhook_id, event_id, event, data)
    select gen_random_uuid(), h.workspace_id, h.id, event, name, data from webhooks h
    where h.workspace_id = new.workspace_id and h.active and h.deleted_at is null and name = any (h.events) order by h.id for share of h;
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
  returns table (id uuid, webhook_id uuid, event_id uuid, event text, data jsonb, created_at timestamptz, claim uuid)
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
#variable_conflict use_column
begin
  return query
    with due as (
      select d.id from webhooks h join workspaces w on w.id = h.workspace_id and w.deleted_at is null cross join lateral (
        select x.id, x.next_at from webhook_deliveries x where x.webhook_id = h.id and x.status = 'pending' and x.next_at <= now()
          order by x.next_at limit 5 for update skip locked) d
      where h.active and h.deleted_at is null order by d.next_at limit least(p_limit, 100)
    )
    update webhook_deliveries d set attempts = d.attempts + 1, next_at = now() + interval '2 minutes', claim = gen_random_uuid()
      from due where d.id = due.id
      returning d.id, d.webhook_id, d.event_id, d.event, d.data, d.created_at, d.claim;
end $$;

/**
 * Asked right before a call: where it goes and which secret signs it, as they
 * are now. Nothing when the webhook was stopped or moved since it was taken;
 * that call was never made, and the log says so. Nothing for a workspace that
 * was deleted meanwhile either, nor when the hold on it ends before the call
 * would: until a call is over its claim stands, and who changes the webhook can wait for it.
 */
create function webhook_call(p_id uuid, p_claim uuid) returns table (url text, secret_version integer, old_version integer)
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
#variable_conflict use_column
begin
  return query update webhook_deliveries d set sent_to = h.url, secret_version = h.secret_version, last_status = null, last_error = null
      from webhooks h join workspaces w on w.id = h.workspace_id and w.deleted_at is null
    where h.workspace_id = d.workspace_id and h.id = d.webhook_id and d.id = p_id and d.claim = p_claim and d.status = 'pending' and h.active and h.deleted_at is null and d.next_at > now() + interval '20 seconds'
    returning h.url, h.secret_version, case when h.old_secret_until > now() then h.old_secret_version end;
  if not found then
    update webhook_deliveries d set claim = null, last_error = case when h.active and h.deleted_at is null then 'moved' else 'turned_off' end
      from webhooks h where d.id = p_id and d.claim = p_claim and d.status = 'failed' and h.workspace_id = d.workspace_id and h.id = d.webhook_id;
  end if;
end $$;

/** Notes how a delivery went. Retries go on for a bit over a day; a webhook that only failed for a day is turned off and its person told. */
create function webhook_finish(p_id uuid, p_claim uuid, p_status integer, p_error text) returns void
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
  -- About to give up, which makes a task. That holds its person and the workspace's other webhooks, so those locks come
  -- before this webhook's: removing a member and another call giving up take them in that order too.
  if not ok and exists (select from webhook_deliveries x join webhooks w on w.id = x.webhook_id where x.id = p_id and w.active and w.failing_since < now() - interval '24 hours') then
    perform pg_advisory_xact_lock(hashtextextended('webhook_finish:' || x.workspace_id::text, 0)) from webhook_deliveries x where x.id = p_id;
    for i in 1..2 loop -- looked at again under the lock: the first may have left meanwhile
      select m.user_id into person from webhook_deliveries x join webhooks w on w.id = x.webhook_id
        join memberships m on m.workspace_id = w.workspace_id and (m.user_id = w.created_by or m.role = 'owner')
        where x.id = p_id order by (m.user_id = w.created_by) desc nulls last, m.created_at limit 1;
      perform member_lock(person);
    end loop;
    -- Nobody rather than someone who left while we waited.
    person := (select m.user_id from webhook_deliveries x join memberships m on m.workspace_id = x.workspace_id where x.id = p_id and m.user_id = person);
    perform 1 from webhooks w where w.workspace_id = (select x.workspace_id from webhook_deliveries x where x.id = p_id) and w.deleted_at is null order by w.id for update;
  end if;
  -- The webhook first: turning it off by hand takes its lock before its deliveries'.
  select w.* into h from webhooks w where w.id = (select x.webhook_id from webhook_deliveries x where x.id = p_id) for update;
  select x.* into d from webhook_deliveries x where x.id = p_id and x.claim = p_claim for update;
  if not found then return; end if; -- sent again meanwhile
  if d.status <> 'pending' then
    -- Turned off or moved while this call was out: the log tells what came of it, and it says nothing about the webhook as it is now.
    update webhook_deliveries x set status = case when ok then 'sent' else x.status end, sent_at = case when ok then now() end,
        last_status = p_status, last_error = case when not ok then left(p_error, 60) end, claim = null
      where x.id = d.id;
    return;
  end if;
  update webhook_deliveries x set last_status = p_status, last_error = case when not ok then left(p_error, 60) end, claim = null,
      status = case when ok then 'sent' when d.attempts > cardinality(waits) then 'failed' else 'pending' end,
      sent_at = case when ok then now() end,
      next_at = case when ok or d.attempts > cardinality(waits) then x.next_at else now() + waits[d.attempts] end
    where x.id = d.id;
  if d.secret_version is distinct from h.secret_version then return; end if; -- signed with an older secret
  if ok then
    if h.failing_since is not null then update webhooks w set failing_since = null where w.id = h.id; end if;
  elsif h.failing_since is null then
    update webhooks w set failing_since = now() where w.id = h.id;
  elsif h.active and h.failing_since < now() - interval '24 hours' then
    update webhooks w set active = false, gave_up_at = now(), revision = w.revision + 1 where w.id = h.id;
    insert into tasks (id, workspace_id, title, priority, assignee_id, due_at, create_hash)
      values (gen_random_uuid(), h.workspace_id, left('Webhook turned off after a day of failures: ' || split_part(h.url, '/', 3), 200), 'high', person, now(), sha256(d.id::text::bytea));
  end if;
end $$;

/**
 * The calls that are out now, of one webhook or of every one that is off; or which of the given ones still are. It
 * tells only their one-time numbers, so it also answers someone who has just lost the right to read the log.
 */
create function webhook_calls_out(p_webhook uuid, p_claims uuid[]) returns setof uuid
  language sql stable security definer
  set search_path = public, pg_temp
  as $$
    select d.claim from webhook_deliveries d join webhooks h on h.workspace_id = d.workspace_id and h.id = d.webhook_id
      where d.workspace_id = app_workspace_id() and d.claim is not null and d.next_at > now()
        and case when p_claims is not null then d.claim = any (p_claims) when p_webhook is not null then h.id = p_webhook else not h.active end
  $$;

/** The log goes back 30 days, and one that was sent again stays 30 days from then. */
create function webhook_sweep() returns integer
  language sql volatile security definer
  set search_path = public, pg_temp
  as $$
    with gone as (delete from webhook_deliveries where created_at < now() - interval '30 days' and next_at < now() - interval '30 days' returning 1) select count(*)::int from gone
  $$;

alter function webhook_claim(integer) owner to auth_definer;
alter function webhook_call(uuid, uuid) owner to auth_definer;
alter function webhook_finish(uuid, uuid, integer, text) owner to auth_definer;
alter function webhook_sweep() owner to auth_definer;
alter function webhook_calls_out(uuid, uuid[]) owner to auth_definer;
revoke all on function webhook_stopped(), webhooks_on_change(), webhook_claim(integer), webhook_call(uuid, uuid), webhook_finish(uuid, uuid, integer, text), webhook_sweep(), webhook_calls_out(uuid, uuid[]) from public;
grant execute on function webhook_calls_out(uuid, uuid[]) to app_user;
grant execute on function webhook_claim(integer), webhook_call(uuid, uuid), webhook_finish(uuid, uuid, integer, text), webhook_sweep() to job_runner;
