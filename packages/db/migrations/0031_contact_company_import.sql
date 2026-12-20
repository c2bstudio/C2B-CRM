-- migrate: no-transaction
-- 0031 · CSV import of contacts and companies (Phase 1, ticket 8).
-- A row's fingerprint, so importing the same file again adds nothing even for rows
-- without an email or phone. The indexes build without blocking writes; each
-- statement can run again after a failed attempt.
alter table contacts add column if not exists import_ref uuid;
alter table companies add column if not exists import_ref uuid;
drop index concurrently if exists uq_contacts_ws_import_ref;
create unique index concurrently uq_contacts_ws_import_ref on contacts (workspace_id, import_ref) where import_ref is not null and deleted_at is null;
drop index concurrently if exists uq_companies_ws_import_ref;
create unique index concurrently uq_companies_ws_import_ref on companies (workspace_id, import_ref) where import_ref is not null and deleted_at is null;
