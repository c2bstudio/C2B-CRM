-- 0066 · Partner programme (ticket 45): agencies bring us customers and earn a share.
--
-- A partner earns on what an account they referred pays for its plan, less GST, in
-- the twelve months from its first payment. Entries are only ever added: a refund
-- adds a minus line, so a commission already paid out comes off the next payout.
-- An entry can be paid out thirty days after the payment it is for.

create table partner_tiers (
  key          text primary key check (key = any (array['registered', 'silver', 'gold'])),
  position     integer not null unique,
  -- Referred accounts paying now that it takes.
  min_accounts integer not null unique check (min_accounts >= 0),
  rate_bp      integer not null check (rate_bp > 0 and rate_bp <= 5000)
);
insert into partner_tiers values ('registered', 0, 0, 1000), ('silver', 1, 5, 1500), ('gold', 2, 15, 2000);

create table partners (
  agency_id      uuid primary key references agencies (id) on delete restrict,
  code           text not null unique check (code ~ '^[a-z0-9]{8}$'),
  -- Who passed the course, by the name they had then.
  certified_name text check (certified_name = btrim(certified_name) and certified_name <> '' and char_length(certified_name) <= 120),
  certified_at   timestamptz,
  -- Set by us: no new referrals and no new commissions.
  stopped_at     timestamptz,
  created_by     uuid not null references users (id) on delete restrict,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  constraint ck_partners_certified check ((certified_name is null) = (certified_at is null))
);
create trigger trg_partners_updated before update on partners for each row execute function set_updated_at();

create table partner_referrals (
  -- An account has one partner.
  agency_id  uuid primary key references agencies (id) on delete restrict,
  partner_id uuid not null references partners (agency_id) on delete restrict,
  source     text not null check (source = any (array['link', 'manual'])),
  created_by uuid references users (id) on delete restrict,
  created_at timestamptz not null default now(),
  constraint ck_partner_referrals_other check (agency_id <> partner_id),
  constraint ck_partner_referrals_by check ((source = 'manual') = (created_by is not null))
);
create index idx_partners_creator on partners (created_by);
create index idx_partner_referrals_creator on partner_referrals (created_by) where created_by is not null;
create index idx_partner_referrals_partner on partner_referrals (partner_id, created_at desc, agency_id);

create table partner_payouts (
  id           uuid primary key,
  partner_id   uuid not null references partners (agency_id) on delete restrict,
  amount_paise bigint not null check (amount_paise > 0),
  -- The bank's reference for the transfer.
  reference    text not null check (reference = btrim(reference) and reference <> '' and char_length(reference) <= 100),
  created_by   uuid not null references users (id) on delete restrict,
  created_at   timestamptz not null default now(),
  constraint uq_partner_payouts_partner_id unique (partner_id, id)
);
create index idx_partner_payouts_partner on partner_payouts (partner_id, created_at desc, id desc);
create index idx_partner_payouts_creator on partner_payouts (created_by);
create index idx_partner_payouts_created on partner_payouts (created_at desc, id desc);

create table partner_entries (
  id           uuid primary key,
  partner_id   uuid not null references partners (agency_id) on delete restrict,
  agency_id    uuid not null references agencies (id) on delete restrict,
  charge_id    uuid not null references billing_charges (id) on delete restrict,
  kind         text not null check (kind = any (array['commission', 'reversal'])),
  -- What the share is of: the payment less GST. For a reversal, what was given back of it.
  base_paise   bigint not null check (base_paise > 0),
  rate_bp      integer not null check (rate_bp > 0 and rate_bp <= 5000),
  amount_paise bigint not null,
  payable_at   timestamptz not null,
  payout_id    uuid,
  created_at   timestamptz not null default now(),
  constraint ck_partner_entries_way check (case kind when 'commission' then amount_paise > 0 else amount_paise < 0 end),
  constraint fk_partner_entries_payout foreign key (partner_id, payout_id) references partner_payouts (partner_id, id) on delete restrict
);
create unique index uq_partner_entries_commission on partner_entries (charge_id) where kind = 'commission';
create index idx_partner_entries_charge on partner_entries (charge_id);
create index idx_partner_entries_partner on partner_entries (partner_id, created_at desc, id desc);
create index idx_partner_entries_agency on partner_entries (agency_id);
create index idx_partner_entries_due on partner_entries (partner_id, payable_at) where payout_id is null;
create index idx_partner_entries_payout on partner_entries (payout_id) where payout_id is not null;

do $$
declare
  t text;
begin
  foreach t in array array['partner_tiers', 'partners', 'partner_referrals', 'partner_payouts', 'partner_entries'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format('grant select, insert, update on %I to auth_definer', t);
    execute format('create policy auth_definer_all on %I to auth_definer using (true) with check (true)', t);
    execute format('grant select on %I to app_user', t);
  end loop;
  foreach t in array array['partner_payouts', 'partner_entries'] loop
    execute format('create policy %I on %I for select to app_user using ((select pays_for(partner_id)))', t || '_read', t);
  end loop;
end $$;
create policy partner_tiers_read on partner_tiers for select to app_user using (true);
create policy partners_read on partners for select to app_user using ((select pays_for(agency_id)));
create policy partner_referrals_read on partner_referrals for select to app_user using ((select pays_for(partner_id)));
-- Taking back a referral given to the wrong partner.
grant delete on partner_referrals, partner_entries to auth_definer;

-- Rules ----------------------------------------------------------------------

/** One mailbox however it is written: capitals, +tags, and dots at Gmail make no other person. */
create function partner_mailbox(p_email text) returns text
  language sql immutable
  set search_path = public, pg_temp
  as $$
    select case when split_part(lower(p_email), '@', 2) = any (array['gmail.com', 'googlemail.com'])
      then replace(split_part(split_part(lower(p_email), '@', 1), '+', 1), '.', '') || '@gmail.com'
      else split_part(split_part(lower(p_email), '@', 1), '+', 1) || '@' || split_part(lower(p_email), '@', 2) end
  $$;

/** Whether the account is the partner's own: an owner who belongs to the partner, by login or mailbox, or the same GSTIN. */
create function partner_is_self(p_partner uuid, p_agency uuid) returns boolean
  language sql stable security definer
  set search_path = public, pg_temp
  as $$
    select p_partner = p_agency or exists (
      select from agency_members a join users u on u.id = a.user_id
        join agency_members b on b.agency_id = p_partner join users v on v.id = b.user_id
      where a.agency_id = p_agency and a.role = 'owner' and (u.id = v.id or partner_mailbox(u.email) = partner_mailbox(v.email))
    ) or exists (
      select from workspaces x join workspaces y on y.agency_id = p_partner and y.gstin = x.gstin where x.agency_id = p_agency
    )
  $$;

/** Pays for a plan now: a plan whose first payment failed, or whose money all went back, was never paid for. */
create function partner_account_pays(p_agency uuid) returns boolean
  language sql stable security definer
  set search_path = public, pg_temp
  as $$
    select exists (select from subscriptions s where s.agency_id = p_agency and s.status = any (array['active', 'past_due']))
      and exists (select from billing_charges c where c.agency_id = p_agency and c.kind = 'plan' and c.refunded_paise < c.amount_paise)
  $$;

/** The tier a partner is in, by referred accounts that pay now. */
create function partner_tier(p_partner uuid) returns table (key text, rate_bp integer, paying integer)
  language sql stable security definer
  set search_path = public, pg_temp
  as $$
    with n as (
      select count(*)::int as paying from partner_referrals r where r.partner_id = p_partner and partner_account_pays(r.agency_id)
    )
    select t.key, t.rate_bp, n.paying from n, partner_tiers t where t.min_accounts <= n.paying order by t.min_accounts desc limit 1
  $$;

/** Brings the entries of one payment in step with it: its commission once, less the share of what was given back. */
create function partner_settle(p_charge uuid) returns void
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  c billing_charges;
  e partner_entries;
  partner uuid;
  base bigint;
  back bigint;
  back_base bigint;
begin
  select * into c from billing_charges x where x.id = p_charge;
  -- The ledger is in rupees.
  if not found or c.kind <> 'plan' or c.currency <> 'INR' then return; end if;
  select r.partner_id into partner from partner_referrals r where r.agency_id = c.agency_id;
  if partner is null then
    select x.partner_id into partner from partner_entries x where x.charge_id = p_charge and x.kind = 'commission';
    if partner is null then return; end if;
  end if;
  perform pg_advisory_xact_lock(hashtextextended('partner:' || partner::text, 0));

  select * into e from partner_entries x where x.charge_id = p_charge and x.kind = 'commission';
  if not found then
    if c.paid_at >= (select min(x.paid_at) from billing_charges x where x.agency_id = c.agency_id and x.kind = 'plan') + interval '12 months'
      or partner_is_self(partner, c.agency_id)
      or exists (select from partners p where p.agency_id = partner and p.stopped_at is not null) then return; end if;
    -- Prices are with 18% GST.
    base := round(c.amount_paise * 100 / 118.0);
    insert into partner_entries (id, partner_id, agency_id, charge_id, kind, base_paise, rate_bp, amount_paise, payable_at)
      select gen_random_uuid(), partner, c.agency_id, c.id, 'commission', base, t.rate_bp, round(base * t.rate_bp / 10000.0), c.paid_at + interval '30 days'
      from partner_tier(partner) t where round(base * t.rate_bp / 10000.0) > 0
      returning * into e;
    if not found then return; end if;
  end if;

  -- From the total each time, so parts add up to the whole.
  select round(e.amount_paise * c.refunded_paise / c.amount_paise::numeric) + coalesce(sum(x.amount_paise), 0),
      round(e.base_paise * c.refunded_paise / c.amount_paise::numeric) - coalesce(sum(x.base_paise), 0) into back, back_base
    from partner_entries x where x.charge_id = p_charge and x.kind = 'reversal';
  if back > 0 then
    insert into partner_entries (id, partner_id, agency_id, charge_id, kind, base_paise, rate_bp, amount_paise, payable_at)
      values (gen_random_uuid(), e.partner_id, c.agency_id, c.id, 'reversal', greatest(1, back_base), e.rate_bp, -back, e.payable_at);
  end if;
end $$;

create function partner_on_charge() returns trigger
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
begin
  -- A refund only takes back: what earned nothing when it was paid does not earn now, whatever changed since.
  if tg_op = 'INSERT' or exists (select from partner_entries e where e.charge_id = new.id) then perform partner_settle(new.id); end if;
  return null;
end $$;
create trigger trg_billing_charges_partner_paid after insert on billing_charges for each row execute function partner_on_charge();
create trigger trg_billing_charges_partner_refund after update of refunded_paise on billing_charges for each row
  when (new.refunded_paise is distinct from old.refunded_paise) execute function partner_on_charge();

-- What a partner does --------------------------------------------------------

/** Joins the programme; joining again changes nothing. False for anyone but an owner of the agency. */
create function partner_join(p_code text) returns boolean
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
begin
  if pays_for(my_agency()) is not true then return false; end if;
  insert into partners (agency_id, code, created_by) values (my_agency(), p_code, app_actor_id()) on conflict (agency_id) do nothing;
  return true;
end $$;

/** Passed the course. The first certificate stays. */
create function partner_certify() returns boolean
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
begin
  if pays_for(my_agency()) is not true then return false; end if;
  update partners p set certified_at = now(), certified_name = btrim(left(btrim(u.name), 120))
    from users u where u.id = app_actor_id() and p.agency_id = my_agency() and p.certified_at is null;
  return true;
end $$;

/** The tier of the partner who asks. */
create function partner_tier_mine() returns table (key text, rate_bp integer, paying integer)
  language sql stable security definer
  set search_path = public, pg_temp
  as $$ select t.key, t.rate_bp, t.paying from partner_tier(my_agency()) t where pays_for(my_agency()) $$;

/** The accounts a partner brought, with what each has earned them. */
create function partner_accounts() returns table (id uuid, name text, source text, since timestamptz, plan text, paying boolean, earned_paise bigint)
  language sql stable security definer
  set search_path = public, pg_temp
  as $$
    select r.agency_id, a.name, r.source, r.created_at, a.plan,
      partner_account_pays(r.agency_id),
      (select coalesce(sum(e.amount_paise), 0)::bigint from partner_entries e where e.agency_id = r.agency_id and e.partner_id = r.partner_id)
    from partner_referrals r join agencies a on a.id = r.agency_id
    where r.partner_id = my_agency() and pays_for(r.partner_id)
    order by r.created_at desc, r.agency_id limit 500
  $$;

/** At sign-up: the new account came by a partner's link. A link that does not count is no reason to stop anyone. */
create function partner_came_by(p_code text) returns boolean
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  partner uuid;
begin
  select p.agency_id into partner from partners p where p.code = lower(p_code) and p.stopped_at is null;
  if partner is null or pays_for(my_agency()) is not true or not agency_is_new(my_agency()) or partner_is_self(partner, my_agency()) then return false; end if;
  insert into partner_referrals (agency_id, partner_id, source) values (my_agency(), partner, 'link') on conflict (agency_id) do nothing;
  return found;
end $$;

-- What we do -----------------------------------------------------------------

create function runs_the_product() returns boolean
  language sql stable
  set search_path = public, pg_temp
  as $$ select is_operator() and coalesce(app_role() in ('owner', 'admin'), false) $$;

create function partner_list() returns table (id uuid, name text, code text, email text, gstin text, tier text, rate_bp integer, accounts integer, paying integer,
    certified_at timestamptz, stopped_at timestamptz, earned_paise bigint, due_paise bigint, paid_paise bigint, joined_at timestamptz, as_of timestamptz)
  language sql stable security definer
  set search_path = public, pg_temp
  as $$
    select p.agency_id, a.name, p.code, u.email::text, (select w.gstin from workspaces w where w.agency_id = p.agency_id and w.gstin is not null order by w.created_at limit 1),
      t.key, t.rate_bp, (select count(*)::int from partner_referrals r where r.partner_id = p.agency_id), t.paying,
      p.certified_at, p.stopped_at, coalesce(e.earned, 0)::bigint, coalesce(e.due, 0)::bigint, coalesce(e.paid, 0)::bigint, p.created_at, at.t
    from (select date_trunc('milliseconds', now()) as t) at, partners p join agencies a on a.id = p.agency_id join users u on u.id = p.created_by cross join lateral partner_tier(p.agency_id) t
      left join lateral (select sum(x.amount_paise) as earned, sum(x.amount_paise) filter (where x.payout_id is null and x.payable_at <= at.t and x.created_at <= at.t) as due,
        sum(x.amount_paise) filter (where x.payout_id is not null) as paid from partner_entries x where x.partner_id = p.agency_id) e on true
    where runs_the_product()
    order by coalesce(e.due, 0) desc, p.created_at desc, p.agency_id limit 500
  $$;

create function partner_payout_report(p_from timestamptz, p_to timestamptz) returns table (id uuid, partner text, gstin text, amount_paise bigint, entries integer, reference text, paid_at timestamptz)
  language sql stable security definer
  set search_path = public, pg_temp
  as $$
    select o.id, a.name, (select w.gstin from workspaces w where w.agency_id = o.partner_id and w.gstin is not null order by w.created_at limit 1), o.amount_paise,
      (select count(*)::int from partner_entries e where e.payout_id = o.id), o.reference, o.created_at
    from partner_payouts o join agencies a on a.id = o.partner_id
    where runs_the_product() and o.created_at >= p_from and o.created_at < p_to
    order by o.created_at desc, o.id desc limit 1000
  $$;

/** Credits an account to a partner by hand, for a link that was lost, with the payments it has made: done, no_partner, no_account, several (the person owns more than one), taken or self. */
create function partner_attribute(p_code text, p_email text) returns text
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  partner uuid;
  account uuid;
  held uuid;
  c uuid;
begin
  if not runs_the_product() then return 'refused'; end if;
  select p.agency_id into partner from partners p where p.code = lower(p_code) and p.stopped_at is null;
  if partner is null then return 'no_partner'; end if;
  begin
    select m.agency_id into strict account from agency_members m join users u on u.id = m.user_id where u.email = p_email::citext and u.deleted_at is null and m.role = 'owner';
  exception when no_data_found then return 'no_account'; when too_many_rows then return 'several';
  end;
  -- As billing_paid() locks, so a payment made meanwhile is not missed.
  perform pg_advisory_xact_lock(hashtextextended('billing:' || account::text, 0));
  select r.partner_id into held from partner_referrals r where r.agency_id = account;
  if held = partner then return 'done'; end if;
  if held is not null then return 'taken'; end if;
  if partner_is_self(partner, account) then return 'self'; end if;
  insert into partner_referrals (agency_id, partner_id, source, created_by) values (account, partner, 'manual', app_actor_id());
  for c in select x.id from billing_charges x where x.agency_id = account and x.kind = 'plan' order by x.paid_at, x.id loop
    perform partner_settle(c);
  end loop;
  return 'done';
end $$;

/** Takes a referral back, with what it earned, unless some of that was paid out: done, none, several or paid. */
create function partner_detach(p_email text) returns text
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  r partner_referrals;
begin
  if not runs_the_product() then return 'refused'; end if;
  begin
    select x.* into strict r from partner_referrals x join agency_members m on m.agency_id = x.agency_id and m.role = 'owner' join users u on u.id = m.user_id
      where u.email = p_email::citext and u.deleted_at is null;
  exception when no_data_found then return 'none'; when too_many_rows then return 'several';
  end;
  perform pg_advisory_xact_lock(hashtextextended('billing:' || r.agency_id::text, 0));
  perform pg_advisory_xact_lock(hashtextextended('partner:' || r.partner_id::text, 0));
  -- Someone may have moved it to another partner meanwhile.
  if not exists (select from partner_referrals x where x.agency_id = r.agency_id and x.partner_id = r.partner_id) then return 'none'; end if;
  if exists (select from partner_entries e where e.agency_id = r.agency_id and e.payout_id is not null) then return 'paid'; end if;
  delete from partner_entries e where e.agency_id = r.agency_id;
  delete from partner_referrals x where x.agency_id = r.agency_id;
  return 'done';
end $$;

/** Notes a transfer to a partner for all that was due at p_as_of, when the amount was read; what came later goes into the next payout: done, again (this very payout is noted already), changed (it was another amount) or none. */
create function partner_pay(p_id uuid, p_partner uuid, p_amount bigint, p_reference text, p_as_of timestamptz) returns text
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  due bigint;
  before partner_payouts;
begin
  if not runs_the_product() then return 'refused'; end if;
  perform pg_advisory_xact_lock(hashtextextended('partner:' || p_partner::text, 0));
  select * into before from partner_payouts o where o.id = p_id;
  if found then
    return case when before.partner_id = p_partner and before.amount_paise = p_amount and before.reference = p_reference then 'again' else 'id_taken' end;
  end if;
  p_as_of := least(p_as_of, now());
  select sum(e.amount_paise) into due from partner_entries e where e.partner_id = p_partner and e.payout_id is null and e.payable_at <= p_as_of and e.created_at <= p_as_of;
  if coalesce(due, 0) <= 0 then return 'none'; end if;
  if due <> p_amount then return 'changed'; end if;
  insert into partner_payouts (id, partner_id, amount_paise, reference, created_by) values (p_id, p_partner, due, p_reference, app_actor_id());
  update partner_entries e set payout_id = p_id where e.partner_id = p_partner and e.payout_id is null and e.payable_at <= p_as_of and e.created_at <= p_as_of;
  return 'done';
end $$;

create function partner_stop(p_partner uuid, p_stopped boolean) returns boolean
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
begin
  if not runs_the_product() then return false; end if;
  update partners p set stopped_at = case when p_stopped then coalesce(p.stopped_at, now()) end where p.agency_id = p_partner;
  return found;
end $$;

do $$
declare
  f regprocedure;
  app text[] := array['partner_join', 'partner_certify', 'partner_accounts', 'partner_tier_mine', 'partner_came_by', 'runs_the_product', 'partner_list', 'partner_payout_report', 'partner_attribute', 'partner_detach', 'partner_pay', 'partner_stop'];
  own text[] := array['partner_mailbox', 'partner_is_self', 'partner_account_pays', 'partner_tier', 'partner_settle', 'partner_on_charge'];
begin
  for f in select p.oid::regprocedure from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname = any (app || own) loop
    execute format('revoke all on function %s from public', f);
    execute format('grant execute on function %s to auth_definer', f);
  end loop;
  for f in select p.oid::regprocedure from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname = any (app) loop
    execute format('grant execute on function %s to app_user', f);
  end loop;
  for f in select p.oid::regprocedure from pg_proc p where p.pronamespace = 'public'::regnamespace and p.prosecdef and p.proname = any (app || own) loop
    execute format('alter function %s owner to auth_definer', f);
  end loop;
end $$;
