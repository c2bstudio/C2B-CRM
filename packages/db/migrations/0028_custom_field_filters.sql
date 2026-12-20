-- migrate: no-transaction
-- Lists filter on one custom value with jsonb containment (custom @> '{"key": value}').
-- Built concurrently so writes go on during a deploy. A build that failed leaves an
-- invalid index, so each is dropped first and the file can simply run again.
drop index concurrently if exists idx_companies_custom;
create index concurrently idx_companies_custom on companies using gin (custom jsonb_path_ops) where deleted_at is null;
drop index concurrently if exists idx_contacts_custom;
create index concurrently idx_contacts_custom on contacts using gin (custom jsonb_path_ops) where deleted_at is null;
drop index concurrently if exists idx_leads_custom;
create index concurrently idx_leads_custom on leads using gin (custom jsonb_path_ops) where deleted_at is null;
