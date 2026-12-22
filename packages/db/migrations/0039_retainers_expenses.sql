-- 0039 · Retainers and expenses (Phase 1, ticket 25).
--
-- A retainer makes one invoice every month or quarter. Its days are counted
-- from starts_on, never from the last one, so one that starts on the 31st
-- bills on the last day of short months and on the 31st again after them.
-- bill_next_retainer() makes the invoice and moves on to the next day in one
-- transaction, and a unique key allows one invoice for each day a retainer
-- bills, so a restart or a second worker can never bill twice.
--
-- expenses: what the workspace spends. amount_paise is what was paid, GST
-- included; gst_paise is the part of it that is input GST.

create table retainers (
  id              uuid primary key,
  workspace_id    uuid not null references workspaces (id) on delete restrict,
  title           text not null check (btrim(title) <> '' and char_length(title) <= 200),
  contact_id      uuid not null,
  project_id      uuid,
  currency        char(3) not null default 'INR',
  items           jsonb not null check (jsonb_typeof(items) = 'array' and jsonb_array_length(items) >= 1 and jsonb_array_length(items) <= 100),
  subtotal_paise  bigint not null check (subtotal_paise >= 0),
  tax_paise       bigint not null check (tax_paise >= 0),
  total_paise     bigint not null,
  place_of_supply text,
  notes           text check (char_length(notes) <= 5000),
  every_months    smallint not null check (every_months = any (array[1, 3])),
  starts_on       date not null,
  -- How many of its days have been billed or skipped, and the day that is next.
  next_n          integer not null default 0 check (next_n >= 0),
  next_on         date not null,
  ends_on         date,
  due_days        smallint not null default 15 check (due_days >= 0 and due_days <= 365),
  auto_issue      boolean not null default false,
  paused_at       timestamptz,
  -- When the last try to make its invoice failed; tried again an hour later.
  failed_at       timestamptz,
  revision        integer not null default 0 check (revision >= 0),
  create_hash     bytea not null check (octet_length(create_hash) = 32),
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  deleted_at      timestamptz,
  constraint uq_retainers_ws_id unique (workspace_id, id),
  constraint ck_retainers_total check (total_paise = subtotal_paise + tax_paise),
  constraint ck_retainers_next check (next_on = (starts_on + next_n * every_months * interval '1 month')::date),
  constraint ck_retainers_place check (place_of_supply is null or place_of_supply ~ '^(0[1-9]|[12][0-9]|3[0-8]|96|97)$'),
  constraint fk_retainers_contact foreign key (workspace_id, contact_id) references contacts (workspace_id, id) on delete restrict,
  constraint fk_retainers_project foreign key (workspace_id, project_id) references projects (workspace_id, id) on delete set null (project_id)
);
create index idx_retainers_ws_created on retainers (workspace_id, created_at desc) where deleted_at is null;
create index idx_retainers_ws_contact on retainers (workspace_id, contact_id);
create index idx_retainers_ws_project on retainers (workspace_id, project_id) where project_id is not null;
create index idx_retainers_due on retainers (next_on) where deleted_at is null and paused_at is null;
create trigger trg_retainers_updated before update on retainers for each row execute function set_updated_at();

grant select, insert on retainers to app_user;
grant update (title, contact_id, project_id, currency, items, subtotal_paise, tax_paise, total_paise, place_of_supply, notes, every_months,
  starts_on, next_n, next_on, ends_on, due_days, auto_issue, paused_at, failed_at, revision, deleted_at) on retainers to app_user;
alter table retainers enable row level security;
alter table retainers force row level security;
create policy retainers_read on retainers for select to app_user
  using (workspace_id = (select app_workspace_id()) and (select app_role()) is not null);
create policy retainers_insert on retainers for insert to app_user
  with check (workspace_id = (select app_workspace_id()) and (select app_role()) in ('owner', 'admin', 'member'));
create policy retainers_update on retainers for update to app_user
  using (workspace_id = (select app_workspace_id()) and (select app_role()) in ('owner', 'admin', 'member'))
  with check (workspace_id = (select app_workspace_id()));

-- The retainer an invoice came from, and the day of it that it bills.
alter table invoices add column retainer_id uuid;
alter table invoices add column retainer_day date;
alter table invoices add constraint ck_invoices_retainer check ((retainer_id is null) = (retainer_day is null));
alter table invoices add constraint fk_invoices_retainer foreign key (workspace_id, retainer_id) references retainers (workspace_id, id) on delete restrict;
-- Deleted drafts and void invoices count too: deleting one must not make it come back.
create unique index uq_invoices_ws_retainer_day on invoices (workspace_id, retainer_id, retainer_day) where retainer_id is not null;

-- Makes the invoice of one retainer that is due, on its workspace's own
-- calendar, and returns that retainer; null when none is due. p_invoice is a
-- new UUIDv7 for the invoice, as every id the API opens must be. One retainer a
-- call, so one invoice-number lock is held at a time. An invoice that cannot
-- be issued by itself (client deleted, year's numbers used up) stays a draft.
create function bill_next_retainer(p_invoice uuid) returns uuid
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  r retainers;
  today date;
  zone text;
  invoice_fy integer;
  invoice_seq integer;
begin
  select t.* into r from retainers t join workspaces w on w.id = t.workspace_id
    where t.deleted_at is null and t.paused_at is null and w.deleted_at is null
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
    insert into invoices (id, workspace_id, title, contact_id, project_id, currency, items, subtotal_paise, tax_paise, total_paise,
        place_of_supply, due_on, retainer_id, retainer_day)
      values (p_invoice, r.workspace_id, r.title, r.contact_id, r.project_id, r.currency, r.items, r.subtotal_paise, r.tax_paise, r.total_paise,
        r.place_of_supply, today + r.due_days, r.id, r.next_on)
      on conflict (workspace_id, retainer_id, retainer_day) where retainer_id is not null do nothing;
    if found then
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
    update retainers t set next_n = r.next_n + 1, failed_at = null, revision = t.revision + 1,
      next_on = (r.starts_on + (r.next_n + 1) * r.every_months * interval '1 month')::date where t.id = r.id;
  exception when others then
    -- Undone up to "begin": say so on the retainer and let the others go on.
    raise warning 'retainer % could not be billed: %', r.id, sqlstate;
    update retainers t set failed_at = now() where t.id = r.id;
  end;
  return r.id;
end $$;

grant select, update (next_n, next_on, failed_at, revision) on retainers to auth_definer;
create policy auth_definer_retainers_read on retainers for select to auth_definer using (true);
create policy auth_definer_retainers_bill on retainers for update to auth_definer using (true) with check (true);
grant insert, update (status, fy, seq, issued_at, revision) on invoices to auth_definer;
create policy auth_definer_retainer_insert on invoices for insert to auth_definer with check (retainer_id is not null);
create policy auth_definer_retainer_issue on invoices for update to auth_definer using (retainer_id is not null) with check (retainer_id is not null);
revoke all on function bill_next_retainer(uuid) from public;
grant execute on function bill_next_retainer(uuid) to job_runner;
alter function bill_next_retainer(uuid) owner to auth_definer;

create table expenses (
  id           uuid primary key,
  workspace_id uuid not null references workspaces (id) on delete restrict,
  spent_on     date not null check (spent_on >= '2000-01-01' and spent_on < '2100-01-01'),
  category     text not null check (category = any (array['software', 'advertising', 'contractors', 'salaries', 'travel', 'rent', 'equipment', 'fees', 'taxes', 'other'])),
  description  text not null check (btrim(description) <> '' and char_length(description) <= 200),
  vendor       text check (btrim(vendor) <> '' and char_length(vendor) <= 200),
  currency     char(3) not null default 'INR',
  amount_paise bigint not null check (amount_paise > 0),
  gst_paise    bigint not null default 0,
  project_id   uuid,
  notes        text check (char_length(notes) <= 5000),
  created_by   uuid,
  revision     integer not null default 0 check (revision >= 0),
  create_hash  bytea not null check (octet_length(create_hash) = 32),
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  deleted_at   timestamptz,
  constraint uq_expenses_ws_id unique (workspace_id, id),
  constraint ck_expenses_gst check (gst_paise >= 0 and gst_paise <= amount_paise),
  constraint fk_expenses_project foreign key (workspace_id, project_id) references projects (workspace_id, id) on delete set null (project_id),
  constraint fk_expenses_creator foreign key (workspace_id, created_by) references memberships (workspace_id, user_id) on delete set null (created_by)
);
create index idx_expenses_ws_spent on expenses (workspace_id, spent_on desc, id desc) where deleted_at is null;
create index idx_expenses_ws_project on expenses (workspace_id, project_id, spent_on desc) where project_id is not null;
create index idx_expenses_ws_creator on expenses (workspace_id, created_by);
create trigger trg_expenses_updated before update on expenses for each row execute function set_updated_at();

grant select, insert on expenses to app_user;
grant update (spent_on, category, description, vendor, currency, amount_paise, gst_paise, project_id, notes, revision, deleted_at) on expenses to app_user;
alter table expenses enable row level security;
alter table expenses force row level security;
create policy expenses_read on expenses for select to app_user
  using (workspace_id = (select app_workspace_id()) and (select app_role()) is not null);
create policy expenses_insert on expenses for insert to app_user
  with check (workspace_id = (select app_workspace_id()) and (select app_role()) in ('owner', 'admin', 'member')
    and created_by = (select app_actor_id()));
create policy expenses_update on expenses for update to app_user
  using (workspace_id = (select app_workspace_id()) and (select app_role()) in ('owner', 'admin', 'member'))
  with check (workspace_id = (select app_workspace_id()));
