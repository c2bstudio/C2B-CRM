-- 0065 · Rebilling (ticket 41): an agency charges its clients for the CRM and for what they use.
--
-- A client's bill is an ordinary retainer invoice in the agency's own workspace, so
-- GST, numbers, payment links, refunds and reminders are the ones there already.
-- A "rebilling" ties such a retainer to the client's workspace. Each invoice then
-- gets one more line: what that workspace took out of the agency's wallet since the
-- last invoice, with the agency's markup. rebill_charges keeps what it cost, and the
-- margin is always worked out from the invoice itself, so the two cannot differ.

create table rebillings (
  workspace_id   uuid not null references workspaces (id) on delete restrict,
  retainer_id    uuid not null,
  -- The client's workspace.
  account_id     uuid not null references workspaces (id) on delete restrict,
  -- 2500 is a quarter on top of cost. start_markup_bp stays as first asked for so retries compare against it.
  start_markup_bp integer not null check (start_markup_bp >= 0 and start_markup_bp <= 100000),
  markup_bp      integer not null check (markup_bp >= 0 and markup_bp <= 100000),
  -- Takes over with the next bill, for what is used from then on.
  next_markup_bp integer check (next_markup_bp >= 0 and next_markup_bp <= 100000),
  usage_from     timestamptz not null default now(),
  ended_at       timestamptz,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  primary key (workspace_id, retainer_id),
  constraint ck_rebillings_other check (account_id <> workspace_id),
  constraint fk_rebillings_retainer foreign key (workspace_id, retainer_id) references retainers (workspace_id, id) on delete restrict
);
create unique index uq_rebillings_account on rebillings (account_id) where ended_at is null;
create index idx_rebillings_account on rebillings (account_id);
create trigger trg_rebillings_updated before update on rebillings for each row execute function set_updated_at();

create table rebill_charges (
  workspace_id uuid not null references workspaces (id) on delete restrict,
  invoice_id   uuid not null,
  retainer_id  uuid not null,
  -- No foreign key: the client can leave the agency, what it was charged stays.
  account_id   uuid not null,
  day          date not null,
  -- What the usage cost the agency, and the price it was put on the invoice at. Less what was given back, which may have had
  -- another markup: the cost can be above the price, or below zero.
  cost_paise   bigint not null,
  price_paise  bigint not null,
  -- When the agency was told it is overdue.
  told_at      timestamptz,
  created_at   timestamptz not null default now(),
  primary key (workspace_id, invoice_id),
  constraint ck_rebill_charges_price check (price_paise > 0 or (price_paise = 0 and cost_paise = 0)),
  constraint fk_rebill_charges_invoice foreign key (workspace_id, invoice_id) references invoices (workspace_id, id) on delete restrict,
  constraint fk_rebill_charges_rebilling foreign key (workspace_id, retainer_id) references rebillings (workspace_id, retainer_id) on delete restrict
);
create index idx_rebill_charges_day on rebill_charges (workspace_id, day desc);
create index idx_rebill_charges_retainer on rebill_charges (workspace_id, retainer_id);
create index idx_rebill_charges_untold on rebill_charges (day) where told_at is null;
create index idx_credit_ledger_workspace on credit_ledger (agency_id, workspace_id, created_at);

-- Each use carries the markup of its moment, so it does not matter on which bill it ends up. Null: nobody is billed for it.
alter table credit_ledger add column markup_bp integer;
alter table credit_ledger add constraint credit_ledger_markup_bp_check check (markup_bp >= 0 and markup_bp <= 100000) not valid;
create function rebill_mark() returns trigger
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
begin
  if new.reason = 'returned' then
    -- What is given back is worth what it was charged at. Its ref is the reason and ref of the use.
    select l.markup_bp into new.markup_bp from credit_ledger l
      where l.agency_id = new.agency_id and l.reason = split_part(new.ref, ':', 1) and l.ref = substr(new.ref, strpos(new.ref, ':') + 1);
  else
    select b.markup_bp into new.markup_bp from rebillings b where b.account_id = new.workspace_id and b.ended_at is null;
  end if;
  return new;
end $$;
create trigger trg_credit_ledger_rebill before insert on credit_ledger for each row when (new.workspace_id is not null) execute function rebill_mark();

-- For the agency's people only: neither the client nor the workspace's other members see the markup.
do $$
declare t text;
begin
  foreach t in array array['rebillings', 'rebill_charges'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format('grant select on %I to app_user', t);
    execute format('create policy %I on %I for select to app_user using (workspace_id = (select app_workspace_id()) and (select my_agency()) is not null)', t || '_read', t);
    execute format('grant select, insert, update on %I to auth_definer', t);
    execute format('create policy auth_definer_all on %I to auth_definer using (true) with check (true)', t);
  end loop;
end $$;
grant update (next_markup_bp) on rebillings to app_user;
create policy rebillings_update on rebillings for update to app_user
  using (workspace_id = (select app_workspace_id()) and ended_at is null and (select my_agency()) is not null and (select app_role()) in ('owner', 'admin', 'member'))
  with check (workspace_id = (select app_workspace_id()));

/** What a workspace took out of the wallet of the agency of p_workspace in a time, less what was given back: what it cost, and its price. */
create function rebill_usage(p_workspace uuid, p_account uuid, p_from timestamptz, p_to timestamptz) returns table (cost bigint, price bigint, said text)
  language sql stable security definer
  set search_path = public, pg_temp
  as $$
    with by_kind as (
      select case when l.reason = 'returned' then split_part(l.ref, ':', 1) else l.reason end as kind, -sum(l.delta_paise)::bigint as cost,
        -sum(round(l.delta_paise * (10000 + l.markup_bp)::numeric / 10000)) as price,
        sum(case when l.delta_paise < 0 then l.quantity else -l.quantity end) as n
      from credit_ledger l where l.agency_id = (select w.agency_id from workspaces w where w.id = p_workspace) and l.workspace_id = p_account
        and l.created_at >= p_from and l.created_at < p_to and l.markup_bp is not null
      group by 1
    ) select coalesce(sum(k.cost), 0)::bigint, coalesce(sum(k.price), 0)::bigint, coalesce(string_agg(format('%s %s', k.n,
        case k.kind when 'whatsapp' then 'WhatsApp' when 'sms' then 'SMS' when 'email' then 'email' else 'assistant' end), ', ' order by k.kind desc) filter (where k.n > 0), '')
      from by_kind k
  $$;

/** What each client billed from the open workspace has used since its last bill. */
create function rebill_so_far() returns table (retainer_id uuid, cost bigint, price bigint, said text)
  language sql stable security definer
  set search_path = public, pg_temp
  as $$
    select b.retainer_id, u.cost, u.price, u.said from rebillings b cross join lateral rebill_usage(b.workspace_id, b.account_id, b.usage_from, now()) u
    where b.workspace_id = app_workspace_id() and b.ended_at is null and my_agency() is not null
  $$;

/** Bills a client of the agency through a retainer of the open workspace. Says what stood in the way, 'done', or 'again' when it was started before. */
create function rebill_start(p_retainer uuid, p_account uuid, p_markup integer) returns text
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  agency uuid := my_agency();
  item_count integer;
begin
  if agency is null or app_role() is null or app_role() = 'viewer' then return 'forbidden'; end if;
  if p_account = app_workspace_id() then return 'itself'; end if;
  -- The lock agency_release() takes, so a client cannot leave halfway.
  perform pg_advisory_xact_lock(hashtextextended('agency:' || agency::text, 0));
  if not exists (select from workspaces w where w.id = p_account and w.agency_id = agency and w.deleted_at is null) then return 'not_found'; end if;
  -- Held until this is saved, so it is not deleted or moved to another currency in between.
  select jsonb_array_length(r.items) into item_count from retainers r where r.workspace_id = app_workspace_id() and r.id = p_retainer and r.deleted_at is null and r.currency = 'INR' for update;
  if not found then return 'not_found'; end if;
  -- Asked again after a lost answer: only the same thing is the same.
  if exists (select from rebillings b where b.workspace_id = app_workspace_id() and b.retainer_id = p_retainer) then
    return case when exists (select from rebillings b where b.workspace_id = app_workspace_id() and b.retainer_id = p_retainer and b.account_id = p_account and b.start_markup_bp = p_markup and b.ended_at is null) then 'again' else 'other' end;
  end if;
  if item_count > 99 then return 'too_many_items'; end if;
  if exists (select from rebillings b where b.account_id = p_account and b.ended_at is null) then return 'taken'; end if;
  insert into rebillings (workspace_id, retainer_id, account_id, start_markup_bp, markup_bp) values (app_workspace_id(), p_retainer, p_account, p_markup, p_markup);
  return 'done';
end $$;

/** A deleted retainer bills nobody. */
create function rebill_retainer_gone() returns trigger
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
begin
  update rebillings b set ended_at = now() where b.workspace_id = new.workspace_id and b.retainer_id = new.id and b.ended_at is null;
  return null;
end $$;
create trigger trg_retainers_rebill_gone after update of deleted_at on retainers for each row
  when (old.deleted_at is null and new.deleted_at is not null) execute function rebill_retainer_gone();

/** The wallet is in rupees, so a client's bill is too. */
create function rebill_in_rupees() returns trigger
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
begin
  if exists (select from rebillings b where b.workspace_id = new.workspace_id and b.retainer_id = new.id and b.ended_at is null) then
    raise exception 'A client workspace is billed in rupees' using errcode = 'C2B02', constraint = 'retainers_rebilled_in_rupees';
  end if;
  return new;
end $$;
create trigger trg_retainers_rebill_currency before update of currency on retainers for each row
  when (new.currency <> old.currency) execute function rebill_in_rupees();

/** Reserve one slot for the usage line so generated invoices stay within 100 items. */
create function rebill_room_for_usage() returns trigger
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
begin
  if exists (select from rebillings b where b.workspace_id = new.workspace_id and b.retainer_id = new.id and b.ended_at is null) then
    raise exception 'A client retainer can have at most 99 items to leave room for usage' using errcode = 'C2B03', constraint = 'retainers_rebilled_max_items';
  end if;
  return new;
end $$;
create trigger trg_retainers_rebill_items before update of items on retainers for each row
  when (jsonb_array_length(new.items) > 99) execute function rebill_room_for_usage();

/** The bill it made too, also while that is a draft: the report adds its price to costs in rupees. */
create function rebill_invoice_in_rupees() returns trigger
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
begin
  if exists (select from rebill_charges c where c.workspace_id = new.workspace_id and c.invoice_id = new.id) then
    raise exception 'A client workspace is billed in rupees' using errcode = 'C2B02', constraint = 'invoices_rebilled_in_rupees';
  end if;
  return new;
end $$;
create trigger trg_invoices_rebill_currency before update of currency on invoices for each row
  when (new.currency <> old.currency) execute function rebill_invoice_in_rupees();

/** A client that leaves the agency is not billed again by itself: its retainer waits for the agency to decide. */
create function rebill_client_gone() returns trigger
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
begin
  -- The retainers first, as when they are billed, so neither waits for the other.
  perform 1 from retainers r where exists (select from rebillings b where (b.account_id = new.id or b.workspace_id = new.id) and b.ended_at is null and b.workspace_id = r.workspace_id and b.retainer_id = r.id)
    order by r.id for update;
  with over as (update rebillings b set ended_at = now() where (b.account_id = new.id or b.workspace_id = new.id) and b.ended_at is null returning b.workspace_id, b.retainer_id)
    update retainers r set paused_at = coalesce(r.paused_at, now()), revision = r.revision + 1 from over where r.workspace_id = over.workspace_id and r.id = over.retainer_id;
  return null;
end $$;
create trigger trg_workspaces_rebill_gone after update of agency_id, deleted_at on workspaces for each row
  when (old.agency_id is distinct from new.agency_id or (old.deleted_at is null and new.deleted_at is not null)) execute function rebill_client_gone();

-- Bills are for agencies in good standing: one that is suspended bills nobody and spends nothing, and goes on where it stopped.
-- Usage up to ten minutes ago is billed, so nothing still being written is passed over.
create or replace function bill_next_retainer(p_invoice uuid) returns uuid
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  r retainers;
  today date;
  zone text;
  invoice_fy integer;
  invoice_seq integer;
  b rebillings;
  used bigint := 0;
  said text;
  worth bigint := 0;
  price bigint := 0;
  tax bigint := 0;
  upto timestamptz := now() - interval '10 minutes';
begin
  select t.* into r from retainers t join workspaces w on w.id = t.workspace_id join agencies g on g.id = w.agency_id
    where t.deleted_at is null and t.paused_at is null and w.deleted_at is null and g.status = 'active'
      and (t.ends_on is null or t.next_on <= t.ends_on)
      and (t.failed_at is null or t.failed_at < now() - interval '1 hour')
      -- No zone is more than 14 hours ahead of UTC, so later days cannot be due yet.
      and t.next_on <= (now() at time zone 'UTC')::date + 1
      and t.next_on <= (now() at time zone known_time_zone(w.timezone))::date
    order by t.next_on, t.id limit 1
    for update of t skip locked;
  if not found then return null; end if;

  begin
    select w.timezone into zone from workspaces w where w.id = r.workspace_id;
    today := (now() at time zone known_time_zone(zone))::date;
    -- A client's bill: what their workspace used since the last one, at the agency's price, as one more line.
    select * into b from rebillings x where x.workspace_id = r.workspace_id and x.retainer_id = r.id and x.ended_at is null for update;
    if b.retainer_id is not null and r.currency = 'INR' and not exists (select from invoices i where i.workspace_id = r.workspace_id and i.retainer_id = r.id and i.retainer_day = r.next_on) then
      select u.cost, u.price, u.said into used, worth, said from rebill_usage(b.workspace_id, b.account_id, b.usage_from, upto) u;
      -- Nothing to charge, or more given back than used: left for the next bill.
      if worth <= 0 then used := 0; end if;
      if worth > 0 then
        price := worth;
        tax := (price * (r.items -> 0 ->> 'taxRateBp')::bigint + 5000) / 10000;
        r.items := r.items || jsonb_strip_nulls(jsonb_build_object('description', format('Usage, %s to %s: %s',
            to_char(b.usage_from at time zone known_time_zone(zone), 'FMDD Mon YYYY'), to_char(upto at time zone known_time_zone(zone), 'FMDD Mon YYYY'), said),
          'qty', 1, 'unitPaise', price, 'taxRateBp', (r.items -> 0 ->> 'taxRateBp')::bigint, 'hsn', r.items -> 0 ->> 'hsn'));
        r.subtotal_paise := r.subtotal_paise + price;
        r.tax_paise := r.tax_paise + tax;
        r.total_paise := r.total_paise + price + tax;
      end if;
    end if;
    insert into invoices (id, workspace_id, title, contact_id, project_id, currency, items, subtotal_paise, tax_paise, total_paise,
        place_of_supply, due_on, retainer_id, retainer_day)
      select p_invoice, r.workspace_id, r.title, r.contact_id, r.project_id, r.currency, r.items, r.subtotal_paise, r.tax_paise, r.total_paise,
        r.place_of_supply, today + r.due_days, r.id, r.next_on
      -- A client who pays by usage only and used nothing gets no bill.
      where b.retainer_id is null or r.total_paise > 0
      on conflict (workspace_id, retainer_id, retainer_day) where retainer_id is not null do nothing;
    if found then
      if b.retainer_id is not null then
        insert into rebill_charges (workspace_id, invoice_id, retainer_id, account_id, day, cost_paise, price_paise)
          values (r.workspace_id, p_invoice, r.id, b.account_id, r.next_on, used, price);
      end if;
      insert into audit_logs (id, workspace_id, actor_type, action, entity_type, entity_id)
        values (gen_random_uuid(), r.workspace_id, 'system', 'invoice.created', 'invoice', p_invoice);
      if r.auto_issue and exists (select from contacts c where c.workspace_id = r.workspace_id and c.id = r.contact_id and c.deleted_at is null) then
        invoice_fy := extract(year from (now() at time zone zone) - interval '3 months')::int;
        -- The lock the API takes to issue one by hand.
        perform pg_advisory_xact_lock(hashtextextended('invoice_number:' || r.workspace_id || ':' || invoice_fy, 0));
        select coalesce(max(i.seq), 0) + 1 into invoice_seq from invoices i where i.workspace_id = r.workspace_id and i.fy = invoice_fy;
        if invoice_seq <= 99999 then
          update invoices set status = 'sent', fy = invoice_fy, seq = invoice_seq, issued_at = now(), revision = revision + 1 where id = p_invoice;
          insert into audit_logs (id, workspace_id, actor_type, action, entity_type, entity_id)
            values (gen_random_uuid(), r.workspace_id, 'system', 'invoice.issued', 'invoice', p_invoice);
        end if;
      end if;
    end if;
    if b.retainer_id is not null then
      -- A new markup counts for what is used from here on. What was used before and is not on this bill keeps the old one.
      update rebillings x set usage_from = case when worth > 0 then upto else x.usage_from end, markup_bp = coalesce(x.next_markup_bp, x.markup_bp), next_markup_bp = null
        where x.workspace_id = b.workspace_id and x.retainer_id = b.retainer_id;
    end if;
    update retainers t set next_n = r.next_n + 1, failed_at = null, revision = t.revision + 1,
      next_on = (r.starts_on + (r.next_n + 1) * r.every_months * interval '1 month')::date where t.id = r.id;
  exception when others then
    -- Undone up to "begin": say so on the retainer and let the others go on.
    raise warning 'retainer % could not be billed: %', r.id, sqlstate;
    update retainers t set failed_at = now() where t.id = r.id;
  end;
  return r.id;
end $$;
grant update (paused_at) on retainers to auth_definer;

/** As in 0056, for active agencies only. */
create or replace function wallet_spend(p_workspace uuid, p_reason text, p_quantity integer, p_paise bigint, p_ref text) returns text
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
  select x.agency_id into agency from workspaces x join agencies g on g.id = x.agency_id where x.id = p_workspace and g.status = 'active';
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

alter table notifications drop constraint notifications_kind_check;
alter table notifications add constraint notifications_kind_check
  check (kind = any (array['task_due', 'lead_new', 'message_new', 'support_reply', 'booking_new', 'booking_moved', 'booking_cancelled', 'google_broken', 'whatsapp_alert', 'campaign_paused', 'client_unpaid']));
alter table notifications drop constraint ck_notifications_about;
alter table notifications add constraint ck_notifications_about check (
  num_nonnulls(task_id, lead_id, conversation_id, booking_id) = (case when kind = any (array['support_reply', 'google_broken', 'whatsapp_alert', 'campaign_paused', 'client_unpaid']) then 0 else 1 end)
  and (kind = 'task_due') = (task_id is not null) and (kind = 'lead_new') = (lead_id is not null)
  and (kind = any (array['booking_new', 'booking_moved', 'booking_cancelled'])) = (booking_id is not null));

/** Tells the agency's people in the workspace that bills about clients who have not paid in time, once a bill. */
create function rebill_unpaid() returns integer
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare told integer;
begin
  with late as (
    update rebill_charges c set told_at = now() from invoices i, workspaces w
      where i.workspace_id = c.workspace_id and i.id = c.invoice_id and w.id = c.workspace_id and c.told_at is null
        and i.status = 'sent' and i.deleted_at is null and i.due_on < (now() at time zone known_time_zone(w.timezone))::date
      returning c.workspace_id, w.agency_id
  ), said as (
    insert into notifications (id, workspace_id, user_id, kind)
      select gen_random_uuid(), m.workspace_id, m.user_id, 'client_unpaid' from (select distinct * from late) l
        join agency_members a on a.agency_id = l.agency_id join memberships m on m.workspace_id = l.workspace_id and m.user_id = a.user_id
      where not exists (select from notifications n where n.workspace_id = m.workspace_id and n.user_id = m.user_id and n.kind = 'client_unpaid' and n.read_at is null)
      for key share of m skip locked
  ) select count(*) into told from late;
  return told;
end $$;

do $$
declare
  f regprocedure;
begin
  for f in select p.oid::regprocedure from pg_proc p where p.pronamespace = 'public'::regnamespace
      and p.proname = any (array['rebill_mark', 'rebill_usage', 'rebill_so_far', 'rebill_start', 'rebill_retainer_gone', 'rebill_in_rupees', 'rebill_invoice_in_rupees', 'rebill_room_for_usage', 'rebill_client_gone', 'rebill_unpaid']) loop
    execute format('revoke all on function %s from public', f);
    execute format('alter function %s owner to auth_definer', f);
  end loop;
end $$;
grant execute on function rebill_so_far(), rebill_start(uuid, uuid, integer) to app_user;
grant execute on function rebill_unpaid() to job_runner;
