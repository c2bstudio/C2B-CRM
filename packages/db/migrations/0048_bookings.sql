-- 0048 · Booking pages and meetings (Phase 1, ticket 15, without Google Calendar).
--
-- A booking page offers the free times of one person; its id is public. Visitors
-- have no session, so they book, move and cancel through the functions below, the
-- only way a meeting's time is ever written. Each takes one lock per person, so
-- two visitors cannot get the same time.

create table booking_pages (
  id uuid primary key,
  workspace_id uuid not null references workspaces (id) on delete restrict,
  name text not null check (btrim(name) = name and name <> '' and char_length(name) <= 100),
  description text check (btrim(description) <> '' and char_length(description) <= 1000),
  -- Whose time it is. Someone who leaves the team leaves a page with no times.
  owner_id uuid,
  duration_min integer not null default 30 check (duration_min >= 5 and duration_min <= 480),
  buffer_min integer not null default 0 check (buffer_min >= 0 and buffer_min <= 240),
  notice_min integer not null default 240 check (notice_min >= 0 and notice_min <= 43200),
  days_ahead integer not null default 30 check (days_ahead >= 1 and days_ahead <= 180),
  max_per_day integer check (max_per_day >= 1 and max_per_day <= 50),
  time_zone text not null check (btrim(time_zone) <> '' and char_length(time_zone) <= 64),
  -- Monday to Sunday, each a list of [from, to] in minutes of the day.
  hours jsonb not null check (jsonb_typeof(hours) = 'array' and jsonb_array_length(hours) = 7 and char_length(hours::text) <= 2000),
  questions jsonb not null default '[]' check (jsonb_typeof(questions) = 'array' and jsonb_array_length(questions) <= 10 and char_length(questions::text) <= 10000),
  -- Shown once booked: a meeting link, an address or "we call you".
  location text check (btrim(location) <> '' and char_length(location) <= 500),
  revision integer not null default 0 check (revision >= 0),
  created_by uuid,
  archived_at timestamptz,
  create_hash bytea check (octet_length(create_hash) = 32),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint uq_booking_pages_ws_id unique (workspace_id, id),
  constraint fk_booking_pages_owner foreign key (workspace_id, owner_id)
    references memberships (workspace_id, user_id) on delete set null (owner_id),
  constraint fk_booking_pages_creator foreign key (workspace_id, created_by)
    references memberships (workspace_id, user_id) on delete set null (created_by)
);
create index idx_booking_pages_ws_created on booking_pages (workspace_id, created_at desc);
create index idx_booking_pages_owner on booking_pages (workspace_id, owner_id);
create index idx_booking_pages_creator on booking_pages (workspace_id, created_by);
create trigger trg_booking_pages_updated before update on booking_pages for each row execute function set_updated_at();

create table bookings (
  id uuid primary key,
  workspace_id uuid not null references workspaces (id) on delete restrict,
  page_id uuid not null,
  owner_id uuid,
  contact_id uuid,
  lead_id uuid,
  task_id uuid,
  starts_at timestamptz not null,
  ends_at timestamptz not null,
  status text not null default 'booked' check (status = any (array['booked', 'cancelled', 'no_show'])),
  cancelled_by text check (cancelled_by = any (array['visitor', 'team'])),
  name text not null check (btrim(name) <> '' and char_length(name) <= 200),
  email citext not null check (char_length(email) >= 3 and char_length(email) <= 254),
  phone text check (btrim(phone) <> '' and char_length(phone) <= 40),
  answers jsonb not null default '[]' check (jsonb_typeof(answers) = 'array' and char_length(answers::text) <= 30000),
  time_zone text not null check (btrim(time_zone) <> '' and char_length(time_zone) <= 64),
  -- All of what the visitor sent, to tell the same booking sent twice from another one.
  create_hash bytea not null check (octet_length(create_hash) = 32),
  revision integer not null default 0 check (revision >= 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint uq_bookings_ws_id unique (workspace_id, id),
  -- Free times are looked up on the strength of the eight hours.
  constraint ck_bookings_span check (ends_at > starts_at and ends_at <= starts_at + interval '8 hours'),
  constraint ck_bookings_cancelled check ((status = 'cancelled') = (cancelled_by is not null)),
  constraint ck_bookings_who check (num_nonnulls(contact_id, lead_id) = 1),
  constraint fk_bookings_page foreign key (workspace_id, page_id) references booking_pages (workspace_id, id) on delete restrict,
  constraint fk_bookings_owner foreign key (workspace_id, owner_id)
    references memberships (workspace_id, user_id) on delete set null (owner_id),
  constraint fk_bookings_contact foreign key (workspace_id, contact_id) references contacts (workspace_id, id) on delete cascade,
  constraint fk_bookings_lead foreign key (workspace_id, lead_id) references leads (workspace_id, id) on delete cascade,
  constraint fk_bookings_task foreign key (workspace_id, task_id) references tasks (workspace_id, id) on delete set null (task_id)
);
create index idx_bookings_ws_starts on bookings (workspace_id, starts_at, id);
create index idx_bookings_owner_booked on bookings (workspace_id, owner_id, starts_at) where status = 'booked';
create index idx_bookings_owner on bookings (workspace_id, owner_id);
create index idx_bookings_page on bookings (workspace_id, page_id, starts_at);
create index idx_bookings_contact on bookings (workspace_id, contact_id) where contact_id is not null;
create index idx_bookings_lead on bookings (workspace_id, lead_id) where lead_id is not null;
create index idx_bookings_task on bookings (workspace_id, task_id) where task_id is not null;
create trigger trg_bookings_updated before update on bookings for each row execute function set_updated_at();

grant select, insert, update (name, description, owner_id, duration_min, buffer_min, notice_min, days_ahead, max_per_day, time_zone, hours, questions, location, revision, archived_at)
  on booking_pages to app_user;
grant select, update (status, cancelled_by, revision) on bookings to app_user;
alter table booking_pages enable row level security;
alter table booking_pages force row level security;
alter table bookings enable row level security;
alter table bookings force row level security;
create policy booking_pages_read on booking_pages for select to app_user
  using (workspace_id = (select app_workspace_id()) and (select app_role()) is not null);
create policy booking_pages_insert on booking_pages for insert to app_user
  with check (workspace_id = (select app_workspace_id()) and (select app_role()) in ('owner', 'admin')
    and created_by = (select app_actor_id()));
create policy booking_pages_update on booking_pages for update to app_user
  using (workspace_id = (select app_workspace_id()) and (select app_role()) in ('owner', 'admin'))
  with check (workspace_id = (select app_workspace_id()));
create policy bookings_read on bookings for select to app_user
  using (workspace_id = (select app_workspace_id()) and (select app_role()) is not null);
create policy bookings_update on bookings for update to app_user
  using (workspace_id = (select app_workspace_id()) and (select app_role()) in ('owner', 'admin', 'member'))
  with check (workspace_id = (select app_workspace_id()));

-- Notices about meetings.
alter table notifications add column booking_id uuid;
alter table notifications add constraint fk_notifications_booking foreign key (workspace_id, booking_id) references bookings (workspace_id, id) on delete cascade;
create index idx_notifications_booking on notifications (workspace_id, booking_id) where booking_id is not null;
alter table notifications drop constraint notifications_kind_check;
alter table notifications add constraint notifications_kind_check
  check (kind = any (array['task_due', 'lead_new', 'message_new', 'support_reply', 'booking_new', 'booking_moved', 'booking_cancelled']));
alter table notifications drop constraint ck_notifications_about;
alter table notifications add constraint ck_notifications_about check (
  num_nonnulls(task_id, lead_id, conversation_id, booking_id) = (case when kind = 'support_reply' then 0 else 1 end)
  and (kind = 'task_due') = (task_id is not null) and (kind = 'lead_new') = (lead_id is not null)
  and (kind = any (array['booking_new', 'booking_moved', 'booking_cancelled'])) = (booking_id is not null));

/** The task and the notices follow the meeting, whoever changes it. */
create function booking_follow() returns trigger
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  what text;
begin
  if tg_op = 'INSERT' then
    what := 'booking_new';
  elsif new.status = 'cancelled' and old.status <> 'cancelled' then
    what := 'booking_cancelled';
    update tasks set deleted_at = now(), revision = revision + 1
      where workspace_id = new.workspace_id and id = new.task_id and deleted_at is null and done_at is null;
  elsif new.starts_at <> old.starts_at then
    what := 'booking_moved';
    update tasks set due_at = new.starts_at, reminded_at = null, revision = revision + 1
      where workspace_id = new.workspace_id and id = new.task_id and deleted_at is null and done_at is null;
  elsif new.owner_id is distinct from old.owner_id and new.status = 'booked' then
    what := 'booking_new'; -- from someone who left: for this person it is new
  end if;
  -- Nobody hears what they did themselves, but whoever removes a teammate may not know they get the meetings.
  if what is not null and new.owner_id is not null and (new.owner_id is distinct from app_actor_id() or (tg_op = 'UPDATE' and what = 'booking_new')) then
    -- Passed over while they are being removed: that waits for this meeting, so waiting for it would end in a deadlock.
    insert into notifications (id, workspace_id, user_id, kind, booking_id) select gen_random_uuid(), m.workspace_id, m.user_id, what, new.id
      from memberships m where m.workspace_id = new.workspace_id and m.user_id = new.owner_id for key share of m skip locked;
  end if;
  -- It went to someone else: whoever had it hears so too.
  if what = 'booking_moved' and old.owner_id is distinct from new.owner_id and old.owner_id is not null and old.owner_id is distinct from app_actor_id() then
    insert into notifications (id, workspace_id, user_id, kind, booking_id) select gen_random_uuid(), m.workspace_id, m.user_id, what, new.id
      from memberships m where m.workspace_id = new.workspace_id and m.user_id = old.owner_id for key share of m skip locked;
  end if;
  return null;
end $$;
create trigger trg_bookings_follow after insert or update on bookings for each row execute function booking_follow();

/** Whether someone has something else in this time. */
create function host_busy(p_workspace uuid, p_user uuid, p_from timestamptz, p_to timestamptz) returns boolean
  language sql stable security definer
  set search_path = public, pg_temp
  as $$ select exists (select from bookings b where b.workspace_id = p_workspace and b.owner_id = p_user and b.status = 'booked'
    and b.starts_at < p_to and b.starts_at > p_from - interval '8 hours' and b.ends_at > p_from) $$;

/**
 * Someone leaves, or is removed: the visitors who booked them still come. Each of their meetings to come, with its task,
 * goes to someone who is free then: the page's present host, else whoever has been an owner the longest, else the next in
 * the team. With nobody free the first of these gets it, and the list of meetings says that two are at once.
 */
create function bookings_of_leaver() returns trigger
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  team uuid[];
  heir uuid;
  b record;
begin
  if not exists (select from bookings x where x.workspace_id = old.workspace_id and x.owner_id = old.user_id and x.status = 'booked' and x.ends_at > now())
    or not exists (select from workspaces w where w.id = old.workspace_id) then return old; end if;
  -- Everyone who stays, whatever their role: someone may be made owner at this very moment. Who is being removed too is passed over.
  select array_agg(x.user_id) into team from (select m.user_id from memberships m where m.workspace_id = old.workspace_id and m.user_id <> old.user_id
    order by m.user_id for key share skip locked) x;
  if team is null then
    begin
      select array_agg(x.user_id) into team from (select m.user_id from memberships m where m.workspace_id = old.workspace_id and m.user_id <> old.user_id
        order by m.user_id for key share) x;
    exception when deadlock_detected then null; -- the last two are both being removed: one of them stays
    end;
  end if;
  if team is null then raise exception 'A workspace needs at least one owner' using errcode = 'C2B01'; end if;
  -- The lock a visitor's booking takes: nobody gets a time of theirs that a meeting is about to be put in.
  for heir in select u from unnest(team) u order by u loop
    perform pg_advisory_xact_lock(hashtextextended('booking:' || old.workspace_id::text || heir::text, 0));
  end loop;
  for b in select x.id, x.task_id, x.starts_at, x.ends_at, x.page_id from bookings x
    where x.workspace_id = old.workspace_id and x.owner_id = old.user_id and x.status = 'booked' and x.ends_at > now() order by x.id for update loop
    select m.user_id into heir from memberships m left join booking_pages p on p.workspace_id = m.workspace_id and p.id = b.page_id and p.owner_id = m.user_id
      where m.workspace_id = old.workspace_id and m.user_id = any (team)
      order by m.role = 'viewer', host_busy(m.workspace_id, m.user_id, b.starts_at, b.ends_at), p.id is null, array_position(array['owner', 'admin', 'member'], m.role), m.created_at, m.id limit 1;
    update bookings x set owner_id = heir where x.id = b.id;
    update tasks t set assignee_id = heir, reminded_at = null, revision = t.revision + 1
      where t.workspace_id = old.workspace_id and t.id = b.task_id and t.assignee_id = old.user_id and t.deleted_at is null and t.done_at is null;
  end loop;
  return old;
end $$;
create trigger trg_memberships_bookings before delete on memberships for each row execute function bookings_of_leaver();

/** What a visitor sees of an open page; null when unknown or archived. */
create function public_booking_page(p_id uuid) returns jsonb
  language sql stable security definer
  set search_path = public, pg_temp
  as $$
  select jsonb_build_object('id', p.id, 'name', p.name, 'businessName', w.name, 'host', u.name, 'description', p.description,
    'durationMin', p.duration_min, 'daysAhead', p.days_ahead, 'timeZone', p.time_zone, 'questions', p.questions, 'revision', p.revision)
  from booking_pages p join workspaces w on w.id = p.workspace_id and w.deleted_at is null left join users u on u.id = p.owner_id
  where p.id = p_id and p.archived_at is null
  $$;

/** The free times of a page between two days of its own clock. Leaves out p_skip, the meeting being moved. */
create function booking_times(p_page uuid, p_from date, p_to date, p_skip uuid default null) returns setof timestamptz
  language sql stable security definer
  set search_path = public, pg_temp
  as $$
  with p as (
    select b.*, known_time_zone(b.time_zone) as zone from booking_pages b join workspaces w on w.id = b.workspace_id and w.deleted_at is null
    where b.id = p_page and b.archived_at is null and b.owner_id is not null
  ), slots as (
    select w.at at time zone p.zone as at
    from p
    cross join lateral generate_series(greatest(p_from, (now() at time zone p.zone)::date)::timestamp,
      least(p_to, p_from + 62, (now() at time zone p.zone)::date + p.days_ahead)::timestamp, interval '1 day') d(day)
    cross join lateral jsonb_array_elements(p.hours -> (extract(isodow from d.day)::int - 1)) h
    cross join lateral generate_series((h ->> 0)::int, (h ->> 1)::int - p.duration_min, least(p.duration_min, 30)) m(at)
    cross join lateral (select d.day::date + make_interval(mins => m.at)) w(at)
    -- When clocks go forward an hour is skipped: Postgres would move those times to outside the hours of the day.
    where (w.at at time zone p.zone) at time zone p.zone = w.at
  )
  select s.at from slots s cross join p
  where s.at >= now() + make_interval(mins => p.notice_min)
    and not exists (
      select from bookings b where b.workspace_id = p.workspace_id and b.owner_id = p.owner_id and b.status = 'booked' and b.id is distinct from p_skip
        and b.starts_at < s.at + make_interval(mins => p.duration_min + p.buffer_min) and b.starts_at > s.at - make_interval(hours => 8, mins => p.buffer_min)
        and b.ends_at + make_interval(mins => p.buffer_min) > s.at)
    and (p.max_per_day is null or p.max_per_day > (
      select count(*) from bookings b where b.workspace_id = p.workspace_id and b.page_id = p.id and b.status = 'booked' and b.id is distinct from p_skip
        and b.starts_at >= (s.at at time zone p.zone)::date::timestamp at time zone p.zone
        and b.starts_at < ((s.at at time zone p.zone)::date + 1)::timestamp at time zone p.zone))
  order by s.at
  $$;

/** A meeting as its visitor sees it. The API checks their link first. */
create function booking_open(p_id uuid) returns jsonb
  language sql stable security definer
  set search_path = public, pg_temp
  as $$
  select jsonb_build_object('id', b.id, 'startsAt', b.starts_at, 'endsAt', b.ends_at, 'status', b.status, 'name', b.name, 'location', p.location,
    'pageId', p.id, 'pageName', p.name, 'businessName', w.name, 'host', u.name)
  from bookings b join booking_pages p on p.workspace_id = b.workspace_id and p.id = b.page_id
    join workspaces w on w.id = b.workspace_id and w.deleted_at is null left join users u on u.id = b.owner_id
  where b.id = p_id
  $$;

/** Whether this booking was made already: 'ok' when all that was sent is the same, 'id_taken' when not or when it is off again, null when it is new. */
create function booking_known(p_id uuid, p_hash bytea) returns text
  language sql stable security definer
  set search_path = public, pg_temp
  as $$ select case when b.create_hash = p_hash and b.status = 'booked' then 'ok' else 'id_taken' end from bookings b where b.id = p_id $$;

/** Takes a time, or says why not: 'ok', 'closed', 'changed' (not the page the answers were checked against), 'taken' or 'id_taken'. The same booking again is 'ok'. */
create function booking_make(p_page uuid, p_id uuid, p_start timestamptz, p_name text, p_email citext, p_phone text, p_answers jsonb, p_time_zone text,
  p_lead uuid, p_task uuid, p_source text, p_utm jsonb, p_details jsonb, p_ip inet, p_hash bytea, p_revision integer default null) returns text
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  p booking_pages;
  had text := booking_known(p_id, p_hash);
  contact uuid;
  lead uuid;
  day date;
  host uuid;
begin
  if had is not null then return had; end if;
  -- One id is one meeting, also when it is sent to two pages at once.
  perform pg_advisory_xact_lock(hashtextextended('booking-id:' || p_id::text, 0));
  -- The person before their page: the order removing them takes both in.
  select b.owner_id into host from booking_pages b where b.id = p_page;
  perform from booking_pages b join memberships m on m.workspace_id = b.workspace_id and m.user_id = host where b.id = p_page for key share of m;
  select b.* into p from booking_pages b join workspaces w on w.id = b.workspace_id and w.deleted_at is null where b.id = p_page and b.archived_at is null
    for share of b; -- it keeps its owner until we are done
  if not found then return 'closed'; end if;
  if p.revision <> p_revision then return 'changed'; end if;
  if p.owner_id is distinct from host then return 'taken'; end if; -- it went to someone else just now
  perform pg_advisory_xact_lock(hashtextextended('booking:' || p.workspace_id::text || coalesce(p.owner_id::text, ''), 0));
  had := booking_known(p_id, p_hash);
  if had is not null then return had; end if;
  day := (p_start at time zone known_time_zone(p.time_zone))::date;
  if not exists (select from booking_times(p_page, day, day) t(at) where t.at = p_start) then return 'taken'; end if;

  select c.id into contact from contacts c where c.workspace_id = p.workspace_id and c.email = p_email and c.deleted_at is null limit 1
    for share; -- not deleted until the meeting is in
  if contact is null then
    select l.id into lead from leads l where l.workspace_id = p.workspace_id and l.email = p_email and l.deleted_at is null order by l.created_at desc, l.id desc limit 1 for share;
    if lead is null then
      insert into leads (id, workspace_id, name, email, phone, source, utm, details, owner_id)
        values (p_lead, p.workspace_id, p_name, p_email, p_phone, p_source, p_utm, p_details, p.owner_id);
      lead := p_lead;
      insert into audit_logs (id, workspace_id, actor_type, action, entity_type, entity_id, ip)
        values (gen_random_uuid(), p.workspace_id, 'system', 'lead.received', 'lead', lead, p_ip);
      -- The meeting's own notice says it all.
      delete from notifications n where n.workspace_id = p.workspace_id and n.lead_id = lead;
    end if;
  end if;
  insert into tasks (id, workspace_id, title, assignee_id, due_at, contact_id, lead_id, create_hash)
    values (p_task, p.workspace_id, left('Meeting with ' || btrim(p_name), 200), p.owner_id, p_start, contact, lead, sha256(convert_to(p_id::text, 'UTF8')));
  insert into bookings (id, workspace_id, page_id, owner_id, contact_id, lead_id, task_id, starts_at, ends_at, name, email, phone, answers, time_zone, create_hash)
    values (p_id, p.workspace_id, p_page, p.owner_id, contact, lead, p_task, p_start, p_start + make_interval(mins => p.duration_min), p_name, p_email, p_phone, p_answers, p_time_zone, p_hash);
  insert into audit_logs (id, workspace_id, actor_type, action, entity_type, entity_id, ip)
    values (gen_random_uuid(), p.workspace_id, 'system', 'meeting.booked', case when contact is null then 'lead' else 'contact' end, coalesce(contact, lead), p_ip);
  return 'ok';
end $$;

/** The visitor moves their meeting, or cancels it when p_start is null: 'ok', 'not_found', 'over' (past or cancelled) or 'taken'. */
create function booking_change(p_id uuid, p_start timestamptz, p_ip inet) returns text
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  b bookings;
  page_owner uuid;
  host uuid;
  day date;
begin
  select x.* into b from bookings x join workspaces w on w.id = x.workspace_id and w.deleted_at is null where x.id = p_id;
  if not found then return 'not_found'; end if;
  -- The people before the page and the meeting: the order removing one of them takes these in.
  select p.owner_id into host from booking_pages p where p.workspace_id = b.workspace_id and p.id = b.page_id;
  perform from memberships m where m.workspace_id = b.workspace_id and m.user_id in (host, b.owner_id) order by m.user_id for key share;
  select p.owner_id, (p_start at time zone known_time_zone(p.time_zone))::date into page_owner, day
    from booking_pages p where p.workspace_id = b.workspace_id and p.id = b.page_id for share; -- it keeps its owner until we are done
  if p_start is not null and page_owner is distinct from host then return 'taken'; end if; -- it went to someone else just now
  -- Booking takes the same lock first, so a time is judged with nobody else half way.
  perform pg_advisory_xact_lock(hashtextextended('booking:' || b.workspace_id::text || coalesce(page_owner::text, ''), 0));
  select * into b from bookings x where x.id = p_id for update;
  if p_start is null and b.status = 'cancelled' or b.status = 'booked' and b.starts_at = p_start then return 'ok'; end if;
  if b.status <> 'booked' or b.starts_at <= now() then return 'over'; end if;
  if p_start is null then
    update bookings set status = 'cancelled', cancelled_by = 'visitor', revision = revision + 1 where id = p_id;
  else
    if not exists (select from booking_times(b.page_id, day, day, p_id) t(at) where t.at = p_start) then return 'taken'; end if;
    -- The page may have changed hands since: the new time is the new person's.
    update tasks set assignee_id = page_owner where workspace_id = b.workspace_id and id = b.task_id and assignee_id is distinct from page_owner;
    update bookings x set starts_at = p_start, ends_at = p_start + make_interval(mins => p.duration_min), owner_id = p.owner_id, revision = x.revision + 1
      from booking_pages p where x.id = p_id and p.workspace_id = x.workspace_id and p.id = x.page_id;
  end if;
  insert into audit_logs (id, workspace_id, actor_type, action, entity_type, entity_id, ip)
    values (gen_random_uuid(), b.workspace_id, 'system', case when p_start is null then 'meeting.cancelled' else 'meeting.moved' end,
      case when b.contact_id is null then 'lead' else 'contact' end, coalesce(b.contact_id, b.lead_id), p_ip);
  return 'ok';
end $$;

grant select, update (revision) on booking_pages to auth_definer; -- update: to lock one
grant select, insert, update on bookings to auth_definer;
grant update (due_at, assignee_id, deleted_at, revision) on tasks to auth_definer;
grant delete on notifications to auth_definer;
grant update (updated_at) on leads to auth_definer; -- only to lock a row
create policy auth_definer_booking_lock on leads for update to auth_definer using (true) with check (false);
create policy auth_definer_booking_pages on booking_pages for all to auth_definer using (true) with check (true);
create policy auth_definer_bookings on bookings for all to auth_definer using (true) with check (true);
create policy auth_definer_notifications_booked on notifications for delete to auth_definer using (true);

alter function booking_follow() owner to auth_definer;
alter function host_busy(uuid, uuid, timestamptz, timestamptz) owner to auth_definer;
alter function bookings_of_leaver() owner to auth_definer;
alter function public_booking_page(uuid) owner to auth_definer;
alter function booking_times(uuid, date, date, uuid) owner to auth_definer;
alter function booking_open(uuid) owner to auth_definer;
alter function booking_known(uuid, bytea) owner to auth_definer;
alter function booking_make(uuid, uuid, timestamptz, text, citext, text, jsonb, text, uuid, uuid, text, jsonb, jsonb, inet, bytea, integer) owner to auth_definer;
alter function booking_change(uuid, timestamptz, inet) owner to auth_definer;
revoke all on function booking_follow(), bookings_of_leaver(), host_busy(uuid, uuid, timestamptz, timestamptz), public_booking_page(uuid), booking_times(uuid, date, date, uuid), booking_open(uuid), booking_known(uuid, bytea),
  booking_make(uuid, uuid, timestamptz, text, citext, text, jsonb, text, uuid, uuid, text, jsonb, jsonb, inet, bytea, integer), booking_change(uuid, timestamptz, inet) from public;
grant execute on function public_booking_page(uuid), booking_times(uuid, date, date, uuid), booking_open(uuid), booking_known(uuid, bytea),
  booking_make(uuid, uuid, timestamptz, text, citext, text, jsonb, text, uuid, uuid, text, jsonb, jsonb, inet, bytea, integer), booking_change(uuid, timestamptz, inet) to app_user;
