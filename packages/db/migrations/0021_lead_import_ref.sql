-- 0021 · Lead import references, apart from intake.
--
-- A CSV import marks each lead with a fingerprint of its row, so the same
-- file can be imported again without duplicates. It gets its own column so
-- website intake references (0020) and import fingerprints never collide.
-- Deleting an imported lead frees its fingerprint, so a corrected import can
-- bring the row back.

alter table leads add column import_ref uuid;
create unique index uq_leads_ws_import_ref on leads (workspace_id, import_ref)
  where import_ref is not null and deleted_at is null;
