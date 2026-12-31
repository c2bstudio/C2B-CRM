-- 0070 · The assistant also drafts the items of a proposal.
alter table ai_uses drop constraint ai_uses_kind_check;
alter table ai_uses add constraint ai_uses_kind_check check (kind = any (array['draft', 'summary', 'score', 'quote']));
