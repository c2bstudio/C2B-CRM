-- 0055 · Payments (ticket 14): Razorpay payment links on invoices, and what was paid by any other way.
--
-- payment_accounts: a workspace's own Razorpay keys. The secret is sealed by
-- the API before it gets here (AES-256-GCM, packages/db/src/razorpay.ts) and
-- only the worker's function gives it out.
--
-- payment_links: an outbox. Making, cancelling and checking a link is queued
-- here by triggers and people, and the worker talks to Razorpay. A link is
-- for one fixed amount, because Razorpay cannot cancel one that is partly
-- paid; paying in parts takes several links. Its id is the reference at
-- Razorpay, so a lost answer never makes a second link.
--
-- An invoice's paid_paise and refunded_paise follow its payments by trigger,
-- and so does its status: paid once all of it came in.

create table payment_accounts (
  workspace_id uuid primary key references workspaces (id) on delete restrict,
  -- This connection, in the address Razorpay calls; its signing secret is worked out from it. Another Razorpay
  -- account gets another id, and from then on what is signed with the old secret counts for nothing: it may be known to others.
  id           uuid not null constraint uq_payment_accounts_id unique,
  key_id       text not null check (key_id ~ '^rzp_(test|live)_[A-Za-z0-9]{6,40}$'),
  key_secret   bytea check (octet_length(key_secret) >= 29 and octet_length(key_secret) <= 300),
  auto_link    boolean not null default true,
  -- Razorpay refused the keys the last time they were used.
  refused      boolean not null default false,
  -- Being disconnected: the keys go once its open links are cancelled.
  closing      boolean not null default false,
  -- The keys are gone. The next connection takes this row; links keep the id of the one that made them.
  disconnected_at timestamptz,
  revision     integer not null default 1 check (revision >= 1),
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  constraint ck_payment_accounts_disconnected check ((disconnected_at is null) = (key_secret is not null) and (disconnected_at is null or closing))
);
create trigger trg_payment_accounts_updated before update on payment_accounts for each row execute function set_updated_at();

create table payment_links (
  id           uuid primary key,
  workspace_id uuid not null references workspaces (id) on delete restrict,
  invoice_id   uuid not null,
  -- The connection it was made with (payment_accounts.id at that time).
  account_id   uuid not null,
  amount_paise bigint not null check (amount_paise >= 100),
  currency     char(3) not null check (currency ~ '^[A-Z]{3}$'),
  -- stuck: Razorpay did not confirm that it is cancelled, so a client may still pay it. Tried again when an account is connected and once a day, and over only by Razorpay's answer: it may also have been paid without our knowing.
  state        text not null default 'making' check (state = any (array['making', 'open', 'paid', 'cancelling', 'stuck', 'closed', 'failed'])),
  provider_id  text check (char_length(provider_id) >= 1 and char_length(provider_id) <= 60),
  url          text check (url ~ '^https://' and char_length(url) <= 500),
  error        text check (char_length(error) <= 300),
  -- The keys it was made with (the secret sealed), only while it waits to be cancelled after the workspace let go of them.
  key_id       text check (key_id ~ '^rzp_(test|live)_[A-Za-z0-9]{6,40}$'),
  key_secret   bytea check (octet_length(key_secret) >= 29 and octet_length(key_secret) <= 300),
  -- Goes along to Razorpay and nowhere else: a link found by our reference in another account is ours only with it.
  mark         uuid not null default gen_random_uuid(),
  -- Times it was taken by a worker; a slow one cannot write over a newer one.
  lease        integer not null default 0 check (lease >= 0),
  -- Workers Razorpay plainly told that it made nothing. Fewer than took it before: one may have made it without an answer.
  answered     integer not null default 0 check (answered >= 0),
  -- Failed tries in a row.
  tries        integer not null default 0 check (tries >= 0),
  next_at      timestamptz not null default now(),
  created_by   uuid,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  constraint uq_payment_links_ws_id unique (workspace_id, id),
  constraint uq_payment_links_provider unique (workspace_id, provider_id),
  constraint ck_payment_links_open check (state <> 'open' or (provider_id is not null and url is not null)),
  constraint ck_payment_links_failed check ((state = any (array['failed', 'stuck'])) = (error is not null)),
  constraint ck_payment_links_keys check ((key_id is null) = (key_secret is null) and (key_id is null or state = 'cancelling')),
  constraint fk_payment_links_invoice foreign key (workspace_id, invoice_id) references invoices (workspace_id, id) on delete restrict,
  constraint fk_payment_links_creator foreign key (workspace_id, created_by) references memberships (workspace_id, user_id) on delete set null (created_by)
);
create trigger trg_payment_links_updated before update on payment_links for each row execute function set_updated_at();
create unique index uq_payment_links_live on payment_links (workspace_id, invoice_id) where state = any (array['making', 'open']);
create index idx_payment_links_invoice on payment_links (workspace_id, invoice_id, created_at desc);
create index idx_payment_links_account on payment_links (account_id);
create index idx_payment_links_creator on payment_links (workspace_id, created_by) where created_by is not null;
create index idx_payment_links_due on payment_links (next_at) where state = any (array['making', 'open', 'cancelling']);

/** Only for an account that stays connected: it is held until the link is saved, so nobody disconnects it or changes its keys in between. */
create function payment_links_need_account() returns trigger
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
begin
  select a.id into new.account_id from payment_accounts a join workspaces w on w.id = a.workspace_id and w.deleted_at is null
    where a.workspace_id = new.workspace_id and not a.closing for share of a;
  if not found then
    raise exception 'Razorpay is not connected' using errcode = 'C2B02', constraint = 'payment_links_account';
  end if;
  -- A client with both could pay twice. One being made or open is refused by uq_payment_links_live; whoever adds or cancels one holds the invoice.
  if exists (select from payment_links l where l.workspace_id = new.workspace_id and l.invoice_id = new.invoice_id and l.state = any (array['cancelling', 'stuck'])) then
    raise exception 'The last payment link of this invoice is not closed yet' using errcode = 'C2B02', constraint = 'payment_links_last_open';
  end if;
  return new;
end $$;
create trigger trg_payment_links_account before insert on payment_links for each row execute function payment_links_need_account();

/** Another connection takes the place of this one: its links take the keys along, to be cancelled with those. */
create function payment_links_keep_keys() returns trigger
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
begin
  update payment_links l set state = 'cancelling', key_id = coalesce(l.key_id, old.key_id), key_secret = coalesce(l.key_secret, old.key_secret),
      tries = 0, next_at = case when l.state = 'making' then l.next_at else now() end
    where l.workspace_id = new.workspace_id and l.account_id = old.id and l.state = any (array['making', 'open', 'cancelling']);
  return null;
end $$;
create trigger trg_payment_accounts_replaced after update of id on payment_accounts for each row
  when (new.id <> old.id and old.key_secret is not null) execute function payment_links_keep_keys();

/** Other keys may be able to cancel what the earlier ones could not. */
create function payment_links_unstick() returns trigger
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
begin
  update payment_links l set state = 'cancelling', error = null, tries = 0, next_at = now() where l.workspace_id = new.workspace_id and l.state = 'stuck';
  return null;
end $$;
create trigger trg_payment_accounts_unstick after update of key_secret on payment_accounts for each row
  when (new.key_secret is not null and new.key_secret is distinct from old.key_secret) execute function payment_links_unstick();

create table payments (
  id           uuid primary key,
  workspace_id uuid not null references workspaces (id) on delete restrict,
  invoice_id   uuid not null,
  link_id      uuid,
  amount_paise bigint not null check (amount_paise > 0 and amount_paise <= 9007199254740991),
  currency     char(3) not null check (currency ~ '^[A-Z]{3}$'),
  method       text not null check (method = any (array['razorpay', 'bank_transfer', 'upi', 'cash', 'cheque', 'card', 'other'])),
  -- How it was paid at Razorpay: upi, card, netbanking.
  channel      text check (char_length(channel) <= 40),
  provider_id  text check (char_length(provider_id) >= 1 and char_length(provider_id) <= 60),
  paid_on      date not null check (paid_on >= '2000-01-01' and paid_on < '2100-01-01'),
  reference    text check (btrim(reference) <> '' and char_length(reference) <= 100),
  create_hash  bytea check (octet_length(create_hash) = 32),
  created_by   uuid,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  deleted_at   timestamptz,
  constraint uq_payments_ws_id unique (workspace_id, id),
  constraint uq_payments_provider unique (workspace_id, provider_id),
  constraint ck_payments_provider check ((method = 'razorpay') = (provider_id is not null)),
  constraint ck_payments_manual check ((method = 'razorpay') = (create_hash is null)),
  -- What Razorpay reported is not ours to take back.
  constraint ck_payments_deleted check (deleted_at is null or method <> 'razorpay'),
  constraint fk_payments_invoice foreign key (workspace_id, invoice_id) references invoices (workspace_id, id) on delete restrict,
  constraint fk_payments_link foreign key (workspace_id, link_id) references payment_links (workspace_id, id) on delete restrict,
  constraint fk_payments_creator foreign key (workspace_id, created_by) references memberships (workspace_id, user_id) on delete set null (created_by)
);
create trigger trg_payments_updated before update on payments for each row execute function set_updated_at();
create index idx_payments_ws_day on payments (workspace_id, paid_on desc, id desc) where deleted_at is null;
create index idx_payments_invoice on payments (workspace_id, invoice_id);
create index idx_payments_link on payments (workspace_id, link_id) where link_id is not null;
create index idx_payments_creator on payments (workspace_id, created_by) where created_by is not null;

create table payment_refunds (
  id           uuid primary key,
  workspace_id uuid not null references workspaces (id) on delete restrict,
  payment_id   uuid not null,
  amount_paise bigint not null check (amount_paise > 0),
  provider_id  text check (char_length(provider_id) >= 1 and char_length(provider_id) <= 60),
  refunded_on  date not null check (refunded_on >= '2000-01-01' and refunded_on < '2100-01-01'),
  -- Razorpay told us of it. One written down by hand is looked up once an account that knows its payment is connected.
  verified     boolean not null default false,
  created_by   uuid,
  created_at   timestamptz not null default now(),
  constraint uq_payment_refunds_ws_id unique (workspace_id, id),
  constraint uq_payment_refunds_provider unique (workspace_id, provider_id),
  constraint fk_payment_refunds_payment foreign key (workspace_id, payment_id) references payments (workspace_id, id) on delete restrict,
  constraint fk_payment_refunds_creator foreign key (workspace_id, created_by) references memberships (workspace_id, user_id) on delete set null (created_by)
);
-- Refunds Razorpay told us about before the payment they are of: its calls come in any order. Kept a month.
create table payment_refunds_early (
  workspace_id uuid not null references workspaces (id) on delete restrict,
  account_id   uuid not null,
  provider_id  text not null check (char_length(provider_id) >= 1 and char_length(provider_id) <= 60),
  payment_provider_id text not null check (char_length(payment_provider_id) >= 1 and char_length(payment_provider_id) <= 60),
  amount_paise bigint not null check (amount_paise > 0),
  refunded_at  timestamptz not null,
  created_at   timestamptz not null default now(),
  constraint uq_payment_refunds_early primary key (account_id, provider_id)
);
create index idx_payment_refunds_early_payment on payment_refunds_early (workspace_id, payment_provider_id);
create index idx_payment_refunds_early_created on payment_refunds_early (created_at);

create index idx_payment_refunds_payment on payment_refunds (workspace_id, payment_id);
create index idx_payment_refunds_creator on payment_refunds (workspace_id, created_by) where created_by is not null;

alter table invoices
  add column paid_paise bigint not null default 0,
  add column refunded_paise bigint not null default 0,
  add constraint ck_invoices_paid_paise check (refunded_paise >= 0 and paid_paise >= refunded_paise);

grant select (workspace_id, id, key_id, auto_link, refused, closing, disconnected_at, revision, created_at, updated_at),
  insert (workspace_id, id, key_id, key_secret, auto_link), update (id, key_id, key_secret, auto_link, refused, closing, disconnected_at, revision) on payment_accounts to app_user;
grant select (id, workspace_id, invoice_id, account_id, amount_paise, currency, state, provider_id, url, error, lease, tries, next_at, created_by, created_at, updated_at),
  insert (id, workspace_id, invoice_id, amount_paise, currency, created_by), update (state, next_at, tries) on payment_links to app_user;
grant select, insert (id, workspace_id, invoice_id, amount_paise, currency, method, paid_on, reference, create_hash, created_by), update (deleted_at) on payments to app_user;
grant select, insert (id, workspace_id, payment_id, amount_paise, provider_id, refunded_on, created_by) on payment_refunds to app_user;
grant select, insert, update, delete on payment_accounts, payment_links, payments, payment_refunds, payment_refunds_early to auth_definer;
grant update (paid_paise, refunded_paise, paid_at) on invoices to auth_definer;
create policy auth_definer_invoice_payments on invoices for update to auth_definer using (status <> 'draft') with check (status <> 'draft');

alter table payment_accounts enable row level security;
alter table payment_accounts force row level security;
alter table payment_links enable row level security;
alter table payment_links force row level security;
alter table payments enable row level security;
alter table payments force row level security;
alter table payment_refunds enable row level security;
alter table payment_refunds force row level security;
alter table payment_refunds_early enable row level security;
alter table payment_refunds_early force row level security;
create policy payment_accounts_read on payment_accounts for select to app_user
  using (workspace_id = (select app_workspace_id()) and (select app_role()) is not null);
create policy payment_accounts_insert on payment_accounts for insert to app_user
  with check (workspace_id = (select app_workspace_id()) and (select app_role()) in ('owner', 'admin'));
create policy payment_accounts_update on payment_accounts for update to app_user
  using (workspace_id = (select app_workspace_id()) and (select app_role()) in ('owner', 'admin'))
  with check (workspace_id = (select app_workspace_id()));
create policy payment_links_read on payment_links for select to app_user
  using (workspace_id = (select app_workspace_id()) and (select app_role()) is not null);
create policy payment_links_insert on payment_links for insert to app_user
  with check (workspace_id = (select app_workspace_id()) and created_by = (select app_actor_id()) and (select app_role()) in ('owner', 'admin', 'member'));
-- By hand a link is only ever given up.
create policy payment_links_update on payment_links for update to app_user
  using (workspace_id = (select app_workspace_id()) and state = any (array['making', 'open']) and (select app_role()) in ('owner', 'admin', 'member'))
  with check (workspace_id = (select app_workspace_id()) and state = 'cancelling');
create policy payments_read on payments for select to app_user
  using (workspace_id = (select app_workspace_id()) and (select app_role()) is not null);
create policy payments_insert on payments for insert to app_user
  with check (workspace_id = (select app_workspace_id()) and method <> 'razorpay' and created_by = (select app_actor_id())
    and (select app_role()) in ('owner', 'admin', 'member'));
create policy payments_update on payments for update to app_user
  using (workspace_id = (select app_workspace_id()) and method <> 'razorpay' and deleted_at is null and (select app_role()) in ('owner', 'admin', 'member'))
  with check (workspace_id = (select app_workspace_id()));
create policy payment_refunds_read on payment_refunds for select to app_user
  using (workspace_id = (select app_workspace_id()) and (select app_role()) is not null);
-- Razorpay tells us of refunds itself, except of what was paid through a connection that another took the place of.
-- Those are written down with Razorpay's own id of the refund, so that one told as well counts once, and two alike count twice.
create policy payment_refunds_insert on payment_refunds for insert to app_user
  with check (workspace_id = (select app_workspace_id()) and created_by = (select app_actor_id()) and (select app_role()) in ('owner', 'admin', 'member')
    and exists (select from payments p where p.workspace_id = payment_refunds.workspace_id and p.id = payment_refunds.payment_id and p.deleted_at is null
      and (p.method = 'razorpay') = (payment_refunds.provider_id is not null) and (p.method <> 'razorpay' or exists (select from payment_links l where l.workspace_id = p.workspace_id and l.id = p.link_id
        and not exists (select from payment_accounts a where a.workspace_id = l.workspace_id and a.id = l.account_id)))));
create policy auth_definer_payment_accounts on payment_accounts for all to auth_definer using (true) with check (true);
create policy auth_definer_payment_links on payment_links for all to auth_definer using (true) with check (true);
create policy auth_definer_payments on payments for all to auth_definer using (true) with check (true);
create policy auth_definer_payment_refunds on payment_refunds for all to auth_definer using (true) with check (true);
create policy auth_definer_payment_refunds_early on payment_refunds_early for all to auth_definer using (true) with check (true);

/** The sums on an invoice come from its payments, never from a request. */
create function invoices_paid_guard() returns trigger
  language plpgsql
  set search_path = public, pg_temp
  as $$
begin
  if current_user = 'app_user' then
    raise exception 'What was paid is worked out from the payments' using errcode = 'C2B02', constraint = 'invoices_paid_from_payments';
  end if;
  return new;
end $$;
create trigger trg_invoices_paid_guard before update on invoices for each row
  when ((new.paid_paise, new.refunded_paise) is distinct from (old.paid_paise, old.refunded_paise)) execute function invoices_paid_guard();
create trigger trg_invoices_paid_guard_new before insert on invoices for each row
  when (new.paid_paise <> 0 or new.refunded_paise <> 0) execute function invoices_paid_guard();

-- 0036 has the rest: an invoice whose money all went back can be voided too.
create or replace function invoices_guard() returns trigger
  language plpgsql
  as $$
declare
  current_fy integer;
  next_seq integer;
begin
  if tg_op = 'DELETE' then
    if old.status <> 'draft' then
      raise exception 'An issued invoice cannot be deleted'
        using errcode = 'C2B02', constraint = 'invoices_issued_kept';
    end if;
    return old;
  end if;
  if old.status <> 'draft'
     and (new.fy, new.seq, new.title, new.contact_id, new.currency, new.items,
          new.subtotal_paise, new.tax_paise, new.total_paise, new.due_on, new.issued_at, new.deleted_at, new.place_of_supply, new.parties)
         is distinct from
         (old.fy, old.seq, old.title, old.contact_id, old.currency, old.items,
          old.subtotal_paise, old.tax_paise, old.total_paise, old.due_on, old.issued_at, old.deleted_at, old.place_of_supply, old.parties) then
    raise exception 'An issued invoice cannot be changed'
      using errcode = 'C2B02', constraint = 'invoices_issued_frozen';
  end if;
  if new.status is distinct from old.status
     and (old.status, new.status) not in (('draft', 'sent'), ('sent', 'paid'), ('paid', 'sent'), ('sent', 'void'))
     -- A paid one, once all of what came in went back.
     and not (old.status = 'paid' and new.status = 'void' and new.paid_paise > 0 and new.refunded_paise = new.paid_paise) then
    raise exception 'An invoice cannot move from % to %', old.status, new.status
      using errcode = 'C2B02', constraint = 'invoices_status_step';
  end if;
  -- Void is for good, so it rests on nothing that Razorpay may still deny.
  if new.status = 'void' and old.status <> 'void' and exists (select from payments p join payment_refunds r on r.workspace_id = p.workspace_id and r.payment_id = p.id
      where p.workspace_id = new.workspace_id and p.invoice_id = new.id and r.provider_id is not null and not r.verified) then
    raise exception 'A refund of this invoice is not confirmed by Razorpay yet'
      using errcode = 'C2B02', constraint = 'invoices_void_unconfirmed';
  end if;
  -- Nor on a link the client can still pay: Razorpay has to have closed it.
  if new.status = 'void' and old.status <> 'void' and exists (select from payment_links l
      where l.workspace_id = new.workspace_id and l.invoice_id = new.id and l.state = any (array['making', 'open', 'cancelling', 'stuck'])) then
    raise exception 'The payment link of this invoice is not closed yet'
      using errcode = 'C2B02', constraint = 'invoices_void_link';
  end if;
  if old.status = 'draft' and new.status = 'sent' then
    select extract(year from (now() at time zone w.timezone) - interval '3 months')::int
      into current_fy from workspaces w where w.id = new.workspace_id;
    if new.fy is distinct from current_fy then
      raise exception 'An invoice is issued in the current financial year (%)', current_fy
        using errcode = 'C2B02', constraint = 'invoices_issue_year';
    end if;
    select coalesce(max(i.seq), 0) + 1 into next_seq
      from invoices i where i.workspace_id = new.workspace_id and i.fy = new.fy;
    if new.seq is distinct from next_seq then
      raise exception 'An invoice is issued with the next number (%)', next_seq
        using errcode = 'C2B02', constraint = 'invoices_issue_next';
    end if;
    -- The printed date too, so a later change of time zone cannot move it.
    new.parties := document_parties(new.workspace_id, new.contact_id, new.place_of_supply)
      || (select jsonb_build_object('date', (new.issued_at at time zone w.timezone)::date) from workspaces w where w.id = new.workspace_id);
  end if;
  return new;
end $$;

/** Adds an invoice's payments up again, and moves it to paid or back. A refund does not make it owed again. */
create function invoice_add_up(p_workspace uuid, p_invoice uuid) returns void
  language plpgsql volatile
  set search_path = public, pg_temp
  as $$
declare
  i invoices;
  got bigint;
  back bigint;
begin
  select * into i from invoices x where x.workspace_id = p_workspace and x.id = p_invoice for update;
  if i.status = 'draft' then
    raise exception 'A draft invoice takes no payment' using errcode = 'C2B02', constraint = 'payments_issued_only';
  end if;
  select coalesce(sum(p.amount_paise), 0) into got from payments p where p.workspace_id = p_workspace and p.invoice_id = p_invoice and p.deleted_at is null;
  select coalesce(sum(r.amount_paise), 0) into back from payment_refunds r
    join payments p on p.workspace_id = r.workspace_id and p.id = r.payment_id where p.workspace_id = p_workspace and p.invoice_id = p_invoice and p.deleted_at is null;
  update invoices x set paid_paise = got, refunded_paise = back, revision = x.revision + 1,
      status = case when i.status = 'sent' and got >= i.total_paise then 'paid'
        when i.status = 'paid' and got < i.total_paise and i.paid_paise >= i.total_paise then 'sent' else i.status end,
      paid_at = case when i.status = 'sent' and got >= i.total_paise then now()
        when i.status = 'paid' and got < i.total_paise and i.paid_paise >= i.total_paise then null else i.paid_at end
    where x.workspace_id = p_workspace and x.id = p_invoice;
end $$;

create function payments_follow() returns trigger
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  cur text;
begin
  select i.currency into cur from invoices i where i.workspace_id = new.workspace_id and i.id = new.invoice_id;
  if cur is distinct from new.currency then
    raise exception 'A payment is in the currency of its invoice' using errcode = 'C2B02', constraint = 'payments_currency';
  end if;
  perform invoice_add_up(new.workspace_id, new.invoice_id);
  return null;
end $$;
create trigger trg_payments_follow after insert or update of deleted_at on payments for each row execute function payments_follow();

create function payment_refunds_follow() returns trigger
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  p payments;
begin
  -- The invoice first, as everywhere, so two writers never wait for each other.
  select * into p from payments x where x.workspace_id = new.workspace_id and x.id = new.payment_id;
  perform from invoices i where i.workspace_id = p.workspace_id and i.id = p.invoice_id for update;
  if (select sum(r.amount_paise) from payment_refunds r where r.workspace_id = p.workspace_id and r.payment_id = p.id) > p.amount_paise then
    raise exception 'More refunded than was paid' using errcode = 'C2B02', constraint = 'payment_refunds_within';
  end if;
  perform invoice_add_up(p.workspace_id, p.invoice_id);
  return null;
end $$;
create trigger trg_payment_refunds_follow after insert on payment_refunds for each row execute function payment_refunds_follow();

/** Issuing makes a link when the workspace wants that; a link that asks for more than is owed is given up. */
create function invoice_links_follow() returns trigger
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
begin
  if old.status = 'draft' and new.status = 'sent' then
    if new.currency = 'INR' and new.total_paise >= 100 then
      perform from payment_accounts a where a.workspace_id = new.workspace_id and a.auto_link and not a.closing for share;
      if not found then return null; end if;
      insert into payment_links (id, workspace_id, invoice_id, amount_paise, currency)
        values (gen_random_uuid(), new.workspace_id, new.id, new.total_paise, new.currency);
    end if;
  else
    -- One a worker may be making right now keeps its turn, so it is not looked for before it exists.
    update payment_links l set state = 'cancelling', tries = 0, next_at = case when l.state = 'open' then now() else l.next_at end
      where l.workspace_id = new.workspace_id and l.invoice_id = new.id and l.state = any (array['making', 'open'])
        and (new.status <> 'sent' or l.amount_paise > new.total_paise - new.paid_paise);
  end if;
  return null;
end $$;
create trigger trg_invoices_links after update on invoices for each row
  when (old.status is distinct from new.status or old.paid_paise is distinct from new.paid_paise) execute function invoice_links_follow();

/**
 * Takes links that need something from Razorpay, for two minutes: to make, to
 * cancel, or to see whether they were paid in case its call to us was lost.
 */
create function payment_link_claim(p_limit integer) returns table (id uuid, account_id uuid, state text, amount_paise bigint, currency text, provider_id text,
    key_id text, key_secret bytea, workspace_id uuid, lease integer, title text, fy integer, seq integer, business text, client text, email text, created_at timestamptz, own boolean, kept boolean, mark uuid)
  language sql volatile security definer
  set search_path = public, pg_temp
  as $$
    with due as (
      select x.id from payment_links x
        where x.state = any (array['making', 'open', 'cancelling']) and x.next_at <= now()
        order by x.next_at limit least(p_limit, 50) for update of x skip locked
    ), taken as (
      update payment_links l set lease = l.lease + 1, next_at = now() + interval '2 minutes' from due where l.id = due.id returning l.*
    )
    select l.id, l.account_id, l.state, l.amount_paise, l.currency, l.provider_id, coalesce(l.key_id, a.key_id), coalesce(l.key_secret, a.key_secret), l.workspace_id, l.lease,
        i.title, i.fy::int, i.seq, w.name, c.name, c.email::text, l.created_at, l.key_secret is not null or l.account_id = a.id, l.key_secret is not null, l.mark
      from taken l
      join payment_accounts a on a.workspace_id = l.workspace_id
      join invoices i on i.workspace_id = l.workspace_id and i.id = l.invoice_id
      join workspaces w on w.id = l.workspace_id
      left join contacts c on c.workspace_id = i.workspace_id and c.id = i.contact_id and c.deleted_at is null
  $$;

/** Leaves a link that Razorpay did not cancel. */
create function payment_link_stuck(p_id uuid) returns void
  language sql volatile security definer
  set search_path = public, pg_temp
  as $$
    update payment_links x set state = 'stuck', key_id = null, key_secret = null, next_at = now() + interval '1 day',
        error = 'Razorpay did not let us cancel this link, so the client may still be able to pay it. Connect the Razorpay account it was made in again, and we cancel it.'
      where x.id = p_id and x.state = any (array['making', 'open', 'cancelling'])
  $$;

/**
 * Notes what Razorpay said about a link: made, open, closed, failed, lost (not known there), refused (the keys) or retry. p_key and p_secret are what it was asked with.
 * Closed only when Razorpay said so: whatever else happens, a link that may be there is kept.
 */
create function payment_link_done(p_id uuid, p_lease integer, p_key text, p_secret bytea, p_result text, p_provider text, p_url text, p_error text) returns void
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  l payment_links;
  waits interval[] := array['30 seconds', '1 minute', '5 minutes', '15 minutes', '1 hour', '3 hours', '6 hours', '12 hours'];
  waited interval;
begin
  -- The account before its links, as whoever disconnects or replaces it does.
  perform from payment_accounts a join payment_links x on x.workspace_id = a.workspace_id where x.id = p_id for no key update of a;
  select * into l from payment_links x where x.id = p_id for update;
  if not found then return; end if;
  -- Made by a worker that stood still, after another one found nothing to cancel: a client could pay it, so it is cancelled.
  -- It takes its keys along: the workspace may have none any more, and the cancelling is tried until Razorpay confirms it.
  if p_result = 'made' and l.lease <> p_lease and l.state = any (array['closed', 'failed', 'stuck']) and l.provider_id is null then
    update payment_links x set state = 'cancelling', error = null, provider_id = p_provider, url = p_url, tries = 0, next_at = now(), key_id = p_key, key_secret = p_secret
      where x.id = p_id;
    return;
  end if;
  if l.lease <> p_lease or l.state <> all (array['making', 'open', 'cancelling']) then return; end if;
  if l.state = 'making' and p_result = any (array['failed', 'refused']) then
    update payment_links x set answered = x.answered + 1 where x.id = p_id returning * into l;
  end if;
  if p_result = 'refused' and l.key_secret is not null then
    -- The keys it took along were replaced: those the same connection has now can cancel it too. Refused for good, it is tried with whatever is connected now: often the same account.
    update payment_links x set key_id = null, key_secret = null, next_at = now()
      from payment_accounts a where x.id = p_id and a.workspace_id = l.workspace_id and (a.id = l.account_id or l.tries >= cardinality(waits)) and a.key_secret is not null;
    if found then return; end if;
  end if;
  -- New keys were saved meanwhile: what Razorpay thinks of the old ones says nothing about them.
  if p_result = 'refused' and l.key_secret is null and not exists (select from payment_accounts a where a.workspace_id = l.workspace_id and a.key_secret = p_secret) then
    update payment_links x set next_at = now() where x.id = p_id;
    return;
  end if;
  -- Nor does what another account knows of the link, or would not do for it.
  if l.state = 'cancelling' and p_result = any (array['lost', 'failed']) and l.key_secret is null
      and exists (select from payment_accounts a where a.workspace_id = l.workspace_id and a.key_secret is distinct from p_secret and a.key_secret is not null) then
    update payment_links x set next_at = now() where x.id = p_id;
    return;
  end if;
  update payment_accounts a set refused = (p_result = 'refused') where a.workspace_id = l.workspace_id and a.key_secret = p_secret and p_result <> 'retry' and a.refused <> (p_result = 'refused');
  if p_result = any (array['made', 'open']) then
    -- Checked often while it is new, less as time goes by.
    waited := case when l.created_at > now() - interval '1 day' then interval '15 minutes' when l.created_at > now() - interval '7 days' then interval '2 hours' else interval '12 hours' end;
    update payment_links x set provider_id = coalesce(p_provider, x.provider_id), url = coalesce(p_url, x.url), tries = 0,
        state = case when x.state = 'making' then 'open' else x.state end,
        next_at = case when x.state = 'cancelling' then now() else now() + waited end
      where x.id = p_id;
  elsif p_result = 'closed' then
    update payment_links x set state = 'closed', key_id = null, key_secret = null where x.id = p_id;
  -- Every worker that asked for it was told no.
  elsif l.state = 'making' and l.answered >= l.lease and (p_result = 'failed' or (p_result = 'refused' and l.tries >= cardinality(waits))) then
    update payment_links x set state = 'failed', error = case when p_result = 'failed' then left(coalesce(nullif(btrim(p_error), ''), 'Razorpay refused this link'), 300) else 'Razorpay refused the keys' end where x.id = p_id;
  -- One that was asked for before may have been made without an answer: it is looked for and cancelled.
  elsif l.state = 'making' and p_result = 'failed' then
    update payment_links x set state = 'cancelling', tries = 0, next_at = now() where x.id = p_id;
  -- A link that waits only for new keys goes on waiting, unless nobody will give us others.
  elsif p_result = 'lost' or (l.state = 'cancelling' and l.tries >= cardinality(waits) and (p_result = 'failed' or (p_result = 'refused'
      and (l.key_secret is not null or exists (select from payment_accounts a where a.workspace_id = l.workspace_id and a.closing))))) then
    perform payment_link_stuck(p_id);
  else
    -- No answer does not mean no link: one we stop making is looked for and cancelled, however long that takes.
    update payment_links x set state = case when x.state = 'making' and x.tries >= cardinality(waits) then 'cancelling' else x.state end where x.id = p_id;
    update payment_links x set tries = x.tries + 1, next_at = now() + waits[least(x.tries + 1, case when p_result = 'refused' then 5 else cardinality(waits) end)] where x.id = p_id;
  end if;
end $$;

/** Whether signed calls of this connection count: only the one the workspace has now. It cannot be replaced until this is saved. */
create function payment_told(p_workspace uuid, p_account uuid) returns boolean
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
begin
  perform from payment_accounts a where a.workspace_id = p_workspace and a.id = p_account for share;
  return found;
end $$;

/** The connection the workspace of now has, if any. It cannot be made, replaced or ended until this is saved. For everyone who may write payments, who may not change it. */
create function payment_account_now() returns uuid
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  a payment_accounts;
begin
  select x.* into a from payment_accounts x where x.workspace_id = app_workspace_id() and app_role() is not null for share;
  return case when a.disconnected_at is null then a.id end;
end $$;

/** The keys of a connection, sealed, to ask Razorpay about something it called us with. Never for a person. */
create function payment_account_keys(p_account uuid) returns table (workspace_id uuid, key_id text, key_secret bytea)
  language sql stable security definer
  set search_path = public, pg_temp
  as $$ select a.workspace_id, a.key_id, a.key_secret from payment_accounts a where a.id = p_account and a.key_secret is not null and app_actor_id() is null $$;

/**
 * A payment on one of our links, as Razorpay answered when we asked for it. An owner knows the secret of the signed calls, so what
 * those say only makes us ask. The
 * same payment twice counts once. False when it is not for a link this
 * connection made. p_id names the payment when it is new.
 * This and the ones below are for signed calls and the worker, never for a person.
 */
create function payment_received(p_id uuid, p_account uuid, p_link uuid, p_provider text, p_payment text, p_amount bigint, p_currency text, p_channel text, p_at timestamptz) returns boolean
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  l payment_links;
begin
  if app_actor_id() is not null then return false; end if;
  select x.* into l from payment_links x where x.id = p_link;
  if not found or l.currency <> p_currency or p_amount <= 0 or p_payment is null then return false; end if;
  -- The present connection speaks for a link of an earlier one only when its account has that very link: the same account, connected again.
  if l.account_id <> p_account and (l.provider_id is null or l.provider_id is distinct from p_provider) then return false; end if;
  -- One at a time with word of a refund of it.
  perform pg_advisory_xact_lock(hashtextextended('razorpay_payment:' || p_payment, 0));
  perform from invoices i where i.workspace_id = l.workspace_id and i.id = l.invoice_id for update;
  if l.account_id <> p_account and not payment_told(l.workspace_id, p_account) then return false; end if;
  if exists (select from payments p where p.workspace_id = l.workspace_id and p.provider_id = p_payment) then return true; end if;
  update payment_links x set state = 'paid', error = null, key_id = null, key_secret = null, provider_id = coalesce(x.provider_id, p_provider) where x.id = l.id;
  insert into payments (id, workspace_id, invoice_id, link_id, amount_paise, currency, method, channel, provider_id, paid_on)
    values (p_id, l.workspace_id, l.invoice_id, l.id, p_amount, l.currency, 'razorpay', left(p_channel, 40), p_payment,
      (select (p_at at time zone known_time_zone(w.timezone))::date from workspaces w where w.id = l.workspace_id));
  insert into audit_logs (id, workspace_id, actor_type, action, entity_type, entity_id)
    values (gen_random_uuid(), l.workspace_id, 'system', 'invoice.payment_received', 'invoice', l.invoice_id);
  with early as (
    delete from payment_refunds_early e where e.workspace_id = l.workspace_id and e.payment_provider_id = p_payment returning e.*
  ), noted as (
    insert into payment_refunds (id, workspace_id, payment_id, amount_paise, provider_id, refunded_on, verified)
      select gen_random_uuid(), e.workspace_id, p_id, e.amount_paise, e.provider_id, (e.refunded_at at time zone known_time_zone(w.timezone))::date, true
        from early e join workspaces w on w.id = e.workspace_id on conflict (workspace_id, provider_id) do nothing returning workspace_id
  )
  insert into audit_logs (id, workspace_id, actor_type, action, entity_type, entity_id)
    select gen_random_uuid(), n.workspace_id, 'system', 'invoice.payment_refunded', 'invoice', l.invoice_id from noted n;
  return true;
end $$;

/**
 * A refund as Razorpay answered when we asked for it. False for a payment we do not know: it may still be told, or the account
 * sells elsewhere too. Null while a refund written down by hand may be this one with a slip in it: payment_refunds_checked settles
 * that first, or the same money would count twice. p_known: refund ids Razorpay knows of this payment, whose money is on its way.
 */
create function payment_refunded(p_account uuid, p_payment text, p_refund text, p_amount bigint, p_at timestamptz, p_known jsonb default '[]') returns boolean
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  p payments;
  w uuid;
begin
  if app_actor_id() is not null or p_amount <= 0 or p_refund is null then return false; end if;
  select a.workspace_id into w from payment_accounts a where a.id = p_account;
  if not found then return false; end if;
  perform pg_advisory_xact_lock(hashtextextended('razorpay_payment:' || p_payment, 0));
  select x.* into p from payments x where x.workspace_id = w and x.provider_id = p_payment;
  if found then perform from invoices i where i.workspace_id = p.workspace_id and i.id = p.invoice_id for update; end if;
  if not payment_told(w, p_account) then return false; end if;
  if exists (select from payment_refunds r where r.workspace_id = w and r.provider_id is not null and not r.verified and not p_known ? r.provider_id and (r.payment_id = p.id or r.provider_id = p_refund)) then return null; end if;
  if exists (select from payment_refunds r where r.workspace_id = w and r.provider_id = p_refund) then return true; end if;
  if p.id is null then
    insert into payment_refunds_early (workspace_id, account_id, provider_id, payment_provider_id, amount_paise, refunded_at)
      values (w, p_account, p_refund, p_payment, p_amount, p_at) on conflict do nothing;
    return false;
  end if;
  insert into payment_refunds (id, workspace_id, payment_id, amount_paise, provider_id, refunded_on, verified)
    values (gen_random_uuid(), p.workspace_id, p.id, p_amount, p_refund,
      (select (p_at at time zone known_time_zone(w.timezone))::date from workspaces w where w.id = p.workspace_id), true)
    on conflict (workspace_id, provider_id) do nothing;
  if found then
    insert into audit_logs (id, workspace_id, actor_type, action, entity_type, entity_id)
      values (gen_random_uuid(), p.workspace_id, 'system', 'invoice.payment_refunded', 'invoice', p.invoice_id);
  end if;
  return true;
end $$;

/** Refunds written down by hand of this payment, or with this refund id, that Razorpay has not confirmed; of: the payment they were written down for. */
create function payment_refunds_unsure(p_account uuid, p_payment text, p_refund text) returns table (id uuid, refund text, of text)
  language sql stable security definer
  set search_path = public, pg_temp
  as $$
    select r.id, r.provider_id, p.provider_id from payment_accounts a join payment_refunds r on r.workspace_id = a.workspace_id and r.provider_id is not null and not r.verified
      join payments p on p.workspace_id = r.workspace_id and p.id = r.payment_id
      where a.id = p_account and a.key_secret is not null and (p.provider_id = p_payment or r.provider_id = p_refund) and app_actor_id() is null
  $$;

/**
 * What Razorpay has for those, [{ id, amount, sure }]: its amount, or null when it has no such refund of that payment, so it was
 * a slip and goes; not sure while the money is still on its way. Only from the connection of now, with its keys. All at once,
 * as one may make room for another; each by its row, as the same refund id may be written down again for another payment.
 */
create function payment_refunds_checked(p_account uuid, p_rows jsonb) returns void
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  w uuid;
  ids uuid[];
  x record;
  changed uuid[];
begin
  if app_actor_id() is not null then return; end if;
  select a.workspace_id into w from payment_accounts a where a.id = p_account and a.key_secret is not null;
  if not found then return; end if;
  select array_agg(j.id) into ids from jsonb_to_recordset(p_rows) as j(id uuid);
  -- In the order of payment_refunded.
  for x in select distinct p.provider_id from payment_refunds r join payments p on p.workspace_id = r.workspace_id and p.id = r.payment_id
      where r.workspace_id = w and r.id = any (ids) order by 1 loop
    perform pg_advisory_xact_lock(hashtextextended('razorpay_payment:' || x.provider_id, 0));
  end loop;
  perform from invoices i where i.workspace_id = w and i.id in (select p.invoice_id from payment_refunds r join payments p on p.workspace_id = r.workspace_id and p.id = r.payment_id
    where r.workspace_id = w and r.id = any (ids)) order by i.id for update;
  if not payment_told(w, p_account) then return; end if;
  with said as (
    select j.id, j.amount, coalesce(j.sure, false) as sure from jsonb_to_recordset(p_rows) as j(id uuid, amount bigint, sure boolean)
  ), old as (
    select r.id, r.payment_id, r.amount_paise, s.amount, s.sure from payment_refunds r join said s on s.id = r.id where r.workspace_id = w and not r.verified
  ), gone as (
    delete from payment_refunds r using old o where r.workspace_id = w and r.id = o.id and o.amount is null
  ), kept as (
    update payment_refunds r set verified = o.sure, amount_paise = o.amount from old o where r.workspace_id = w and r.id = o.id and o.amount is not null
  )
  select array_agg(distinct p.invoice_id) into changed from old o join payments p on p.workspace_id = w and p.id = o.payment_id where o.amount is distinct from o.amount_paise;
  for x in select unnest(changed) as id loop
    perform invoice_add_up(w, x.id);
    insert into audit_logs (id, workspace_id, actor_type, action, entity_type, entity_id)
      values (gen_random_uuid(), w, 'system', 'invoice.refund_corrected', 'invoice', x.id);
  end loop;
end $$;

/**
 * Razorpay says a link was cancelled there, or ran out. An owner knows the secret that signs this, so it closes nothing:
 * the worker looks at that very link now, and closes it once Razorpay itself says so.
 */
create function payment_link_look(p_account uuid, p_link uuid, p_provider text) returns void
  language sql volatile security definer
  set search_path = public, pg_temp
  as $$
    update payment_links x set next_at = now()
      where x.id = p_link and x.account_id = p_account and x.provider_id = p_provider and x.state = any (array['open', 'cancelling']) and app_actor_id() is null
  $$;

/** Forgets the keys of accounts being disconnected, once none of their links needs them, and early refunds whose payment never came. */
create function payment_accounts_sweep() returns integer
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  n integer;
begin
  -- Nobody is left to be paid through a workspace that was deleted.
  update payment_accounts a set closing = true from workspaces w where w.id = a.workspace_id and w.deleted_at is not null and not a.closing;
  update payment_links l set state = 'cancelling', tries = 0, next_at = case when l.state = 'open' then now() else l.next_at end
    from payment_accounts a where a.workspace_id = l.workspace_id and a.closing and l.state = any (array['making', 'open']);
  delete from payment_refunds_early e where e.created_at < now() - interval '30 days';
  update payment_accounts a set key_secret = null, disconnected_at = now(), refused = false, revision = a.revision + 1 where a.closing and a.disconnected_at is null
    -- Also while one has keys of its own: should Razorpay refuse those, these can still cancel it.
    and not exists (select from payment_links l where l.workspace_id = a.workspace_id and l.account_id = a.id and l.state = any (array['making', 'open', 'cancelling']));
  get diagnostics n = row_count;
  -- Once more a day: what went wrong may be over by now.
  update payment_links l set state = 'cancelling', error = null, tries = 8, next_at = now() from payment_accounts a
    where a.workspace_id = l.workspace_id and a.key_secret is not null and not a.closing and not a.refused and l.state = 'stuck' and l.next_at <= now();
  -- One of an earlier account was tried with these keys only.
  perform payment_link_stuck(l.id) from payment_links l join payment_accounts a on a.workspace_id = l.workspace_id
    where l.state = 'cancelling' and l.key_secret is null and a.key_secret is null;
  return n;
end $$;

-- What a printed invoice says now also has what was paid, and where to pay the rest.
create or replace function document_json(p_workspace uuid, p_invoice uuid, p_quote uuid) returns jsonb
  language sql stable
  set search_path = public, pg_temp
  as $$
    select d.doc || jsonb_build_object('template', coalesce(d.template, s.template, 'classic'), 'color', coalesce(s.color, '#1c1917'), 'logo', s.logo)
    from (
      select i.template, jsonb_build_object('kind', 'invoice', 'fy', i.fy, 'seq', i.seq, 'title', i.title, 'status', i.status, 'currency', i.currency,
          'items', i.items, 'subtotalPaise', i.subtotal_paise, 'taxPaise', i.tax_paise, 'totalPaise', i.total_paise,
          'date', null, 'until', i.due_on, 'terms', null, 'bank', null)
          || coalesce(i.parties, document_parties(i.workspace_id, i.contact_id, i.place_of_supply))
          || jsonb_build_object('paidPaise', i.paid_paise, 'payUrl', (select l.url from payment_links l
            where l.workspace_id = i.workspace_id and l.invoice_id = i.id and l.state = 'open' and i.status = 'sent')) as doc
        from invoices i
        where p_invoice is not null and i.workspace_id = p_workspace and i.id = p_invoice and i.deleted_at is null
      union all
      select q.template, jsonb_build_object('kind', 'quote', 'fy', null, 'seq', q.number, 'title', q.title, 'status', q.status, 'currency', q.currency,
          'items', q.items, 'subtotalPaise', q.subtotal_paise, 'taxPaise', q.tax_paise, 'totalPaise', q.total_paise,
          'date', (q.sent_at at time zone w.timezone)::date, 'until', q.valid_until)
          || coalesce(q.parties, document_parties(q.workspace_id, q.contact_id, null))
          || jsonb_build_object('bank', null, 'terms', case when q.status = 'draft' then (select x.proposal_terms from document_settings x where x.workspace_id = q.workspace_id) else q.terms end,
            'paidPaise', 0, 'payUrl', null)
        from quotes q join workspaces w on w.id = q.workspace_id
        where p_quote is not null and q.workspace_id = p_workspace and q.id = p_quote and q.deleted_at is null
    ) d left join document_settings s on s.workspace_id = p_workspace
  $$;

revoke all on function payment_links_need_account(), invoice_add_up(uuid, uuid), payments_follow(), payment_refunds_follow(), invoice_links_follow(), payment_link_claim(integer),
  payment_link_done(uuid, integer, text, bytea, text, text, text, text), payment_received(uuid, uuid, uuid, text, text, bigint, text, text, timestamptz),
  payment_refunded(uuid, text, text, bigint, timestamptz, jsonb), payment_link_look(uuid, uuid, text), payment_refunds_unsure(uuid, text, text), payment_refunds_checked(uuid, jsonb), payment_account_now(), payment_accounts_sweep(), payment_links_keep_keys(), payment_links_unstick(), payment_link_stuck(uuid), payment_told(uuid, uuid), payment_account_keys(uuid) from public;
grant execute on function invoice_add_up(uuid, uuid), payment_link_stuck(uuid) to auth_definer;
grant execute on function payment_link_claim(integer), payment_link_done(uuid, integer, text, bytea, text, text, text, text), payment_accounts_sweep() to job_runner;
grant execute on function payment_received(uuid, uuid, uuid, text, text, bigint, text, text, timestamptz) to app_user, job_runner;
grant execute on function payment_refunded(uuid, text, text, bigint, timestamptz, jsonb), payment_account_keys(uuid), payment_link_look(uuid, uuid, text), payment_refunds_unsure(uuid, text, text), payment_refunds_checked(uuid, jsonb), payment_account_now() to app_user;
alter function payment_links_need_account() owner to auth_definer;
alter function payments_follow() owner to auth_definer;
alter function payment_refunds_follow() owner to auth_definer;
alter function invoice_links_follow() owner to auth_definer;
alter function payment_link_claim(integer) owner to auth_definer;
alter function payment_link_done(uuid, integer, text, bytea, text, text, text, text) owner to auth_definer;
alter function payment_told(uuid, uuid) owner to auth_definer;
alter function payment_received(uuid, uuid, uuid, text, text, bigint, text, text, timestamptz) owner to auth_definer;
alter function payment_refunded(uuid, text, text, bigint, timestamptz, jsonb) owner to auth_definer;
alter function payment_account_keys(uuid) owner to auth_definer;
alter function payment_account_now() owner to auth_definer;
alter function payment_link_look(uuid, uuid, text) owner to auth_definer;
alter function payment_refunds_unsure(uuid, text, text) owner to auth_definer;
alter function payment_refunds_checked(uuid, jsonb) owner to auth_definer;
alter function payment_accounts_sweep() owner to auth_definer;
alter function payment_links_keep_keys() owner to auth_definer;
alter function payment_links_unstick() owner to auth_definer;
alter function payment_link_stuck(uuid) owner to auth_definer;
