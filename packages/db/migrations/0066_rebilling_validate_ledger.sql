-- Validate the ledger markup_bp CHECK in its own transaction after 0065 commits.
alter table credit_ledger validate constraint credit_ledger_markup_bp_check;
