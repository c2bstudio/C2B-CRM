-- Lists filter on one custom value with jsonb containment (custom @> '{"key": value}').
create index idx_companies_custom on companies using gin (custom jsonb_path_ops) where deleted_at is null;
create index idx_contacts_custom on contacts using gin (custom jsonb_path_ops) where deleted_at is null;
create index idx_leads_custom on leads using gin (custom jsonb_path_ops) where deleted_at is null;
