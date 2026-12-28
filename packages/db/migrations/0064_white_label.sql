-- 0064 · White-label and custom domains (tickets 40 and 36).
--
-- An agency's brand (name, colour, logo) replaces ours on the pages and emails of
-- all its workspaces. Three kinds of domain: "app" (the agency's address for the
-- app and the client portal), "mail" (the domain its email comes from) and "site"
-- (one workspace's address for its landing pages, forms and booking pages).
-- The worker sets them up at Cloudflare and Amazon SES. Only an active one is used
-- in links, so a domain that stops working falls back to our own address.
-- When the plan ends, a "site" domain no longer opens. An "app" address still does, in our
-- name: clients hold links to it that they did not choose.

create table brands (
  agency_id  uuid primary key references agencies (id) on delete cascade,
  name       text not null check (btrim(name) = name and name <> '' and char_length(name) <= 60 and name !~ '[[:cntrl:]]'),
  color      text not null check (color ~ '^#[0-9a-f]{6}$'),
  logo       text check (logo ~ '^data:image/png;base64,[A-Za-z0-9+/]+={0,2}$' and char_length(logo) <= 100000),
  revision   integer not null default 0 check (revision >= 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
-- Never the same number twice, so a page opened before a brand was removed does not fit the next one.
create sequence brand_revisions as integer;
grant usage on sequence brand_revisions to auth_definer;
create trigger trg_brands_updated before update on brands for each row execute function set_updated_at();

create table domains (
  id           uuid primary key,
  kind         text not null check (kind = any (array['app', 'mail', 'site'])),
  -- "app" and "mail" belong to the agency, "site" to one workspace: it moves with it.
  agency_id    uuid references agencies (id) on delete cascade,
  workspace_id uuid references workspaces (id) on delete restrict,
  host         text not null check (host ~ '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$' and char_length(host) <= 190),
  -- "mail": the part before the @.
  mailbox      text check (mailbox ~ '^[a-z0-9]([a-z0-9._+-]{0,62}[a-z0-9])?$'),
  -- "site": what its first page shows.
  page_id      uuid,
  status       text not null default 'pending' check (status = any (array['pending', 'active', 'failed', 'removing'])),
  -- The id at Cloudflare; the domain itself at SES.
  provider_id  text check (provider_id <> '' and char_length(provider_id) <= 200),
  -- What to add at the domain's DNS, once SES has said.
  records      jsonb not null default '[]' check (jsonb_typeof(records) = 'array' and char_length(records::text) <= 4000),
  problem      text check (problem <> '' and char_length(problem) <= 300),
  -- When someone last asked for it to be checked: waiting ends two weeks later.
  asked_at     timestamptz not null default now(),
  next_at      timestamptz not null default now(),
  -- What was first asked for: the same id with something else is refused.
  create_hash  bytea,
  -- When it was last seen working.
  worked_at    timestamptz,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  constraint uq_domains_ws_id unique (workspace_id, id),
  constraint ck_domains_owner check ((kind = 'site') = (workspace_id is not null) and (kind = 'site') = (agency_id is null)),
  constraint ck_domains_mailbox check ((kind = 'mail') = (mailbox is not null)),
  constraint ck_domains_page check (page_id is null or kind = 'site'),
  constraint fk_domains_page foreign key (workspace_id, page_id) references landing_pages (workspace_id, id) on delete set null (page_id)
);
-- A name opens one thing, whoever asked first; mail and web may share one.
create unique index uq_domains_host on domains (host, (kind = 'mail'));
create unique index uq_domains_agency on domains (agency_id, kind) where agency_id is not null;
create unique index uq_domains_workspace on domains (workspace_id) where workspace_id is not null;
create index idx_domains_due on domains (next_at);
create index idx_domains_page on domains (workspace_id, page_id) where page_id is not null;
create trigger trg_domains_updated before update on domains for each row execute function set_updated_at();

alter table brands enable row level security;
alter table brands force row level security;
alter table domains enable row level security;
alter table domains force row level security;
grant select, insert, update, delete on brands, domains to auth_definer;
create policy auth_definer_all on brands to auth_definer using (true) with check (true);
create policy auth_definer_all on domains to auth_definer using (true) with check (true);

-- Written only through the functions below.
grant select on brands, domains to app_user;
create policy brands_read on brands for select to app_user using ((select pays_for(agency_id)));
create policy domains_read on domains for select to app_user
  using ((agency_id is not null and (select pays_for(agency_id))) or (workspace_id = (select app_workspace_id()) and (select app_role()) in ('owner', 'admin')));

/** May this agency use this kind of domain, or a brand of its own ('app')? Without billing on the server, everyone may. */
create function domain_allowed(p_agency uuid, p_kind text) returns boolean
  language sql stable security definer
  set search_path = public, pg_temp
  as $$ select not limits_on() or case p_kind when 'site' then plan_of(p_agency) <> 'free' else plan_of(p_agency) = 'agency' end $$;

/** The brand an agency's workspaces show, or null for ours. */
create function brand_of(p_agency uuid) returns jsonb
  language sql stable security definer
  set search_path = public, pg_temp
  as $$ select jsonb_build_object('name', b.name, 'color', b.color, 'logo', b.logo) from brands b where b.agency_id = p_agency and domain_allowed(p_agency, 'app') $$;

/** The agency's own address for a workspace, while it works. */
create function workspace_host(p_workspace uuid) returns text
  language sql stable security definer
  set search_path = public, pg_temp
  as $$
    select d.host from workspaces w join domains d on d.agency_id = w.agency_id and d.kind = 'app' and d.status = 'active'
    where w.id = p_workspace and w.deleted_at is null and domain_allowed(w.agency_id, 'app')
  $$;
create function booking_host(p_booking uuid) returns text
  language sql stable security definer
  set search_path = public, pg_temp
  as $$ select workspace_host(b.workspace_id) from bookings b where b.id = p_booking $$;

/** The brand of the signed-in person's workspace. */
create function my_brand() returns jsonb
  language sql stable security definer
  set search_path = public, pg_temp
  as $$ select brand_of(w.agency_id) from workspaces w where w.id = app_workspace_id() and app_role() is not null $$;

/**
 * Whose brand an account's own mail carries. Only where one agency has every workspace
 * of the person: a link that sets a password never goes to the domain of an agency that
 * is just one of several they work with.
 */
create function person_brand(p_email citext) returns jsonb
  language sql stable security definer
  set search_path = public, pg_temp
  as $$
    select jsonb_build_object('name', brand_of(x.agency) ->> 'name', 'host', x.host, 'agency', x.agency)
    from (select min(w.agency_id::text)::uuid as agency, min(workspace_host(w.id)) as host
      from users u join memberships m on m.user_id = u.id join workspaces w on w.id = m.workspace_id and w.deleted_at is null
      where u.email = p_email and u.deleted_at is null having count(distinct w.agency_id) = 1) x
    where brand_of(x.agency) is not null
  $$;

/** The workspace a public page belongs to, by the kind and id in its address. Ids are chosen by whoever makes the page, so one can exist in two tables. */
create function page_workspace(p_of text, p_id uuid) returns uuid
  language sql stable security definer
  set search_path = public, pg_temp
  as $$
    select w.id from workspaces w where w.deleted_at is null and w.id = case p_of
      when 'portal' then p_id
      when 'p' then (select x.workspace_id from landing_pages x where x.id = p_id)
      when 'f' then (select x.workspace_id from forms x where x.id = p_id)
      when 'f/meet' then (select x.workspace_id from booking_pages x where x.id = p_id)
      when 'f/chat' then (select x.workspace_id from chat_widgets x where x.id = p_id)
      when 'meeting' then (select x.workspace_id from bookings x where x.id = p_id) end
  $$;

/** Does this address speak for the workspace? Someone else's page never shows under it. */
create function host_speaks_for(p_host text, p_workspace uuid) returns boolean
  language sql stable security definer
  set search_path = public, pg_temp
  as $$
    select exists (select from domains d join workspaces w on w.id = p_workspace and w.deleted_at is null
      where d.host = p_host and d.kind <> 'mail' and d.status = 'active' and (d.workspace_id = w.id or d.agency_id = w.agency_id))
  $$;

/**
 * What the web server shows at an address, and in whose name. p_host is null at our own
 * address. p_of and p_page are the kind and the id in the page's address, if it has them:
 * "shows" says whether it belongs here. No row for a domain that is not connected.
 */
create function host_open(p_host text, p_of text, p_page uuid) returns jsonb
  language sql stable security definer
  set search_path = public, pg_temp
  as $$
    select case when p_host is null then
      (select jsonb_build_object('kind', 'own', 'home', null, 'shows', true, 'brand', (select brand_of(w.agency_id) from workspaces w where w.id = page_workspace(p_of, p_page))))
    else
      (select jsonb_build_object('kind', d.kind, 'home', d.page_id,
          'shows', p_page is null or coalesce(host_speaks_for(p_host, page_workspace(p_of, p_page)), false),
          'brand', case d.kind when 'app' then brand_of(d.agency_id) else (select jsonb_build_object('name', w.name, 'color', null, 'logo', null) from workspaces w where w.id = d.workspace_id and w.deleted_at is null) end)
        from domains d where d.host = p_host and d.kind <> 'mail' and d.status = 'active'
          and (d.kind = 'app' or domain_allowed((select w.agency_id from workspaces w where w.id = d.workspace_id), 'site')))
    end
  $$;

/** Whether what a private link opens (a document, client login or invitation) belongs to this address. */
create function host_speaks_for_link(p_host text, p_sha256 bytea) returns boolean
  language sql stable security definer
  set search_path = public, pg_temp
  as $$
    select coalesce(host_speaks_for(p_host, coalesce(
      (select l.workspace_id from document_links l where l.token_hash = p_sha256),
      (select u.workspace_id from portal_users u where u.link_hash = p_sha256),
      (select i.workspace_id from invitations i where i.token_hash = encode(p_sha256, 'hex')))), false)
  $$;

/** Saves the agency's brand. Agency owners only; false when another change came first. */
create function brand_save(p_name text, p_color text, p_logo text, p_revision integer) returns boolean
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  agency uuid := my_agency();
begin
  if agency is null or not pays_for(agency) then raise exception 'Not an owner of the agency' using errcode = '42501'; end if;
  if p_revision = 0 then
    insert into brands (agency_id, name, color, logo, revision) values (agency, p_name, p_color, p_logo, nextval('brand_revisions')) on conflict do nothing;
  else
    update brands b set name = p_name, color = p_color, logo = p_logo, revision = nextval('brand_revisions') where b.agency_id = agency and b.revision = p_revision;
  end if;
  return found;
end $$;
/** Back to our own look. Null when another change came first. */
create function brand_remove(p_revision integer) returns boolean
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  agency uuid := my_agency();
begin
  if agency is null or not pays_for(agency) then raise exception 'Not an owner of the agency' using errcode = '42501'; end if;
  delete from brands b where b.agency_id = agency and b.revision = p_revision;
  if found then return true; end if;
  if exists (select from brands b where b.agency_id = agency) then return null; end if;
  return false;
end $$;

/** May the caller manage this kind of domain where they are now? */
create function domain_manager(p_kind text) returns boolean
  language sql stable
  set search_path = public, pg_temp
  as $$ select coalesce(case p_kind when 'site' then app_role() in ('owner', 'admin') else pays_for(my_agency()) end, false) $$;

/**
 * Connects a domain: ok, again (the same one, sent twice), other (this id was used for something else),
 * have (there is one already), plan, taken, or freed: taken too, but by an unused claim that this let go of. That is kept, not rolled back.
 */
create function domain_add(p_id uuid, p_kind text, p_host text, p_mailbox text, p_page uuid) returns text
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  agency uuid;
  asked bytea := sha256(convert_to(jsonb_build_array(p_kind, p_host, p_mailbox, p_page)::text, 'UTF8'));
begin
  if not domain_manager(p_kind) then raise exception 'Not allowed' using errcode = '42501'; end if;
  select w.agency_id into agency from workspaces w where w.id = app_workspace_id();
  perform pg_advisory_xact_lock(hashtextextended('domain:' || p_host, 0));
  if exists (select from domains d where d.id = p_id) then
    return case when exists (select from domains d where d.id = p_id and d.create_hash = asked and (d.agency_id = agency or d.workspace_id = app_workspace_id())) then 'again' else 'other' end;
  end if;
  if not domain_allowed(agency, p_kind) then return 'plan'; end if;
  -- One that someone else never got to work, or not in two weeks, does not keep the name: it is taken apart, and is free minutes later.
  update domains d set status = 'removing', next_at = now() where d.host = p_host and (d.kind = 'mail') = (p_kind = 'mail') and d.status = 'failed' and (d.worked_at is null or d.worked_at < now() - interval '14 days')
    and d.agency_id is distinct from agency and d.workspace_id is distinct from app_workspace_id();
  if found then return 'freed'; end if;
  if exists (select from domains d where d.host = p_host and (d.kind = 'mail') = (p_kind = 'mail')) then return 'taken'; end if;
  begin
    insert into domains (id, kind, agency_id, workspace_id, host, mailbox, page_id, create_hash)
      values (p_id, p_kind, case when p_kind <> 'site' then agency end, case when p_kind = 'site' then app_workspace_id() end, p_host, p_mailbox, p_page, asked);
  exception when unique_violation then
    return 'have';
  end;
  return 'ok';
end $$;

/** Changes what a domain's first page shows, or the name before the @, when it is still what the person saw. The same change again is fine. */
create function domain_set(p_id uuid, p_mailbox text, p_page uuid, p_was text) returns boolean
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
begin
  update domains d set mailbox = case when d.kind = 'mail' then p_mailbox end, page_id = case when d.kind = 'site' then p_page end
    where (coalesce(d.mailbox, d.page_id::text) is not distinct from p_was or coalesce(d.mailbox, d.page_id::text) is not distinct from coalesce(p_mailbox, p_page::text)) and d.id = p_id and d.status <> 'removing' and domain_manager(d.kind) and (d.agency_id = my_agency() or d.workspace_id = app_workspace_id());
  return found;
end $$;
/** Has it checked again now, and waited for another two weeks. */
create function domain_recheck(p_id uuid) returns boolean
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
begin
  update domains d set asked_at = now(), next_at = now(), status = case when d.status = 'failed' then 'pending' else d.status end
    where d.id = p_id and d.status <> 'removing' and domain_manager(d.kind) and (d.agency_id = my_agency() or d.workspace_id = app_workspace_id());
  return found;
end $$;
/** Out of use at once; the worker then removes it at the provider, and the row with it. */
create function domain_remove(p_id uuid) returns boolean
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
begin
  update domains d set status = 'removing', next_at = now()
    where d.id = p_id and d.status <> 'removing' and domain_manager(d.kind) and (d.agency_id = my_agency() or d.workspace_id = app_workspace_id());
  return found;
end $$;

-- For the worker -------------------------------------------------------------

/** Domains to look at now; each is left alone for five minutes, so a stopped worker's are taken up again. */
create function domain_claim(p_limit integer) returns table (id uuid, kind text, host text, status text, provider_id text, owner uuid)
  language sql volatile security definer
  set search_path = public, pg_temp
  as $$
    update domains d set next_at = now() + interval '5 minutes'
      from (select x.id from domains x where x.next_at <= now() order by x.next_at limit p_limit for update skip locked) due
      where d.id = due.id returning d.id, d.kind, d.host, d.status, d.provider_id, coalesce(d.agency_id, d.workspace_id)
  $$;

/** What the provider said. p_state is null when it did not answer: nothing changes then, but waiting for a new domain still ends two weeks after it was asked for or last worked. */
-- False when it was taken away meanwhile.
create function domain_checked(p_id uuid, p_provider_id text, p_state text, p_records jsonb, p_problem text) returns boolean
  language sql volatile security definer
  set search_path = public, pg_temp
  as $$
    update domains d set provider_id = coalesce(p_provider_id, d.provider_id), records = coalesce(p_records, d.records),
      status = s.next, worked_at = case when s.next = 'active' and p_state = 'active' then now() else d.worked_at end, problem = case when p_state is null then d.problem else nullif(left(p_problem, 300), '') end,
      next_at = now() + case when p_state is null then interval '5 minutes' when s.next = 'active' then interval '1 hour' when s.next = 'failed' then interval '1 day'
        when d.asked_at > now() - interval '1 hour' then interval '1 minute' when d.asked_at > now() - interval '1 day' then interval '10 minutes' else interval '1 hour' end
      from (select x.id, case when x.status = 'removing' then x.status when coalesce(p_state, x.status) = 'pending' and greatest(x.asked_at, x.worked_at) < now() - interval '14 days' then 'failed' else coalesce(p_state, x.status) end as next
        from domains x where x.id = p_id for update) s
      where d.id = s.id and d.status <> 'removing';
    select exists (select from domains d where d.id = p_id and d.status <> 'removing')
  $$;

/** It is gone at the provider too: the name is free again. */
create function domain_removed(p_id uuid) returns void
  language sql volatile security definer
  set search_path = public, pg_temp
  as $$ delete from domains d where d.id = p_id and d.status = 'removing' $$;

-- Mail knows whose name, colour, address and links it carries.
drop function email_claim(integer, boolean);
create function email_claim(p_limit integer, p_campaigns boolean)
  returns table (id uuid, workspace_id uuid, kind text, to_email text, subject text, content jsonb, optional boolean, attempt integer, business text, reply_to text,
    brand text, brand_color text, sender text, host text)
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
        -- A way into someone's account carries an agency's name and address only while they work with no other.
        from (select x.id, w.name, w.email, s.agency_id, s.workspace_id
          from emails x join workspaces w on w.id = x.workspace_id
          left join lateral (select w.agency_id, w.id as workspace_id
            where x.kind <> all (array['password_reset', 'verify_email']) or (person_brand(x.to_email) ->> 'agency')::uuid = w.agency_id) s on true
          where x.id = any (due)) w
        where e.id = w.id and e.status = 'pending'
        returning e.id, e.workspace_id, e.kind, e.to_email::text, e.subject, e.content, e.optional, e.attempts, w.name, w.email,
          brand_of(w.agency_id) ->> 'name', brand_of(w.agency_id) ->> 'color',
          (select d.mailbox || '@' || d.host from domains d where d.agency_id = w.agency_id and d.kind = 'mail' and d.status = 'active' and domain_allowed(w.agency_id, 'app')),
          workspace_host(w.workspace_id);
    exit when found;
  end loop;
end $$;

do $$
declare
  f text;
  for_app text[] := array['brand_save(text, text, text, integer)', 'brand_remove(integer)', 'domain_add(uuid, text, text, text, uuid)', 'domain_set(uuid, text, uuid, text)', 'domain_recheck(uuid)', 'domain_remove(uuid)',
    'my_brand()', 'person_brand(citext)', 'workspace_host(uuid)', 'booking_host(uuid)', 'host_open(text, text, uuid)', 'host_speaks_for_link(text, bytea)', 'domain_allowed(uuid, text)'];
  for_worker text[] := array['domain_claim(integer)', 'domain_checked(uuid, text, text, jsonb, text)', 'domain_removed(uuid)', 'email_claim(integer, boolean)'];
begin
  foreach f in array for_app || for_worker || array['brand_of(uuid)', 'page_workspace(text, uuid)', 'host_speaks_for(text, uuid)'] loop
    execute format('alter function %s owner to auth_definer', f);
    execute format('revoke all on function %s from public', f);
  end loop;
  foreach f in array for_app loop execute format('grant execute on function %s to app_user', f); end loop;
  foreach f in array for_worker loop execute format('grant execute on function %s to job_runner', f); end loop;
end $$;
revoke all on function domain_manager(text) from public;
grant execute on function domain_manager(text) to auth_definer;

/**
 * As in 0063, but an earlier try that ends while a newer one runs is 'unknown': the question is not over yet.
 * How a try ended. 'done': give the answer. 'failed': there is none, and the money went back. 'kept': no answer this time,
 * but it stays paid, so asking again is free.
 * 'spent': the same, and there is no free try left.
 * 'unknown': that payment is not here. The person may have left meanwhile: the answer was still given.
 */
create or replace function ai_end(p_id uuid, p_charge uuid, p_attempt integer, p_ok boolean) returns text
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  u ai_uses;
begin
  select * into u from ai_uses x where x.id = p_id and x.charge = p_charge and x.workspace_id = app_workspace_id() and (x.user_id = app_actor_id() or x.user_id is null) for update;
  if not found then return 'unknown'; end if;
  -- The sweep gave the money back already, so there is no answer to give.
  if u.status = 'failed' then return 'failed'; end if;
  if p_ok then
    update ai_uses x set status = 'done', running = x.running and x.tries <> p_attempt where x.id = p_id;
    return 'done';
  end if;
  -- When a newer try has it now, that one goes on.
  if u.tries = p_attempt then
    update ai_uses x set running = false, status = case when u.status = 'started' then 'failed' else u.status end where x.id = p_id;
  end if;
  if u.tries <> p_attempt and u.running then return 'unknown'; end if;
  -- An hour is left to ask again, so what is promised still holds when they do.
  if u.status <> 'started' or u.tries <> p_attempt then return case when u.tries < 3 and u.created_at > now() - interval '23 hours' then 'kept' else 'spent' end; end if;
  perform wallet_return('ai', 'ai:' || u.charge);
  return 'failed';
end $$;

-- As in 0060. A new secret is always newer than the one before, also on a clock that counts coarsely.
create or replace function provider_token_seen(p_provider text, p_hash bytea) returns void
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  newest bytea := (select t.hash from provider_tokens t where t.provider = p_provider order by t.seen_at desc limit 1);
begin
  -- The day the one before still counts begins at the change, however long ago the worker last said so.
  if newest <> p_hash then update provider_tokens t set seen_at = now() where t.provider = p_provider and t.hash = newest; end if;
  delete from provider_tokens t where t.provider = p_provider and (t.hash <> p_hash and t.seen_at < now() - interval '1 day' or p_hash is null and t.seen_at < now() - interval '1 hour');
  if p_hash is not null then
    insert into provider_tokens as t (provider, hash, seen_at)
      select p_provider, p_hash, greatest(clock_timestamp(), max(o.seen_at) + interval '1 microsecond') from provider_tokens o where o.provider = p_provider and o.hash <> p_hash
      on conflict (provider, hash) do update set seen_at = excluded.seen_at;
  end if;
end $$;
