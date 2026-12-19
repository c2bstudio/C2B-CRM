-- 0025 · Integer revisions for invoices and milestones.
--
-- An editor sends the revision it opened; a save from an older one is
-- refused instead of overwriting another person's edit. Invoices used the
-- updatedAt timestamp before, which the database stores in microseconds but
-- clients see only to the millisecond.

alter table invoices   add column revision integer not null default 0 check (revision >= 0);
alter table milestones add column revision integer not null default 0 check (revision >= 0);
