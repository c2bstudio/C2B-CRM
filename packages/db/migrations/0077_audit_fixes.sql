-- 0077 · What the audit of 0065-0076 found.

-- Usage is priced exactly and rounded once, for the whole bill. Rounding each use took the markup off
-- small ones (1% on a 30-paise SMS was nothing) or added to it (25% became 27%).
create or replace function rebill_usage(p_workspace uuid, p_account uuid, p_from timestamptz, p_to timestamptz) returns table (cost bigint, price bigint, said text)
  language sql stable security definer
  set search_path = public, pg_temp
  as $$
    with by_kind as (
      select case when l.reason = 'returned' then split_part(l.ref, ':', 1) else l.reason end as kind, -sum(l.delta_paise)::bigint as cost,
        -sum(l.delta_paise * (10000 + l.markup_bp)::numeric / 10000) as price,
        sum(case when l.delta_paise < 0 then l.quantity else -l.quantity end) as n
      from credit_ledger l where l.agency_id = (select w.agency_id from workspaces w where w.id = p_workspace) and l.workspace_id = p_account
        and l.created_at >= p_from and l.created_at < p_to and l.markup_bp is not null
      group by 1
    ) select coalesce(sum(k.cost), 0)::bigint, round(coalesce(sum(k.price), 0))::bigint, coalesce(string_agg(format('%s %s', k.n,
        case k.kind when 'whatsapp' then 'WhatsApp' when 'sms' then 'SMS' when 'email' then 'email' else 'assistant' end), ', ' order by k.kind desc) filter (where k.n > 0), '')
      from by_kind k
  $$;

-- Entries of a partner are written one transaction at a time (partner_settle holds a lock), so their numbers
-- say what was there when the list was read. Times cannot: a refund may be saved after it with an earlier one.
alter table partner_entries add column seq bigint generated always as identity;

drop function partner_list();
create function partner_list() returns table (id uuid, name text, code text, email text, gstin text, tier text, rate_bp integer, accounts integer, paying integer,
    certified_at timestamptz, stopped_at timestamptz, earned_paise bigint, due_paise bigint, paid_paise bigint, joined_at timestamptz, as_of timestamptz, through bigint)
  language sql stable security definer
  set search_path = public, pg_temp
  as $$
    select p.agency_id, a.name, p.code, u.email::text, (select w.gstin from workspaces w where w.agency_id = p.agency_id and w.gstin is not null order by w.created_at limit 1),
      t.key, t.rate_bp, (select count(*)::int from partner_referrals r where r.partner_id = p.agency_id), t.paying,
      p.certified_at, p.stopped_at, coalesce(e.earned, 0)::bigint, coalesce(e.due, 0)::bigint, coalesce(e.paid, 0)::bigint, p.created_at, at.t, coalesce(e.through, 0)::bigint
    from (select date_trunc('milliseconds', now()) as t) at, partners p join agencies a on a.id = p.agency_id join users u on u.id = p.created_by cross join lateral partner_tier(p.agency_id) t
      left join lateral (select sum(x.amount_paise) as earned, sum(x.amount_paise) filter (where x.payout_id is null and x.payable_at <= at.t) as due,
        sum(x.amount_paise) filter (where x.payout_id is not null) as paid, max(x.seq) as through from partner_entries x where x.partner_id = p.agency_id) e on true
    where runs_the_product()
    order by coalesce(e.due, 0) desc, p.created_at desc, p.agency_id limit 500
  $$;

drop function partner_pay(uuid, uuid, bigint, text, timestamptz);
/** Notes a transfer to a partner for what was due at p_as_of among the entries up to p_through, as the list showed it; what came later goes into the next payout: done, again (this very payout is noted already), changed (it was another amount) or none. */
create function partner_pay(p_id uuid, p_partner uuid, p_amount bigint, p_reference text, p_as_of timestamptz, p_through bigint default null) returns text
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
  select sum(e.amount_paise) into due from partner_entries e where e.partner_id = p_partner and e.payout_id is null and e.payable_at <= p_as_of and case when p_through is null then e.created_at <= p_as_of else e.seq <= p_through end;
  if coalesce(due, 0) <= 0 then return 'none'; end if;
  if due <> p_amount then return 'changed'; end if;
  insert into partner_payouts (id, partner_id, amount_paise, reference, created_by) values (p_id, p_partner, due, p_reference, app_actor_id());
  update partner_entries e set payout_id = p_id where e.partner_id = p_partner and e.payout_id is null and e.payable_at <= p_as_of and case when p_through is null then e.created_at <= p_as_of else e.seq <= p_through end;
  return 'done';
end $$;

-- A new setup for codes on WhatsApp gets a name of its own, also for the same number: a sign-in begun under the earlier one is refused.
alter table users add column mfa_phone_setup uuid;
-- The owner of the tables need not be a superuser: with forced row security this would change nothing.
alter table users no force row level security;
update users set mfa_phone_setup = gen_random_uuid() where mfa_phone is not null;
alter table users force row level security;
alter table users add constraint ck_users_mfa_phone_setup check ((mfa_phone is null) = (mfa_phone_setup is null));

create function users_phone_setup() returns trigger
  language plpgsql
  set search_path = public, pg_temp
  as $$
begin
  new.mfa_phone_setup := case when new.mfa_phone is null then null when new.mfa_phone is distinct from old.mfa_phone then gen_random_uuid() else old.mfa_phone_setup end;
  return new;
end $$;
create trigger trg_users_phone_setup before update of mfa_phone on users for each row execute function users_phone_setup();

drop function auth_mfa_state();
create function auth_mfa_state() returns table (secret bytea, enabled boolean, phone text, phone_setup uuid)
  language sql stable security definer
  set search_path = public, pg_temp
  as $$ select u.mfa_secret, u.mfa_enabled, u.mfa_phone, u.mfa_phone_setup from users u where u.id = app_actor_id() and u.deleted_at is null $$;

/** Turns WhatsApp codes on for the number the code went to: done, on (there is a second step already), admin (they need an authenticator app) or wrong. */
create function auth_phone_turn_on(p_hash text) returns text
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  had boolean;
  target text;
begin
  select u.mfa_enabled into had from users u where u.id = app_actor_id() and u.deleted_at is null for no key update;
  if not found then return 'wrong'; end if;
  if had then return 'on'; end if;
  if auth_needs_app() then return 'admin'; end if;
  update mfa_phone_codes c set code_hash = null
    where c.user_id = app_actor_id() and c.code_hash = p_hash and c.expires_at > now() returning c.phone into target;
  if target is null then return 'wrong'; end if;
  update users set mfa_enabled = true, mfa_phone = target, mfa_secret = null, mfa_last_step = null where id = app_actor_id();
  return 'done';
end $$;
/** As the version before this one asks it. */
create or replace function auth_phone_on(p_hash text) returns boolean
  language sql volatile security definer
  set search_path = public, pg_temp
  as $$ select auth_phone_turn_on(p_hash) = 'done' $$;

revoke all on function partner_list(), partner_pay(uuid, uuid, bigint, text, timestamptz, bigint), auth_mfa_state(), auth_phone_turn_on(text), users_phone_setup() from public;
alter function partner_list() owner to auth_definer;
alter function partner_pay(uuid, uuid, bigint, text, timestamptz, bigint) owner to auth_definer;
alter function auth_mfa_state() owner to auth_definer;
alter function auth_phone_turn_on(text) owner to auth_definer;
grant execute on function partner_list(), partner_pay(uuid, uuid, bigint, text, timestamptz, bigint), auth_mfa_state(), auth_phone_turn_on(text), auth_needs_app() to app_user;
