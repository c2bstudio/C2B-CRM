-- migrate: no-transaction
-- Links between tables that had no index of their own: deleting or looking up
-- the other side read the whole table. Built concurrently so sign-ins and other
-- writes go on during a deploy. A build that failed leaves an invalid index, so
-- each is dropped first and the file can simply run again.

drop index concurrently if exists idx_agencies_trial_plan;
create index concurrently idx_agencies_trial_plan on agencies (trial_plan) where trial_plan is not null;
drop index concurrently if exists idx_agency_members_user;
create index concurrently idx_agency_members_user on agency_members (user_id);
drop index concurrently if exists idx_gateway_plans_plan;
create index concurrently idx_gateway_plans_plan on gateway_plans (plan);
drop index concurrently if exists idx_invitations_workspace;
create index concurrently idx_invitations_workspace on invitations (workspace_id);
drop index concurrently if exists idx_invitations_inviter;
create index concurrently idx_invitations_inviter on invitations (invited_by) where invited_by is not null;
drop index concurrently if exists idx_sessions_workspace;
create index concurrently idx_sessions_workspace on sessions (workspace_id) where workspace_id is not null;
drop index concurrently if exists idx_subscriptions_plan;
create index concurrently idx_subscriptions_plan on subscriptions (plan);
drop index concurrently if exists idx_subscriptions_next_plan;
create index concurrently idx_subscriptions_next_plan on subscriptions (next_plan) where next_plan is not null;
drop index concurrently if exists idx_workflow_runs_version;
create index concurrently idx_workflow_runs_version on workflow_runs (workspace_id, workflow_id, version);
