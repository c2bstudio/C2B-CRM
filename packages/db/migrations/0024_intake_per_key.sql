-- 0024 · Intake leftovers from review.
--
-- Retry references are per key: two websites sending into one workspace may
-- pick the same enquiry id without one getting the other's lead. Leads made
-- before this migration get their key back from the lead.received audit
-- record, so a late retry from the same key still finds the first lead.
-- Keys are never deleted (app_user has no delete grant), so the key id needs
-- no foreign key to stay meaningful.
--
-- Revoking is one-way: once revoked_at is set it can never be cleared or
-- moved, whoever runs the update.

alter table leads add column intake_key_id uuid;
update leads l set intake_key_id = a.actor_id
  from audit_logs a
  where l.intake_ref is not null and a.workspace_id = l.workspace_id
    and a.action = 'lead.received' and a.actor_type = 'api_key' and a.entity_type = 'lead' and a.entity_id = l.id;
drop index uq_leads_ws_intake_ref;
create unique index uq_leads_ws_intake_ref on leads (workspace_id, intake_key_id, intake_ref)
  where intake_ref is not null;

create or replace function intake_create_lead(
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

    insert into leads (id, workspace_id, intake_key_id, intake_ref, name, email, phone, company_name, source, score, utm, details)
      values (p_id, k.workspace_id, k.id, p_ref, p_name, p_email, p_phone, p_company_name, p_source, p_score, p_utm, p_details)
      on conflict (workspace_id, intake_key_id, intake_ref) where intake_ref is not null do nothing;
    created := found;
    if created then
      lead_id := p_id;
      insert into audit_logs (id, workspace_id, actor_type, actor_id, action, entity_type, entity_id, ip)
        values (gen_random_uuid(), k.workspace_id, 'api_key', k.id, 'lead.received', 'lead', p_id, p_ip);
    else
      select l.id into lead_id from leads l
        where l.workspace_id = k.workspace_id and l.intake_key_id = k.id and l.intake_ref = p_ref;
    end if;

    -- At most once a minute, so a busy form does not rewrite the key row on every lead.
    update intake_keys set last_used_at = now()
      where id = k.id and (last_used_at is null or last_used_at < now() - interval '1 minute');

    workspace_id := k.workspace_id;
    return next;
  end
  $$;

create function intake_keys_revoke_once() returns trigger
  language plpgsql
  set search_path = public, pg_temp
  as $$
  begin
    if old.revoked_at is not null and new.revoked_at is distinct from old.revoked_at then
      raise exception 'an intake key cannot be un-revoked' using errcode = 'check_violation';
    end if;
    return new;
  end
  $$;
create trigger trg_intake_keys_revoke_once before update of revoked_at on intake_keys
  for each row execute function intake_keys_revoke_once();
