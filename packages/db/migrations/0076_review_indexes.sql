-- 0076 · Ordered partial indexes for contact journey, portal contract ordering, and currency-filtered quote history.

create index idx_leads_ws_contact_recent on leads (workspace_id, contact_id, created_at desc, id desc) where deleted_at is null;
create index idx_quotes_ws_contact_recent on quotes (workspace_id, contact_id, created_at desc, id desc) where deleted_at is null;
create index idx_quotes_ws_currency_sent on quotes (workspace_id, currency, sent_at desc) where deleted_at is null and sent_at is not null;
create index idx_contracts_ws_contact_recent on contracts (workspace_id, contact_id, created_at desc, id desc) where deleted_at is null;
create index idx_projects_ws_contact_recent on projects (workspace_id, contact_id, created_at desc, id desc) where deleted_at is null;
