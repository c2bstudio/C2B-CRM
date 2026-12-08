-- 0020 · Phase 1 cut-over: lead intake.
--
-- The website (and later any form or tool) sends enquiries straight into a
-- workspace's leads with an intake key, instead of to Apps Script. A key is a
-- random secret shown once; only its SHA-256 hash is stored. Owners and
-- admins create, name and revoke keys; a revoked key stops at once.
--
-- An intake request has no signed-in user, so it cannot pass the leads
-- policies, which ask for the caller's role. intake_create_lead() does the
-- whole write as auth_definer instead: it checks the key, inserts the lead
-- into that key's workspace only, writes the audit record and notes when the
-- key was last used. The API never learns a workspace from the request body.
--
-- Leads also keep the form's own answers (service, budget, timeline, the
-- message, a booked time) in `details`, apart from the team's notes.

alter table leads add column details jsonb not null default '{}'
  constraint leads_details_check check (jsonb_typeof(details) = 'object');
-- The id a sender gave its enquiry, so a retried send finds the first lead.
-- It is never the lead's own id, so senders learn nothing about ids in use.
alter table leads add column intake_ref uuid;
create unique index uq_leads_ws_intake_ref on leads (workspace_id, intake_ref) where intake_ref is not null;

create table intake_keys (
  id           uuid primary key,
  workspace_id uuid not null references workspaces (id) on delete restrict,
  name         text not null check (btrim(name) <> '' and char_length(name) <= 80),
  -- The first characters of the secret, so people can tell keys apart.
  prefix       text not null check (char_length(prefix) >= 4 and char_length(prefix) <= 16),
  key_hash     bytea not null constraint uq_intake_keys_hash unique check (octet_length(key_hash) = 32),
  created_by   uuid,
  created_at   timestamptz not null default now(),
  last_used_at timestamptz,
  revoked_at   timestamptz,
  constraint fk_intake_keys_creator foreign key (workspace_id, created_by)
    references memberships (workspace_id, user_id) on delete set null (created_by)
);
create index idx_intake_keys_ws_created on intake_keys (workspace_id, created_at desc);
create index idx_intake_keys_ws_creator on intake_keys (workspace_id, created_by);

grant select, insert, update (name, revoked_at) on intake_keys to app_user;
alter table intake_keys enable row level security;
alter table intake_keys force row level security;
create policy intake_keys_read on intake_keys for select to app_user
  using (workspace_id = (select app_workspace_id()) and (select app_role()) in ('owner', 'admin'));
create policy intake_keys_insert on intake_keys for insert to app_user
  with check (workspace_id = (select app_workspace_id()) and (select app_role()) in ('owner', 'admin'));
create policy intake_keys_update on intake_keys for update to app_user
  using (workspace_id = (select app_workspace_id()) and (select app_role()) in ('owner', 'admin'))
  with check (workspace_id = (select app_workspace_id()));

-- What intake_create_lead() may touch, and nothing more.
grant select, update (last_used_at) on intake_keys to auth_definer;
create policy auth_definer_intake on intake_keys for select to auth_definer using (true);
create policy auth_definer_intake_used on intake_keys for update to auth_definer using (true) with check (true);
grant select, insert on leads to auth_definer;
create policy auth_definer_intake_read on leads for select to auth_definer using (true);
create policy auth_definer_intake_insert on leads for insert to auth_definer with check (true);
grant insert on audit_logs to auth_definer;
create policy auth_definer_intake_audit on audit_logs for insert to auth_definer with check (true);

-- Creates a lead for a live key and returns its id. Returns nothing for an
-- unknown or revoked key. The lead always gets the new id p_id; p_ref is the
-- sender's own id for the enquiry, and the same p_ref again (a retried send)
-- returns the first lead with created = false. Refs are per workspace.
--
-- The key row is locked for update for the rest of the transaction: a
-- revocation either commits first (and the key is refused) or waits for this
-- lead, and two sends with one key take turns instead of deadlocking over
-- the last-use time.
create function intake_create_lead(
  p_key_hash bytea, p_id uuid, p_ref uuid, p_name text, p_email citext, p_phone text, p_company_name text,
  p_source text, p_score smallint, p_utm jsonb, p_details jsonb, p_ip inet
) returns table (workspace_id uuid, lead_id uuid, created boolean)
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
  #variable_conflict use_column
  declare
    k record;
  begin
    select ik.id, ik.workspace_id into k
      from intake_keys ik
      join workspaces w on w.id = ik.workspace_id and w.deleted_at is null
      where ik.key_hash = p_key_hash and ik.revoked_at is null
      for no key update of ik;
    if not found then return; end if;

    insert into leads (id, workspace_id, intake_ref, name, email, phone, company_name, source, score, utm, details)
      values (p_id, k.workspace_id, p_ref, p_name, p_email, p_phone, p_company_name, p_source, p_score, p_utm, p_details)
      on conflict (workspace_id, intake_ref) where intake_ref is not null do nothing;
    created := found;
    if created then
      lead_id := p_id;
      insert into audit_logs (id, workspace_id, actor_type, actor_id, action, entity_type, entity_id, ip)
        values (gen_random_uuid(), k.workspace_id, 'api_key', k.id, 'lead.received', 'lead', p_id, p_ip);
    else
      select l.id into lead_id from leads l where l.workspace_id = k.workspace_id and l.intake_ref = p_ref;
    end if;

    -- At most once a minute, so a busy form does not rewrite the key row on every lead.
    update intake_keys set last_used_at = now()
      where id = k.id and (last_used_at is null or last_used_at < now() - interval '1 minute');

    workspace_id := k.workspace_id;
    return next;
  end
  $$;

alter function intake_create_lead(bytea, uuid, uuid, text, citext, text, text, text, smallint, jsonb, jsonb, inet) owner to auth_definer;
revoke all on function intake_create_lead(bytea, uuid, uuid, text, citext, text, text, text, smallint, jsonb, jsonb, inet) from public;
grant execute on function intake_create_lead(bytea, uuid, uuid, text, citext, text, text, text, smallint, jsonb, jsonb, inet) to app_user;
