-- 0023 · Retried creates must match the first request.
--
-- A create with a client-made id stores a SHA-256 of its body. A retry with
-- the same id but a different body is refused (409 id_reused) instead of
-- silently answering with the older record. Rows made before this migration
-- have no hash and keep the old replay behaviour.

alter table contacts   add column create_hash bytea check (octet_length(create_hash) = 32);
alter table companies  add column create_hash bytea check (octet_length(create_hash) = 32);
alter table milestones add column create_hash bytea check (octet_length(create_hash) = 32);

-- Business settings carry a revision so a save made from a stale page is
-- refused (409 business_changed) instead of overwriting another person's edit.
alter table workspaces add column revision integer not null default 0 check (revision >= 0);
grant update (revision) on workspaces to app_user;
