-- 0016 · Phase 1, sprint 1, part 4: quotes (shown as "Proposals" in the app).
--
-- A quote offers a contact a priced list of items (Document 6, Commerce:
-- quotes). Items live in a jsonb array; the API checks each item and works
-- out the totals, which are stored in paise so lists need no arithmetic.
--
-- Numbers run 1, 2, 3... per workspace. The API takes a transaction-level
-- advisory lock per workspace before picking the next number; the unique key
-- is the backstop. Status moves draft -> sent -> accepted or declined, and
-- each step records when it happened. Content changes only in draft (API).
--
-- Same rules as contacts: everyone reads; owners, admins and members write;
-- only owners and admins delete rows outright (the app soft-deletes). The
-- contact link stays inside the workspace and clears if the contact is
-- removed outright.

create table quotes (
  id             uuid primary key,
  workspace_id   uuid not null references workspaces (id) on delete restrict,
  number         integer not null check (number > 0),
  title          text not null check (btrim(title) <> '' and char_length(title) <= 200),
  contact_id     uuid,
  status         text not null default 'draft' check (status in ('draft', 'sent', 'accepted', 'declined')),
  currency       char(3) not null default 'INR',
  items          jsonb not null default '[]' check (jsonb_typeof(items) = 'array'),
  subtotal_paise bigint not null default 0 check (subtotal_paise >= 0),
  tax_paise      bigint not null default 0 check (tax_paise >= 0),
  total_paise    bigint not null default 0,
  notes          text check (char_length(notes) <= 5000),
  valid_until    date,
  sent_at        timestamptz,
  accepted_at    timestamptz,
  declined_at    timestamptz,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  deleted_at     timestamptz,
  constraint uq_quotes_ws_number unique (workspace_id, number),
  constraint ck_quotes_total check (total_paise = subtotal_paise + tax_paise),
  constraint fk_quotes_contact foreign key (workspace_id, contact_id)
    references contacts (workspace_id, id) on delete set null (contact_id),
  -- Each outcome has its time, and only that outcome.
  constraint ck_quotes_accepted check ((status = 'accepted') = (accepted_at is not null)),
  constraint ck_quotes_declined check ((status = 'declined') = (declined_at is not null)),
  constraint ck_quotes_sent check (status = 'draft' or sent_at is not null)
);
create index idx_quotes_ws_created on quotes (workspace_id, created_at desc);
create index idx_quotes_ws_status on quotes (workspace_id, status, created_at desc) where deleted_at is null;
create index idx_quotes_ws_contact on quotes (workspace_id, contact_id);
create trigger trg_quotes_updated before update on quotes for each row execute function set_updated_at();

grant select, insert, update, delete on quotes to app_user;
alter table quotes enable row level security;
alter table quotes force row level security;

create policy quotes_read on quotes for select to app_user
  using (workspace_id = (select app_workspace_id()) and (select app_role()) is not null);
create policy quotes_insert on quotes for insert to app_user
  with check (workspace_id = (select app_workspace_id()) and (select app_role()) in ('owner', 'admin', 'member'));
create policy quotes_update on quotes for update to app_user
  using (workspace_id = (select app_workspace_id()) and (select app_role()) in ('owner', 'admin', 'member'))
  with check (workspace_id = (select app_workspace_id()));
create policy quotes_delete on quotes for delete to app_user
  using (workspace_id = (select app_workspace_id()) and (select app_role()) in ('owner', 'admin'));
