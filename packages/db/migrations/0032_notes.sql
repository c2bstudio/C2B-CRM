-- 0032 · Notes and call logs (Phase 1, ticket 9).
--
-- A note or a logged call on a contact, company or lead. With the audit log
-- (which every change already writes in its own transaction) these make up a
-- record's timeline. Everyone in the workspace reads them; anyone who edits
-- records may add one; only its author edits or deletes it.
create table notes (
  id uuid primary key,
  workspace_id uuid not null references workspaces (id) on delete restrict,
  entity_type text not null check (entity_type = any (array['contact', 'company', 'lead'])),
  entity_id uuid not null,
  kind text not null check (kind = any (array['note', 'call'])),
  body text not null check (btrim(body) <> '' and char_length(body) <= 10000),
  author_id uuid,
  occurred_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint uq_notes_ws_id unique (workspace_id, id),
  -- A removed member's notes stay, without an author.
  constraint fk_notes_author foreign key (workspace_id, author_id)
    references memberships (workspace_id, user_id) on delete set null (author_id)
);
create trigger trg_notes_updated before update on notes for each row execute function set_updated_at();
create index idx_notes_entity on notes (workspace_id, entity_type, entity_id, occurred_at desc, id desc);
-- Removing a member clears their notes' author through this.
create index idx_notes_author on notes (workspace_id, author_id);

grant select, insert, update (kind, body, occurred_at, updated_at), delete on notes to app_user;
alter table notes enable row level security;
alter table notes force row level security;
create policy notes_read on notes for select to app_user
  using (workspace_id = (select app_workspace_id()));
create policy notes_insert on notes for insert to app_user
  with check (workspace_id = (select app_workspace_id()) and author_id = (select app_actor_id())
    and (select app_role()) in ('owner', 'admin', 'member'));
create policy notes_update on notes for update to app_user
  using (workspace_id = (select app_workspace_id()) and author_id = (select app_actor_id())
    and (select app_role()) in ('owner', 'admin', 'member'))
  with check (workspace_id = (select app_workspace_id()));
create policy notes_delete on notes for delete to app_user
  using (workspace_id = (select app_workspace_id()) and author_id = (select app_actor_id())
    and (select app_role()) in ('owner', 'admin', 'member'));
