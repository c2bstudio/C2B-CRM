-- 0012 · Phase 1, sprint 1, part 2: searching contacts by name.
--
-- The contacts list searches names with ILIKE '%term%', which a b-tree index
-- cannot serve. A trigram index can (Document 6, section 04: "trigram index
-- on name for search"). Only contacts that are not deleted are indexed,
-- because the list never shows deleted ones.
--
-- pg_trgm is a trusted extension, so the database owner that runs migrations
-- can enable it without superuser rights.

create extension if not exists pg_trgm;

create index idx_contacts_name_trgm on contacts using gin (name gin_trgm_ops) where deleted_at is null;
