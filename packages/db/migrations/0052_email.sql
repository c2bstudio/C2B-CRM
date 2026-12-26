-- 0052 · Email (ticket 17): what waits to be sent, addresses never to write to again, and forgotten passwords.
--
-- The API writes an email in the same transaction as what it is about; the
-- worker sends it. Its text can hold a link that lets someone in, so no role
-- but the worker's functions can read it, and it is wiped once sent or given up.

create table emails (
  id           uuid primary key,
  workspace_id uuid not null references workspaces (id) on delete restrict,
  kind         text not null check (kind = any (array['invitation', 'password_reset', 'portal_link', 'document', 'booking', 'booking_reminder', 'workflow'])),
  to_email     citext not null check (to_email::text ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' and char_length(to_email::text) <= 254),
  subject      text not null check (btrim(subject) <> '' and char_length(subject) <= 200 and subject !~ '[\r\n]'),
  content      jsonb check (jsonb_typeof(content) = 'object'),
  -- What it is about: a booking, invitation, contact, document link or workflow run.
  about_id     uuid,
  -- The lead or contact it goes to, when it is about something else of theirs (a deal, a project).
  person_id    uuid,
  -- Someone may stop these: they carry a link to do so.
  optional     boolean not null default false,
  status       text not null default 'pending' check (status = any (array['pending', 'sent', 'failed', 'suppressed', 'cancelled'])),
  attempts     integer not null default 0 check (attempts >= 0),
  next_at      timestamptz not null default now(),
  provider_id  text check (char_length(provider_id) <= 200),
  last_error   text check (char_length(last_error) <= 60),
  sent_at      timestamptz,
  created_by   uuid,
  -- The same person, kept after they leave the workspace: the daily limits count by it.
  sent_by      uuid,
  created_at   timestamptz not null default now(),
  constraint uq_emails_ws_id unique (workspace_id, id),
  constraint ck_emails_sent check ((status = 'sent') = (sent_at is not null)),
  constraint ck_emails_content check ((status = 'pending') = (content is not null)),
  constraint fk_emails_creator foreign key (workspace_id, created_by) references memberships (workspace_id, user_id) on delete set null (created_by)
);
create index idx_emails_due on emails (next_at) where status = 'pending';
create index idx_emails_ws_created on emails (workspace_id, created_at desc, id desc);
create index idx_emails_about on emails (workspace_id, about_id, created_at desc) where about_id is not null;
create index idx_emails_to on emails (to_email, created_at);
create index idx_emails_sender_day on emails (sent_by, created_at) where sent_by is not null;
create index idx_emails_creator on emails (workspace_id, created_by) where created_by is not null;
create unique index uq_emails_provider on emails (provider_id) where provider_id is not null;

create function email_sender() returns trigger
  language plpgsql
  set search_path = public, pg_temp
  as $$ begin new.sent_by := new.created_by; return new; end $$;
create trigger trg_emails_sender before insert on emails for each row execute function email_sender();

create table email_suppressions (
  id           uuid primary key,
  workspace_id uuid not null references workspaces (id) on delete restrict,
  email        citext not null check (char_length(email::text) <= 254),
  reason       text not null check (reason = any (array['bounce', 'complaint', 'unsubscribe'])),
  created_at   timestamptz not null default now(),
  constraint uq_email_suppressions_ws_id unique (workspace_id, id),
  constraint uq_email_suppressions_email unique (workspace_id, email, reason)
);

create table password_resets (
  id           uuid primary key,
  workspace_id uuid not null references workspaces (id) on delete cascade,
  user_id      uuid not null references users (id) on delete cascade,
  token_hash   text not null unique check (token_hash ~ '^[0-9a-f]{64}$'),
  expires_at   timestamptz not null,
  created_at   timestamptz not null default now(),
  constraint uq_password_resets_ws_id unique (workspace_id, id),
  constraint ck_password_resets_expiry check (expires_at > created_at and expires_at <= created_at + interval '1 hour')
);
create index idx_password_resets_user on password_resets (user_id);
create index idx_password_resets_ws on password_resets (workspace_id);

grant select (id, workspace_id, kind, to_email, subject, about_id, optional, status, attempts, next_at, last_error, sent_at, created_by, created_at) on emails to app_user;
grant insert (id, workspace_id, kind, to_email, subject, content, about_id, person_id, optional, next_at, created_by) on emails to app_user;
grant select on email_suppressions to app_user;
alter table emails enable row level security;
alter table emails force row level security;
alter table email_suppressions enable row level security;
alter table email_suppressions force row level security;
alter table password_resets enable row level security;
alter table password_resets force row level security;
create policy emails_read on emails for select to app_user
  using (workspace_id = (select app_workspace_id()) and (select app_role()) is not null);
create policy emails_insert on emails for insert to app_user
  with check (workspace_id = (select app_workspace_id()) and created_by = (select app_actor_id())
    and (select app_role()) in ('owner', 'admin', 'member') and (kind <> 'invitation' or (select app_role()) in ('owner', 'admin'))
    and kind = any (array['invitation', 'portal_link', 'document', 'workflow']));
create policy email_suppressions_read on email_suppressions for select to app_user
  using (workspace_id = (select app_workspace_id()) and (select app_role()) is not null);

grant select, insert, update, delete on emails to auth_definer;
grant select, insert on email_suppressions to auth_definer;
grant select, insert, delete on password_resets to auth_definer;
grant update (password_hash) on users to auth_definer;
create policy auth_definer_emails on emails for all to auth_definer using (true) with check (true);
create policy auth_definer_email_suppressions on email_suppressions for all to auth_definer using (true) with check (true);
create policy auth_definer_password_resets on password_resets for all to auth_definer using (true) with check (true);

/** Whether this workspace must not write to the address: a bounce or complaint stops everything, an unsubscribe only what is optional. */
create function email_stopped(p_workspace uuid, p_email citext, p_optional boolean) returns boolean
  language sql stable security definer
  set search_path = public, pg_temp
  as $$
    select exists (select from email_suppressions s where s.workspace_id = p_workspace and s.email = p_email and (p_optional or s.reason <> 'unsubscribe'))
  $$;

/** Gives up what nobody should get any more: a spent password link, an invitation that was cancelled, a document whose link was turned off, a client's link that was replaced or used, a workflow's email to someone who was deleted, a reminder of a meeting that began, email of a closed workspace, and what waited three days while email was off. */
create function email_expire() returns void
  language sql volatile security definer
  set search_path = public, pg_temp
  as $$
    update emails e set status = 'cancelled', content = null
      where e.status = 'pending' and e.next_at <= now()
        and (e.next_at < now() - interval '3 days' or (e.kind = 'password_reset' and e.created_at <= now() - interval '30 minutes')
          or (e.kind = 'booking_reminder' and exists (select from bookings b where b.workspace_id = e.workspace_id and b.id = e.about_id and b.starts_at <= now()))
          or (e.kind = 'invitation' and e.about_id is not null
            and not exists (select from invitations i where i.workspace_id = e.workspace_id and i.id = e.about_id and i.accepted_at is null and i.expires_at > now()))
          or (e.kind = 'document' and exists (select from document_links l
            left join invoices i on i.workspace_id = l.workspace_id and i.id = l.invoice_id left join quotes q on q.workspace_id = l.workspace_id and q.id = l.quote_id
            where l.workspace_id = e.workspace_id and l.id = e.about_id and (l.revoked_at is not null or l.expires_at <= now() or i.deleted_at is not null or q.deleted_at is not null)))
          or (e.kind = 'portal_link' and e.about_id is not null
            and (not exists (select from portal_users u where u.workspace_id = e.workspace_id and u.contact_id = e.about_id and u.email = e.to_email and u.disabled_at is null and u.link_expires_at > now())
              or exists (select from emails n where n.workspace_id = e.workspace_id and n.about_id = e.about_id and n.kind = 'portal_link' and n.created_at > e.created_at)))
          or (e.kind = 'workflow' and (exists (select from leads l where l.workspace_id = e.workspace_id and l.id in (e.about_id, e.person_id) and l.deleted_at is not null)
            or exists (select from contacts c where c.workspace_id = e.workspace_id and c.id in (e.about_id, e.person_id) and c.deleted_at is not null)))
          or exists (select from workspaces w where w.id = e.workspace_id and w.deleted_at is not null))
  $$;

/** Takes emails that are due and holds them for two minutes, so a worker that stops half way leaves them for the next. A forgotten password goes first, then each workspace in turn: one with much to send does not hold up the others. */
create function email_claim(p_limit integer)
  returns table (id uuid, workspace_id uuid, kind text, to_email text, subject text, content jsonb, optional boolean, attempt integer, business text, reply_to text)
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
#variable_conflict use_column
begin
  -- Mail about someone's own account (some of it from later migrations) does not depend on what a workspace's mail to them met.
  update emails e set status = 'suppressed', content = null
    where e.status = 'pending' and e.next_at <= now() and e.kind <> all (array['password_reset', 'verify_email', 'billing']) and email_stopped(e.workspace_id, e.to_email, e.optional);
  return query
    with waiting as materialized (
      select q.id, q.next_at, q.kind = any (array['password_reset', 'verify_email']) as first, row_number() over (partition by q.workspace_id order by q.next_at) as turn from emails q where q.status = 'pending' and q.next_at <= now()
    ), due as (
      select x.id from emails x join waiting q on q.id = x.id where x.status = 'pending' and x.next_at <= now()
        order by q.first desc, q.turn, q.next_at limit least(p_limit, 100) for update of x skip locked
    )
    update emails e set attempts = e.attempts + 1, next_at = now() + interval '2 minutes'
      from due, workspaces w where e.id = due.id and w.id = e.workspace_id
      returning e.id, e.workspace_id, e.kind, e.to_email::text, e.subject, e.content, e.optional, e.attempts, w.name, w.email;
end $$;

/** Notes how a try went. A final refusal is not tried again; the rest go on for about nine hours. */
create function email_finish(p_id uuid, p_attempt integer, p_provider text, p_error text, p_final boolean) returns void
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  waits interval[] := array['1 minute', '5 minutes', '30 minutes', '2 hours', '6 hours'];
begin
  update emails e set
      status = case when p_error is null then 'sent' when p_final or e.attempts > cardinality(waits) then 'failed' else 'pending' end,
      sent_at = case when p_error is null then now() end,
      provider_id = p_provider, last_error = left(p_error, 60),
      content = case when p_error is null or p_final or e.attempts > cardinality(waits) then null else e.content end,
      next_at = case when p_error is null or p_final or e.attempts > cardinality(waits) then e.next_at else now() + waits[e.attempts] end
    where e.id = p_id and e.status = 'pending' and e.attempts = p_attempt;
end $$;

/** The provider says an address bounced or its owner complained. Only an address we wrote to in that email counts. p_id is our own id, which goes out with each email: its answer, with the provider's id, may have been lost. */
create function email_feedback(p_provider text, p_email citext, p_reason text, p_id uuid default null) returns boolean
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
begin
  if p_reason not in ('bounce', 'complaint') then return false; end if;
  insert into email_suppressions (id, workspace_id, email, reason)
    select gen_random_uuid(), e.workspace_id, e.to_email, p_reason from emails e where (e.provider_id = p_provider or e.id = p_id) and e.to_email = p_email
    on conflict do nothing;
  return exists (select from emails e where (e.provider_id = p_provider or e.id = p_id) and e.to_email = p_email);
end $$;

/** The person follows the link at the foot of an email. The API has checked the link's signature. */
create function email_unsubscribe(p_id uuid) returns text
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  business text;
begin
  insert into email_suppressions (id, workspace_id, email, reason)
    select gen_random_uuid(), e.workspace_id, e.to_email, 'unsubscribe' from emails e where e.id = p_id and e.optional
    on conflict do nothing;
  select w.name into business from emails e join workspaces w on w.id = e.workspace_id where e.id = p_id and e.optional;
  return business;
end $$;

/** Also gives the visitor's own time zone, for times written in an email. */
create or replace function booking_open(p_id uuid) returns jsonb
  language sql stable security definer
  set search_path = public, pg_temp
  as $$
  select jsonb_build_object('id', b.id, 'startsAt', b.starts_at, 'endsAt', b.ends_at, 'status', b.status, 'name', b.name, 'location', p.location,
    'pageId', p.id, 'pageName', p.name, 'businessName', w.name, 'host', u.name, 'timeZone', b.time_zone)
  from bookings b join booking_pages p on p.workspace_id = b.workspace_id and p.id = b.page_id
    join workspaces w on w.id = b.workspace_id and w.deleted_at is null left join users u on u.id = b.owner_id
  where b.id = p_id
  $$;

/**
 * Queues the email about a booking as it is now, to the address it was made
 * with, and its reminder. Once a revision: a request sent twice is one email.
 * Ten a day to one address, and thirty from all workspaces together: anyone can
 * type someone else's and then move the meeting to and fro.
 */
create function booking_email(p_booking uuid, p_subject text, p_content jsonb, p_reminder_subject text, p_reminder jsonb) returns void
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  b bookings;
begin
  -- A visitor has no workspace; whoever has one reaches only its own.
  select * into b from bookings x where x.id = p_booking and (app_workspace_id() is null or x.workspace_id = app_workspace_id()) for update;
  if not found then return; end if;
  if exists (select from emails e where e.id = md5(b.id::text || '.' || b.revision)::uuid) then return; end if;
  -- Counted one at a time, also when several meetings are booked with the address at once.
  perform pg_advisory_xact_lock(hashtextextended('booking-email:' || lower(b.email::text), 0));
  if (select count(*) filter (where e.workspace_id = b.workspace_id) < 10 and count(*) < 30 from emails e
    where e.to_email = b.email and e.kind = 'booking' and e.created_at > now() - interval '1 day') then
    insert into emails (id, workspace_id, kind, to_email, subject, content, about_id)
      values (md5(b.id::text || '.' || b.revision)::uuid, b.workspace_id, 'booking', b.email, p_subject, p_content, b.id);
  end if;
  -- A meeting within a day was confirmed just now; a reminder would say the same again.
  if p_reminder is not null and b.status = 'booked' and b.starts_at > now() + interval '25 hours'
    -- Ten a day as well, counted on the day they go out.
    and (select count(*) filter (where e.workspace_id = b.workspace_id) < 10 and count(*) < 30 from emails e where e.to_email = b.email and e.kind = 'booking_reminder' and e.status in ('pending', 'sent')
      and e.next_at > b.starts_at - interval '2 days' and e.next_at < b.starts_at) then
    insert into emails (id, workspace_id, kind, to_email, subject, content, about_id, next_at)
      values (md5(b.id::text || '.' || b.revision || '.reminder')::uuid, b.workspace_id, 'booking_reminder', b.email, p_reminder_subject, p_reminder, b.id, b.starts_at - interval '24 hours') on conflict (id) do nothing;
  end if;
end $$;

/** A meeting was moved, cancelled or missed: what still waited to be said about it is no longer true. */
create function booking_emails_follow() returns trigger
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
begin
  update emails e set status = 'cancelled', content = null
    where e.workspace_id = new.workspace_id and e.about_id = new.id and e.status = 'pending';
  return null;
end $$;
create trigger trg_bookings_emails after update on bookings for each row
  when (new.status <> old.status or new.starts_at <> old.starts_at) execute function booking_emails_follow();

-- A missed meeting can start a workflow, to offer another.
alter table workflow_versions drop constraint workflow_versions_trigger_kind_check;
alter table workflow_versions add constraint workflow_versions_trigger_kind_check check (trigger_kind = any (array['lead_created', 'form_submitted', 'lead_status', 'lead_tagged', 'lead_booked', 'lead_missed',
  'contact_tagged', 'contact_missed', 'deal_stage', 'deal_won', 'quote_sent', 'project_done', 'invoice_overdue']));
create function workflows_on_missed() returns trigger
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
begin
  if new.lead_id is not null then
    perform start_workflow_runs(new.workspace_id, 'lead_missed', new.page_id::text, 'lead', new.lead_id, new.id::text);
  else
    perform start_workflow_runs(new.workspace_id, 'contact_missed', new.page_id::text, 'contact', new.contact_id, new.id::text);
  end if;
  return null;
end $$;
create trigger trg_bookings_missed after update of status on bookings for each row
  when (new.status = 'no_show' and old.status <> 'no_show') execute function workflows_on_missed();

/**
 * Someone forgot their password. Nothing comes back, so the answer is the
 * same whether the address has an account or not. Three waiting links at most.
 */
create function auth_forgot_password(p_email citext, p_token_hash text, p_reset uuid, p_id uuid, p_subject text, p_content jsonb) returns void
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  person uuid;
  workspace uuid;
begin
  select u.id into person from users u where u.email = p_email and u.deleted_at is null and u.password_hash is not null for no key update;
  if not found then return; end if;
  select m.workspace_id into workspace from memberships m join workspaces w on w.id = m.workspace_id and w.deleted_at is null
    where m.user_id = person order by m.created_at limit 1;
  if workspace is null then return; end if;
  delete from password_resets r where r.user_id = person and r.expires_at <= now();
  if (select count(*) from password_resets r where r.user_id = person) >= 3 then return; end if;
  insert into password_resets (id, workspace_id, user_id, token_hash, expires_at) values (p_reset, workspace, person, p_token_hash, now() + interval '30 minutes');
  insert into emails (id, workspace_id, kind, to_email, subject, content) values (p_id, workspace, 'password_reset', p_email, p_subject, p_content);
end $$;

/**
 * Why one more email may not go out today, or null when it may: ten a day to one address (thirty from everyone together,
 * so one stranger with a free workspace cannot use up what a business may send its own client), 200 a day written by hand,
 * 500 a day by workflows. All workspaces share one sender, and anyone may sign up or type an address into a form.
 * Counted for the workspace and for the person, who may have many or have left one; one at a time until the caller's transaction ends.
 * Meetings count their own (booking_email). With p_own only what this workspace and person sent counts: a look that sends
 * nothing must not tell what others wrote to the address.
 */
create function email_limit(p_workflow boolean, p_to citext, p_own boolean) returns text
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  ws uuid := app_workspace_id();
  me uuid := app_actor_id();
begin
  perform pg_advisory_xact_lock(hashtextextended('emails:' || ws::text, 0));
  perform pg_advisory_xact_lock(hashtextextended('emails-by:' || me::text, 0));
  perform pg_advisory_xact_lock(hashtextextended('emails-to:' || lower(p_to::text), 0));
  if (select count(*) filter (where e.workspace_id = ws or e.sent_by = me) >= 10 or (not p_own and count(*) >= 30) from emails e where e.to_email = p_to and e.created_at > now() - interval '1 day'
      and e.sent_by is not null and e.kind <> 'campaign' and (e.kind = 'workflow') = p_workflow) then return 'address'; end if;
  if greatest(
    (select count(*) from emails e where e.workspace_id = ws and e.created_at > now() - interval '1 day' and e.sent_by is not null and e.kind <> 'campaign' and (e.kind = 'workflow') = p_workflow),
    (select count(*) from emails e where e.sent_by = me and e.created_at > now() - interval '1 day' and e.kind <> 'campaign' and (e.kind = 'workflow') = p_workflow)
  ) >= (case when p_workflow then 500 else 200 end) then return 'day'; end if;
  return null;
end $$;

/** A client's link was replaced, used or turned off: an email that still waits with the old one would only disappoint. */
create function portal_link_mail_follow() returns trigger
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
begin
  update emails e set status = 'cancelled', content = null
    where e.workspace_id = new.workspace_id and e.about_id = new.contact_id and e.kind = 'portal_link' and e.status = 'pending';
  return null;
end $$;
create trigger trg_portal_users_mail after update of link_hash on portal_users for each row
  when (new.link_hash is distinct from old.link_hash) execute function portal_link_mail_follow();

/** Whether a reset link still works, before the slow password hash. */
create function auth_reset_open(p_token_hash text) returns boolean
  language sql stable security definer
  set search_path = public, pg_temp
  as $$ select exists (select from password_resets r join users u on u.id = r.user_id and u.deleted_at is null where r.token_hash = p_token_hash and r.expires_at > now()) $$;

/** Sets the new password, spends every link of the person and signs them out everywhere. Two-factor sign-in stays on. */
create function auth_reset_password(p_token_hash text, p_password_hash text, p_ip inet) returns boolean
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  person uuid;
  workspace uuid;
begin
  select r.user_id into person from password_resets r where r.token_hash = p_token_hash;
  if not found then return false; end if;
  -- The person's row first, as sign-in does; then the link again, which another tab may have spent.
  perform from users u where u.id = person and u.deleted_at is null for no key update;
  if not found then return false; end if;
  select r.workspace_id into workspace from password_resets r where r.token_hash = p_token_hash and r.expires_at > now();
  if not found then return false; end if;
  update users u set password_hash = p_password_hash where u.id = person;
  delete from password_resets r where r.user_id = person;
  update emails e set status = 'cancelled', content = null where e.kind = 'password_reset' and e.status = 'pending' and e.to_email = (select u.email from users u where u.id = person);
  delete from sessions s where s.user_id = person;
  insert into audit_logs (id, workspace_id, actor_type, actor_id, action, entity_type, entity_id, ip)
    values (gen_random_uuid(), workspace, 'user', person, 'password.reset', 'user', person, p_ip);
  return true;
end $$;

/**
 * Removing someone changes the booking pages they host or made. Those are locked before the times of the people who take
 * over their meetings (bookings_of_leaver, which runs after this one by its name): a visitor's booking takes the page first too.
 */
create function lock_pages_of_leaver() returns trigger
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
begin
  perform from booking_pages p where p.workspace_id = old.workspace_id and (p.owner_id = old.user_id or p.created_by = old.user_id) order by p.id for no key update;
  return old;
end $$;
create trigger trg_memberships_booking_pages before delete on memberships for each row execute function lock_pages_of_leaver();

/** The list of emails goes back a year; spent links go at once. */
create function email_sweep() returns integer
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  gone integer;
begin
  delete from password_resets r where r.expires_at <= now();
  delete from emails e where e.created_at < now() - interval '1 year' and e.status <> 'pending';
  get diagnostics gone = row_count;
  return gone;
end $$;

alter function email_stopped(uuid, citext, boolean) owner to auth_definer;
alter function email_expire() owner to auth_definer;
alter function email_claim(integer) owner to auth_definer;
alter function email_finish(uuid, integer, text, text, boolean) owner to auth_definer;
alter function email_limit(boolean, citext, boolean) owner to auth_definer;
alter function portal_link_mail_follow() owner to auth_definer;
alter function email_feedback(text, citext, text, uuid) owner to auth_definer;
alter function email_unsubscribe(uuid) owner to auth_definer;
alter function booking_email(uuid, text, jsonb, text, jsonb) owner to auth_definer;
alter function booking_emails_follow() owner to auth_definer;
alter function workflows_on_missed() owner to auth_definer;
alter function auth_forgot_password(citext, text, uuid, uuid, text, jsonb) owner to auth_definer;
alter function auth_reset_open(text) owner to auth_definer;
alter function auth_reset_password(text, text, inet) owner to auth_definer;
alter function email_sweep() owner to auth_definer;
alter function lock_pages_of_leaver() owner to auth_definer;
revoke all on function email_stopped(uuid, citext, boolean), email_expire(), email_claim(integer), email_finish(uuid, integer, text, text, boolean), email_feedback(text, citext, text, uuid), email_unsubscribe(uuid), email_limit(boolean, citext, boolean), portal_link_mail_follow(),
  booking_email(uuid, text, jsonb, text, jsonb), booking_emails_follow(), workflows_on_missed(), auth_forgot_password(citext, text, uuid, uuid, text, jsonb), auth_reset_open(text),
  auth_reset_password(text, text, inet), email_sweep(), lock_pages_of_leaver() from public;
grant execute on function email_expire(), email_claim(integer), email_finish(uuid, integer, text, text, boolean), email_sweep() to job_runner;
grant execute on function email_limit(boolean, citext, boolean), email_feedback(text, citext, text, uuid), email_unsubscribe(uuid), booking_email(uuid, text, jsonb, text, jsonb),
  auth_forgot_password(citext, text, uuid, uuid, text, jsonb), auth_reset_open(text), auth_reset_password(text, text, inet) to app_user;
