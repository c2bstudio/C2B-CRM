-- These are only ever marked as deleted. Now the database holds the app to it.
drop policy contacts_delete on contacts;
drop policy leads_delete on leads;
drop policy quotes_delete on quotes;
drop policy projects_delete on projects;
drop policy invoices_delete on invoices;
revoke delete on contacts, leads, quotes, projects, invoices from app_user;

-- When someone's role last changed.
alter table memberships add column updated_at timestamptz not null default now();
create trigger trg_memberships_updated_at before update on memberships for each row execute function set_updated_at();
