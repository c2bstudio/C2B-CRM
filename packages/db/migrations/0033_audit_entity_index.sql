-- migrate: no-transaction
-- 0033 · A record's history, newest first, for its timeline (Phase 1, ticket 9).
-- Built without blocking writes; can run again after a failed attempt.
drop index concurrently if exists idx_audit_logs_entity;
create index concurrently idx_audit_logs_entity on audit_logs (workspace_id, entity_type, entity_id, created_at desc, id desc);
