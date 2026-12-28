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
  create_hash  bytea check (octet_length(create_hash) = 32),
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
  -- Someone who runs campaigns sent it again after the stop.
  again        boolean not null default false,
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

/** Whether a message still goes to who it was written for: they were not deleted, and still have this address or number. The old one may be someone else's by now. */
create function campaign_reaches(p_address text, p_is_email boolean, p_email text, p_phone text, p_deleted timestamptz) returns boolean
  language sql immutable
  set search_path = public, pg_temp
  as $$ select p_deleted is null and lower(p_address) is not distinct from lower(case when p_is_email then p_email else p_phone end) $$;

/** The state of the campaign a queued email, WhatsApp message or SMS is from, 'stopped' for a person deleted or with another address since; null for any other. */
create function campaign_state(p_workspace uuid, p_id uuid) returns text
  language sql stable
  set search_path = public, pg_temp
  as $$
    select case when campaign_reaches(s.address, s.email_id is not null, p.email::text, p.phone, p.deleted_at) then c.status else 'stopped' end from campaign_sends s join campaigns c on c.workspace_id = s.workspace_id and c.id = s.campaign_id
      join contacts p on p.workspace_id = s.workspace_id and p.id = s.contact_id
      where s.workspace_id = p_workspace and (s.email_id = p_id or s.message_id = p_id or s.sms_id = p_id) limit 1
  $$;

/**
 * How many more campaign emails the agency of this workspace may queue today: 500 on the free plan and while trying a bigger one,
 * 10,000 on a paid one. All workspaces share one sender, and anyone may sign up and import a list. Holds the count until the caller is done.
 */
create function campaign_mail_room() returns integer
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  agency uuid;
  allowed integer;
begin
  select a.id, case when a.plan <> 'free' or plan_of(a.id) = 'agency' and a.trial_plan is distinct from 'agency' then 10000 else 500 end into agency, allowed
    from workspaces w join agencies a on a.id = w.agency_id where w.id = app_workspace_id();
  if agency is null then return 0; end if;
  perform pg_advisory_xact_lock(hashtextextended('campaign-mail:' || agency::text, 0));
  return greatest(0, allowed - (select count(*)::int from emails e where e.workspace_id in (select w.id from workspaces w where w.agency_id = agency)
    and e.created_at > now() - interval '1 day' and e.kind = 'campaign' and e.status <> 'cancelled'));
end $$;
alter function campaign_mail_room() owner to auth_definer;
revoke all on function campaign_mail_room() from public;
grant execute on function campaign_mail_room() to app_user;

-- What is queued is looked at again when it goes: a paused campaign's waits, and
-- a stopped one's never goes. An SMS that did not go is paid back.
create or replace function email_expire() returns void
  language sql volatile security definer
  set search_path = public, pg_temp
  as $$
    update emails e set status = 'cancelled', content = null
      where e.status = 'pending' and e.next_at <= now()
        and ((e.next_at < now() - interval '3 days'
            -- What waited because its campaign was paused gets three days from when it goes on.
            and not exists (select from campaign_sends s join campaigns c on c.workspace_id = s.workspace_id and c.id = s.campaign_id
              where s.workspace_id = e.workspace_id and s.email_id = e.id and (c.status = 'paused' or c.updated_at > now() - interval '3 days'))) or (e.kind = 'password_reset' and e.created_at <= now() - interval '30 minutes')
          or (e.kind = 'verify_email' and e.created_at <= now() - interval '1 hour')
          or (e.kind = 'booking_reminder' and exists (select from bookings b where b.workspace_id = e.workspace_id and b.id = e.about_id and b.starts_at <= now()))
          or (e.kind = 'booking' and exists (select from bookings b where b.workspace_id = e.workspace_id and b.id = e.about_id and b.ends_at <= now()))
          or (e.kind = 'invitation' and e.about_id is not null
            and not exists (select from invitations i where i.workspace_id = e.workspace_id and i.id = e.about_id and i.accepted_at is null and i.expires_at > now()))
          or (e.kind = 'document' and exists (select from document_links l
            left join invoices i on i.workspace_id = l.workspace_id and i.id = l.invoice_id left join quotes q on q.workspace_id = l.workspace_id and q.id = l.quote_id
            where l.workspace_id = e.workspace_id and l.id = e.about_id and (l.revoked_at is not null or l.expires_at <= now() or i.deleted_at is not null or q.deleted_at is not null)))
          or (e.kind = 'portal_link' and e.about_id is not null
            and (not exists (select from portal_users u where u.workspace_id = e.workspace_id and u.contact_id = e.about_id and u.email = e.to_email and u.disabled_at is null and u.link_expires_at > now())
              or exists (select from emails n where n.workspace_id = e.workspace_id and n.about_id = e.about_id and n.kind = 'portal_link' and n.created_at > e.created_at)))
          or (e.kind = any (array['workflow', 'campaign']) and (exists (select from leads l where l.workspace_id = e.workspace_id and l.id in (e.about_id, e.person_id) and l.deleted_at is not null)
            or exists (select from contacts c where c.workspace_id = e.workspace_id and c.id in (e.about_id, e.person_id) and c.deleted_at is not null)))
          or exists (select from workspaces w where w.id = e.workspace_id and w.deleted_at is not null))
  $$;

create or replace function sms_claim(p_limit integer) returns table (id uuid, lease integer, phone text, params text[], template text)
  language sql volatile security definer
  set search_path = public, pg_temp
  as $$
    with due as (
      select m.id from sms_messages m where m.status = 'queued' and not m.held and m.next_at <= now() and campaign_state(m.workspace_id, m.id) is distinct from 'paused'
        -- Advertising that is tried again late waits for the morning.
        and (sms_time('promotional') <= now() or not exists (select from sms_templates t where t.workspace_id = m.workspace_id and t.id = m.template_id and t.kind = 'promotional'))
      order by m.next_at limit least(p_limit, 200) for update skip locked
    ), taken as (
      update sms_messages m set tries = m.tries + 1, lease = m.lease + 1, next_at = now() + interval '5 minutes' from due where m.id = due.id returning m.*
    )
    select h.id, h.lease, h.phone, h.params, t.provider_id from taken h left join sms_templates t on t.workspace_id = h.workspace_id and t.id = h.template_id
  $$;

-- Tries that were none. `attempts` tells who holds one, so it only ever goes up.
alter table emails add column let_go integer not null default 0 check (let_go >= 0);

/**
 * Whether one that was taken may go, asked right before MSG91 is. From a yes on it counts
 * as maybe sent. 'wait': it is someone else's by now, or its campaign is paused; it is let
 * go of, and that was no try.
 */
create function sms_may(p_id uuid, p_lease integer) returns text
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  m sms_messages;
  campaign text;
begin
  select * into m from sms_messages x where x.id = p_id and x.status = 'queued' and x.lease = p_lease and x.next_at > now() for update;
  if not found then return 'wait'; end if;
  campaign := campaign_state(m.workspace_id, m.id);
  -- One a person sent goes to who they saw as well.
  if campaign = 'stopped' or exists (select from contacts c where c.workspace_id = m.workspace_id and c.id = m.contact_id and (c.phone is distinct from m.phone or c.deleted_at is not null))
    or exists (select from leads l where l.workspace_id = m.workspace_id and l.id = m.lead_id and (l.phone is distinct from m.phone or l.deleted_at is not null)) then return 'halted'; end if;
  if exists (select from channel_consents c where c.workspace_id = m.workspace_id and c.channel = 'sms' and c.phone = m.phone and c.state = 'out') then return 'stopped'; end if;
  if m.template_id is null or exists (select from workspaces w where w.id = m.workspace_id and w.deleted_at is not null) then return 'gone'; end if;
  if campaign = 'paused' then
    update sms_messages x set tries = x.tries - 1, next_at = now() where x.id = p_id;
    return 'wait';
  end if;
  update sms_messages x set held = true where x.id = p_id;
  return 'yes';
end $$;

/** What needs no provider, so it goes on when SMS is switched off: ends what may have gone out, and pays back what a stop kept here. */
create function sms_settle(p_unsure text, p_halted text) returns void
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  kept uuid;
begin
  -- One at a time: it takes several wallets, in no order.
  if not pg_try_advisory_xact_lock(hashtextextended('sms_settle', 0)) then return; end if;
  perform sms_unsure_back();
  update sms_messages m set status = 'failed', held = false, unsure = true, error = p_unsure
    where m.id in (select x.id from sms_messages x where x.status = 'queued' and x.held and x.next_at <= now() order by x.next_at limit 100 for update skip locked);
  for kept in update sms_messages m set status = 'failed', error = p_halted
      where m.id in (select x.id from sms_messages x where x.status = 'queued' and not x.held and x.next_at <= now() and campaign_state(x.workspace_id, x.id) = 'stopped' order by x.next_at limit 100 for update skip locked) returning m.id loop
    perform wallet_return('sms', 'sms:' || kept);
  end loop;
end $$;

/** Whether one may go, asked right before Amazon is. If not it is let go of, and that was no try. */
create function email_may(p_id uuid, p_attempt integer) returns boolean
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  e emails;
begin
  select * into e from emails x where x.id = p_id and x.status = 'pending' and x.attempts = p_attempt and x.next_at > now() for update;
  if not found then return false; end if;
  if coalesce(campaign_state(e.workspace_id, e.id), '') <> all (array['paused', 'stopped']) and not email_stopped(e.workspace_id, e.to_email, e.optional) then return true; end if;
  update emails x set let_go = x.let_go + 1, next_at = now() where x.id = p_id;
  return false;
end $$;

/** Whether the campaign of a message was stopped. It is held, so a stop at this moment comes before or after. */
create function campaign_stopped(p_message uuid) returns boolean
  language sql volatile security definer
  set search_path = public, pg_temp
  as $$
    select coalesce((select k.status = 'stopped' from campaigns k where app_role() is not null and k.workspace_id = app_workspace_id()
      and k.id = (select s.campaign_id from campaign_sends s where s.workspace_id = app_workspace_id() and s.message_id = p_message) for share), false)
  $$;
/** Marks a retry after the stop as the decision of someone who runs campaigns: only that lets it go, not when it was asked. */
create function campaign_again(p_message uuid) returns void
  language sql volatile security definer
  set search_path = public, pg_temp
  as $$
    update campaign_sends s set again = true where app_role() in ('owner', 'admin') and s.workspace_id = app_workspace_id() and s.message_id = p_message
      and exists (select from campaigns k where k.workspace_id = s.workspace_id and k.id = s.campaign_id and k.status = 'stopped')
  $$;
revoke all on function campaign_stopped(uuid), campaign_again(uuid) from public;
alter function campaign_stopped(uuid) owner to auth_definer;
alter function campaign_again(uuid) owner to auth_definer;
grant execute on function campaign_stopped(uuid), campaign_again(uuid) to app_user;

create or replace function whatsapp_out_claim(p_limit integer) returns table (id uuid, workspace_id uuid, lease integer, body text, template jsonb, phone text, account_id uuid, number_id text, secret bytea,
    may text, wanted integer, files jsonb)
  language sql volatile security definer
  set search_path = public, pg_temp
  as $$
    with lost as (
      -- After a day of waiting it may no longer be true. What a campaign holds back was held by a person, who also lets it go.
      update messages m set delivery = 'failed', sending = false, error = case when m.sending then 'We do not know whether this was sent. Wait a minute before trying again.' else 'It waited for more than a day, so it was not sent.' end
        where m.id in (select x.id from messages x join conversations c on c.workspace_id = x.workspace_id and c.id = x.conversation_id and c.channel = 'whatsapp'
          where x.delivery = 'queued' and (x.sending and x.next_at <= now() or x.next_at < now() - interval '1 day' and campaign_state(x.workspace_id, x.id) is null) order by x.next_at limit 50 for update of x skip locked)
    ), due as (
      select m.id, exists (select from campaign_sends s join campaigns k on k.workspace_id = s.workspace_id and k.id = s.campaign_id join contacts p on p.workspace_id = s.workspace_id and p.id = s.contact_id
          where s.workspace_id = m.workspace_id and s.message_id = m.id and (not campaign_reaches(s.address, s.email_id is not null, p.email::text, p.phone, p.deleted_at) or (k.status = 'stopped' and not s.again))) as halted
        from messages m join conversations c on c.workspace_id = m.workspace_id and c.id = m.conversation_id and c.channel = 'whatsapp'
        left join whatsapp_accounts a on a.workspace_id = m.workspace_id
        where m.delivery = 'queued' and not m.sending and m.next_at <= now() and a.broken is not true and campaign_state(m.workspace_id, m.id) is distinct from 'paused' and not stop_waits(m.workspace_id, c.phone)
          and (m.next_at >= now() - interval '1 day' or campaign_state(m.workspace_id, m.id) is not null)
          and not exists (select from messages e where e.workspace_id = m.workspace_id and e.conversation_id = m.conversation_id and e.delivery = 'queued' and (e.created_at, e.id) < (m.created_at, m.id)
            and campaign_state(e.workspace_id, e.id) is distinct from 'paused')
        order by m.next_at limit least(p_limit, 50) for update of m skip locked
    ), taken as (
      -- One tried again is a new message at Meta: news of the old one no longer counts.
      update messages m set lease = m.lease + 1, sending = true, next_at = now() + interval '15 minutes', external_id = null from due where m.id = due.id returning m.*, due.halted
    )
    select t.id, t.workspace_id, t.lease, t.body, t.template, c.phone, a.id, a.number_id, a.secret,
        case when t.halted then 'halted' when a.id is null or exists (select from workspaces w where w.id = t.workspace_id and w.deleted_at is not null) then 'gone' when t.sent_from is distinct from a.number_id then 'moved' when t.template is null and (c.answer_until is null or c.answer_until <= now()) then 'late'
          when t.template is not null and exists (select from channel_consents o where o.workspace_id = t.workspace_id and o.channel = 'whatsapp' and o.phone = c.phone and o.state = 'out') then 'stopped' else 'yes' end,
        cardinality(t.file_ids),
        coalesce((select jsonb_agg(jsonb_build_object('id', f.id, 'copy', f.attempts, 'name', f.name, 'type', f.content_type, 'size', f.size_bytes)) from files f
          where f.workspace_id = t.workspace_id and f.id = any (t.file_ids) and f.status = 'ready' and f.deleted_at is null), '[]'::jsonb)
      from taken t join conversations c on c.workspace_id = t.workspace_id and c.id = t.conversation_id left join whatsapp_accounts a on a.workspace_id = t.workspace_id
  $$;

/** As in 0060, and its campaign still wants it. */
create or replace function whatsapp_out_still(p_id uuid, p_lease integer, p_account uuid, p_number text, p_secret bytea, p_out boolean) returns text
  language plpgsql volatile security definer
  set search_path = public, pg_temp set lock_timeout = '5s'
  as $$
declare
  a whatsapp_accounts;
  campaign text;
begin
  -- Disconnecting waits for this row, or this for it.
  select x.* into a from messages m join whatsapp_accounts x on x.workspace_id = m.workspace_id where m.id = p_id and m.lease = p_lease and m.delivery = 'queued' for share of x;
  if not found then return 'no'; end if;
  if a.number_id <> p_number then return 'moved'; end if;
  if a.id is distinct from p_account or exists (select from workspaces w where w.id = a.workspace_id and w.deleted_at is not null) then return 'no'; end if;
  if not p_out then
    -- A STOP that is still to be read. Asked before what they said, as it may be read in between.
    if (select stop_waits(m.workspace_id, c.phone) from messages m join conversations c on c.workspace_id = m.workspace_id and c.id = m.conversation_id where m.id = p_id) then return 'later'; end if;
    if a.broken or not exists (select from messages m join conversations c on c.workspace_id = m.workspace_id and c.id = m.conversation_id
        where m.id = p_id and case when m.template is null then c.answer_until > now()
          else not exists (select from channel_consents o where o.workspace_id = m.workspace_id and o.channel = 'whatsapp' and o.phone = c.phone and o.state = 'out') end) then
      return 'no';
    end if;
    -- Loading a file takes a while: its campaign may be stopped since it was taken, or the person deleted or given another number.
    select case when not campaign_reaches(s.address, s.email_id is not null, p.email::text, p.phone, p.deleted_at) or k.status = 'stopped' and not s.again then 'stopped' when k.status = 'paused' then 'paused' end into campaign
      from messages m join campaign_sends s on s.workspace_id = m.workspace_id and s.message_id = m.id join campaigns k on k.workspace_id = s.workspace_id and k.id = s.campaign_id
        join contacts p on p.workspace_id = s.workspace_id and p.id = s.contact_id where m.id = p_id;
    if campaign = 'stopped' then return 'no'; end if;
    -- Paused, or connected again with another token: it goes later, with what counts then.
    if campaign = 'paused' or a.secret is distinct from p_secret then return 'later'; end if;
  end if;
  perform account_call(a.workspace_id, a.id, p_id, 'whatsapp', p_lease::text);
  return 'yes';
end $$;

/** Takes emails that are due and holds them for two minutes, so a worker that stops half way leaves them for the next. Sign-in emails first, then each workspace in turn. */
create function email_claim(p_limit integer, p_campaigns boolean)
  returns table (id uuid, workspace_id uuid, kind text, to_email text, subject text, content jsonb, optional boolean, attempt integer, business text, reply_to text)
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
#variable_conflict use_column
declare
  due uuid[];
begin
  loop
    due := array(select x.id from emails x join (select q.id, q.kind = any (array['password_reset', 'verify_email']) as first, row_number() over (partition by q.workspace_id order by q.next_at) as turn
        from emails q where q.status = 'pending' and (q.kind = 'campaign') = false and q.next_at <= now()) w on w.id = x.id
      where x.status = 'pending' and x.next_at <= now() order by w.first desc, w.turn, x.next_at limit least(p_limit, 100) for update of x skip locked);
    if p_campaigns and cardinality(due) < least(p_limit, 100) then
      due := due || array(select x.id from emails x join (select q.id, q.kind = any (array['password_reset', 'verify_email']) as first, row_number() over (partition by q.workspace_id order by q.next_at) as turn
        from emails q where q.status = 'pending' and (q.kind = 'campaign') = true and q.next_at <= now()
          and campaign_state(q.workspace_id, q.id) is distinct from 'paused') w on w.id = x.id
      where x.status = 'pending' and x.next_at <= now() order by w.first desc, w.turn, x.next_at limit least(p_limit, 100) - cardinality(due) for update of x skip locked);
    end if;
    exit when cardinality(due) = 0;
    update emails e set status = 'cancelled', content = null where e.id = any (due) and e.kind = 'campaign' and campaign_state(e.workspace_id, e.id) = 'stopped';
    update emails e set status = 'suppressed', content = null where e.id = any (due) and e.kind <> all (array['password_reset', 'verify_email', 'billing']) and email_stopped(e.workspace_id, e.to_email, e.optional);
    return query
      update emails e set attempts = e.attempts + 1, next_at = now() + interval '2 minutes'
        from workspaces w where e.id = any (due) and e.status = 'pending' and w.id = e.workspace_id
        returning e.id, e.workspace_id, e.kind, e.to_email::text, e.subject, e.content, e.optional, e.attempts, w.name, w.email;
    exit when found;
  end loop;
end $$;
-- A worker from before campaigns asks this way. It gets none of them, as it would not look at a pause or a stop before sending.
create or replace function email_claim(p_limit integer)
  returns table (id uuid, workspace_id uuid, kind text, to_email text, subject text, content jsonb, optional boolean, attempt integer, business text, reply_to text)
  language sql volatile security definer
  set search_path = public, pg_temp
  as $$ select c.id, c.workspace_id, c.kind, c.to_email, c.subject, c.content, c.optional, c.attempt, c.business, c.reply_to from email_claim(p_limit, false) c $$;

/** Notes how a try went. A final refusal is not tried again; the rest go on for about nine hours. Too many at once is no try at all. */
create or replace function email_finish(p_id uuid, p_attempt integer, p_provider text, p_error text, p_final boolean) returns void
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  waits interval[] := array['1 minute', '5 minutes', '30 minutes', '2 hours', '6 hours'];
begin
  if p_error = 'ses 429' then
    update emails e set let_go = e.let_go + 1, last_error = p_error, next_at = now() + make_interval(secs => 5 + random() * 55)
      where e.id = p_id and e.status = 'pending' and e.attempts = p_attempt;
    return;
  end if;
  update emails e set
      status = case when p_error is null then 'sent' when p_final or e.attempts - e.let_go > cardinality(waits) then 'failed' else 'pending' end,
      sent_at = case when p_error is null then now() end,
      provider_id = p_provider, last_error = left(p_error, 60),
      content = case when p_error is null or p_final or e.attempts - e.let_go > cardinality(waits) then null else e.content end,
      next_at = case when p_error is null or p_final or e.attempts - e.let_go > cardinality(waits) then e.next_at else now() + waits[e.attempts - e.let_go] end
    where e.id = p_id and e.status = 'pending' and e.attempts = p_attempt;
end $$;

/** One campaign with something to do, held for five minutes. The one left longest goes first. */
create function campaign_claim() returns table (id uuid, workspace_id uuid, launched_by uuid, revision integer, held text)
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
    update campaigns c set held_until = now() + interval '5 minutes' from due where c.id = due.id returning c.id, c.workspace_id, c.launched_by, c.revision, c.held_until::text
  $$;

/** The worker is done with it for now, or for p_minutes when there was nothing to do. p_held: as it was taken, so that a slow one does not let go of another's. */
create function campaign_release(p_id uuid, p_held text, p_minutes integer) returns void
  language sql volatile security definer
  set search_path = public, pg_temp
  as $$ update campaigns c set held_until = now() + make_interval(mins => p_minutes) where c.id = p_id and c.held_until = p_held::timestamptz $$;

/** The worker cannot go on. Tells the owners and admins, once until they have looked. p_revision: as it was taken; someone who acted on it since is not overruled. */
create function campaign_halt(p_id uuid, p_reason text, p_revision integer) returns void
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare ws uuid;
begin
  update campaigns c set status = 'paused', pause_reason = p_reason, revision = c.revision + 1
    where c.id = p_id and c.revision = p_revision and c.status = any (array['scheduled', 'running']) returning c.workspace_id into ws;
  if not found then return; end if;
  insert into notifications (id, workspace_id, user_id, kind)
    select gen_random_uuid(), m.workspace_id, m.user_id, 'campaign_paused' from memberships m where m.workspace_id = ws and m.role in ('owner', 'admin')
      and not exists (select from notifications n where n.workspace_id = m.workspace_id and n.user_id = m.user_id and n.kind = 'campaign_paused' and n.read_at is null)
    for key share of m skip locked;
end $$;

do $$
declare f regprocedure;
begin
  for f in select p.oid::regprocedure from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname = any (array['campaign_claim', 'campaign_release', 'campaign_halt', 'sms_may', 'sms_settle', 'email_may', 'email_claim']) loop
    execute format('revoke all on function %s from public', f);
    execute format('alter function %s owner to auth_definer', f);
    execute format('grant execute on function %s to job_runner', f);
  end loop;
end $$;
