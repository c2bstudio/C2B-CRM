-- migrate: no-transaction
-- 0038 · Indexes for the Home numbers and Reports (Phase 1, ticket 24).
-- Reports read a span of time: leads by when they came in, invoices by when
-- they were issued, deals by when they were won, proposals by their outcome.
-- Built concurrently so writes go on during a deploy. A build that failed leaves an
-- invalid index, so each is dropped first and the file can simply run again.

drop index concurrently if exists idx_leads_ws_report;
create index concurrently idx_leads_ws_report on leads (workspace_id, created_at) include (source, status) where deleted_at is null;
drop index concurrently if exists idx_invoices_ws_issued;
create index concurrently idx_invoices_ws_issued on invoices (workspace_id, issued_at) where status = any (array['sent', 'paid']);
drop index concurrently if exists idx_deals_ws_won;
create index concurrently idx_deals_ws_won on deals (workspace_id, won_at) where status = 'won' and deleted_at is null;
drop index concurrently if exists idx_quotes_ws_sent;
create index concurrently idx_quotes_ws_sent on quotes (workspace_id, sent_at) where deleted_at is null and sent_at is not null;
drop index concurrently if exists idx_quotes_ws_accepted;
create index concurrently idx_quotes_ws_accepted on quotes (workspace_id, accepted_at) where deleted_at is null and accepted_at is not null;
