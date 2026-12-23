-- 0062 · Campaigns (rest of ticket 37).
--
-- Up to ten messages, days apart, to everyone in a segment when it starts. The
-- worker sends as the person who started it, so row-level security applies to
-- it too. Each address gets each message once, also when two contacts share it,
-- and nobody gets another one after they opted out.

create table campaigns (
  id           uuid primary key,
  workspace_id uuid not null references workspaces (id) on delete restrict,
  name         text not null check (btrim(name) = name and name <> '' and char_length(name) <= 100),
  segment_id   uuid not null,
  -- campaignSteps in @c2b/schemas. They no longer change once it has started.
  steps        jsonb not null check (jsonb_typeof(steps) = 'array' and jsonb_array_length(steps) >= 1 and jsonb_array_length(steps) <= 10 and char_length(steps::text) <= 200000),
  status       text not null default 'draft' check (status = any (array['draft', 'scheduled', 'running', 'paused', 'done', 'stopped'])),
  -- person: someone pressed Pause. The rest is why the worker stopped.
  pause_reason text check (pause_reason = any (array['person', 'wallet_empty', 'wallet_capped', 'segment', 'channel', 'sender', 'confirm_email'])),
  starts_at    timestamptz,
  started_at   timestamptz,
  finished_at  timestamptz,
  -- The worker acts as them.
  launched_by  uuid,
  -- Who was in the segment when it started.
  people       integer not null default 0 check (people >= 0),
  -- The worker's: nobody else takes it before then, and the one left longest goes first.
  held_until   timestamptz,
  revision     integer not null default 0 check (revision >= 0),
  created_by   uuid,
  deleted_at   timestamptz,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  constraint uq_campaigns_ws_id unique (workspace_id, id),
  constraint ck_campaigns_paused check ((status = 'paused') = (pause_reason is not null)),
  constraint ck_campaigns_starts check ((status = 'draft') = (starts_at is null)),
  constraint ck_campaigns_started check (case when status = any (array['draft', 'scheduled']) then started_at is null when status = any (array['running', 'done']) then started_at is not null else true end),
  constraint ck_campaigns_finished check ((status = any (array['done', 'stopped'])) = (finished_at is not null)),
  constraint ck_campaigns_deleted check (deleted_at is null or status = any (array['draft', 'done', 'stopped'])),
  constraint fk_campaigns_segment foreign key (workspace_id, segment_id) references segments (workspace_id, id) on delete restrict,
  constraint fk_campaigns_launcher foreign key (workspace_id, launched_by) references memberships (workspace_id, user_id) on delete set null (launched_by),
  constraint fk_campaigns_creator foreign key (workspace_id, created_by) references memberships (workspace_id, user_id) on delete set null (created_by)
);
create index idx_campaigns_ws on campaigns (workspace_id, created_at desc, id desc) where deleted_at is null;
create index idx_campaigns_segment on campaigns (workspace_id, segment_id);
create index idx_campaigns_launcher on campaigns (workspace_id, launched_by);
create index idx_campaigns_creator on campaigns (workspace_id, created_by);
create index idx_campaigns_open on campaigns (held_until nulls first) where status = any (array['scheduled', 'running']);
create trigger trg_campaigns_updated before update on campaigns for each row execute function set_updated_at();

/** Where each person is in a campaign. */
create table campaign_people (
  id           uuid primary key,
  workspace_id uuid not null references workspaces (id) on delete restrict,
  campaign_id  uuid not null,
  contact_id   uuid not null,
  -- The next message, counted from 0.
  step         integer not null default 0 check (step >= 0 and step <= 10),
  due_at       timestamptz not null default now(),
  state        text not null default 'active' check (state = any (array['active', 'done', 'opted_out', 'deleted'])),
  constraint uq_campaign_people_ws_id unique (workspace_id, id),
  constraint uq_campaign_people_contact unique (workspace_id, campaign_id, contact_id),
  constraint fk_campaign_people_campaign foreign key (workspace_id, campaign_id) references campaigns (workspace_id, id) on delete cascade,
  constraint fk_campaign_people_contact foreign key (workspace_id, contact_id) references contacts (workspace_id, id) on delete cascade
);
create index idx_campaign_people_due on campaign_people (campaign_id, due_at) where state = 'active';
create index idx_campaign_people_contact on campaign_people (workspace_id, contact_id);

/** What each message did for each person: the address it went to, or why it did not. */
create table campaign_sends (
  id           uuid primary key,
  workspace_id uuid not null references workspaces (id) on delete restrict,
  campaign_id  uuid not null,
  contact_id   uuid not null,
  step         integer not null check (step >= 0 and step <= 9),
  address      text check (address <> '' and char_length(address) <= 254),
  skipped      text check (skipped = any (array['no_address', 'no_consent', 'same_address', 'blank', 'bounced'])),
  email_id     uuid,
  message_id   uuid,
  sms_id       uuid,
  created_at   timestamptz not null default now(),
  constraint uq_campaign_sends_ws_id unique (workspace_id, id),
  constraint uq_campaign_sends_contact unique (workspace_id, campaign_id, step, contact_id),
  constraint uq_campaign_sends_address unique (workspace_id, campaign_id, step, address),
  constraint ck_campaign_sends_one check ((address is null) = (skipped is not null) and num_nonnulls(email_id, message_id, sms_id) <= (case when address is null then 0 else 1 end)),
  constraint fk_campaign_sends_campaign foreign key (workspace_id, campaign_id) references campaigns (workspace_id, id) on delete cascade,
  constraint fk_campaign_sends_contact foreign key (workspace_id, contact_id) references contacts (workspace_id, id) on delete cascade,
  constraint fk_campaign_sends_email foreign key (workspace_id, email_id) references emails (workspace_id, id) on delete set null (email_id),
  constraint fk_campaign_sends_message foreign key (workspace_id, message_id) references messages (workspace_id, id) on delete set null (message_id),
  constraint fk_campaign_sends_sms foreign key (workspace_id, sms_id) references sms_messages (workspace_id, id) on delete set null (sms_id)
);
create index idx_campaign_sends_people on campaign_sends (workspace_id, contact_id);
create index idx_campaign_sends_email on campaign_sends (workspace_id, email_id) where email_id is not null;
create index idx_campaign_sends_message on campaign_sends (workspace_id, message_id) where message_id is not null;
create index idx_campaign_sends_sms on campaign_sends (workspace_id, sms_id) where sms_id is not null;

grant select, insert, update (name, segment_id, steps, status, pause_reason, starts_at, started_at, finished_at, launched_by, people, revision, deleted_at) on campaigns to app_user;
grant select, insert, update (step, due_at, state) on campaign_people to app_user;
grant select, insert on campaign_sends to app_user;
do $$
declare t text;
begin
  foreach t in array array['campaigns', 'campaign_people', 'campaign_sends'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format('grant select, insert, update, delete on %I to auth_definer', t);
    execute format('create policy auth_definer_all on %I to auth_definer using (true) with check (true)', t);
    execute format('create policy %I on %I for select to app_user using (workspace_id = (select app_workspace_id()) and (select app_role()) is not null)', t || '_read', t);
    execute format('create policy %I on %I for insert to app_user with check (workspace_id = (select app_workspace_id()) and (select app_role()) in (''owner'', ''admin''))', t || '_insert', t);
    execute format('create policy %I on %I for update to app_user using (workspace_id = (select app_workspace_id()) and (select app_role()) in (''owner'', ''admin'')) with check (workspace_id = (select app_workspace_id()))', t || '_update', t);
  end loop;
end $$;

alter table notifications drop constraint notifications_kind_check;
alter table notifications add constraint notifications_kind_check
  check (kind = any (array['task_due', 'lead_new', 'message_new', 'support_reply', 'booking_new', 'booking_moved', 'booking_cancelled', 'google_broken', 'whatsapp_alert', 'campaign_paused']));
alter table notifications drop constraint ck_notifications_about;
alter table notifications add constraint ck_notifications_about check (
  num_nonnulls(task_id, lead_id, conversation_id, booking_id) = (case when kind = any (array['support_reply', 'google_broken', 'whatsapp_alert', 'campaign_paused']) then 0 else 1 end)
  and (kind = 'task_due') = (task_id is not null) and (kind = 'lead_new') = (lead_id is not null)
  and (kind = any (array['booking_new', 'booking_moved', 'booking_cancelled'])) = (booking_id is not null));

alter table emails drop constraint emails_kind_check;
alter table emails add constraint emails_kind_check
  check (kind = any (array['invitation', 'password_reset', 'portal_link', 'document', 'booking', 'booking_reminder', 'workflow', 'billing', 'verify_email', 'campaign']));
drop policy emails_insert on emails;
create policy emails_insert on emails for insert to app_user
  with check (workspace_id = (select app_workspace_id()) and created_by = (select app_actor_id())
    and (select app_role()) in ('owner', 'admin', 'member') and (kind <> all (array['invitation', 'campaign']) or (select app_role()) in ('owner', 'admin'))
    and kind = any (array['invitation', 'portal_link', 'document', 'workflow', 'campaign']));

-- A campaign's emails wait while there is anything else to send.
drop index idx_emails_due;
create index idx_emails_due on emails ((kind = 'campaign'), next_at) where status = 'pending';

/** Takes emails that are due and holds them for two minutes, so a worker that stops half way leaves them for the next. */
create or replace function email_claim(p_limit integer)
  returns table (id uuid, workspace_id uuid, kind text, to_email text, subject text, content jsonb, optional boolean, attempt integer, business text, reply_to text)
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
#variable_conflict use_column
declare
  due uuid[];
begin
  loop
    due := array(select x.id from emails x where x.status = 'pending' and (x.kind = 'campaign') = false and x.next_at <= now() order by x.next_at limit least(p_limit, 100) for update skip locked);
    if cardinality(due) < least(p_limit, 100) then
      due := due || array(select x.id from emails x where x.status = 'pending' and (x.kind = 'campaign') = true and x.next_at <= now() order by x.next_at
        limit least(p_limit, 100) - cardinality(due) for update skip locked);
    end if;
    exit when cardinality(due) = 0;
    update emails e set status = 'suppressed', content = null where e.id = any (due) and email_stopped(e.workspace_id, e.to_email, e.optional);
    return query
      update emails e set attempts = e.attempts + 1, next_at = now() + interval '2 minutes'
        from workspaces w where e.id = any (due) and e.status = 'pending' and w.id = e.workspace_id
        returning e.id, e.workspace_id, e.kind, e.to_email::text, e.subject, e.content, e.optional, e.attempts, w.name, w.email;
    exit when found;
  end loop;
end $$;

/** Notes how a try went. A final refusal is not tried again; the rest go on for about nine hours. Too many at once is no try at all. */
create or replace function email_finish(p_id uuid, p_attempt integer, p_provider text, p_error text, p_final boolean) returns void
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  waits interval[] := array['1 minute', '5 minutes', '30 minutes', '2 hours', '6 hours'];
begin
  if p_error = 'ses 429' then
    update emails e set attempts = e.attempts - 1, last_error = p_error, next_at = now() + make_interval(secs => 5 + random() * 55)
      where e.id = p_id and e.status = 'pending' and e.attempts = p_attempt;
    return;
  end if;
  update emails e set
      status = case when p_error is null then 'sent' when p_final or e.attempts > cardinality(waits) then 'failed' else 'pending' end,
      sent_at = case when p_error is null then now() end,
      provider_id = p_provider, last_error = left(p_error, 60),
      content = case when p_error is null or p_final or e.attempts > cardinality(waits) then null else e.content end,
      next_at = case when p_error is null or p_final or e.attempts > cardinality(waits) then e.next_at else now() + waits[e.attempts] end
    where e.id = p_id and e.status = 'pending' and e.attempts = p_attempt;
end $$;

/** One campaign with something to do, held for five minutes. The one left longest goes first. */
create function campaign_claim() returns table (id uuid, workspace_id uuid, launched_by uuid)
  language sql volatile security definer
  set search_path = public, pg_temp
  as $$
    with due as (
      select c.id from campaigns c join workspaces w on w.id = c.workspace_id and w.deleted_at is null
        where c.status = any (array['scheduled', 'running']) and (c.held_until is null or c.held_until <= now())
          and case when c.status = 'scheduled' then c.starts_at <= now()
            else exists (select from campaign_people p where p.campaign_id = c.id and p.state = 'active' and p.due_at <= now())
              or not exists (select from campaign_people p where p.campaign_id = c.id and p.state = 'active') end
        order by c.held_until nulls first limit 1 for update of c skip locked
    )
    update campaigns c set held_until = now() + interval '5 minutes' from due where c.id = due.id returning c.id, c.workspace_id, c.launched_by
  $$;

/** The worker is done with it for now. */
create function campaign_release(p_id uuid) returns void
  language sql volatile security definer
  set search_path = public, pg_temp
  as $$ update campaigns c set held_until = now() where c.id = p_id $$;

/** The worker cannot go on. Tells the owners and admins, once until they have looked. */
create function campaign_halt(p_id uuid, p_reason text) returns void
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare ws uuid;
begin
  update campaigns c set status = 'paused', pause_reason = p_reason, revision = c.revision + 1
    where c.id = p_id and c.status = any (array['scheduled', 'running']) returning c.workspace_id into ws;
  if not found then return; end if;
  insert into notifications (id, workspace_id, user_id, kind)
    select gen_random_uuid(), m.workspace_id, m.user_id, 'campaign_paused' from memberships m where m.workspace_id = ws and m.role in ('owner', 'admin')
      and not exists (select from notifications n where n.workspace_id = m.workspace_id and n.user_id = m.user_id and n.kind = 'campaign_paused' and n.read_at is null);
end $$;

do $$
declare f regprocedure;
begin
  for f in select p.oid::regprocedure from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname = any (array['campaign_claim', 'campaign_release', 'campaign_halt']) loop
    execute format('revoke all on function %s from public', f);
    execute format('alter function %s owner to auth_definer', f);
    execute format('grant execute on function %s to job_runner', f);
  end loop;
end $$;
