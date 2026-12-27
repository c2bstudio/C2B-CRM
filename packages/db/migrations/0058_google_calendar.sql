-- 0058 · Google Calendar (ticket 15): someone's busy times close their booking
-- pages, and their meetings go into their calendar, with a Meet link.
--
-- google_accounts: one a person and workspace. The refresh token is sealed by the
-- API (AES-256-GCM); app_user can only write it, and gets it back through
-- calendar_due() for the page being looked at.
-- calendar_busy: what Google said was taken, read again when a page is opened.
-- When that is too old to trust, the page has no times rather than wrong ones.
-- calendar_events: an outbox. What should be in whose calendar is worked out when
-- a row is taken, so any order of changes ends right.
-- calendar_leftovers: what still has to come out of a calendar that is no longer
-- connected, with the token for that. Gone once the event is out, and after two days at the latest.
-- account_calls: what a worker is asking of another service right now with an account someone connected, so that disconnecting can wait for it.

create table google_accounts (
  id            uuid primary key,
  workspace_id  uuid not null references workspaces (id) on delete restrict,
  user_id       uuid not null,
  email         citext not null check (char_length(email::text) >= 3 and char_length(email::text) <= 254),
  refresh_token bytea not null check (octet_length(refresh_token) >= 29 and octet_length(refresh_token) <= 2100),
  -- What the person connected it for.
  calendar      boolean not null default true,
  -- Google no longer takes the token: the person has to connect again.
  broken        boolean not null default false,
  busy_at       timestamptz,
  -- How far ahead that was read: later times are not known, so not free.
  busy_until    timestamptz,
  checking_at   timestamptz,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  constraint uq_google_accounts_ws_id unique (workspace_id, id),
  constraint uq_google_accounts_user unique (workspace_id, user_id),
  constraint fk_google_accounts_user foreign key (workspace_id, user_id) references memberships (workspace_id, user_id) on delete cascade
);
create trigger trg_google_accounts_updated before update on google_accounts for each row execute function set_updated_at();

/** Whoever may only look has no account here: it ends with the right to it, as it does for someone who leaves. */
create function google_needs_role() returns trigger
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
begin
  if tg_table_name = 'memberships' then
    delete from google_accounts g where g.workspace_id = new.workspace_id and g.user_id = new.user_id;
    return null;
  end if;
  -- Held until the account is saved, so the role cannot change in between.
  perform from memberships m where m.workspace_id = new.workspace_id and m.user_id = new.user_id and m.role <> 'viewer' for share;
  if not found then raise exception 'This role connects no account' using errcode = '42501'; end if;
  return new;
end $$;
create trigger trg_google_accounts_role before insert on google_accounts for each row execute function google_needs_role();
create trigger trg_memberships_google after update of role on memberships for each row when (new.role = 'viewer' and old.role <> 'viewer') execute function google_needs_role();

create table calendar_busy (
  workspace_id uuid not null references workspaces (id) on delete restrict,
  account_id   uuid not null,
  starts_at    timestamptz not null,
  ends_at      timestamptz not null,
  primary key (account_id, starts_at),
  constraint ck_calendar_busy_span check (ends_at > starts_at),
  constraint fk_calendar_busy_account foreign key (workspace_id, account_id) references google_accounts (workspace_id, id) on delete cascade
);
create index idx_calendar_busy_account on calendar_busy (workspace_id, account_id, ends_at);

create table calendar_events (
  workspace_id uuid not null references workspaces (id) on delete restrict,
  booking_id   uuid not null,
  account_id   uuid not null,
  due          boolean not null default true,
  -- Whether it is in the calendar, as far as we know.
  there        boolean not null default false,
  lease        integer not null default 0 check (lease >= 0),
  tries        integer not null default 0 check (tries >= 0),
  next_at      timestamptz not null default now(),
  created_at   timestamptz not null default now(),
  primary key (booking_id, account_id),
  constraint fk_calendar_events_booking foreign key (workspace_id, booking_id) references bookings (workspace_id, id) on delete cascade,
  constraint fk_calendar_events_account foreign key (workspace_id, account_id) references google_accounts (workspace_id, id) on delete cascade
);
create index idx_calendar_events_due on calendar_events (next_at) where due;
create index idx_calendar_events_booking on calendar_events (workspace_id, booking_id);
create index idx_calendar_events_account on calendar_events (workspace_id, account_id);

create table calendar_leftovers (
  workspace_id  uuid not null references workspaces (id) on delete restrict,
  booking_id    uuid not null,
  -- The connection that wrote it. Not a link: it is gone.
  account_id    uuid not null,
  user_id       uuid not null,
  email         citext not null check (char_length(email::text) >= 3 and char_length(email::text) <= 254),
  refresh_token bytea not null check (octet_length(refresh_token) >= 29 and octet_length(refresh_token) <= 2100),
  -- The link that ends with the event.
  meet_url      text check (meet_url ~ '^https://meet\.google\.com/' and char_length(meet_url) <= 300),
  lease         integer not null default 0 check (lease >= 0),
  next_at       timestamptz not null default now(),
  created_at    timestamptz not null default now(),
  primary key (booking_id, account_id),
  constraint fk_calendar_leftovers_booking foreign key (workspace_id, booking_id) references bookings (workspace_id, id) on delete cascade
);
create index idx_calendar_leftovers_due on calendar_leftovers (next_at);
create index idx_calendar_leftovers_booking on calendar_leftovers (workspace_id, booking_id);
create index idx_calendar_leftovers_account on calendar_leftovers (account_id);

-- Not a link to the account or the meeting: they can be gone while the call is still out.
create table account_calls (
  id           uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces (id) on delete restrict,
  account_id   uuid not null,
  -- The meeting being written, the message being sent, or the account itself when its busy times or its mail are read.
  item_id      uuid not null,
  kind         text not null check (kind = any (array['calendar', 'busy', 'mail', 'read'])),
  -- Which try it is: one that ends late takes back its own note, not that of the next.
  claim        text not null check (char_length(claim) between 1 and 60),
  -- Asked for again while a long call goes on, so nothing is waited for longer than this when its worker died.
  until        timestamptz not null,
  created_at   timestamptz not null default now(),
  constraint uq_account_calls_ws_id unique (workspace_id, id),
  constraint uq_account_calls_try unique (account_id, item_id, kind, claim)
);
create index idx_account_calls_until on account_calls (workspace_id, until);

alter table bookings add column meet_url text check (meet_url ~ '^https://meet\.google\.com/' and char_length(meet_url) <= 300);

grant select (id, workspace_id, user_id, email, calendar, broken, busy_at, created_at, updated_at), insert (id, workspace_id, user_id, email, refresh_token, calendar), update (refresh_token, calendar, broken), delete
  on google_accounts to app_user;
grant select, insert, update, delete on google_accounts, calendar_busy, calendar_events, calendar_leftovers, account_calls to auth_definer;
do $$
declare t text;
begin
  foreach t in array array['google_accounts', 'calendar_busy', 'calendar_events', 'calendar_leftovers', 'account_calls'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format('create policy auth_definer_all on %I to auth_definer using (true) with check (true)', t);
  end loop;
end $$;
-- Someone's own account only: not even an owner sees whose calendar is connected.
create policy google_accounts_own on google_accounts to app_user
  using (workspace_id = (select app_workspace_id()) and user_id = (select app_actor_id()) and (select app_role()) in ('owner', 'admin', 'member'))
  with check (workspace_id = (select app_workspace_id()) and user_id = (select app_actor_id()) and (select app_role()) in ('owner', 'admin', 'member'));

alter table notifications drop constraint notifications_kind_check;
alter table notifications add constraint notifications_kind_check
  check (kind = any (array['task_due', 'lead_new', 'message_new', 'support_reply', 'booking_new', 'booking_moved', 'booking_cancelled', 'google_broken']));
alter table notifications drop constraint ck_notifications_about;
alter table notifications add constraint ck_notifications_about check (
  num_nonnulls(task_id, lead_id, conversation_id, booking_id) = (case when kind = any (array['support_reply', 'google_broken']) then 0 else 1 end)
  and (kind = 'task_due') = (task_id is not null) and (kind = 'lead_new') = (lead_id is not null)
  and (kind = any (array['booking_new', 'booking_moved', 'booking_cancelled'])) = (booking_id is not null));

/**
 * The free times of a page between two days of its own clock. Leaves out p_skip,
 * the meeting being moved. With a calendar connected its busy times count too;
 * one we could not read for a quarter of an hour leaves no times at all, and
 * neither does a day further ahead than we read.
 */
create or replace function booking_times(p_page uuid, p_from date, p_to date, p_skip uuid default null) returns setof timestamptz
  language sql stable security definer
  set search_path = public, pg_temp
  as $$
  with p as (
    select b.*, known_time_zone(b.time_zone) as zone, g.id as calendar, g.busy_until from booking_pages b join workspaces w on w.id = b.workspace_id and w.deleted_at is null
      left join google_accounts g on g.workspace_id = b.workspace_id and g.user_id = b.owner_id and g.calendar
    where b.id = p_page and b.archived_at is null and b.owner_id is not null
      and (g.id is null or (not g.broken and g.busy_at > now() - interval '15 minutes'))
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
    and (p.calendar is null or s.at + make_interval(mins => p.duration_min + p.buffer_min) <= p.busy_until)
    and not exists (
      select from bookings b where b.workspace_id = p.workspace_id and b.owner_id = p.owner_id and b.status = 'booked' and b.id is distinct from p_skip
        and b.starts_at < s.at + make_interval(mins => p.duration_min + p.buffer_min) and b.starts_at > s.at - make_interval(hours => 8, mins => p.buffer_min)
        and b.ends_at + make_interval(mins => p.buffer_min) > s.at)
    and not exists (
      select from calendar_busy c where c.workspace_id = p.workspace_id and c.account_id = p.calendar
        and c.starts_at < s.at + make_interval(mins => p.duration_min + p.buffer_min) and c.ends_at + make_interval(mins => p.buffer_min) > s.at
        -- The meeting being moved is in the calendar as well. shortcut: only when nothing touches it there, as Google joins those up.
        and not exists (select from bookings k join calendar_events e on e.workspace_id = k.workspace_id and e.booking_id = k.id and e.account_id = c.account_id and e.there
          where k.id = p_skip and k.starts_at = c.starts_at and k.ends_at = c.ends_at))
    and (p.max_per_day is null or p.max_per_day > (
      select count(*) from bookings b where b.workspace_id = p.workspace_id and b.page_id = p.id and b.status = 'booked' and b.id is distinct from p_skip
        and b.starts_at >= (s.at at time zone p.zone)::date::timestamp at time zone p.zone
        and b.starts_at < ((s.at at time zone p.zone)::date + 1)::timestamp at time zone p.zone))
  order by s.at
  $$;

/** Whether someone has something else in this time, in their calendar too. */
create or replace function host_busy(p_workspace uuid, p_user uuid, p_from timestamptz, p_to timestamptz) returns boolean
  language sql stable security definer
  set search_path = public, pg_temp
  as $$ select exists (select from bookings b where b.workspace_id = p_workspace and b.owner_id = p_user and b.status = 'booked'
      and b.starts_at < p_to and b.starts_at > p_from - interval '8 hours' and b.ends_at > p_from)
    or exists (select from google_accounts g join calendar_busy c on c.workspace_id = g.workspace_id and c.account_id = g.id
      where g.workspace_id = p_workspace and g.user_id = p_user and g.calendar and c.starts_at < p_to and c.ends_at > p_from) $$;

/** Where to meet: the page's own words, or the Meet link. meetSoon: a link is being made; not every account can make one. */
create or replace function booking_open(p_id uuid) returns jsonb
  language sql stable security definer
  set search_path = public, pg_temp
  as $$
  select jsonb_build_object('id', b.id, 'startsAt', b.starts_at, 'endsAt', b.ends_at, 'status', b.status, 'name', b.name, 'location', coalesce(p.location, b.meet_url),
    'meetSoon', p.location is null and b.meet_url is null and b.status = 'booked' and exists (select from google_accounts g join calendar_events e on e.workspace_id = g.workspace_id and e.account_id = g.id and e.booking_id = b.id and e.due
      where g.workspace_id = b.workspace_id and g.user_id = b.owner_id and g.calendar and not g.broken),
    'pageId', p.id, 'pageName', p.name, 'businessName', w.name, 'host', u.name, 'timeZone', b.time_zone)
  from bookings b join booking_pages p on p.workspace_id = b.workspace_id and p.id = b.page_id
    join workspaces w on w.id = b.workspace_id and w.deleted_at is null left join users u on u.id = b.owner_id
  where b.id = p_id
  $$;

/** The calendar behind a page, when what we know of it is older than p_seconds and nobody else is reading it now. */
create function calendar_due(p_page uuid, p_seconds integer) returns table (id uuid, workspace_id uuid, refresh_token bytea, until timestamptz, claim text)
  language sql volatile security definer
  set search_path = public, pg_temp
  as $$
    update google_accounts g set checking_at = now()
      from booking_pages p join workspaces w on w.id = p.workspace_id and w.deleted_at is null
      where p.id = p_page and p.archived_at is null and g.workspace_id = p.workspace_id and g.user_id = p.owner_id and g.calendar and not g.broken
        and (g.busy_at is null or g.busy_at < now() - make_interval(secs => greatest(p_seconds, 5))
          -- The page offers days further ahead now than when it was read.
          or g.busy_until is null or g.busy_until < now() + make_interval(days => p.days_ahead + 1))
        and (g.checking_at is null or g.checking_at < now() - interval '10 seconds')
      returning g.id, g.workspace_id, g.refresh_token,
        now() + make_interval(days => (select max(x.days_ahead) + 2 from booking_pages x where x.workspace_id = g.workspace_id and x.owner_id = g.user_id and x.archived_at is null)),
        g.checking_at::text
  $$;

/** Notes that a call is out with someone's account, or still is. Used by the functions that say whether a try may go on. */
create function account_call(p_workspace uuid, p_account uuid, p_item uuid, p_kind text, p_claim text) returns void
  language sql volatile security definer
  set search_path = public, pg_temp
  as $$
    insert into account_calls (workspace_id, account_id, item_id, kind, claim, until) values (p_workspace, p_account, p_item, p_kind, p_claim, now() + interval '15 seconds')
      on conflict (account_id, item_id, kind, claim) do update set until = excluded.until
  $$;

/** Whether the calendar may still be read by the one who has it in hand. As calendar_still(). */
create function calendar_due_still(p_account uuid, p_claim text) returns boolean
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  ws uuid;
begin
  select g.workspace_id into ws from google_accounts g where g.id = p_account and g.calendar and not g.broken and g.checking_at = p_claim::timestamptz for share;
  if not found then return false; end if;
  perform account_call(ws, p_account, p_account, 'busy', p_claim);
  return true;
end $$;

/** Keeps what Google said is taken until p_until: [[from, to], …], or null when it did not say. Not when someone else began reading since: theirs is newer. */
create function calendar_read(p_account uuid, p_claim text, p_until timestamptz, p_busy jsonb) returns void
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  g google_accounts;
begin
  delete from account_calls c where c.account_id = p_account and c.item_id = p_account and c.kind = 'busy' and c.claim = p_claim;
  if p_busy is null then return; end if;
  select * into g from google_accounts x where x.id = p_account and x.checking_at = p_claim::timestamptz for update;
  if not found then return; end if;
  -- More than a calendar of a year holds: kept in part it would show taken times as free, so it counts as not read.
  if jsonb_array_length(p_busy) > 50000 then
    update google_accounts x set checking_at = null where x.id = g.id;
    return;
  end if;
  delete from calendar_busy c where c.workspace_id = g.workspace_id and c.account_id = g.id;
  insert into calendar_busy (workspace_id, account_id, starts_at, ends_at)
    select g.workspace_id, g.id, (b ->> 0)::timestamptz, max((b ->> 1)::timestamptz) from jsonb_array_elements(p_busy) b
      where (b ->> 1)::timestamptz > (b ->> 0)::timestamptz group by (b ->> 0)::timestamptz;
  update google_accounts x set busy_at = now(), busy_until = p_until, checking_at = null where x.id = g.id;
end $$;

/** Google refused this token: say so once, and stop using it. One from before the account was connected again says nothing. */
create function google_refused(p_account uuid, p_token bytea) returns void
  language sql volatile security definer
  set search_path = public, pg_temp
  as $$
    with b as (update google_accounts g set broken = true, checking_at = null where g.id = p_account and g.refresh_token = p_token and not g.broken returning g.workspace_id, g.user_id)
    insert into notifications (id, workspace_id, user_id, kind) select gen_random_uuid(), b.workspace_id, b.user_id, 'google_broken' from b
      join memberships m on m.workspace_id = b.workspace_id and m.user_id = b.user_id for key share of m skip locked
  $$;

/** A meeting changed: every calendar it is or should be in is looked at again. */
create function calendar_follow() returns trigger
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
begin
  if tg_op = 'UPDATE' and new.owner_id is distinct from old.owner_id then
    update bookings b set meet_url = null where b.id = new.id;
  end if;
  -- The accounts first, as disconnecting one does: it goes, and then its events. One that is going right now is waited for, and left out.
  perform from google_accounts g where g.workspace_id = new.workspace_id
    and (g.user_id = new.owner_id or exists (select from calendar_events e where e.account_id = g.id and e.booking_id = new.id)) order by g.id for key share;
  update calendar_events e set due = true, tries = 0, next_at = now() where e.workspace_id = new.workspace_id and e.booking_id = new.id;
  if new.status = 'booked' then
    insert into calendar_events (workspace_id, booking_id, account_id)
      select g.workspace_id, new.id, g.id from google_accounts g where g.workspace_id = new.workspace_id and g.user_id = new.owner_id and g.calendar
      on conflict do nothing;
  end if;
  return null;
end $$;
create trigger trg_bookings_calendar after insert on bookings for each row execute function calendar_follow();
create trigger trg_bookings_calendar_change after update of status, starts_at, ends_at, owner_id on bookings for each row
  when (new.status <> old.status or new.starts_at <> old.starts_at or new.ends_at <> old.ends_at or new.owner_id is distinct from old.owner_id) execute function calendar_follow();

/** A calendar just connected, or connected again, gets the meetings still to come. */
create function calendar_fill() returns trigger
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
begin
  insert into calendar_events (workspace_id, booking_id, account_id)
    select b.workspace_id, b.id, new.id from bookings b where b.workspace_id = new.workspace_id and b.owner_id = new.user_id and b.status = 'booked' and b.starts_at > now()
    on conflict (booking_id, account_id) do update set due = true, tries = 0, next_at = now();
  return null;
end $$;
create trigger trg_google_accounts_fill after insert on google_accounts for each row when (new.calendar) execute function calendar_fill();
create trigger trg_google_accounts_refill after update of calendar, broken on google_accounts for each row
  when (new.calendar and not new.broken and (not old.calendar or old.broken)) execute function calendar_fill();

/** A connection ends: what it put in the calendar and still has to come out is remembered, with what is needed for that. */
create function calendar_leave() returns trigger
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
begin
  insert into calendar_leftovers (workspace_id, booking_id, account_id, user_id, email, refresh_token, meet_url, next_at)
    select e.workspace_id, e.booking_id, old.id, old.user_id, old.email, old.refresh_token,
        -- Of a meeting that is someone else's by now, the link is theirs.
        case when b.owner_id = old.user_id then b.meet_url end,
        -- One in hand right now may still be written: looked at once that is over.
        case when e.due and e.next_at > now() then now() + interval '2 minutes' else now() end
      from calendar_events e join bookings b on b.workspace_id = e.workspace_id and b.id = e.booking_id
      where e.workspace_id = old.workspace_id and e.account_id = old.id and (e.there or e.lease > 0) and b.ends_at > now()
    on conflict do nothing;
  return old;
end $$;
create trigger trg_google_accounts_leave before delete on google_accounts for each row when (not old.broken) execute function calendar_leave();

/** Whether this has to come out: cancelled, someone else's now, or in another calendar the person connected. */
create function calendar_leftover_due(l calendar_leftovers) returns boolean
  language sql stable security definer
  set search_path = public, pg_temp
  as $$
    select exists (select from bookings b where b.workspace_id = l.workspace_id and b.id = l.booking_id and b.ends_at > now()
      and (b.status = 'cancelled' or b.owner_id is distinct from l.user_id
        or exists (select from google_accounts g where g.workspace_id = l.workspace_id and g.user_id = l.user_id and g.calendar and g.email <> l.email)))
  $$;

/** Nothing more can be done about this one. The event and its link stay in the old calendar; a new calendar makes a link of its own. */
create function calendar_leftover_end(p_booking uuid, p_account uuid) returns void
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  l calendar_leftovers;
begin
  perform from bookings b where b.id = p_booking for no key update;
  delete from calendar_leftovers x where x.booking_id = p_booking and x.account_id = p_account returning * into l;
  if not found then return; end if;
  update bookings b set meet_url = null where b.id = p_booking and b.meet_url = l.meet_url and b.owner_id = l.user_id
    and exists (select from google_accounts g where g.workspace_id = l.workspace_id and g.user_id = l.user_id and g.calendar and g.email <> l.email);
  if found then
    update calendar_events e set due = true, tries = 0, next_at = now() from google_accounts g
      where e.workspace_id = l.workspace_id and e.booking_id = p_booking and g.workspace_id = e.workspace_id and g.id = e.account_id and g.user_id = l.user_id;
  end if;
end $$;

/** Lets go of what is two days old, with its token, and of meetings that are over. */
create function calendar_leftover_sweep() returns void
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
begin
  delete from calendar_leftovers x using bookings b where b.workspace_id = x.workspace_id and b.id = x.booking_id and b.ends_at <= now();
  perform calendar_leftover_end(o.booking_id, o.account_id)
    from (select x.booking_id, x.account_id from calendar_leftovers x where x.created_at < now() - interval '2 days' order by x.booking_id, x.account_id) o;
end $$;

/** Meetings to take out of a calendar that is no longer connected. The others wait: they can be cancelled or passed on until their two days are over. */
create function calendar_leftover_claim(p_limit integer) returns table (booking_id uuid, account_id uuid, workspace_id uuid, user_id uuid, refresh_token bytea, lease integer)
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  l calendar_leftovers;
begin
  perform calendar_leftover_sweep();
  for l in select x.* from calendar_leftovers x join workspaces w on w.id = x.workspace_id and w.deleted_at is null
      where x.next_at <= now() and calendar_leftover_due(x) order by x.next_at limit least(p_limit, 50) for update of x skip locked loop
    -- Looked up after the row is held.
    if calendar_leftover_due(l) then
      return query update calendar_leftovers x set lease = x.lease + 1, next_at = now() + least(interval '6 hours', interval '2 minutes' * power(2, least(x.lease, 8)))
        where x.booking_id = l.booking_id and x.account_id = l.account_id returning x.booking_id, x.account_id, x.workspace_id, x.user_id, x.refresh_token, x.lease;
    end if;
  end loop;
end $$;

/** Whether it still has to come out, asked right before each request: the meeting may have come back to them. */
create function calendar_leftover_still(p_booking uuid, p_account uuid, p_lease integer) returns boolean
  language sql stable security definer
  set search_path = public, pg_temp
  as $$
    select exists (select from calendar_leftovers x where x.booking_id = p_booking and x.account_id = p_account and x.lease = p_lease and calendar_leftover_due(x))
  $$;

/** 'done': it is out. 'refused': Google no longer takes the token, so nothing more can be done with it. Anything else is tried again. */
create function calendar_leftover_done(p_booking uuid, p_account uuid, p_lease integer, p_result text) returns void
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  l calendar_leftovers;
begin
  if p_result = 'refused' then
    perform calendar_leftover_end(x.booking_id, x.account_id) from calendar_leftovers x where x.booking_id = p_booking and x.account_id = p_account and x.lease = p_lease;
    return;
  end if;
  if p_result <> 'done' then return; end if;
  perform from bookings b where b.id = p_booking for no key update;
  delete from calendar_leftovers x where x.booking_id = p_booking and x.account_id = p_account and x.lease = p_lease returning * into l;
  if not found then return; end if;
  -- Its link went with it. One that a calendar of now made stays.
  update bookings b set meet_url = null where b.id = p_booking and b.meet_url = l.meet_url;
  -- The same calendar may be connected again, and the meeting with it: written once more.
  update calendar_events e set due = true, tries = 0, next_at = now() from google_accounts g
    where e.workspace_id = l.workspace_id and e.booking_id = p_booking and g.workspace_id = e.workspace_id and g.id = e.account_id and g.user_id = l.user_id;
end $$;

/**
 * Whether a try is still ours to make: asked right before every request to Google, as the calendar may have been
 * disconnected since. Notes that the request is out. Disconnecting waits for this row, or this for it, so one of the two sees the other.
 */
create function calendar_still(p_booking uuid, p_account uuid, p_lease integer, p_wanted boolean) returns boolean
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  ws uuid;
begin
  select g.workspace_id into ws from calendar_events e join google_accounts g on g.workspace_id = e.workspace_id and g.id = e.account_id
    where e.booking_id = p_booking and e.account_id = p_account and e.lease = p_lease and not g.broken and (g.calendar or not p_wanted) for share of g;
  if not found then return false; end if;
  perform account_call(ws, p_account, p_booking, 'calendar', p_lease::text);
  return true;
end $$;

/** Meetings to write to a calendar or take out of it. What we put in comes out also after the calendar was turned off. */
create function calendar_claim(p_limit integer) returns table (booking_id uuid, account_id uuid, workspace_id uuid, user_id uuid, refresh_token bytea, lease integer, wanted boolean, there boolean, meet boolean,
    starts_at timestamptz, ends_at timestamptz, title text, location text, name text, email text)
  language sql volatile security definer
  set search_path = public, pg_temp
  as $$
    with due as (
      select x.booking_id, x.account_id from calendar_events x join google_accounts g on g.id = x.account_id and not g.broken join workspaces w on w.id = x.workspace_id and w.deleted_at is null
          join bookings b on b.workspace_id = x.workspace_id and b.id = x.booking_id
        where x.due and x.next_at <= now() and (g.calendar or (x.lease > 0 and (b.status = 'cancelled' or b.owner_id is distinct from g.user_id))) order by x.next_at limit least(p_limit, 50) for update of x skip locked
    ), taken as (
      update calendar_events e set lease = e.lease + 1, next_at = now() + interval '2 minutes' from due where e.booking_id = due.booking_id and e.account_id = due.account_id returning e.*
    )
    select t.booking_id, t.account_id, t.workspace_id, g.user_id, g.refresh_token, t.lease, b.status <> 'cancelled' and b.owner_id is not distinct from g.user_id, t.there, p.location is null and b.meet_url is null,
        b.starts_at, b.ends_at, p.name, coalesce(p.location, b.meet_url), b.name, b.email::text
      from taken t join google_accounts g on g.id = t.account_id
      join bookings b on b.workspace_id = t.workspace_id and b.id = t.booking_id
      join booking_pages p on p.workspace_id = b.workspace_id and p.id = b.page_id
  $$;

/** How a try went: 'done', or 'retry' (about a day long). A meeting that changed meanwhile stays due. */
create function calendar_done(p_booking uuid, p_account uuid, p_lease integer, p_result text, p_there boolean, p_meet text) returns void
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  e calendar_events;
  waits interval[] := array['10 seconds', '30 seconds', '1 minute', '5 minutes', '30 minutes', '2 hours', '6 hours', '12 hours'];
begin
  delete from account_calls c where c.account_id = p_account and c.item_id = p_booking and c.kind = 'calendar' and c.claim = p_lease::text;
  -- The meeting first: changing one takes its row before these.
  perform from bookings b where b.id = p_booking for no key update;
  select * into e from calendar_events x where x.booking_id = p_booking and x.account_id = p_account for update;
  if not found then return; end if;
  update calendar_events x set there = p_there where x.booking_id = p_booking and x.account_id = p_account and x.there <> p_there;
  if p_meet is not null then
    update bookings b set meet_url = p_meet from google_accounts g where b.id = p_booking and b.status = 'booked' and g.id = p_account and g.user_id = b.owner_id and b.meet_url is null;
  end if;
  -- calendar_follow() sets next_at to now, so a claim's two minutes tell whether something came in between.
  if e.lease <> p_lease then
    -- Someone else had it meanwhile, and this may have undone their work: look once more.
    update calendar_events x set due = true, next_at = now() where x.booking_id = p_booking and x.account_id = p_account;
    return;
  end if;
  if e.next_at <= now() then return; end if;
  update calendar_events x set due = p_result = 'retry' and e.tries < cardinality(waits), tries = case when p_result = 'retry' then e.tries + 1 else 0 end,
      next_at = now() + coalesce(waits[e.tries + 1], interval '0')
    where x.booking_id = p_booking and x.account_id = p_account;
end $$;

/**
 * As before. It holds the meeting without keeping others from pointing at it: connecting a calendar does that, while it
 * holds the account that changing a meeting waits for.
 */
create or replace function booking_change(p_id uuid, p_start timestamptz, p_ip inet) returns text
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
  select * into b from bookings x where x.id = p_id for no key update;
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

grant update (meet_url) on bookings to auth_definer;
do $$
declare
  f regprocedure;
begin
  for f in select p.oid::regprocedure from pg_proc p where p.pronamespace = 'public'::regnamespace
    and p.proname = any (array['google_needs_role', 'calendar_due', 'calendar_read', 'google_refused', 'calendar_follow', 'calendar_fill', 'calendar_claim', 'calendar_done',
      'calendar_leave', 'calendar_leftover_due', 'calendar_leftover_end', 'calendar_leftover_sweep', 'calendar_leftover_claim', 'calendar_leftover_done', 'calendar_leftover_still', 'calendar_still', 'calendar_due_still', 'account_call']) loop
    execute format('revoke all on function %s from public', f);
    execute format('alter function %s owner to auth_definer', f);
  end loop;
end $$;
grant execute on function calendar_due(uuid, integer), calendar_due_still(uuid, text), calendar_read(uuid, text, timestamptz, jsonb), google_refused(uuid, bytea) to app_user;
grant execute on function calendar_claim(integer), calendar_done(uuid, uuid, integer, text, boolean, text), google_refused(uuid, bytea),
  calendar_leftover_claim(integer), calendar_leftover_done(uuid, uuid, integer, text), calendar_leftover_still(uuid, uuid, integer), calendar_still(uuid, uuid, integer, boolean) to job_runner;
