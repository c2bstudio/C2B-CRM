-- 0030 · Tags (Phase 1, ticket 7).
--
-- Free tags with a colour, shared by contacts, companies and leads. Names are
-- unique per workspace ignoring case. Everyone reads tags; anyone who edits
-- records may create a tag and tag records; owners and admins rename, merge
-- and delete tags. Deleting a tag or a record removes its links (cascade).

alter table leads add constraint uq_leads_ws_id unique using index uq_leads_ws_id;

create table tags (
  id           uuid primary key,
  workspace_id uuid not null references workspaces (id) on delete restrict,
  name         citext not null check (btrim(name::text) = name::text and name::text <> '' and char_length(name::text) <= 40),
  colour       text not null default 'gray' check (colour in ('gray', 'red', 'orange', 'amber', 'green', 'teal', 'blue', 'violet', 'pink')),
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  constraint uq_tags_ws_id unique (workspace_id, id),
  constraint uq_tags_ws_name unique (workspace_id, name)
);
create trigger trg_tags_updated before update on tags for each row execute function set_updated_at();

create table contact_tags (
  workspace_id uuid not null,
  contact_id   uuid not null,
  tag_id       uuid not null,
  created_at   timestamptz not null default now(),
  primary key (workspace_id, contact_id, tag_id),
  foreign key (workspace_id, contact_id) references contacts (workspace_id, id) on delete cascade,
  foreign key (workspace_id, tag_id) references tags (workspace_id, id) on delete cascade
);
create index idx_contact_tags_tag on contact_tags (workspace_id, tag_id, contact_id);

create table company_tags (
  workspace_id uuid not null,
  company_id   uuid not null,
  tag_id       uuid not null,
  created_at   timestamptz not null default now(),
  primary key (workspace_id, company_id, tag_id),
  foreign key (workspace_id, company_id) references companies (workspace_id, id) on delete cascade,
  foreign key (workspace_id, tag_id) references tags (workspace_id, id) on delete cascade
);
create index idx_company_tags_tag on company_tags (workspace_id, tag_id, company_id);

create table lead_tags (
  workspace_id uuid not null,
  lead_id      uuid not null,
  tag_id       uuid not null,
  created_at   timestamptz not null default now(),
  primary key (workspace_id, lead_id, tag_id),
  foreign key (workspace_id, lead_id) references leads (workspace_id, id) on delete cascade,
  foreign key (workspace_id, tag_id) references tags (workspace_id, id) on delete cascade
);
create index idx_lead_tags_tag on lead_tags (workspace_id, tag_id, lead_id);

grant select, insert, update (name, colour), delete on tags to app_user;
alter table tags enable row level security;
alter table tags force row level security;
create policy tags_read on tags for select to app_user
  using (workspace_id = (select app_workspace_id()));
create policy tags_insert on tags for insert to app_user
  with check (workspace_id = (select app_workspace_id()) and (select app_role()) in ('owner', 'admin', 'member'));
create policy tags_update on tags for update to app_user
  using (workspace_id = (select app_workspace_id()) and (select app_role()) in ('owner', 'admin'))
  with check (workspace_id = (select app_workspace_id()));
create policy tags_delete on tags for delete to app_user
  using (workspace_id = (select app_workspace_id()) and (select app_role()) in ('owner', 'admin'));

do $$
declare t text;
begin
  foreach t in array array['contact_tags', 'company_tags', 'lead_tags'] loop
    execute format('grant select, insert, delete on %I to app_user', t);
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format('create policy %I on %I for select to app_user using (workspace_id = (select app_workspace_id()))', t || '_read', t);
    execute format($p$create policy %I on %I for insert to app_user
      with check (workspace_id = (select app_workspace_id()) and (select app_role()) in ('owner', 'admin', 'member'))$p$, t || '_insert', t);
    execute format($p$create policy %I on %I for delete to app_user
      using (workspace_id = (select app_workspace_id()) and (select app_role()) in ('owner', 'admin', 'member'))$p$, t || '_delete', t);
  end loop;
end $$;
