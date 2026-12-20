-- 0032 · Notes, call logs and the activity timeline (Phase 1, ticket 9).
--
-- activities: a record's history, kept for the workspace's lifetime (audit_logs
-- expires sooner). A trigger copies each audit entry about a contact, company,
-- lead, quote, invoice or project into it, in the same transaction, so every
-- write path (API and intake alike) records exactly once. Only field names are
-- kept, never values. Existing history is copied in once below.
--
-- notes: a note or logged call on a contact, company or lead. Everyone in the
-- workspace reads them; anyone who edits records may add one; only its author
-- edits or deletes it.
--
-- A contact's, company's or lead's own history and notes point at it through
-- real foreign keys that cascade, so erasing one erases them with it. History
-- of a quote, invoice or project belongs to that record (no contact column):
-- a contact's timeline finds it through the record's current contact, so it
-- follows a record moved between contacts and survives a former contact's
-- erasure.
--
-- A deleted note keeps its id with its text cleared, so a late retry of an
-- earlier request cannot bring it back.
-- shortcut: activities is not yet partitioned by month (the data model's plan
-- at scale); add partitions when it nears a few million rows.

create table activities (
  id uuid primary key,                      -- the audit entry it came from
  workspace_id uuid not null references workspaces (id) on delete restrict,
  contact_id uuid,
  company_id uuid,
  lead_id uuid,
  subject_type text not null,               -- contact, company, lead, quote, invoice or project
  subject_id uuid not null,
  action text not null,
  actor_type text not null,
  actor_id uuid,
  fields jsonb,                             -- names of the fields an edit touched
  occurred_at timestamptz not null,
  constraint activities_record_check check (case subject_type
    when 'contact' then contact_id is not distinct from subject_id when 'company' then company_id is not distinct from subject_id
    when 'lead' then lead_id is not distinct from subject_id
    else num_nonnulls(contact_id, company_id, lead_id) = 0 end),
  constraint activities_fields_check check (fields is null or jsonb_typeof(fields) = 'array'),
  constraint fk_activities_contact foreign key (workspace_id, contact_id) references contacts (workspace_id, id) on delete cascade,
  constraint fk_activities_company foreign key (workspace_id, company_id) references companies (workspace_id, id) on delete cascade,
  constraint fk_activities_lead foreign key (workspace_id, lead_id) references leads (workspace_id, id) on delete cascade
);
create index idx_activities_contact on activities (workspace_id, contact_id, occurred_at desc, id desc) where contact_id is not null;
create index idx_activities_company on activities (workspace_id, company_id, occurred_at desc, id desc) where company_id is not null;
create index idx_activities_lead on activities (workspace_id, lead_id, occurred_at desc, id desc) where lead_id is not null;
-- A contact's timeline finds its quotes', invoices' and projects' history through this.
create index idx_activities_subject on activities (workspace_id, subject_type, subject_id);

/** The activity for one audit entry, or nothing when it is not about a record that still exists. */
create function activity_from_audit(a audit_logs) returns activities
  language plpgsql stable
  as $$
declare
  c uuid; co uuid; l uuid;
  out activities;
begin
  if a.entity_id is null then return null; end if;
  case a.entity_type
    when 'contact' then select x.id into c from contacts x where x.workspace_id = a.workspace_id and x.id = a.entity_id;
    when 'company' then select x.id into co from companies x where x.workspace_id = a.workspace_id and x.id = a.entity_id;
    when 'lead' then select x.id into l from leads x where x.workspace_id = a.workspace_id and x.id = a.entity_id;
    when 'quote', 'invoice', 'project' then null;   -- belongs to the record itself
    else return null;
  end case;
  -- A contact, company or lead already erased has no history to keep.
  if a.entity_type in ('contact', 'company', 'lead') and num_nonnulls(c, co, l) = 0 then return null; end if;
  out := (a.id, a.workspace_id, c, co, l, a.entity_type, a.entity_id, a.action, a.actor_type, a.actor_id,
    case when jsonb_typeof(a.diff -> 'fields') = 'array' then a.diff -> 'fields' end, a.created_at);
  return out;
end $$;

create function activities_from_audit() returns trigger
  language plpgsql
  as $$
declare
  act activities := activity_from_audit(new);
begin
  if act.id is not null then
    insert into activities select (act).*;
  end if;
  return null;
end $$;

-- Existing history, before row-level security is on. Audit writes wait until
-- this migration commits, so none slips between the copy and the trigger.
lock table audit_logs in share mode;
-- Lateral, so each audit row is looked up once.
insert into activities
select (x.act).* from audit_logs a cross join lateral (select activity_from_audit(a) as act offset 0) x where (x.act).id is not null;

create trigger trg_audit_activity after insert on audit_logs for each row execute function activities_from_audit();

grant select, insert on activities to app_user;       -- append-only
grant insert on activities to auth_definer;            -- intake's audit entries
alter table activities enable row level security;
alter table activities force row level security;
create policy activities_read on activities for select to app_user
  using (workspace_id = (select app_workspace_id()));
create policy activities_insert on activities for insert to app_user
  with check (workspace_id = (select app_workspace_id()));
create policy auth_definer_intake_activity on activities for insert to auth_definer with check (true);

create table notes (
  id uuid primary key,
  workspace_id uuid not null references workspaces (id) on delete restrict,
  contact_id uuid,
  company_id uuid,
  lead_id uuid,
  kind text not null check (kind = any (array['note', 'call'])),
  body text,
  author_id uuid,
  deleted_at timestamptz,
  occurred_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint uq_notes_ws_id unique (workspace_id, id),
  constraint notes_record_check check (num_nonnulls(contact_id, company_id, lead_id) = 1),
  -- Text while live; none once deleted.
  constraint notes_body_check check (case when deleted_at is null then body is not null and btrim(body) <> '' and char_length(body) <= 10000 else body is null end),
  constraint fk_notes_contact foreign key (workspace_id, contact_id) references contacts (workspace_id, id) on delete cascade,
  constraint fk_notes_company foreign key (workspace_id, company_id) references companies (workspace_id, id) on delete cascade,
  constraint fk_notes_lead foreign key (workspace_id, lead_id) references leads (workspace_id, id) on delete cascade,
  -- A removed member's notes stay, without an author.
  constraint fk_notes_author foreign key (workspace_id, author_id)
    references memberships (workspace_id, user_id) on delete set null (author_id)
);
create trigger trg_notes_updated before update on notes for each row execute function set_updated_at();
create index idx_notes_contact on notes (workspace_id, contact_id, occurred_at desc, id desc) where contact_id is not null;
create index idx_notes_company on notes (workspace_id, company_id, occurred_at desc, id desc) where company_id is not null;
create index idx_notes_lead on notes (workspace_id, lead_id, occurred_at desc, id desc) where lead_id is not null;
-- Removing a member clears their notes' author through this.
create index idx_notes_author on notes (workspace_id, author_id);

-- No delete for the app: a note is deleted by clearing it (erasure cascades from its record).
grant select, insert, update (kind, body, occurred_at, updated_at, deleted_at) on notes to app_user;
alter table notes enable row level security;
alter table notes force row level security;
create policy notes_read on notes for select to app_user
  using (workspace_id = (select app_workspace_id()));
create policy notes_insert on notes for insert to app_user
  with check (workspace_id = (select app_workspace_id()) and author_id = (select app_actor_id())
    and (select app_role()) in ('owner', 'admin', 'member'));
create policy notes_update on notes for update to app_user
  using (workspace_id = (select app_workspace_id()) and author_id = (select app_actor_id()) and deleted_at is null
    and (select app_role()) in ('owner', 'admin', 'member'))
  with check (workspace_id = (select app_workspace_id()));
