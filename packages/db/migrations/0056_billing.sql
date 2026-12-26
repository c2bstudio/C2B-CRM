-- 0056 · What the product itself costs: plans, their limits, subscriptions and the usage wallet (ticket 31).
--
-- An agency pays, not a workspace. What the payment company says is always read
-- back from it and stored whole, so events that come twice or out of order do no
-- harm. Limits are kept here, by triggers: contacts and people arrive by many ways.

create table plans (
  key             text primary key check (key = any (array['free', 'starter', 'growth', 'pro', 'agency'])),
  position        integer not null unique,
  monthly_paise   bigint not null check (monthly_paise >= 0),
  yearly_paise    bigint not null check (yearly_paise >= 0),
  -- For each workspace; null is no limit.
  seats           integer not null check (seats > 0),
  contacts        integer not null check (contacts > 0),
  workflows       integer check (workflows >= 0),
  portal_clients  integer check (portal_clients >= 0),
  -- For the agency.
  workspaces      integer not null check (workspaces > 0)
);
insert into plans values
  ('free',    0,      0,       0,  1,    500,    0,    0,  1),
  ('starter', 1,  49900,  499000,  3,   2500,    5,    3,  1),
  ('growth',  2, 124900, 1249000, 10,  25000, null, null,  1),
  ('pro',     3, 249900, 2499000, 25, 100000, null, null,  1),
  ('agency',  4, 499900, 4999000, 25, 100000, null, null, 10);

-- Limits count while a plan can be bought: the worker proves it once a day by opening a subscription at Razorpay and cancelling it,
-- and every sale proves it too. That proof runs out by itself, so nobody is held to a limit for long while the worker stands still, Razorpay is away or its keys are gone.
create table billing_state (
  only_one boolean primary key default true check (only_one),
  enforced_until timestamptz,
  -- Razorpay would not sell a plan the last time somebody tried, by a fault of our own setup.
  refused_at timestamptz,
  -- The keys this is about. What others proved says nothing.
  key_id text
);
insert into billing_state default values;

alter table agencies
  add column trial_plan text references plans (key),
  add column trial_ends_at timestamptz,
  add constraint ck_agencies_trial check ((trial_plan is null) = (trial_ends_at is null));
-- Nobody may give themselves a plan.
revoke update on agencies from app_user;
grant update (name, white_label) on agencies to app_user;
drop policy agency_insert on agencies;
create policy agency_insert on agencies for insert to app_user with check (plan = 'free' and status = 'active' and trial_plan is null and billing_ref is null);

create table subscriptions (
  id          uuid primary key,
  agency_id   uuid not null references agencies (id) on delete restrict,
  plan        text not null references plans (key) check (plan <> 'free'),
  period      text not null check (period = any (array['monthly', 'yearly'])),
  gateway     text not null check (gateway = any (array['razorpay', 'stripe'])),
  gateway_id  text check (gateway_id ~ '^[A-Za-z0-9_]{1,100}$'),
  -- made: waiting for the first payment. past_due: a payment failed and is being tried again.
  status      text not null default 'made' check (status = any (array['made', 'active', 'past_due', 'ended'])),
  pay_url     text check (pay_url ~ '^https://' and char_length(pay_url) <= 1000),
  current_end timestamptz,
  ends        boolean not null default false,
  -- When it was first paid. Of two that were paid the later one is what the customer chose last, whichever was begun first.
  started_at  timestamptz,
  -- Cancelled at the payment company, and paid for until current_end.
  kept        boolean not null default false,
  -- What it changes to when this period is over.
  next_plan   text references plans (key),
  next_period text check (next_period = any (array['monthly', 'yearly'])),
  -- synced_at: how fresh what is stored is. checked_at: when a look was last begun, so a failed one does not make a good answer look old.
  synced_at   timestamptz not null default now(),
  checked_at  timestamptz not null default now(),
  created_by  uuid not null references users (id) on delete restrict,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  constraint uq_subscriptions_gateway unique (gateway, gateway_id),
  constraint uq_subscriptions_agency_id unique (agency_id, id),
  constraint ck_subscriptions_next check ((next_plan is null) = (next_period is null)),
  constraint ck_subscriptions_started check (status = any (array['made', 'ended']) or started_at is not null),
  constraint ck_subscriptions_known check (status = 'made' or gateway_id is not null)
);
create index idx_subscriptions_agency on subscriptions (agency_id, created_at desc);
create index idx_subscriptions_creator on subscriptions (created_by);
create index idx_subscriptions_check on subscriptions (checked_at) where status <> 'ended' and gateway_id is not null;
create trigger trg_subscriptions_updated before update on subscriptions for each row execute function set_updated_at();

-- The payment company's own ids for our plans, by the keys they were made with.
create table gateway_plans (
  key_id       text not null check (key_id ~ '^[A-Za-z0-9_]{1,100}$'),
  plan         text not null references plans (key),
  period       text not null check (period = any (array['monthly', 'yearly'])),
  amount_paise bigint not null check (amount_paise > 0),
  gateway_id   text not null check (gateway_id ~ '^[A-Za-z0-9_]{1,100}$'),
  primary key (key_id, plan, period, amount_paise)
);

create table wallets (
  agency_id     uuid primary key references agencies (id) on delete restrict,
  balance_paise bigint not null default 0 check (balance_paise >= 0),
  -- The most that may be spent in a calendar month; null is no cap.
  cap_paise     bigint check (cap_paise >= 0 and cap_paise <= 100000000),
  low_paise     bigint not null default 10000 check (low_paise >= 0 and low_paise <= 100000000),
  -- Set when the agency was told, cleared once the balance is back up.
  low_told_at   timestamptz,
  updated_at    timestamptz not null default now()
);
create trigger trg_wallets_updated before update on wallets for each row execute function set_updated_at();

-- Only ever added to. ref says what a line is for, so nothing is counted twice.
create table credit_ledger (
  id                  uuid primary key,
  agency_id           uuid not null references agencies (id) on delete restrict,
  -- No foreign key: a workspace can leave the agency, its costs stay.
  workspace_id        uuid,
  reason              text not null check (reason = any (array['top_up', 'whatsapp', 'sms', 'email', 'ai', 'returned', 'refund'])),
  quantity            integer not null default 1 check (quantity > 0),
  delta_paise         bigint not null check (delta_paise <> 0),
  balance_after_paise bigint not null check (balance_after_paise >= 0),
  ref                 text not null check (ref <> '' and char_length(ref) <= 220),
  created_at          timestamptz not null default now(),
  constraint uq_credit_ledger_ref unique (agency_id, reason, ref),
  constraint ck_credit_ledger_way check ((reason = any (array['top_up', 'returned'])) = (delta_paise > 0))
);
create index idx_credit_ledger_agency on credit_ledger (agency_id, created_at desc, id desc);

create table wallet_top_ups (
  id           uuid primary key,
  agency_id    uuid not null references agencies (id) on delete restrict,
  amount_paise bigint not null check (amount_paise >= 10000 and amount_paise <= 10000000),
  gateway      text not null check (gateway = any (array['razorpay', 'stripe'])),
  gateway_id   text check (gateway_id ~ '^[A-Za-z0-9_]{1,100}$'),
  pay_url      text check (pay_url ~ '^https://' and char_length(pay_url) <= 1000),
  paid_at      timestamptz,
  closed_at    timestamptz,
  checked_at   timestamptz not null default now(),
  created_by   uuid not null references users (id) on delete restrict,
  created_at   timestamptz not null default now(),
  constraint uq_wallet_top_ups_gateway unique (gateway, gateway_id)
);
create index idx_wallet_top_ups_agency on wallet_top_ups (agency_id, created_at desc);
create index idx_wallet_top_ups_creator on wallet_top_ups (created_by);
create index idx_wallet_top_ups_due on wallet_top_ups (checked_at) where paid_at is null and closed_at is null and gateway_id is not null;

-- Each payment to us, numbered without gaps in a financial year, with who it was billed to and by as they were then.
create table billing_charges (
  id             uuid primary key,
  agency_id      uuid not null references agencies (id) on delete restrict,
  kind           text not null check (kind = any (array['plan', 'top_up'])),
  about          text not null check (about <> '' and char_length(about) <= 200),
  gateway        text not null check (gateway = any (array['razorpay', 'stripe'])),
  payment_id     text not null check (payment_id ~ '^[A-Za-z0-9_]{1,100}$'),
  currency       char(3) not null default 'INR' check (currency ~ '^[A-Z]{3}$'),
  amount_paise   bigint not null check (amount_paise > 0),
  refunded_paise bigint not null default 0 check (refunded_paise >= 0),
  fy             integer not null check (fy >= 2020 and fy <= 2100),
  seq            integer not null check (seq > 0),
  buyer          jsonb not null check (jsonb_typeof(buyer) = 'object'),
  seller         jsonb not null check (jsonb_typeof(seller) = 'object'),
  paid_at        timestamptz not null,
  created_at     timestamptz not null default now(),
  constraint uq_billing_charges_payment unique (gateway, payment_id),
  constraint uq_billing_charges_number unique (fy, seq),
  constraint ck_billing_charges_refund check (refunded_paise <= amount_paise)
);
create index idx_billing_charges_agency on billing_charges (agency_id, paid_at desc, id desc);

-- Who reads what: the agency's owners. All writes go through the functions below.
create function pays_for(p_agency uuid) returns boolean
  language sql stable
  set search_path = public, pg_temp
  as $$ select p_agency = my_agency() and app_agency_role(p_agency) = 'owner' $$;

do $$
declare
  t text;
begin
  foreach t in array array['plans', 'billing_state', 'subscriptions', 'gateway_plans', 'wallets', 'credit_ledger', 'wallet_top_ups', 'billing_charges'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format('grant select, insert, update on %I to auth_definer', t);
    execute format('create policy auth_definer_all on %I to auth_definer using (true) with check (true)', t);
  end loop;
  foreach t in array array['subscriptions', 'wallets', 'credit_ledger', 'wallet_top_ups', 'billing_charges'] loop
    execute format('grant select on %I to app_user', t);
    execute format('create policy %I on %I for select to app_user using ((select pays_for(agency_id)))', t || '_read', t);
  end loop;
end $$;
grant select on plans to app_user;
create policy plans_read on plans for select to app_user using (true);
grant update (plan, trial_plan, trial_ends_at) on agencies to auth_definer;
create policy auth_definer_agencies_plan on agencies for update to auth_definer using (true) with check (true);

-- Limits ---------------------------------------------------------------------

/** The plan that counts now. The agency that runs the product has the largest one. */
create function plan_of(p_agency uuid) returns text
  language sql stable security definer
  set search_path = public, pg_temp
  as $$
    select case when exists (select from product_operator o join workspaces w on w.id = o.workspace_id where w.agency_id = p_agency) then 'agency'
      when a.trial_ends_at > now() and (select t.position > p.position from plans t, plans p where t.key = a.trial_plan and p.key = a.plan) then a.trial_plan
      else a.plan end
    from agencies a where a.id = p_agency
  $$;

/** Do plan limits count now? */
create function limits_on() returns boolean
  language sql stable security definer
  set search_path = public, pg_temp
  as $$ select coalesce((select b.enforced_until > now() from billing_state b), false) $$;

/** Is there room for what was just added? Waits for others adding the same, so two cannot take the last place. */
create function plan_check(p_workspace uuid, p_kind text) returns void
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  agency uuid;
  p plans;
  allowed integer;
  used integer;
begin
  if not limits_on() then return; end if;
  select w.agency_id into agency from workspaces w where w.id = p_workspace;
  select x.* into p from plans x where x.key = plan_of(agency);
  allowed := case p_kind when 'contacts' then p.contacts when 'people' then p.seats when 'workflows' then p.workflows when 'client logins' then p.portal_clients else p.workspaces end;
  if allowed is null then return; end if;
  perform pg_advisory_xact_lock(hashtextextended('plan:' || p_kind || ':' || case when p_kind = 'workspaces' then agency else p_workspace end::text, 0));
  used := case p_kind
    -- shortcut: counts up to the limit each time, keep a counter when plans allow far more than 100,000.
    when 'contacts' then (select count(*) from (select from contacts c where c.workspace_id = p_workspace and c.deleted_at is null limit allowed + 1) x)
    when 'people' then (select count(*) from memberships m where m.workspace_id = p_workspace)
    when 'workflows' then (select count(*) from workflows f where f.workspace_id = p_workspace and f.live_version is not null and f.deleted_at is null)
    when 'client logins' then (select count(*) from portal_users u where u.workspace_id = p_workspace and u.disabled_at is null)
    else (select count(*) from workspaces w where w.agency_id = agency and w.deleted_at is null) end;
  if used > allowed then
    raise exception using errcode = 'CP001', message = format('The %s plan has room for %s %s. Upgrade to add more.', initcap(p.key), allowed,
      case when allowed = 1 then case p_kind when 'people' then 'person' when 'workspaces' then 'workspace' else rtrim(p_kind, 's') end else p_kind end);
  end if;
end $$;

create function plan_guard() returns trigger
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  w uuid;
begin
  -- Statement by statement: an import of 500 contacts is counted once.
  for w in select distinct x.workspace_id from added x loop perform plan_check(w, tg_argv[0]); end loop;
  return null;
end $$;
create function plan_guard_row() returns trigger
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
begin
  if tg_table_name = 'workspaces' then perform plan_check(new.id, tg_argv[0]); else perform plan_check(new.workspace_id, tg_argv[0]); end if;
  return null;
end $$;

create trigger trg_contacts_plan after insert on contacts referencing new table as added for each statement execute function plan_guard('contacts');
create trigger trg_contacts_plan_back after update of deleted_at on contacts for each row
  when (old.deleted_at is not null and new.deleted_at is null) execute function plan_guard_row('contacts');
create trigger trg_memberships_plan after insert on memberships referencing new table as added for each statement execute function plan_guard('people');
create trigger trg_workflows_plan after insert or update of live_version on workflows for each row
  when (new.live_version is not null) execute function plan_guard_row('workflows');
create trigger trg_portal_users_plan after insert on portal_users for each row execute function plan_guard_row('client logins');
create trigger trg_portal_users_plan_back after update of disabled_at on portal_users for each row
  when (old.disabled_at is not null and new.disabled_at is null) execute function plan_guard_row('client logins');
create trigger trg_workspaces_plan after insert on workspaces for each row execute function plan_guard_row('workspaces');

/** The plan of the current workspace, and how much of it is used. */
create function plan_now() returns jsonb
  language sql stable security definer
  set search_path = public, pg_temp
  as $$
    select jsonb_build_object('plan', p.key, 'enforced', limits_on(), 'trialEndsAt', case when a.trial_ends_at > now() and p.key = a.trial_plan and p.key <> a.plan then a.trial_ends_at end,
      'limits', jsonb_build_object('people', p.seats, 'contacts', p.contacts, 'workflows', p.workflows, 'clientLogins', p.portal_clients, 'workspaces', p.workspaces),
      'used', jsonb_build_object(
        'people', (select count(*) from memberships m where m.workspace_id = w.id),
        'contacts', (select count(*) from contacts c where c.workspace_id = w.id and c.deleted_at is null),
        'workflows', (select count(*) from workflows f where f.workspace_id = w.id and f.live_version is not null and f.deleted_at is null),
        'clientLogins', (select count(*) from portal_users u where u.workspace_id = w.id and u.disabled_at is null),
        'workspaces', (select count(*) from workspaces x where x.agency_id = w.agency_id and x.deleted_at is null)))
    from workspaces w join agencies a on a.id = w.agency_id join plans p on p.key = plan_of(a.id)
    where w.id = app_workspace_id() and app_role() is not null
  $$;

/** The plan to try selling now: the largest, once the proof is about to run out, a day after a refusal, or at once with other keys. Reading plans is no proof. */
create function billing_proof_due(p_key text) returns table (plan text, amount bigint)
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
begin
  update billing_state b set key_id = p_key, enforced_until = null, refused_at = null where b.key_id is distinct from p_key;
  return query select p.key, p.monthly_paise::bigint from plans p, billing_state b
    where (b.enforced_until is null or b.enforced_until < now() + interval '2 hours') and (b.refused_at is null or b.refused_at < now() - interval '1 day')
    order by p.position desc limit 1;
end $$;

/** Turns limits on for a day, or off, for the whole server. */
create function billing_enforce(p_on boolean) returns void
  language sql volatile security definer
  set search_path = public, pg_temp
  as $$
    update billing_state b set enforced_until = case when p_on then now() + interval '1 day' end
  $$;

/** Whether Razorpay sold a plan with these keys just now, to a customer or to try it. While no larger plan can be bought, nobody is held to theirs. A late answer to other keys says nothing about the ones of now. */
/** p_took: how long the answer took. One that was asked for before a refusal came does not undo that refusal. */
create function billing_sells(p_key text, p_ok boolean, p_took interval) returns void
  language sql volatile security definer
  set search_path = public, pg_temp
  as $$
    update billing_state b set refused_at = case when not p_ok then clock_timestamp() end, enforced_until = case when p_ok then now() + interval '1 day' end
      where app_actor_id() is null and b.key_id = p_key and not (p_ok and coalesce(b.refused_at >= clock_timestamp() - p_took, false))
  $$;

-- Telling the agency ---------------------------------------------------------

alter table emails drop constraint emails_kind_check;
alter table emails add constraint emails_kind_check
  check (kind = any (array['invitation', 'password_reset', 'portal_link', 'document', 'booking', 'booking_reminder', 'workflow', 'billing']));

/** Writes to the agency's owners, from the first of its workspaces each is in. */
create function billing_tell(p_agency uuid, p_subject text, p_line text) returns void
  language sql volatile security definer
  set search_path = public, pg_temp
  as $$
    insert into emails (id, workspace_id, kind, to_email, subject, content)
      select gen_random_uuid(), w.id, 'billing', u.email, p_subject, jsonb_build_object('heading', p_subject, 'lines', jsonb_build_array(p_line, 'Open Settings, then Plan and billing, to see it.'))
      from agency_members g join users u on u.id = g.user_id and u.deleted_at is null
      join lateral (select x.id from workspaces x join memberships m on m.workspace_id = x.id and m.user_id = g.user_id
        where x.agency_id = p_agency and x.deleted_at is null order by x.created_at, x.id limit 1) w on true
      where g.agency_id = p_agency and g.role = 'owner'
  $$;

-- Subscriptions --------------------------------------------------------------

/** After a change of plan: the newest workflows past the limit are switched off. Nothing is deleted, and records past a limit stay. */
create function plan_fit(p_agency uuid) returns void
  language sql volatile security definer
  set search_path = public, pg_temp
  as $$
    update workflows f set live_version = null
      from (select x.id, row_number() over (partition by x.workspace_id order by x.created_at, x.id) as n
        from workflows x join workspaces w on w.id = x.workspace_id
        where w.agency_id = p_agency and x.live_version is not null and x.deleted_at is null) o,
        plans p
      where o.id = f.id and limits_on() and p.key = plan_of(p_agency) and p.workflows is not null and o.n > p.workflows
  $$;

/** Starts a subscription; its id comes from the caller, so a retry finds the first one. Agency owners only. */
create function subscription_start(p_id uuid, p_plan text, p_period text, p_gateway text) returns subscriptions
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  agency uuid := my_agency();
  s subscriptions;
begin
  if agency is null or not pays_for(agency) then return null; end if;
  insert into subscriptions (id, agency_id, plan, period, gateway, created_by) values (p_id, agency, p_plan, p_period, p_gateway, app_actor_id()) on conflict (id) do nothing;
  select * into s from subscriptions x where x.id = p_id and x.agency_id = agency and x.plan = p_plan and x.period = p_period and x.gateway = p_gateway;
  return s;
end $$;

/**
 * Stores what the payment company says about a subscription, whole. The agency's
 * plan follows from what it holds: the best one that is running, or free.
 * p_seen is when it was asked: an answer older than the one stored is dropped.
 * p_kept: cancelled there, but paid for until p_end, so it runs until then, also beside another one.
 * p_started: when it was first paid.
 * False when the subscription is unknown or got another gateway id meanwhile.
 */
create function subscription_told(p_id uuid, p_gateway_id text, p_status text, p_plan text, p_period text, p_end timestamptz, p_url text, p_seen timestamptz default now(), p_kept boolean default false, p_started timestamptz default null) returns boolean
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  s subscriptions;
  best text;
begin
  -- What the payment company says comes from it, never from someone signed in.
  if app_actor_id() is not null then return false; end if;
  select * into s from subscriptions x where x.id = p_id;
  if not found then return false; end if;
  perform pg_advisory_xact_lock(hashtextextended('billing:' || s.agency_id::text, 0));
  select * into s from subscriptions x where x.id = p_id for update;
  if s.gateway_id <> p_gateway_id then return false; end if;
  -- Once over, it stays over.
  if s.status = 'ended' or (s.gateway_id is not null and p_seen < s.synced_at) then return true; end if;
  update subscriptions x set gateway_id = p_gateway_id, status = p_status, plan = coalesce(p_plan, x.plan), period = coalesce(p_period, x.period),
      current_end = p_end, pay_url = coalesce(p_url, x.pay_url), synced_at = p_seen, checked_at = now(), ends = x.ends or p_kept, kept = p_kept,
      started_at = coalesce(x.started_at, p_started, case when p_status = any (array['active', 'past_due']) then p_seen end),
      -- A change that was waiting is over once any change has happened.
      next_plan = case when (coalesce(p_plan, x.plan), coalesce(p_period, x.period)) = (x.plan, x.period) then x.next_plan end,
      next_period = case when (coalesce(p_plan, x.plan), coalesce(p_period, x.period)) = (x.plan, x.period) then x.next_period end
    where x.id = p_id;
  if p_status = 'made' and s.status = 'made' then return true; end if;
  select p.key into best from subscriptions x join plans p on p.key = x.plan
    where x.agency_id = s.agency_id and x.status = any (array['active', 'past_due']) order by p.position desc limit 1;
  update agencies a set plan = coalesce(best, 'free') where a.id = s.agency_id and a.plan <> coalesce(best, 'free');
  perform plan_fit(s.agency_id);
  if p_status = 'past_due' and s.status <> 'past_due' then
    perform billing_tell(s.agency_id, 'Your payment did not go through', 'We could not charge you for your plan. It will be tried again; please check your card or bank account so that you keep the plan.');
  elsif p_status = 'ended' and s.status = any (array['active', 'past_due']) and best is null then
    perform billing_tell(s.agency_id, 'Your plan has ended', 'You are on the Free plan now. All your records are kept, and you can choose a plan again at any time.');
  end if;
  return true;
end $$;

/** What the owner asked for at the end of this period: to stop, or another plan. Said once the payment company has agreed. */
create function subscription_later(p_id uuid, p_ends boolean, p_plan text, p_period text) returns void
  language sql volatile security definer
  set search_path = public, pg_temp
  as $$ update subscriptions s set ends = p_ends, next_plan = p_plan, next_period = p_period where s.id = p_id and s.status <> 'ended' and pays_for(s.agency_id) $$;

/** Subscriptions to look at again: an event may have been lost. Holds each for an hour. */
create function subscription_claim(p_limit integer) returns table (id uuid, gateway text, gateway_id text)
  language sql volatile security definer
  set search_path = public, pg_temp
  as $$
    with due as (
      select x.id from subscriptions x where x.status <> 'ended' and x.gateway_id is not null
          -- One that waits to be paid is looked at until Razorpay says that its page ran out, less often as time goes by.
          and x.checked_at < now() - case when (x.status = 'active' and x.current_end > now()) or (x.status = 'made' and x.created_at < now() - interval '1 day') then interval '1 day' else interval '1 hour' end
        order by x.checked_at limit least(p_limit, 50) for update skip locked
    ) update subscriptions s set checked_at = now() from due where s.id = due.id returning s.id, s.gateway, s.gateway_id
  $$;

/** Top-ups to look at again, for the same reason, until each is paid or its link ran out: often on the first day, then once a day. */
create function top_up_claim(p_limit integer) returns table (id uuid, gateway text, gateway_id text)
  language sql volatile security definer
  set search_path = public, pg_temp
  as $$
    with due as (
      select x.id from wallet_top_ups x where x.paid_at is null and x.closed_at is null and x.gateway_id is not null
          and x.checked_at < now() - case when x.created_at > now() - interval '1 day' then interval '15 minutes' else interval '1 day' end
        order by x.checked_at limit least(p_limit, 50) for update skip locked
    ) update wallet_top_ups t set checked_at = now() from due where t.id = due.id returning t.id, t.gateway, t.gateway_id
  $$;

/** Razorpay says that a link ran out unpaid. Links live for a week; a payment that began just before that gets another day to arrive. */
create function top_up_closed(p_id uuid) returns void
  language sql volatile security definer
  set search_path = public, pg_temp
  as $$ update wallet_top_ups t set closed_at = now() where t.id = p_id and t.paid_at is null and t.closed_at is null and t.created_at < now() - interval '8 days' and app_actor_id() is null $$;

/**
 * Which of an agency's subscriptions this one has replaced: these must be cancelled. Those paid before it, and
 * those begun before it was paid and never paid themselves. One whose latest payment failed was paid before that,
 * so it counts. One that is only kept until it ends takes the place of a smaller or equal one, never of a larger.
 */
create function subscription_replaced(p_id uuid) returns table (id uuid, gateway text, gateway_id text, status text)
  language sql stable security definer
  set search_path = public, pg_temp
  as $$
    select o.id, o.gateway, o.gateway_id, o.status from subscriptions n join subscriptions o on o.agency_id = n.agency_id and o.id <> n.id
      join plans pn on pn.key = n.plan join plans po on po.key = o.plan
    where app_actor_id() is null and n.id = p_id and n.status = any (array['active', 'past_due']) and o.status <> 'ended' and not o.kept and o.gateway_id is not null
      -- One that nobody paid is left to run out: it may be paid at the very moment it is cancelled, and is the later choice then.
      and o.started_at is not null and (o.started_at, o.created_at, o.id) < (n.started_at, n.created_at, n.id) and (not n.kept or pn.position >= po.position)
  $$;

-- Money ------------------------------------------------------------------------

/** Tells the owners once when the wallet runs low. */
create function wallet_low(p_agency uuid) returns void
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
begin
  update wallets w set low_told_at = null where w.agency_id = p_agency and w.low_told_at is not null and w.balance_paise >= w.low_paise;
  update wallets w set low_told_at = now() where w.agency_id = p_agency and w.low_told_at is null and w.balance_paise < w.low_paise;
  if found then
    perform billing_tell(p_agency, 'Your wallet is running low', 'Messages and other paid usage stop when it is empty. Top it up to keep them going.');
  end if;
end $$;

/** Notes a payment to us once, numbers its invoice, and fills the wallet when it was a top-up. p_kind (plan, top_up) says what p_about names: the ids come from two screens, and could be the same. */
create function billing_paid(p_charge uuid, p_kind text, p_about uuid, p_payment text, p_currency text, p_amount bigint, p_at timestamptz, p_seller jsonb default '{}') returns boolean
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  agency uuid;
  way text;
  said text;
  top boolean := p_kind = 'top_up';
  year integer := extract(year from (p_at at time zone 'Asia/Kolkata') - interval '3 months')::int;
begin
  if app_actor_id() is not null then return false; end if;
  if top then
    select t.agency_id, t.gateway, 'Wallet top-up' into agency, way, said from wallet_top_ups t where t.id = p_about;
  elsif p_kind = 'plan' then
    select s.agency_id, s.gateway, format('%s plan, %s', initcap(s.plan), s.period) into agency, way, said from subscriptions s where s.id = p_about;
  end if;
  if agency is null then return false; end if;
  if exists (select from billing_charges c where c.gateway = way and c.payment_id = p_payment) then return true; end if;
  perform pg_advisory_xact_lock(hashtextextended('billing:' || agency::text, 0));
  perform pg_advisory_xact_lock(hashtextextended('billing-number:' || year::text, 0));
  insert into billing_charges (id, agency_id, kind, about, gateway, payment_id, currency, amount_paise, fy, seq, buyer, seller, paid_at)
    select p_charge, agency, case when top then 'top_up' else 'plan' end, said, way, p_payment, p_currency, p_amount, year,
      (select coalesce(max(c.seq), 0) + 1 from billing_charges c where c.fy = year),
      jsonb_build_object('name', coalesce(w.legal_name, w.name), 'gstin', w.gstin, 'address', w.address, 'email', w.email), p_seller, p_at
    from workspaces w where w.agency_id = agency order by w.deleted_at nulls first, w.created_at, w.id limit 1
    on conflict (gateway, payment_id) do nothing;
  if not found then return true; end if;
  if top then
    insert into wallets (agency_id) values (agency) on conflict do nothing;
    update wallets w set balance_paise = w.balance_paise + p_amount where w.agency_id = agency;
    insert into credit_ledger (id, agency_id, reason, delta_paise, balance_after_paise, ref)
      select gen_random_uuid(), agency, 'top_up', p_amount, w.balance_paise, p_payment from wallets w where w.agency_id = agency;
    update wallet_top_ups t set paid_at = p_at where t.id = p_about and t.paid_at is null;
    perform wallet_low(agency);
  end if;
  return true;
end $$;

/** We gave money back. p_total is all that was refunded of that payment, so the same news twice changes nothing. */
create function billing_refunded(p_gateway text, p_payment text, p_total bigint) returns boolean
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  c billing_charges;
  back bigint;
begin
  if app_actor_id() is not null then return false; end if;
  select * into c from billing_charges x where x.gateway = p_gateway and x.payment_id = p_payment;
  if not found then return false; end if;
  perform pg_advisory_xact_lock(hashtextextended('billing:' || c.agency_id::text, 0));
  select * into c from billing_charges x where x.id = c.id for update;
  if least(p_total, c.amount_paise) <= c.refunded_paise then return true; end if;
  update billing_charges x set refunded_paise = least(p_total, c.amount_paise) where x.id = c.id;
  if c.kind = 'top_up' then
    -- What was already spent cannot be taken out of the wallet again.
    select least(least(p_total, c.amount_paise) - c.refunded_paise, w.balance_paise) into back from wallets w where w.agency_id = c.agency_id for update;
    if back > 0 then
      update wallets w set balance_paise = w.balance_paise - back where w.agency_id = c.agency_id;
      insert into credit_ledger (id, agency_id, reason, delta_paise, balance_after_paise, ref)
        select gen_random_uuid(), c.agency_id, 'refund', -back, w.balance_paise, p_payment || ':' || p_total from wallets w where w.agency_id = c.agency_id;
    end if;
  end if;
  return true;
end $$;

/** Takes the price of some usage out of the wallet before it happens. 'ok', 'empty' or 'capped'; asking again with the same ref takes nothing more. */
create function wallet_spend(p_workspace uuid, p_reason text, p_quantity integer, p_paise bigint, p_ref text) returns text
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  agency uuid;
  w wallets;
  spent bigint;
begin
  if p_paise <= 0 or p_reason <> all (array['whatsapp', 'sms', 'email', 'ai']) then raise exception 'Not a price'; end if;
  -- Someone signed in spends for the workspace they are in.
  if p_workspace <> app_workspace_id() or (app_workspace_id() is not null and coalesce(app_role(), 'viewer') = 'viewer') then return 'empty'; end if;
  select x.agency_id into agency from workspaces x where x.id = p_workspace;
  if not found then return 'empty'; end if;
  select * into w from wallets x where x.agency_id = agency for update;
  if exists (select from credit_ledger l where l.agency_id = agency and l.reason = p_reason and l.ref = p_ref) then return 'ok'; end if;
  if w.agency_id is null or w.balance_paise < p_paise then return 'empty'; end if;
  if w.cap_paise is not null then
    select -coalesce(sum(l.delta_paise), 0) into spent from credit_ledger l where l.agency_id = agency and l.reason <> all (array['top_up', 'refund'])
      and l.created_at >= date_trunc('month', now() at time zone 'Asia/Kolkata') at time zone 'Asia/Kolkata';
    if spent + p_paise > w.cap_paise then return 'capped'; end if;
  end if;
  update wallets x set balance_paise = x.balance_paise - p_paise where x.agency_id = agency;
  insert into credit_ledger (id, agency_id, workspace_id, reason, quantity, delta_paise, balance_after_paise, ref)
    values (gen_random_uuid(), agency, p_workspace, p_reason, p_quantity, -p_paise, w.balance_paise - p_paise, p_ref);
  perform wallet_low(agency);
  return 'ok';
end $$;

/** Puts back what was taken for usage that did not happen, once. */
create function wallet_return(p_reason text, p_ref text) returns void
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  l credit_ledger;
begin
  for l in select * from credit_ledger x where x.reason = p_reason and x.ref = p_ref loop
    perform 1 from wallets w where w.agency_id = l.agency_id for update;
    insert into credit_ledger (id, agency_id, workspace_id, reason, quantity, delta_paise, balance_after_paise, ref)
      select gen_random_uuid(), l.agency_id, l.workspace_id, 'returned', l.quantity, -l.delta_paise, w.balance_paise - l.delta_paise, p_reason || ':' || p_ref
        from wallets w where w.agency_id = l.agency_id
      on conflict (agency_id, reason, ref) do nothing;
    if found then
      update wallets w set balance_paise = w.balance_paise - l.delta_paise where w.agency_id = l.agency_id;
      perform wallet_low(l.agency_id);
    end if;
  end loop;
end $$;
create index idx_credit_ledger_ref on credit_ledger (reason, ref);

/** Asks for a top-up; a retry with the same id finds the first one. Agency owners only. */
create function top_up_start(p_id uuid, p_amount bigint, p_gateway text) returns wallet_top_ups
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  agency uuid := my_agency();
  t wallet_top_ups;
begin
  if agency is null or not pays_for(agency) then return null; end if;
  insert into wallet_top_ups (id, agency_id, amount_paise, gateway, created_by) values (p_id, agency, p_amount, p_gateway, app_actor_id()) on conflict (id) do nothing;
  select * into t from wallet_top_ups x where x.id = p_id and x.agency_id = agency and x.amount_paise = p_amount and x.gateway = p_gateway;
  return t;
end $$;
create function top_up_made(p_id uuid, p_gateway_id text, p_url text) returns void
  language sql volatile security definer
  set search_path = public, pg_temp
  as $$ update wallet_top_ups t set gateway_id = p_gateway_id, pay_url = p_url where t.id = p_id and t.gateway_id is null and pays_for(t.agency_id) $$;

/** The most to spend in a month, and when to warn. Agency owners only. 'stale' when it is no longer what the owner had on the screen. */
create function wallet_limits(p_cap bigint, p_low bigint, p_was_cap bigint, p_was_low bigint) returns text
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  agency uuid := my_agency();
  w wallets;
begin
  if agency is null or not pays_for(agency) then return 'refused'; end if;
  insert into wallets (agency_id) values (agency) on conflict do nothing;
  select * into w from wallets x where x.agency_id = agency for update;
  if (w.cap_paise, w.low_paise) is not distinct from (p_cap, p_low) then return 'ok'; end if;
  if (w.cap_paise, w.low_paise) is distinct from (p_was_cap, p_was_low) then return 'stale'; end if;
  update wallets x set cap_paise = p_cap, low_paise = p_low where x.agency_id = agency;
  return 'ok';
end $$;

create function gateway_plan(p_key text, p_plan text, p_period text, p_amount bigint) returns text
  language sql stable security definer
  set search_path = public, pg_temp
  as $$ select g.gateway_id from gateway_plans g where g.key_id = p_key and g.plan = p_plan and g.period = p_period and g.amount_paise = p_amount $$;
/** Keeps the first id when two made one at the same time; answers the one that is kept. */
create function gateway_plan_made(p_key text, p_plan text, p_period text, p_amount bigint, p_gateway_id text) returns text
  language sql volatile security definer
  set search_path = public, pg_temp
  as $$
    insert into gateway_plans select p_key, p_plan, p_period, p_amount, p_gateway_id where app_actor_id() is null
      on conflict (key_id, plan, period, amount_paise) do update set gateway_id = gateway_plans.gateway_id returning gateway_id
  $$;
create function gateway_plan_is(p_key text, p_gateway_id text) returns table (plan text, period text)
  language sql stable security definer
  set search_path = public, pg_temp
  as $$ select g.plan, g.period from gateway_plans g where g.key_id = p_key and g.gateway_id = p_gateway_id $$;

grant update (live_version) on workflows to auth_definer;
create policy auth_definer_workflows_off on workflows for update to auth_definer using (true) with check (true);

do $$
declare
  f regprocedure;
  jobs text[] := array['billing_enforce', 'billing_proof_due', 'subscription_claim', 'top_up_claim', 'wallet_return'];
  shared text[] := array['subscription_told', 'subscription_replaced', 'top_up_closed', 'billing_paid', 'billing_refunded', 'wallet_spend', 'gateway_plan_is', 'gateway_plan', 'gateway_plan_made', 'billing_sells'];
  app  text[] := array['pays_for', 'plan_now', 'subscription_start', 'subscription_later', 'top_up_start', 'top_up_made', 'wallet_limits'];
  own  text[] := array['plan_of', 'limits_on', 'plan_check', 'plan_guard', 'plan_guard_row', 'plan_fit', 'billing_tell', 'wallet_low'];
begin
  for f in select p.oid::regprocedure from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname = any (jobs || shared || app || own) loop
    execute format('revoke all on function %s from public', f);
    execute format('grant execute on function %s to auth_definer', f);
  end loop;
  for f in select p.oid::regprocedure from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname = any (jobs || shared) loop
    execute format('grant execute on function %s to job_runner', f);
  end loop;
  for f in select p.oid::regprocedure from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname = any (app || shared) loop
    execute format('grant execute on function %s to app_user', f);
  end loop;
  for f in select p.oid::regprocedure from pg_proc p where p.pronamespace = 'public'::regnamespace and p.prosecdef and p.proname = any (jobs || shared || app || own) loop
    execute format('alter function %s owner to auth_definer', f);
  end loop;
end $$;
