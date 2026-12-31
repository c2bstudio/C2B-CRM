-- Links between tables that had no index of their own: deleting or looking up
-- the other side read the whole table.
create index idx_agencies_trial_plan on agencies (trial_plan) where trial_plan is not null;
create index idx_agency_members_user on agency_members (user_id);
create index idx_gateway_plans_plan on gateway_plans (plan);
create index idx_invitations_inviter on invitations (invited_by) where invited_by is not null;
create index idx_sessions_workspace on sessions (workspace_id) where workspace_id is not null;
create index idx_subscriptions_plan on subscriptions (plan);
create index idx_subscriptions_next_plan on subscriptions (next_plan) where next_plan is not null;
create index idx_workflow_runs_version on workflow_runs (workspace_id, workflow_id, version);
