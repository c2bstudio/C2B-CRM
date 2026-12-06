-- 0005 · Fixes from the PR #1 review (2026-12-06).
--
-- keep_an_owner() checked for a remaining owner without serializing competing
-- transactions. Under READ COMMITTED, two owners demoting (or removing) each
-- other at the same time each saw the other still as owner, both committed,
-- and the workspace was left with no owner. A transaction-scoped advisory
-- lock per workspace now serializes those checks: the second transaction
-- waits, then re-reads (each PL/pgSQL statement takes a fresh snapshot) and
-- sees the first change. Only changes that touch an owner row take the lock.

create or replace function keep_an_owner() returns trigger
  language plpgsql security definer
  set search_path = public, pg_temp
  as $$
  begin
    if old.role = 'owner' then
      perform pg_advisory_xact_lock(hashtextextended('keep_an_owner:' || old.workspace_id::text, 0));
      if exists (select 1 from workspaces where id = old.workspace_id)
         and not exists (select 1 from memberships where workspace_id = old.workspace_id and role = 'owner') then
        raise exception 'A workspace needs at least one owner' using errcode = 'C2B01';
      end if;
    end if;
    return null;
  end
  $$;
-- create or replace keeps the owner (auth_definer) and the revoked grants from 0004.
