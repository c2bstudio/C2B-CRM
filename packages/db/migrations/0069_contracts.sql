-- 0069 · Contracts a client signs in the portal.
--
-- The text is fixed from the moment it is sent; taking it back to draft is the
-- only way to change it, and a signed one never changes again. Signing is a
-- typed name by the signed-in client: the text's fingerprint, the login's
-- address, the time, the IP address and the browser are kept with it.

alter table document_settings add column contract_text text check (btrim(contract_text) <> '' and char_length(contract_text) <= 30000);
grant update (contract_text) on document_settings to app_user;

create table contracts (
  id             uuid primary key,
  workspace_id   uuid not null references workspaces (id) on delete restrict,
  number         integer not null check (number > 0),
  title          text not null check (btrim(title) <> '' and char_length(title) <= 200),
  contact_id     uuid,
  quote_id       uuid,
  body           text not null default '' check (char_length(body) <= 30000),
  status         text not null default 'draft' check (status = any (array['draft', 'sent', 'signed', 'declined'])),
  -- Both sides as they were when it was sent, and who signed for the business.
  parties        jsonb,
  sender_name    text check (btrim(sender_name) <> '' and char_length(sender_name) <= 200),
  sent_at        timestamptz,
  signed_at      timestamptz,
  signed_name    text check (btrim(signed_name) <> '' and char_length(signed_name) <= 200),
  signed_email   text check (char_length(signed_email) <= 254),
  signed_digest  text check (signed_digest ~ '^[0-9a-f]{64}$'),
  signed_ip      inet,
  signed_agent   text check (char_length(signed_agent) <= 500),
  declined_at    timestamptz,
  decline_reason text check (btrim(decline_reason) <> '' and char_length(decline_reason) <= 2000),
  revision       integer not null default 0 check (revision >= 0),
  -- What the create asked for, so a retry is known also after the contract was changed.
  create_hash    bytea not null check (octet_length(create_hash) = 32),
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  deleted_at     timestamptz,
  constraint uq_contracts_ws_id unique (workspace_id, id),
  constraint uq_contracts_ws_number unique (workspace_id, number),
  constraint ck_contracts_sent check ((status = 'draft') = (sent_at is null) and (sent_at is null) = (parties is null) and (sent_at is null) = (sender_name is null)),
  constraint ck_contracts_text check (status = 'draft' or btrim(body) <> ''),
  constraint ck_contracts_signed check ((status = 'signed') = (signed_at is not null) and (signed_at is null) = (signed_name is null)
    and (signed_at is null) = (signed_email is null) and (signed_at is null) = (signed_digest is null)
    and (signed_at is not null or (signed_ip is null and signed_agent is null))),
  constraint ck_contracts_declined check ((status = 'declined') = (declined_at is not null) and (declined_at is not null or decline_reason is null)),
  constraint ck_contracts_kept check (status <> 'signed' or deleted_at is null),
  constraint fk_contracts_contact foreign key (workspace_id, contact_id) references contacts (workspace_id, id) on delete set null (contact_id),
  constraint fk_contracts_quote foreign key (workspace_id, quote_id) references quotes (workspace_id, id) on delete set null (quote_id)
);
create index idx_contracts_ws_created on contracts (workspace_id, created_at desc, id desc) where deleted_at is null;
create index idx_contracts_ws_status on contracts (workspace_id, status, created_at desc, id desc) where deleted_at is null;
create index idx_contracts_ws_contact on contracts (workspace_id, contact_id, created_at desc);
create index idx_contracts_ws_quote on contracts (workspace_id, quote_id);

/** Keeps both sides when a contract is sent, and holds what was sent until it is a draft again. */
create function contracts_keep() returns trigger
  language plpgsql
  set search_path = public, pg_temp
  as $$
begin
  if tg_op = 'UPDATE' and old.status = 'signed' then
    -- A removed contact or proposal lets go of it; nothing else changes.
    if (to_jsonb(new) - array['contact_id', 'quote_id', 'updated_at']) is distinct from (to_jsonb(old) - array['contact_id', 'quote_id', 'updated_at'])
      or (new.contact_id is distinct from old.contact_id and new.contact_id is not null) or (new.quote_id is distinct from old.quote_id and new.quote_id is not null) then
      raise exception 'A signed contract does not change' using errcode = 'C2B02';
    end if;
    return new;
  end if;
  if new.status = 'draft' then
    new.parties := null;
    new.sender_name := null;
    new.sent_at := null;
    new.declined_at := null;
    new.decline_reason := null;
  elsif tg_op = 'INSERT' or old.status = 'draft' then
    if new.status <> 'sent' then raise exception 'A contract is sent before it is answered' using errcode = 'C2B02'; end if;
    new.parties := document_parties(new.workspace_id, new.contact_id, null) - array['terms', 'bank', 'placeOfSupply'];
    if new.parties -> 'buyer' is null or new.parties -> 'buyer' = 'null' then raise exception 'A contract is sent to someone' using errcode = 'C2B02'; end if;
    new.sent_at := now();
  elsif (new.number, new.title, new.body, new.parties, new.sender_name, new.sent_at) is distinct from (old.number, old.title, old.body, old.parties, old.sender_name, old.sent_at)
    or (new.contact_id is distinct from old.contact_id and new.contact_id is not null)
    or (new.status is distinct from old.status and old.status <> 'sent') then
    raise exception 'Move the contract back to draft to change it' using errcode = 'C2B02';
  end if;
  return new;
end $$;
create trigger trg_contracts_keep before insert or update on contracts for each row execute function contracts_keep();
create trigger trg_contracts_updated before update on contracts for each row execute function set_updated_at();

-- What signing writes is not granted, so only portal_sign() below can record it.
grant select on contracts to app_user;
grant insert (id, workspace_id, number, title, contact_id, quote_id, body, create_hash) on contracts to app_user;
grant update (title, contact_id, quote_id, body, status, sender_name, revision, deleted_at, updated_at) on contracts to app_user;
alter table contracts enable row level security;
alter table contracts force row level security;
create policy contracts_read on contracts for select to app_user
  using (workspace_id = (select app_workspace_id()) and (select app_role()) is not null);
create policy contracts_insert on contracts for insert to app_user
  with check (workspace_id = (select app_workspace_id()) and (select app_role()) in ('owner', 'admin', 'member'));
create policy contracts_update on contracts for update to app_user
  using (workspace_id = (select app_workspace_id()) and (select app_role()) in ('owner', 'admin', 'member'))
  with check (workspace_id = (select app_workspace_id()));

grant select, update (status, signed_at, signed_name, signed_email, signed_digest, signed_ip, signed_agent, declined_at, decline_reason, revision, updated_at) on contracts to auth_definer;
create policy auth_definer_portal_read on contracts for select to auth_definer using (true);
create policy auth_definer_portal_sign on contracts for update to auth_definer using (true) with check (true);

/** The fingerprint of what was sent: the same text between the same people gives the same one. */
create function contract_digest(p_number integer, p_title text, p_body text, p_parties jsonb, p_sender text, p_sent timestamptz) returns text
  language sql stable
  set search_path = public, pg_temp
  as $$ select encode(sha256(convert_to(jsonb_build_array(p_number, p_title, p_body, p_parties, p_sender, extract(epoch from p_sent))::text, 'UTF8')), 'hex') $$;

/** Names the text and who it is shown to: a page left open for one client never signs for the next. */
create function contract_version(p_digest text, p_who text) returns text
  language sql stable
  set search_path = public, pg_temp
  as $$ select left(encode(sha256(convert_to(p_digest || '/' || p_who, 'UTF8')), 'hex'), 40) $$;

/**
 * The client signs or declines. Returns ok, or why not. The same answer again is a
 * retry and changes nothing. The team gets a task about it.
 */
create function portal_sign(p_contract uuid, p_version text, p_sign boolean, p_name text, p_reason text, p_ip inet, p_agent text) returns text
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  ws uuid := app_workspace_id();
  me portal_users;
  client contacts;
  k contracts;
  digest text;
  assignee uuid;
begin
  -- All held to the end, in portal_answer's order: once the team is told that the client is deleted or their access has ended, nothing can still be signed.
  select * into client from contacts c where c.workspace_id = ws and c.deleted_at is null
    and c.id = (select u.contact_id from portal_users u where u.workspace_id = ws and u.id = app_actor_id()) for share;
  if not found then return 'not_found'; end if;
  select * into me from portal_users u where u.workspace_id = ws and u.id = app_actor_id() and u.disabled_at is null for share;
  if not found then return 'not_found'; end if;
  perform from portal_sessions s where s.workspace_id = ws and s.portal_user_id = me.id and s.token_hash = app_portal_session() for share;
  if not found or client.id is distinct from app_portal_contact() then return 'not_found'; end if;
  select * into k from contracts t where t.workspace_id = ws and t.id = p_contract and t.contact_id = client.id and t.status <> 'draft' and portal_addressed(t.parties) and t.deleted_at is null for update;
  if not found then return 'not_found'; end if;
  digest := contract_digest(k.number, k.title, k.body, k.parties, k.sender_name, k.sent_at);
  if contract_version(digest, app_portal_who()) is distinct from p_version then return 'stale'; end if;
  if k.status = 'signed' then return case when p_sign and k.signed_name = p_name and k.signed_email = me.email::text then 'ok' else 'answered' end; end if;
  if k.status = 'declined' then return case when not p_sign and k.decline_reason is not distinct from p_reason then 'ok' else 'answered' end; end if;

  if p_sign then
    update contracts t set status = 'signed', signed_at = now(), signed_name = p_name, signed_email = me.email::text, signed_digest = digest,
      signed_ip = p_ip, signed_agent = p_agent, revision = t.revision + 1 where t.id = k.id;
  else
    update contracts t set status = 'declined', declined_at = now(), decline_reason = p_reason, revision = t.revision + 1 where t.id = k.id;
  end if;
  insert into audit_logs (id, workspace_id, actor_type, actor_id, action, entity_type, entity_id, ip)
    values (gen_random_uuid(), ws, 'portal_user', me.id, case when p_sign then 'contract.signed' else 'contract.declined' end, 'contract', k.id, p_ip);

  -- The client's owner if still here, else the longest-standing owner of the workspace. Held, so someone leaving now cannot undo the signature.
  select s.user_id into assignee from memberships s where s.workspace_id = ws and (s.role = 'owner' or (s.user_id = client.owner_id and s.role <> 'viewer'))
    order by (s.user_id = client.owner_id) desc nulls last, s.created_at limit 1 for share skip locked;
  insert into tasks (id, workspace_id, title, assignee_id, due_at, contact_id, create_hash)
    values (gen_random_uuid(), ws, btrim(left(format(case when p_sign then '%s signed: %s' else '%s declined: %s' end, left(client.name, 80), k.title), 200)),
      assignee, now(), client.id, sha256(convert_to(k.id || '/' || k.revision, 'UTF8')));
  return 'ok';
end $$;

/** An email about a contract that no longer waits for the client, or that they can no longer open, does not go out. */
create function contract_emails_follow() returns trigger
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
begin
  update emails e set status = 'cancelled', content = null
    where e.workspace_id = new.workspace_id and e.kind = 'document' and e.status = 'pending'
      and e.about_id in (select k.id from contracts k where k.workspace_id = new.workspace_id and case tg_table_name when 'contracts' then k.id = new.id else k.contact_id = (to_jsonb(new) ->> 'contact_id')::uuid end);
  return null;
end $$;
create trigger trg_contracts_emails after update on contracts for each row
  when ((old.status = 'sent' and new.status <> 'sent') or (old.deleted_at is null and new.deleted_at is not null)) execute function contract_emails_follow();
create trigger trg_portal_users_emails after update of disabled_at on portal_users for each row
  when (old.disabled_at is null and new.disabled_at is not null) execute function contract_emails_follow();

-- The IP address and browser are for the team's record, not for the page.
grant select (id, workspace_id, contact_id, number, title, body, status, parties, sender_name, sent_at, signed_at, signed_name, signed_email, signed_digest, declined_at, deleted_at) on contracts to portal_user;
create policy contracts_portal on contracts for select to portal_user
  using (workspace_id = (select app_workspace_id()) and contact_id = (select app_portal_contact()) and status <> 'draft' and portal_addressed(parties) and deleted_at is null);

revoke all on function contracts_keep(), contract_emails_follow(), contract_digest(integer, text, text, jsonb, text, timestamptz), contract_version(text, text), portal_sign(uuid, text, boolean, text, text, inet, text) from public;
grant execute on function contract_digest(integer, text, text, jsonb, text, timestamptz), contract_version(text, text) to portal_user, auth_definer;
grant execute on function portal_sign(uuid, text, boolean, text, text, inet, text) to portal_user;
alter function portal_sign(uuid, text, boolean, text, text, inet, text) owner to auth_definer;
alter function contract_emails_follow() owner to auth_definer;

-- A contact's timeline shows its contracts too; the rest is as in 0032.
create or replace function activity_from_audit(a audit_logs) returns activities
  language plpgsql stable
  as $$
declare
  c uuid; co uuid; l uuid;
  out activities;
begin
  if a.entity_id is null then return null; end if;
  case a.entity_type
    when 'contact' then select x.id into c from contacts x where x.workspace_id = a.workspace_id and x.id = a.entity_id;
    when 'company' then select x.id into co from companies x where x.workspace_id = a.workspace_id and x.id = a.entity_id;
    when 'lead' then select x.id into l from leads x where x.workspace_id = a.workspace_id and x.id = a.entity_id;
    when 'quote', 'contract', 'invoice', 'project' then null;   -- belongs to the record itself
    else return null;
  end case;
  -- A contact, company or lead already erased has no history to keep.
  if a.entity_type in ('contact', 'company', 'lead') and num_nonnulls(c, co, l) = 0 then return null; end if;
  out := (a.id, a.workspace_id, c, co, l, a.entity_type, a.entity_id, a.action, a.actor_type, a.actor_id,
    case when jsonb_typeof(a.diff -> 'fields') = 'array' then a.diff -> 'fields' end, a.created_at);
  return out;
end $$;
