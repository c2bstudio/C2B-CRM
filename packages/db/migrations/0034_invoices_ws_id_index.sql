-- migrate: no-transaction
-- 0034 · Unique (workspace_id, id) on invoices, built without blocking writes.
-- Migration 0035 turns it into the constraint that task links point at.

drop index concurrently if exists uq_invoices_ws_id;
create unique index concurrently uq_invoices_ws_id on invoices (workspace_id, id);
