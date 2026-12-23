-- 0043 · Client portal: logins, what a client sees, and their answers (Phase 2, tickets 28 and 29).
--
-- Clients are not staff: they have their own table, sessions and database
-- role (portal_user, made in 0001). That role reads only the columns granted
-- below, and only rows of the one contact it signed in as; app_portal_contact()
-- is asked on every statement, so access ends the moment it is taken away.

create table portal_users (
  id              uuid primary key,
  workspace_id    uuid not null references workspaces (id) on delete restrict,
  contact_id      uuid not null,
  email           citext not null check (char_length(email) between 3 and 254),
  password_hash   text,
  password_set_at timestamptz,
  -- One live link to choose a password, for a first sign-in or a reset.
  link_hash       bytea constraint uq_portal_users_link unique check (octet_length(link_hash) = 32),
  link_expires_at timestamptz,
  disabled_at     timestamptz,
  -- Goes up each time the login may have passed to someone else. What was said under another number is not theirs.
  holder          integer not null default 1 check (holder >= 1),
  last_sign_in_at timestamptz,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  constraint uq_portal_users_ws_id unique (workspace_id, id),
  constraint uq_portal_users_contact unique (workspace_id, contact_id),
  constraint ck_portal_users_password check ((password_hash is null) = (password_set_at is null)),
  constraint ck_portal_users_link check ((link_hash is null) = (link_expires_at is null)),
  constraint fk_portal_users_contact foreign key (workspace_id, contact_id) references contacts (workspace_id, id) on delete cascade
);
-- One live login for an address. An ended one does not hold it: the address may be someone else's by then.
create unique index uq_portal_users_email on portal_users (workspace_id, email) where disabled_at is null;
create trigger trg_portal_users_updated before update on portal_users for each row execute function set_updated_at();

-- The hashes are written but never read back by the app.
grant select (id, workspace_id, contact_id, email, holder, password_set_at, link_expires_at, disabled_at, last_sign_in_at, created_at, updated_at),
  insert (id, workspace_id, contact_id, email, link_hash, link_expires_at),
  update (email, link_hash, link_expires_at, disabled_at, updated_at) on portal_users to app_user;
alter table portal_users enable row level security;
alter table portal_users force row level security;
create policy portal_users_read on portal_users for select to app_user
  using (workspace_id = (select app_workspace_id()) and (select app_role()) is not null);
create policy portal_users_insert on portal_users for insert to app_user
  with check (workspace_id = (select app_workspace_id()) and (select app_role()) in ('owner', 'admin', 'member'));
create policy portal_users_update on portal_users for update to app_user
  using (workspace_id = (select app_workspace_id()) and (select app_role()) in ('owner', 'admin', 'member'))
  with check (workspace_id = (select app_workspace_id()));

-- Reached only through the functions below.
create table portal_sessions (
  token_hash     bytea primary key check (octet_length(token_hash) = 32),
  workspace_id   uuid not null references workspaces (id) on delete restrict,
  portal_user_id uuid not null,
  expires_at     timestamptz not null,
  last_seen_at   timestamptz not null default now(),
  created_at     timestamptz not null default now(),
  constraint fk_portal_sessions_user foreign key (workspace_id, portal_user_id) references portal_users (workspace_id, id) on delete cascade
);
create index idx_portal_sessions_user on portal_sessions (workspace_id, portal_user_id);
alter table portal_sessions enable row level security;
alter table portal_sessions force row level security;

-- What a client said, about which version, and as whom. Never changed.
create table client_answers (
  id             uuid primary key,
  workspace_id   uuid not null references workspaces (id) on delete restrict,
  portal_user_id uuid not null,
  holder         integer not null check (holder >= 1),
  signed_as      text not null check (char_length(signed_as) between 1 and 500),
  quote_id       uuid,
  milestone_id   uuid,
  project_id     uuid,
  -- The milestone's or proposal's name as the client saw it.
  subject        text not null check (char_length(subject) between 1 and 200),
  version        text not null check (char_length(version) between 1 and 40),
  answer         text not null check (answer = any (array['accepted', 'declined', 'approved', 'changes'])),
  comment        text check (btrim(comment) <> '' and char_length(comment) <= 2000),
  ip             inet,
  created_at     timestamptz not null default now(),
  constraint uq_client_answers_ws_id unique (workspace_id, id),
  constraint ck_client_answers_about check (case when quote_id is not null
    then project_id is null and milestone_id is null and answer = any (array['accepted', 'declined'])
    else project_id is not null and answer = any (array['approved', 'changes']) end),
  constraint ck_client_answers_changes check (answer <> 'changes' or comment is not null),
  constraint fk_client_answers_user foreign key (workspace_id, portal_user_id) references portal_users (workspace_id, id) on delete cascade,
  constraint fk_client_answers_quote foreign key (workspace_id, quote_id) references quotes (workspace_id, id) on delete cascade,
  -- A deleted milestone's answers stay with the project.
  constraint fk_client_answers_project foreign key (workspace_id, project_id) references projects (workspace_id, id) on delete cascade
);
create index idx_client_answers_quote on client_answers (workspace_id, quote_id, created_at desc) where quote_id is not null;
create index idx_client_answers_project on client_answers (workspace_id, project_id, created_at desc) where project_id is not null;
create index idx_client_answers_user on client_answers (workspace_id, portal_user_id);
grant select on client_answers to app_user;
alter table client_answers enable row level security;
alter table client_answers force row level security;
create policy client_answers_read on client_answers for select to app_user
  using (workspace_id = (select app_workspace_id()) and (select app_role()) is not null);

-- Counts every change of a proposal, so a page that shows an older one cannot replace what the client just decided.
alter table quotes add column revision integer not null default 1 check (revision >= 1);
create function bump_quote_revision() returns trigger
  language plpgsql
  set search_path = public, pg_temp
  as $$ begin new.revision := old.revision + 1; return new; end $$;
create trigger trg_quotes_revision before update on quotes for each row execute function bump_quote_revision();

/**
 * A client's decision is only replaced or deleted by a request that names the proposal as seen (app.seen_quote), which the
 * app does after comparing revisions. Kept here so that an app version from before this, which knows nothing of answers, is refused.
 */
create function keep_client_decision() returns trigger
  language plpgsql
  set search_path = public, pg_temp
  as $$
begin
  if current_setting('app.seen_quote', true) is distinct from old.id::text
    and exists (select from client_answers a where a.workspace_id = old.workspace_id and a.quote_id = old.id) then
    raise exception 'a client answered this proposal' using errcode = 'C2B06';
  end if;
  return new;
end $$;
create trigger trg_quotes_decision before update on quotes for each row
  when (new.status is distinct from old.status or new.deleted_at is distinct from old.deleted_at) execute function keep_client_decision();

grant select, update on portal_users to auth_definer;
grant select, insert, update, delete on portal_sessions to auth_definer;
grant select, insert on client_answers to auth_definer;
grant select on projects, milestones to auth_definer;
grant update (updated_at) on contacts to auth_definer; -- only to lock a row
grant update (updated_at) on projects to auth_definer; -- only to lock a row
grant update (status, accepted_at, declined_at, updated_at) on quotes to auth_definer;
grant insert on tasks to auth_definer;
create policy auth_definer_portal on portal_users for all to auth_definer using (true) with check (true);
create policy auth_definer_portal on portal_sessions for all to auth_definer using (true) with check (true);
create policy auth_definer_portal on client_answers for all to auth_definer using (true) with check (true);
create policy auth_definer_portal_lock on contacts for update to auth_definer using (true) with check (false);
create policy auth_definer_portal_read on projects for select to auth_definer using (true);
create policy auth_definer_portal_lock on projects for update to auth_definer using (true) with check (true);
create policy auth_definer_portal_read on milestones for select to auth_definer using (true);
create policy auth_definer_portal_answer on quotes for update to auth_definer using (true) with check (true);
create policy auth_definer_portal_task on tasks for insert to auth_definer with check (true);

/**
 * A password belongs to the person who chose it. Taking access away or giving the login another address
 * forgets it, so being let in again takes the new link, and not the old password. Whoever is let in then
 * starts afresh: a mailbox can change hands without changing its address.
 */
create function forget_portal_password() returns trigger
  language plpgsql
  set search_path = public, pg_temp
  as $$
begin
  new.password_hash := null;
  new.password_set_at := null;
  new.holder := old.holder + 1;
  return new;
end $$;
create trigger trg_portal_users_forget before update on portal_users for each row
  when (new.email is distinct from old.email or (new.disabled_at is not null and old.disabled_at is null)) execute function forget_portal_password();

/** A contact with another address may be another person, so the login ends until the team makes a new link. */
create function end_portal_of_old_address() returns trigger
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
begin
  update portal_users u set disabled_at = now(), link_hash = null, link_expires_at = null
    where u.workspace_id = new.workspace_id and u.contact_id = new.id and u.disabled_at is null and u.email is distinct from new.email;
  if found then
    insert into audit_logs (id, workspace_id, actor_type, actor_id, action, entity_type, entity_id)
      values (gen_random_uuid(), new.workspace_id, case when app_actor_id() is null then 'system' else 'user' end, app_actor_id(), 'contact.portal_revoked', 'contact', new.id);
  end if;
  return null;
end $$;
create trigger trg_contacts_portal_address after update of email on contacts for each row
  when (new.email is distinct from old.email) execute function end_portal_of_old_address();

/** Taking access away, or a new password, ends every session. */
create function end_portal_sessions() returns trigger
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
begin
  delete from portal_sessions s where s.workspace_id = new.workspace_id and s.portal_user_id = new.id;
  return null;
end $$;
create trigger trg_portal_users_disabled after update on portal_users for each row
  when (new.disabled_at is distinct from old.disabled_at or new.password_hash is distinct from old.password_hash) execute function end_portal_sessions();

/** For sign-in: one row when this person may sign in here. */
create function portal_find_user(p_workspace uuid, p_email citext) returns table (id uuid, password_hash text)
  language sql stable security definer
  set search_path = public, pg_temp
  as $$
    select u.id, u.password_hash from portal_users u
      join contacts c on c.workspace_id = u.workspace_id and c.id = u.contact_id and c.deleted_at is null
      join workspaces w on w.id = u.workspace_id and w.deleted_at is null
      where u.workspace_id = p_workspace and u.email = p_email and u.disabled_at is null and u.password_hash is not null
  $$;

/** Opens a session, only while the password that was checked is still the current one. */
create function portal_start_session(p_user uuid, p_password_hash text, p_token bytea) returns boolean
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  u portal_users;
begin
  select * into u from portal_users t where t.id = p_user and t.password_hash = p_password_hash and t.disabled_at is null
    and exists (select from contacts c where c.workspace_id = t.workspace_id and c.id = t.contact_id and c.deleted_at is null) for update;
  if not found then return false; end if;
  delete from portal_sessions s where s.workspace_id = u.workspace_id and s.portal_user_id = u.id and s.expires_at < now();
  insert into portal_sessions (token_hash, workspace_id, portal_user_id, expires_at) values (p_token, u.workspace_id, u.id, now() + interval '30 days');
  update portal_users set last_sign_in_at = now() where id = u.id;
  return true;
end $$;

/** Who a link is for, or nothing for an unknown, used or expired one. */
create function portal_open_link(p_link bytea) returns table (email text, business text)
  language sql stable security definer
  set search_path = public, pg_temp
  as $$
    select u.email::text, w.name from portal_users u
      join contacts c on c.workspace_id = u.workspace_id and c.id = u.contact_id and c.deleted_at is null
      join workspaces w on w.id = u.workspace_id and w.deleted_at is null
      where u.link_hash = p_link and u.link_expires_at > now() and u.disabled_at is null
  $$;

/** Spends a link: sets the password, ends older sessions and opens a new one. Null when the link no longer works. */
create function portal_use_link(p_link bytea, p_password_hash text, p_token bytea) returns uuid
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  u portal_users;
begin
  select t.* into u from portal_users t where t.link_hash = p_link and t.link_expires_at > now() and t.disabled_at is null for update;
  if not found or not exists (select from portal_open_link(p_link)) then return null; end if;
  update portal_users set password_hash = p_password_hash, password_set_at = now(), link_hash = null, link_expires_at = null where id = u.id;
  insert into audit_logs (id, workspace_id, actor_type, actor_id, action, entity_type, entity_id, diff)
    values (gen_random_uuid(), u.workspace_id, 'portal_user', u.id, 'contact.portal_password_set', 'contact', u.contact_id, '{"fields": ["password"]}');
  if not portal_start_session(u.id, p_password_hash, p_token) then return null; end if;
  return u.workspace_id;
end $$;

/** Whose session this is. Ends after 30 days, or 7 without use. */
create function portal_session(p_token bytea) returns table (portal_user_id uuid, workspace_id uuid)
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
#variable_conflict use_column
declare
  seen timestamptz;
begin
  select s.portal_user_id, s.workspace_id, s.last_seen_at into portal_user_id, workspace_id, seen
    from portal_sessions s
    join portal_users u on u.workspace_id = s.workspace_id and u.id = s.portal_user_id and u.disabled_at is null
    join contacts c on c.workspace_id = u.workspace_id and c.id = u.contact_id and c.deleted_at is null
    join workspaces w on w.id = s.workspace_id and w.deleted_at is null
    where s.token_hash = p_token and s.expires_at > now() and s.last_seen_at > now() - interval '7 days';
  if not found then return; end if;
  -- At most once an hour, so reading does not write each time.
  if seen < now() - interval '1 hour' then
    update portal_sessions s set last_seen_at = now() where s.token_hash = p_token;
  end if;
  return next;
end $$;

create function portal_end_session(p_token bytea) returns void
  language sql volatile security definer
  set search_path = public, pg_temp
  as $$ delete from portal_sessions where token_hash = p_token $$;

/** Which session a request came in with. */
create function app_portal_session() returns bytea
  language sql stable
  set search_path = public, pg_temp
  as $$ select decode(nullif(current_setting('app.portal_session', true), ''), 'hex') $$;

/** The contact the portal is acting for; null when access or this very session has ended, also while a request is under way. */
create function app_portal_contact() returns uuid
  language sql stable security definer
  set search_path = public, pg_temp
  as $$
    select u.contact_id from portal_users u
      join contacts c on c.workspace_id = u.workspace_id and c.id = u.contact_id and c.deleted_at is null
      join portal_sessions s on s.workspace_id = u.workspace_id and s.portal_user_id = u.id and s.token_hash = app_portal_session()
      where u.id = app_actor_id() and u.workspace_id = app_workspace_id() and u.disabled_at is null
  $$;

/** Which person of this login is here now. */
create function app_portal_holder() returns integer
  language sql stable security definer
  set search_path = public, pg_temp
  as $$ select u.holder from portal_users u where u.id = app_actor_id() and u.workspace_id = app_workspace_id() $$;

/**
 * Whether a paper was made out to the address this login is for. Another address may be another person's, so theirs stay
 * hidden: the team shares those by link, or sends the proposal again. One without an address counts, as the team has checked who the client is.
 */
create function portal_addressed(p_parties jsonb) returns boolean
  language sql stable security definer
  set search_path = public, pg_temp
  as $$
    select p_parties #>> '{buyer,email}' is null or exists (select from portal_users u
      where u.id = app_actor_id() and u.workspace_id = app_workspace_id() and u.email = (p_parties #>> '{buyer,email}')::citext)
  $$;

/** Names the person a version is shown to. */
create function portal_who(p_contact uuid, p_holder integer) returns text
  language sql immutable
  set search_path = public, pg_temp
  as $$ select p_contact || '/' || p_holder $$;
create function app_portal_who() returns text
  language sql stable
  set search_path = public, pg_temp
  as $$ select portal_who(app_portal_contact(), app_portal_holder()) $$;

/** The names at the top of the portal. */
create function portal_me() returns table (name text, email text, business text)
  language sql stable security definer
  set search_path = public, pg_temp
  as $$
    select c.name, u.email::text, w.name from portal_users u
      join contacts c on c.workspace_id = u.workspace_id and c.id = u.contact_id
      join workspaces w on w.id = u.workspace_id
      where u.id = app_actor_id() and u.workspace_id = app_workspace_id() and u.contact_id = app_portal_contact()
  $$;

/**
 * A proposal or invoice of theirs, as printed. Drafts are not theirs to see, nor are papers from before 0036,
 * which do not say who they were for: the team checks those and shares them by link, or sends the proposal again.
 */
create function portal_document(p_invoice uuid, p_quote uuid) returns jsonb
  language sql stable security definer
  set search_path = public, pg_temp
  as $$
    select d.doc from (select document_json(app_workspace_id(), p_invoice, p_quote) as doc) d
      where d.doc ->> 'status' <> 'draft' and d.doc -> 'assumed' is distinct from 'true' and num_nonnulls(p_invoice, p_quote) = 1 and portal_addressed(d.doc)
        and app_portal_contact() = coalesce(
          (select i.contact_id from invoices i where i.workspace_id = app_workspace_id() and i.id = p_invoice),
          (select q.contact_id from quotes q where q.workspace_id = app_workspace_id() and q.id = p_quote and q.parties is not null))
  $$;

/** Names what a proposal offers, to whom and in which sending: a page left open for one client never answers for the next. */
create function quote_version(p_title text, p_currency text, p_items jsonb, p_valid_until date, p_who text, p_sent timestamptz) returns text
  language sql stable
  set search_path = public, pg_temp
  as $$ select left(encode(sha256(convert_to(jsonb_build_array(p_title, p_currency, p_items, p_valid_until, p_who, extract(epoch from p_sent))::text, 'UTF8')), 'hex'), 40) $$;

/** The same for a milestone. created_at tells it from a deleted one whose id was used again. */
create function milestone_version(p_revision integer, p_who text, p_created timestamptz) returns text
  language sql stable
  set search_path = public, pg_temp
  as $$ select left(encode(sha256(convert_to(jsonb_build_array(p_revision, p_who, extract(epoch from p_created))::text, 'UTF8')), 'hex'), 40) $$;

/**
 * Records a client's answer and gives the team a task about it, which their
 * reminder shows within a minute. Returns ok, or why not. The same id again is
 * a retry and changes nothing.
 */
create function portal_answer(p_id uuid, p_quote uuid, p_milestone uuid, p_version text, p_answer text, p_comment text, p_ip inet) returns text
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  ws uuid := app_workspace_id();
  me uuid := app_actor_id();
  held integer;
  client contacts;
  had client_answers;
  q quotes;
  m milestones;
  about text;
  assignee uuid;
begin
  if num_nonnulls(p_quote, p_milestone) <> 1 then return 'not_found'; end if;
  -- All held to the end: once the team is told that the client is deleted or their access has ended, no answer can still
  -- come in. The contact first, as everyone else who takes both does.
  select c.* into client from contacts c where c.workspace_id = ws and c.deleted_at is null
    and c.id = (select u.contact_id from portal_users u where u.workspace_id = ws and u.id = me) for share;
  if not found then return 'not_found'; end if;
  select u.holder into held from portal_users u where u.workspace_id = ws and u.id = me and u.disabled_at is null for share;
  if not found then return 'not_found'; end if;
  perform from portal_sessions s where s.workspace_id = ws and s.portal_user_id = me and s.token_hash = app_portal_session() for share; -- the same for signing out
  if not found then return 'not_found'; end if;
  if client.id is distinct from app_portal_contact() then return 'not_found'; end if;
  perform pg_advisory_xact_lock(hashtextextended('client_answers:' || me, 0));
  select * into had from client_answers a where a.id = p_id;
  if found then
    return case when (had.workspace_id, had.portal_user_id, had.holder, had.quote_id, had.milestone_id, had.answer, had.comment, had.version)
      is not distinct from (ws, me, held, p_quote, p_milestone, p_answer, p_comment, p_version) then 'ok' else 'id_taken' end;
  end if;

  if p_quote is not null then
    select t.* into q from quotes t where t.workspace_id = ws and t.id = p_quote and t.contact_id = client.id and t.status <> 'draft' and t.parties is not null and portal_addressed(t.parties) and t.deleted_at is null for update;
    if not found then return 'not_found'; end if;
    if quote_version(q.title, q.currency, q.items, q.valid_until, app_portal_who(), q.sent_at) <> p_version then return 'stale'; end if;
    if q.status <> 'sent' then return 'answered'; end if;
    if p_answer = 'accepted' and q.valid_until < (select (now() at time zone known_time_zone(w.timezone))::date from workspaces w where w.id = ws) then return 'expired'; end if;
    perform set_config('app.seen_quote', q.id::text, true);
    update quotes t set status = p_answer, accepted_at = case when p_answer = 'accepted' then now() end, declined_at = case when p_answer = 'declined' then now() end
      where t.id = q.id;
    about := q.title;
  else
    -- The team changes milestones under this lock, so what is read next stays true until the answer is in.
    perform from projects p where p.workspace_id = ws and p.id = (select t.project_id from milestones t where t.workspace_id = ws and t.id = p_milestone) for share;
    select t.* into m from milestones t join projects p on p.workspace_id = t.workspace_id and p.id = t.project_id
      where t.workspace_id = ws and t.id = p_milestone and t.client_visible and p.contact_id = client.id and p.deleted_at is null;
    if not found then return 'not_found'; end if;
    if milestone_version(m.revision, app_portal_who(), m.created_at) <> p_version then return 'stale'; end if;
    about := m.name;
  end if;

  insert into client_answers (id, workspace_id, portal_user_id, holder, signed_as, quote_id, milestone_id, project_id, subject, version, answer, comment, ip)
    values (p_id, ws, me, held, client.name, q.id, m.id, m.project_id, about, p_version, p_answer, p_comment, p_ip);
  insert into audit_logs (id, workspace_id, actor_type, actor_id, action, entity_type, entity_id, ip)
    values (gen_random_uuid(), ws, 'portal_user', me, case when q.id is not null then 'quote.' || p_answer else 'project.client_' || p_answer end,
      case when q.id is not null then 'quote' else 'project' end, coalesce(q.id, m.project_id), p_ip);

  -- The client's owner if still here, else the longest-standing owner of the workspace. Held, so someone leaving now cannot undo the answer;
  -- one already on the way out is passed over, as waiting for them while they wait for the contact would end in a deadlock.
  select s.user_id into assignee from memberships s where s.workspace_id = ws and (s.role = 'owner' or (s.user_id = client.owner_id and s.role <> 'viewer'))
    order by (s.user_id = client.owner_id) desc nulls last, s.created_at limit 1 for share skip locked;
  insert into tasks (id, workspace_id, title, assignee_id, due_at, quote_id, project_id, create_hash)
    values (gen_random_uuid(), ws, btrim(left(format(case p_answer when 'changes' then '%s asked for changes: %s' else '%s ' || p_answer || ': %s' end, left(client.name, 80), about), 200)),
      assignee, now(), q.id, m.project_id, sha256(p_id::text::bytea));
  return 'ok';
end $$;

-- What the portal's own role reads. Notes, weights, team names and drafts are not granted or not matched.
grant select (id, workspace_id, name, contact_id, status, progress, start_on, due_on, created_at, deleted_at) on projects to portal_user;
grant select (id, workspace_id, project_id, name, position, due_on, done_at, client_visible, revision, created_at) on milestones to portal_user;
grant select (id, workspace_id, contact_id, title, status, currency, total_paise, fy, seq, due_on, issued_at, created_at, deleted_at) on invoices to portal_user;
grant select (id, workspace_id, contact_id, number, title, status, currency, items, total_paise, valid_until, sent_at, deleted_at) on quotes to portal_user;
grant select (workspace_id, portal_user_id, holder, quote_id, milestone_id, project_id, version, answer, comment, created_at) on client_answers to portal_user;
create policy projects_portal on projects for select to portal_user
  using (workspace_id = (select app_workspace_id()) and contact_id = (select app_portal_contact()) and deleted_at is null);
create policy milestones_portal on milestones for select to portal_user
  using (workspace_id = (select app_workspace_id()) and client_visible
    and exists (select from projects p where p.workspace_id = milestones.workspace_id and p.id = milestones.project_id));
create policy invoices_portal on invoices for select to portal_user
  using (workspace_id = (select app_workspace_id()) and contact_id = (select app_portal_contact()) and status <> 'draft' and parties -> 'assumed' is distinct from 'true' and portal_addressed(parties) and deleted_at is null);
create policy quotes_portal on quotes for select to portal_user
  using (workspace_id = (select app_workspace_id()) and contact_id = (select app_portal_contact()) and status <> 'draft' and parties is not null and portal_addressed(parties) and deleted_at is null);
create policy client_answers_portal on client_answers for select to portal_user
  using (workspace_id = (select app_workspace_id()) and portal_user_id = (select app_actor_id()) and (select app_portal_contact()) is not null and holder = (select app_portal_holder()));

grant execute on function known_time_zone(text) to auth_definer;
revoke all on function forget_portal_password(), end_portal_of_old_address(), end_portal_sessions(), portal_find_user(uuid, citext), portal_start_session(uuid, text, bytea), portal_open_link(bytea), portal_use_link(bytea, text, bytea),
  portal_session(bytea), portal_end_session(bytea), app_portal_session(), app_portal_contact(), portal_me(), portal_document(uuid, uuid), quote_version(text, text, jsonb, date, text, timestamptz), milestone_version(integer, text, timestamptz), app_portal_holder(), portal_addressed(jsonb), portal_who(uuid, integer), app_portal_who(),
  portal_answer(uuid, uuid, uuid, text, text, text, inet) from public;
grant execute on function portal_find_user(uuid, citext), portal_start_session(uuid, text, bytea), portal_open_link(bytea), portal_use_link(bytea, text, bytea),
  portal_session(bytea), portal_end_session(bytea) to app_user;
grant execute on function app_portal_contact(), portal_me(), portal_document(uuid, uuid), portal_answer(uuid, uuid, uuid, text, text, text, inet) to portal_user;
grant execute on function quote_version(text, text, jsonb, date, text, timestamptz), milestone_version(integer, text, timestamptz), app_portal_holder(), portal_addressed(jsonb), portal_who(uuid, integer), app_portal_who() to portal_user, auth_definer;
-- The team sees whether an answer is about the work as it is now.
grant execute on function quote_version(text, text, jsonb, date, text, timestamptz), milestone_version(integer, text, timestamptz), portal_who(uuid, integer) to app_user;
grant execute on function app_portal_session() to auth_definer;
alter function end_portal_sessions() owner to auth_definer;
alter function portal_find_user(uuid, citext) owner to auth_definer;
alter function portal_start_session(uuid, text, bytea) owner to auth_definer;
alter function portal_open_link(bytea) owner to auth_definer;
alter function portal_use_link(bytea, text, bytea) owner to auth_definer;
alter function portal_session(bytea) owner to auth_definer;
alter function portal_end_session(bytea) owner to auth_definer;
alter function app_portal_contact() owner to auth_definer;
alter function app_portal_holder() owner to auth_definer;
alter function portal_addressed(jsonb) owner to auth_definer;
alter function end_portal_of_old_address() owner to auth_definer;
alter function portal_me() owner to auth_definer;
alter function portal_document(uuid, uuid) owner to auth_definer;
alter function portal_answer(uuid, uuid, uuid, text, text, text, inet) owner to auth_definer;
