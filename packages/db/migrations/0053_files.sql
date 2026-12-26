-- 0053 · Files (ticket 27): what is kept in the bucket, which record it belongs to, and whether it was checked.
--
-- The browser uploads straight to the bucket's incoming/ part with a link that
-- works for minutes. The worker reads it there, checks its size, type and for
-- viruses, and only then copies it to files/, the one place it is opened from:
-- a second upload with the same link changes nothing anyone can open. Each try
-- (attempts) stores its own copy, and the one that made the file ready is opened:
-- a slow try that lost its turn cannot put other bytes in its place.
--
-- What must leave the bucket is queued by trigger, so erasing a record erases
-- its files too, whoever or whatever deletes the row.

create table files (
  id             uuid primary key,
  workspace_id   uuid not null references workspaces (id) on delete restrict,
  contact_id     uuid,
  company_id     uuid,
  lead_id        uuid,
  project_id     uuid,
  expense_id     uuid,
  name           text check (btrim(name) <> '' and char_length(name) <= 200 and name !~ '[\u0001-\u001f\u007f/\\]'),
  content_type   text not null check (char_length(content_type) >= 3 and char_length(content_type) <= 100),
  size_bytes     bigint not null check (size_bytes >= 1 and size_bytes <= 26214400),
  -- uploading: waiting for the browser; checking: waiting for the worker.
  status         text not null default 'uploading' check (status = any (array['uploading', 'checking', 'ready', 'blocked'])),
  blocked_for    text check (blocked_for = any (array['virus', 'type', 'size', 'missing', 'unchecked'])),
  client_visible boolean not null default false,
  attempts       integer not null default 0 check (attempts >= 0),
  next_at        timestamptz not null default now(),
  uploaded_by    uuid,
  deleted_at     timestamptz,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  constraint uq_files_ws_id unique (workspace_id, id),
  constraint ck_files_record check (num_nonnulls(contact_id, company_id, lead_id, project_id, expense_id) = 1),
  constraint ck_files_name check ((deleted_at is null) = (name is not null)),
  constraint ck_files_blocked check ((status = 'blocked') = (blocked_for is not null)),
  constraint ck_files_client check (not client_visible or project_id is not null),
  constraint fk_files_contact foreign key (workspace_id, contact_id) references contacts (workspace_id, id) on delete cascade,
  constraint fk_files_company foreign key (workspace_id, company_id) references companies (workspace_id, id) on delete cascade,
  constraint fk_files_lead foreign key (workspace_id, lead_id) references leads (workspace_id, id) on delete cascade,
  constraint fk_files_project foreign key (workspace_id, project_id) references projects (workspace_id, id) on delete cascade,
  constraint fk_files_expense foreign key (workspace_id, expense_id) references expenses (workspace_id, id) on delete cascade,
  constraint fk_files_uploader foreign key (workspace_id, uploaded_by) references memberships (workspace_id, user_id) on delete set null (uploaded_by)
);
create trigger trg_files_updated before update on files for each row execute function set_updated_at();
create index idx_files_contact on files (workspace_id, contact_id, created_at desc, id desc) where contact_id is not null;
create index idx_files_company on files (workspace_id, company_id, created_at desc, id desc) where company_id is not null;
create index idx_files_lead on files (workspace_id, lead_id, created_at desc, id desc) where lead_id is not null;
create index idx_files_project on files (workspace_id, project_id, created_at desc, id desc) where project_id is not null;
create index idx_files_expense on files (workspace_id, expense_id, created_at desc, id desc) where expense_id is not null;
create index idx_files_uploader on files (workspace_id, uploaded_by) where uploaded_by is not null;
-- Adding up what a workspace stores.
create index idx_files_live on files (workspace_id) include (size_bytes) where deleted_at is null;
create index idx_files_due on files (next_at) where status = 'checking' and deleted_at is null;
create index idx_files_unfinished on files (created_at) where status = 'uploading';

/** Bucket names to be removed, and those that were: a name is never used for a second file. No role but the worker's functions sees it. */
create table file_removals (
  file_id      uuid primary key,
  workspace_id uuid not null references workspaces (id) on delete restrict,
  -- How many tries may each have left a copy.
  copies       integer not null default 0 check (copies >= 0),
  attempts     integer not null default 0 check (attempts >= 0),
  next_at      timestamptz not null default now(),
  -- When the last try began, and when nothing was left to do.
  began_at     timestamptz,
  done_at      timestamptz,
  created_at   timestamptz not null default now(),
  constraint uq_file_removals_ws_id unique (workspace_id, file_id)
);
create index idx_file_removals_due on file_removals (next_at) where done_at is null;

grant select, insert (id, workspace_id, contact_id, company_id, lead_id, project_id, expense_id, name, content_type, size_bytes, client_visible, uploaded_by),
  update (name, client_visible, deleted_at) on files to app_user;
grant select (id, workspace_id, project_id, name, content_type, size_bytes, status, attempts, client_visible, deleted_at, created_at) on files to portal_user;
grant select, insert, update, delete on files, file_removals to auth_definer;
alter table files enable row level security;
alter table files force row level security;
alter table file_removals enable row level security;
alter table file_removals force row level security;
create policy files_read on files for select to app_user
  using (workspace_id = (select app_workspace_id()) and (select app_role()) is not null);
create policy files_insert on files for insert to app_user
  with check (workspace_id = (select app_workspace_id()) and uploaded_by = (select app_actor_id())
    and (select app_role()) in ('owner', 'admin', 'member'));
create policy files_update on files for update to app_user
  using (workspace_id = (select app_workspace_id()) and deleted_at is null and (select app_role()) in ('owner', 'admin', 'member'))
  with check (workspace_id = (select app_workspace_id()));
-- A client: checked files the team shared, on a project of theirs that they can see.
create policy files_portal on files for select to portal_user
  using (workspace_id = (select app_workspace_id()) and client_visible and status = 'ready' and deleted_at is null
    and exists (select from projects p where p.workspace_id = files.workspace_id and p.id = files.project_id));
grant select on expenses to auth_definer;
create policy auth_definer_files on expenses for select to auth_definer using (true);
create policy auth_definer_files on files for all to auth_definer using (true) with check (true);
create policy auth_definer_file_removals on file_removals for all to auth_definer using (true) with check (true);

create function queue_file_removal() returns trigger
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
begin
  insert into file_removals (file_id, workspace_id, copies) values (old.id, old.workspace_id, old.attempts) on conflict (file_id) do nothing;
  return null;
end $$;
create trigger trg_files_erased after delete on files for each row execute function queue_file_removal();
create trigger trg_files_deleted after update of deleted_at on files for each row
  when (old.deleted_at is null and new.deleted_at is not null) execute function queue_file_removal();

/** The id of a file that is gone is never given out again: however late a removal reaches the bucket, it finds no other file there. */
create function file_id_free() returns trigger
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
begin
  if exists (select from file_removals r where r.file_id = new.id) then raise exception 'file id was used before' using errcode = '23505'; end if;
  return null;
end $$;
create trigger trg_files_id_free after insert on files for each row execute function file_id_free();

/** A project gets another client: what was shown before is not for them until someone says so. */
create function project_files_hide() returns trigger
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
begin
  update files f set client_visible = false where f.workspace_id = new.workspace_id and f.project_id = new.id and f.client_visible;
  return null;
end $$;
create trigger trg_projects_files after update of contact_id on projects for each row
  when (new.contact_id is distinct from old.contact_id) execute function project_files_hide();

/** The browser says the upload is done; the worker looks next. Saying it again changes nothing. */
create function file_uploaded(p_id uuid) returns boolean
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
begin
  if (app_role() in ('owner', 'admin', 'member')) is not true then return false; end if;
  update files f set status = 'checking', next_at = now()
    where f.workspace_id = app_workspace_id() and f.id = p_id and f.uploaded_by = app_actor_id() and f.status = 'uploading' and f.deleted_at is null;
  return found;
end $$;

/** Takes files to check and holds them for five minutes, so a worker that stops half way leaves them for the next. One that stopped eight workers is blocked. */
create function file_claim(p_limit integer) returns table (id uuid, workspace_id uuid, content_type text, size_bytes bigint, attempt integer)
  language sql volatile security definer
  set search_path = public, pg_temp
  as $$
    with given_up as (
      update files f set status = 'blocked', blocked_for = 'unchecked' where f.id in (
        select x.id from files x where x.status = 'checking' and x.deleted_at is null and x.next_at <= now() and x.attempts >= 8 order by x.next_at limit 20 for update skip locked)
    ), due as (
      select x.id from files x where x.status = 'checking' and x.deleted_at is null and x.next_at <= now() and x.attempts < 8 order by x.next_at limit least(p_limit, 20) for update skip locked
    )
    update files f set attempts = f.attempts + 1, next_at = now() + interval '5 minutes'
      from due where f.id = due.id returning f.id, f.workspace_id, f.content_type, f.size_bytes, f.attempts
  $$;

/** Notes what a check found: ready, a reason to block, or retry. After eight tries over a day the file is blocked as unchecked. False when another try has taken over, or the file is gone. */
create function file_checked(p_id uuid, p_workspace uuid, p_attempt integer, p_result text) returns boolean
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  waits interval[] := array['1 minute', '2 minutes', '10 minutes', '30 minutes', '2 hours', '6 hours', '12 hours'];
  counted boolean;
begin
  if p_result = 'retry' then
    update files f set status = case when f.attempts > cardinality(waits) then 'blocked' else 'checking' end,
        blocked_for = case when f.attempts > cardinality(waits) then 'unchecked' end, next_at = now() + coalesce(waits[f.attempts], interval '0')
      where f.id = p_id and f.status = 'checking' and f.attempts = p_attempt and f.deleted_at is null;
  else
    update files f set status = case when p_result = 'ready' then 'ready' else 'blocked' end, blocked_for = nullif(p_result, 'ready')
      where f.id = p_id and f.status = 'checking' and f.attempts = p_attempt and f.deleted_at is null;
  end if;
  counted := found;
  -- Deleted while it was being checked: the copy just made has to go too. After 'retry' as well: storage may have kept it and only its answer was lost.
  if p_result in ('ready', 'retry') and not exists (select from files f where f.id = p_id and f.deleted_at is null) then
    insert into file_removals (file_id, workspace_id, copies) values (p_id, p_workspace, p_attempt)
      on conflict (file_id) do update set next_at = now(), created_at = now(), done_at = null, attempts = file_removals.attempts + 1, copies = greatest(file_removals.copies, excluded.copies);
  end if;
  return counted;
end $$;

create function file_removal_claim(p_limit integer) returns table (file_id uuid, workspace_id uuid, copies integer, attempt integer)
  language sql volatile security definer
  set search_path = public, pg_temp
  as $$
    with due as (
      select x.file_id from file_removals x where x.done_at is null and x.next_at <= now() order by x.next_at limit least(p_limit, 100) for update skip locked
    )
    update file_removals r set attempts = r.attempts + 1, began_at = now(), next_at = now() + least(interval '1 day', interval '5 minutes' * power(2, least(r.attempts, 10)))
      from due where r.file_id = due.file_id returning r.file_id, r.workspace_id, r.copies, r.attempts
  $$;
/**
 * Only the try it is the answer to: a copy made after that try began was queued again. One that began in the first hour
 * is not the last: a worker that was checking the file may still store its copy, and stop before it can say so. When it
 * began counts, not when it answers, as a worker can stand still in between.
 */
create function file_removed(p_id uuid, p_attempt integer) returns void
  language sql volatile security definer
  set search_path = public, pg_temp
  as $$
    update file_removals r set done_at = case when r.began_at > r.created_at + interval '1 hour' then now() end, next_at = r.created_at + interval '61 minutes'
      where r.file_id = p_id and r.attempts = p_attempt and r.done_at is null;
  $$;

/** Uploads begun and never finished; their links stopped working long ago. */
create function file_sweep() returns integer
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  n integer;
begin
  delete from files f where f.status = 'uploading' and f.created_at < now() - interval '1 day';
  get diagnostics n = row_count;
  return n;
end $$;

/** The files of a record deleted a month ago, which nobody can open any more. Until then they still count as space in use. */
create function file_purge() returns integer
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  n integer;
begin
  update files f set name = null, client_visible = false, deleted_at = now() where f.deleted_at is null and f.id in (
    select x.id from files x join contacts r on r.workspace_id = x.workspace_id and r.id = x.contact_id and r.deleted_at < now() - interval '30 days'
    union all select x.id from files x join companies r on r.workspace_id = x.workspace_id and r.id = x.company_id and r.deleted_at < now() - interval '30 days'
    union all select x.id from files x join leads r on r.workspace_id = x.workspace_id and r.id = x.lead_id and r.deleted_at < now() - interval '30 days'
    union all select x.id from files x join projects r on r.workspace_id = x.workspace_id and r.id = x.project_id and r.deleted_at < now() - interval '30 days'
    union all select x.id from files x join expenses r on r.workspace_id = x.workspace_id and r.id = x.expense_id and r.deleted_at < now() - interval '30 days');
  get diagnostics n = row_count;
  return n;
end $$;

revoke all on function queue_file_removal(), file_id_free(), project_files_hide(), file_uploaded(uuid), file_claim(integer), file_checked(uuid, uuid, integer, text), file_removal_claim(integer), file_removed(uuid, integer), file_sweep(), file_purge() from public;
grant execute on function file_uploaded(uuid) to app_user;
grant execute on function file_claim(integer), file_checked(uuid, uuid, integer, text), file_removal_claim(integer), file_removed(uuid, integer), file_sweep(), file_purge() to job_runner;
alter function queue_file_removal() owner to auth_definer;
alter function file_id_free() owner to auth_definer;
alter function project_files_hide() owner to auth_definer;
alter function file_uploaded(uuid) owner to auth_definer;
alter function file_claim(integer) owner to auth_definer;
alter function file_checked(uuid, uuid, integer, text) owner to auth_definer;
alter function file_removal_claim(integer) owner to auth_definer;
alter function file_removed(uuid, integer) owner to auth_definer;
alter function file_sweep() owner to auth_definer;
alter function file_purge() owner to auth_definer;
