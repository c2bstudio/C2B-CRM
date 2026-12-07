-- 0018 · Phase 1, sprint 1, part 6: invoices.
--
-- An invoice bills a contact for a priced list of items (Document 6,
-- Commerce: invoices). Items live in a jsonb array as on quotes; the API
-- works out the totals, stored in paise.
--
-- GST wants invoice numbers that run without gaps within a financial year
-- (April to March). So a draft has no number: issuing it ("sent") takes the
-- next one for its year, under a transaction-level advisory lock per
-- workspace and year, and the unique key is the backstop. Because an issued
-- invoice can never be deleted, numbers never go missing.
--
-- Status: draft -> sent (issued) -> paid, paid -> sent (undo a mistaken
-- payment), and sent -> void. A void invoice stays, with its number. Once
-- issued, what the invoice says (number, title, client, currency, items,
-- totals, due date) is frozen; a trigger holds that rule and the allowed
-- steps even for writes that skip the API. Notes and the project link stay
-- editable: they are for the team, not printed.
--
-- Same rules as quotes: everyone reads; owners, admins and members write;
-- only owners and admins delete rows outright, and only drafts. An invoice
-- keeps its client, so a contact with invoices cannot be removed outright.
-- The quote and project links clear if those are removed outright.

-- Lets invoices point at a quote inside the same workspace.
alter table quotes add constraint uq_quotes_ws_id unique (workspace_id, id);

create table invoices (
  id             uuid primary key,
  workspace_id   uuid not null references workspaces (id) on delete restrict,
  -- Financial year by its starting year (2026 = 2026-27), and the number in it.
  fy             smallint check (fy >= 2000 and fy <= 9999),
  seq            integer check (seq > 0),
  title          text not null check (btrim(title) <> '' and char_length(title) <= 200),
  contact_id     uuid,
  quote_id       uuid,
  project_id     uuid,
  status         text not null default 'draft' check (status in ('draft', 'sent', 'paid', 'void')),
  currency       char(3) not null default 'INR',
  items          jsonb not null default '[]' check (jsonb_typeof(items) = 'array'),
  subtotal_paise bigint not null default 0 check (subtotal_paise >= 0),
  tax_paise      bigint not null default 0 check (tax_paise >= 0),
  total_paise    bigint not null default 0,
  notes          text check (char_length(notes) <= 5000),
  due_on         date,
  issued_at      timestamptz,
  paid_at        timestamptz,
  voided_at      timestamptz,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  deleted_at     timestamptz,
  constraint uq_invoices_ws_number unique (workspace_id, fy, seq),
  constraint ck_invoices_total check (total_paise = subtotal_paise + tax_paise),
  constraint fk_invoices_contact foreign key (workspace_id, contact_id)
    references contacts (workspace_id, id) on delete restrict,
  constraint fk_invoices_quote foreign key (workspace_id, quote_id)
    references quotes (workspace_id, id) on delete set null (quote_id),
  constraint fk_invoices_project foreign key (workspace_id, project_id)
    references projects (workspace_id, id) on delete set null (project_id),
  -- A number exactly when issued, with its year.
  constraint ck_invoices_number check ((status = 'draft') = (seq is null)),
  constraint ck_invoices_fy check ((fy is null) = (seq is null)),
  constraint ck_invoices_issued check ((status = 'draft') = (issued_at is null)),
  constraint ck_invoices_paid check ((status = 'paid') = (paid_at is not null)),
  constraint ck_invoices_void check ((status = 'void') = (voided_at is not null)),
  -- Only a draft with a client and at least one item can be issued.
  constraint ck_invoices_ready check (status = 'draft' or contact_id is not null and jsonb_array_length(items) > 0),
  -- Only drafts are soft-deleted.
  constraint ck_invoices_deleted check (deleted_at is null or status = 'draft')
);
create index idx_invoices_ws_created on invoices (workspace_id, created_at desc);
create index idx_invoices_ws_status on invoices (workspace_id, status, created_at desc) where deleted_at is null;
create index idx_invoices_ws_contact on invoices (workspace_id, contact_id);
create index idx_invoices_ws_project on invoices (workspace_id, project_id) where project_id is not null;
create index idx_invoices_ws_quote on invoices (workspace_id, quote_id) where quote_id is not null;
-- One live invoice per quote; voiding it frees the quote to be billed again.
create unique index uq_invoices_ws_quote on invoices (workspace_id, quote_id)
  where quote_id is not null and deleted_at is null and status <> 'void';
create trigger trg_invoices_updated before update on invoices for each row execute function set_updated_at();

-- Holds the issued-invoice rules for every writer, not only the API.
create function invoices_guard() returns trigger
  language plpgsql
  as $$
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
          new.subtotal_paise, new.tax_paise, new.total_paise, new.due_on, new.issued_at, new.deleted_at)
         is distinct from
         (old.fy, old.seq, old.title, old.contact_id, old.currency, old.items,
          old.subtotal_paise, old.tax_paise, old.total_paise, old.due_on, old.issued_at, old.deleted_at) then
    raise exception 'An issued invoice cannot be changed'
      using errcode = 'C2B02', constraint = 'invoices_issued_frozen';
  end if;
  if new.status is distinct from old.status
     and (old.status, new.status) not in (('draft', 'sent'), ('sent', 'paid'), ('paid', 'sent'), ('sent', 'void')) then
    raise exception 'An invoice cannot move from % to %', old.status, new.status
      using errcode = 'C2B02', constraint = 'invoices_status_step';
  end if;
  return new;
end $$;
create trigger trg_invoices_guard before update or delete on invoices for each row execute function invoices_guard();

grant select, insert, update, delete on invoices to app_user;
alter table invoices enable row level security;
alter table invoices force row level security;

create policy invoices_read on invoices for select to app_user
  using (workspace_id = (select app_workspace_id()) and (select app_role()) is not null);
create policy invoices_insert on invoices for insert to app_user
  with check (workspace_id = (select app_workspace_id()) and (select app_role()) in ('owner', 'admin', 'member'));
create policy invoices_update on invoices for update to app_user
  using (workspace_id = (select app_workspace_id()) and (select app_role()) in ('owner', 'admin', 'member'))
  with check (workspace_id = (select app_workspace_id()));
create policy invoices_delete on invoices for delete to app_user
  using (workspace_id = (select app_workspace_id()) and (select app_role()) in ('owner', 'admin'));
