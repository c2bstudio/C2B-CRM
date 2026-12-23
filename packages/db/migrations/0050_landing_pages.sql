-- 0050 · Landing pages (Phase 3, first part of ticket 36).
--
-- A page built from blocks, on the CRM's own address, that ends in a form, a
-- booking page or the next page of a funnel. What the editor saves is a draft;
-- `live` is the copy visitors see, null while the page is not published.
-- Visits are counted per day and never tied to a person.

create table landing_pages (
  id uuid primary key,
  workspace_id uuid not null references workspaces (id) on delete restrict,
  title text not null check (btrim(title) = title and title <> '' and char_length(title) <= 100),
  description text not null default '' check (char_length(description) <= 200),
  blocks jsonb not null default '[]' check (jsonb_typeof(blocks) = 'array' and jsonb_array_length(blocks) <= 40),
  live jsonb check (jsonb_typeof(live) = 'object'),
  published_at timestamptz,
  revision integer not null default 0 check (revision >= 0),
  created_by uuid,
  deleted_at timestamptz,
  create_hash bytea check (octet_length(create_hash) = 32),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint uq_landing_pages_ws_id unique (workspace_id, id),
  constraint fk_landing_pages_creator foreign key (workspace_id, created_by)
    references memberships (workspace_id, user_id) on delete set null (created_by),
  constraint ck_landing_pages_live check ((live is null) = (published_at is null) and (deleted_at is null or live is null))
);
create index idx_landing_pages_list on landing_pages (workspace_id, created_at desc) where deleted_at is null;
create index idx_landing_pages_creator on landing_pages (workspace_id, created_by);
create trigger trg_landing_pages_updated before update on landing_pages for each row execute function set_updated_at();

create table landing_visits (
  workspace_id uuid not null,
  page_id uuid not null,
  day date not null,
  visits integer not null check (visits > 0),
  primary key (workspace_id, page_id, day),
  constraint fk_landing_visits_page foreign key (workspace_id, page_id) references landing_pages (workspace_id, id) on delete cascade
);

grant select, insert, update (title, description, blocks, live, published_at, revision, deleted_at) on landing_pages to app_user;
grant select on landing_visits to app_user;
alter table landing_pages enable row level security;
alter table landing_pages force row level security;
alter table landing_visits enable row level security;
alter table landing_visits force row level security;
create policy landing_pages_read on landing_pages for select to app_user
  using (workspace_id = (select app_workspace_id()) and (select app_role()) is not null);
create policy landing_pages_insert on landing_pages for insert to app_user
  with check (workspace_id = (select app_workspace_id()) and (select app_role()) in ('owner', 'admin')
    and created_by = (select app_actor_id()));
create policy landing_pages_update on landing_pages for update to app_user
  using (workspace_id = (select app_workspace_id()) and (select app_role()) in ('owner', 'admin'))
  with check (workspace_id = (select app_workspace_id()));
create policy landing_visits_read on landing_visits for select to app_user
  using (workspace_id = (select app_workspace_id()) and (select app_role()) is not null);

grant select on landing_pages to auth_definer;
grant select, insert, update on landing_visits to auth_definer;
create policy auth_definer_landing_pages on landing_pages for select to auth_definer using (true);
create policy auth_definer_landing_visits on landing_visits for all to auth_definer using (true) with check (true);

/**
 * The published copy of a page; null when unknown, not published or deleted. What leads to a page that is not
 * there for visitors now is left out: a form then thanks them where they are, and a button would be a dead end.
 */
create function public_landing_page(p_id uuid) returns jsonb
  language sql stable security definer
  set search_path = public, pg_temp
  as $$
  select p.live || jsonb_build_object('id', p.id, 'businessName', w.name, 'blocks', (
    select coalesce(jsonb_agg(case when b.block ->> 'nextPageId' is null or t.id is not null then b.block else b.block || '{"nextPageId": null}' end order by b.n)
      filter (where b.block ->> 'pageId' is null or t.id is not null), '[]')
    from jsonb_array_elements(p.live -> 'blocks') with ordinality b(block, n)
    left join landing_pages t on t.workspace_id = p.workspace_id and t.id = coalesce(b.block ->> 'pageId', b.block ->> 'nextPageId')::uuid and t.live is not null))
  from landing_pages p join workspaces w on w.id = p.workspace_id and w.deleted_at is null
  where p.id = p_id and p.live is not null
  $$;

/** Counts one visit of a published page today; an unknown page counts nothing. */
create function landing_visit(p_id uuid) returns void
  language sql volatile security definer
  set search_path = public, pg_temp
  as $$
  insert into landing_visits (workspace_id, page_id, day, visits)
    select p.workspace_id, p.id, (now() at time zone 'UTC')::date, 1
    from landing_pages p join workspaces w on w.id = p.workspace_id and w.deleted_at is null
    where p.id = p_id and p.live is not null
  on conflict (workspace_id, page_id, day) do update set visits = landing_visits.visits + 1
  $$;

alter function public_landing_page(uuid) owner to auth_definer;
revoke all on function public_landing_page(uuid) from public;
grant execute on function public_landing_page(uuid) to app_user;
alter function landing_visit(uuid) owner to auth_definer;
revoke all on function landing_visit(uuid) from public;
grant execute on function landing_visit(uuid) to app_user;
