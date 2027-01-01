-- Links between tables that had no index of their own: deleting or looking up
-- the other side read the whole table.
create index idx_agencies_trial_plan on agencies (trial_plan) where trial_plan is not null;
create index idx_agency_members_user on agency_members (user_id);
create index idx_gateway_plans_plan on gateway_plans (plan);
create index idx_invitations_workspace on invitations (workspace_id);
create index idx_invitations_inviter on invitations (invited_by) where invited_by is not null;
create index idx_sessions_workspace on sessions (workspace_id) where workspace_id is not null;
create index idx_subscriptions_plan on subscriptions (plan);
create index idx_subscriptions_next_plan on subscriptions (next_plan) where next_plan is not null;
create index idx_workflow_runs_version on workflow_runs (workspace_id, workflow_id, version);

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
