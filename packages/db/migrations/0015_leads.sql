-- 0015 · Phase 1, sprint 1, part 3: leads.
--
-- A lead is an enquiry that is not yet a contact: someone who filled in the
-- website form, called, or was met at an event. The team works it through a
-- status (new, contacted, qualified, unqualified) and, when it is real,
-- converts it: the lead then points at the contact it became (a new one, or
-- an existing contact with the same email or phone) and its status is
-- 'converted'. Leads keep source, UTM and score so the history imported from
-- the website's Leads sheet keeps them (Document 4, cut-over).
--
-- Same rules as contacts and companies (0010, 0011): links stay inside one
-- workspace through keys that include workspace_id; everyone reads; owners,
-- admins and members write; only owners and admins delete rows outright (the
-- app soft-deletes). When the owner leaves, owner_id is cleared; when the
-- contact is removed outright, contact_id is cleared.

alter table contacts add constraint uq_contacts_ws_id unique (workspace_id, id);

create table leads (
  id           uuid primary key,
  workspace_id uuid not null references workspaces (id) on delete restrict,
  name         text not null check (btrim(name) <> ''),
  email        citext,
  phone        text check (phone ~ '^\+[1-9][0-9]{6,14}$'),
  company_name text check (char_length(company_name) <= 200),
  source       text check (char_length(source) <= 100),
  status       text not null default 'new'
               check (status in ('new', 'contacted', 'qualified', 'unqualified', 'converted')),
  score        smallint check (score between 0 and 100),
  utm          jsonb not null default '{}' check (jsonb_typeof(utm) = 'object'),
  notes        text check (char_length(notes) <= 5000),
  owner_id     uuid,
  contact_id   uuid,
  converted_at timestamptz,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  deleted_at   timestamptz,
  constraint fk_leads_owner foreign key (workspace_id, owner_id)
    references memberships (workspace_id, user_id) on delete set null (owner_id),
  constraint fk_leads_contact foreign key (workspace_id, contact_id)
    references contacts (workspace_id, id) on delete set null (contact_id),
  -- Converted leads say when; others have no conversion time.
  constraint ck_leads_converted check ((status = 'converted') = (converted_at is not null))
);
create index idx_leads_ws_created on leads (workspace_id, created_at desc);
create index idx_leads_ws_status on leads (workspace_id, status, created_at desc) where deleted_at is null;
create index idx_leads_ws_owner on leads (workspace_id, owner_id);
create index idx_leads_ws_contact on leads (workspace_id, contact_id);
create index idx_leads_name_trgm on leads using gin (name gin_trgm_ops) where deleted_at is null;
create trigger trg_leads_updated before update on leads for each row execute function set_updated_at();

grant select, insert, update, delete on leads to app_user;
alter table leads enable row level security;
alter table leads force row level security;

create policy leads_read on leads for select to app_user
  using (workspace_id = (select app_workspace_id()) and (select app_role()) is not null);
create policy leads_insert on leads for insert to app_user
  with check (workspace_id = (select app_workspace_id()) and (select app_role()) in ('owner', 'admin', 'member'));
create policy leads_update on leads for update to app_user
  using (workspace_id = (select app_workspace_id()) and (select app_role()) in ('owner', 'admin', 'member'))
  with check (workspace_id = (select app_workspace_id()));
create policy leads_delete on leads for delete to app_user
  using (workspace_id = (select app_workspace_id()) and (select app_role()) in ('owner', 'admin'));
