-- migrate: no-transaction
-- 0029 · The (workspace_id, id) key lead_tags points at (0030), built without blocking lead writes.
-- 0030 turns it into a constraint. A failed build leaves an invalid index, so it is dropped first.
drop index concurrently if exists uq_leads_ws_id;
create unique index concurrently uq_leads_ws_id on leads (workspace_id, id);
