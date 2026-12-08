-- 0019 · Invoices: issuing goes one way only, for every writer.
--
-- 0018 froze issued invoices, but a writer that skips the API could still
-- insert one already issued, or issue one with any number: a gap, a number
-- from another year, or one past what GST allows. Now:
--   - a new invoice starts as a draft (it is issued by an update);
--   - issuing takes exactly the next number in the workspace's current
--     financial year (April to March, in the workspace's time zone);
--   - numbers stop at 99,999 a year, the most INV/26-27/00000 can show
--     within GST's 16 characters.
-- The API already does all of this under its per-year lock; these rules hold
-- it for any other writer too.

alter table invoices add constraint ck_invoices_seq_max check (seq <= 99999);

create function invoices_insert_guard() returns trigger
  language plpgsql
  as $$
begin
  if new.status <> 'draft' then
    raise exception 'An invoice must start as a draft'
      using errcode = 'C2B02', constraint = 'invoices_start_draft';
  end if;
  return new;
end $$;
create trigger trg_invoices_insert_guard before insert on invoices for each row execute function invoices_insert_guard();

create or replace function invoices_guard() returns trigger
  language plpgsql
  as $$
declare
  current_fy integer;
  next_seq integer;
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
  if old.status = 'draft' and new.status = 'sent' then
    select extract(year from (now() at time zone w.timezone) - interval '3 months')::int
      into current_fy from workspaces w where w.id = new.workspace_id;
    if new.fy is distinct from current_fy then
      raise exception 'An invoice is issued in the current financial year (%)', current_fy
        using errcode = 'C2B02', constraint = 'invoices_issue_year';
    end if;
    select coalesce(max(i.seq), 0) + 1 into next_seq
      from invoices i where i.workspace_id = new.workspace_id and i.fy = new.fy;
    if new.seq is distinct from next_seq then
      raise exception 'An invoice is issued with the next number (%)', next_seq
        using errcode = 'C2B02', constraint = 'invoices_issue_next';
    end if;
  end if;
  return new;
end $$;
