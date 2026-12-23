-- 0037 · Forms (Phase 1, ticket 16).
--
-- A form a workspace builds and puts on any website; what visitors send
-- becomes leads. Its id is public (it is in the page's address); nothing about
-- it is secret. A form is archived, never deleted, so its leads keep their
-- source and an old page can say the form is closed.
--
-- fields: what the visitor fills in, in order. Each has a target: a lead's own
-- column or detail, or `custom:<key>` for one of the workspace's lead fields.
--
-- Visitors have no session, so they read and send through the two
-- security-definer functions below, which only ever touch the named form.

create table forms (
  id uuid primary key,
  workspace_id uuid not null references workspaces (id) on delete restrict,
  name text not null check (btrim(name) <> '' and char_length(name) <= 100),
  fields jsonb not null check (jsonb_typeof(fields) = 'array' and jsonb_array_length(fields) >= 1 and jsonb_array_length(fields) <= 30),
  button_label text not null default 'Send' check (btrim(button_label) <> '' and char_length(button_label) <= 40),
  thank_you text not null default 'Thank you. We will be in touch soon.' check (btrim(thank_you) <> '' and char_length(thank_you) <= 500),
  redirect_url text check (redirect_url ~ '^https://' and char_length(redirect_url) <= 500),
  revision integer not null default 0 check (revision >= 0),
  created_by uuid,
  archived_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint uq_forms_ws_id unique (workspace_id, id),
  constraint fk_forms_creator foreign key (workspace_id, created_by)
    references memberships (workspace_id, user_id) on delete set null (created_by)
);
create index idx_forms_ws_created on forms (workspace_id, created_at desc);
create index idx_forms_ws_creator on forms (workspace_id, created_by);
create trigger trg_forms_updated before update on forms for each row execute function set_updated_at();

grant select, insert, update (name, fields, button_label, thank_you, redirect_url, revision, archived_at) on forms to app_user;
alter table forms enable row level security;
alter table forms force row level security;
create policy forms_read on forms for select to app_user
  using (workspace_id = (select app_workspace_id()) and (select app_role()) is not null);
create policy forms_insert on forms for insert to app_user
  with check (workspace_id = (select app_workspace_id()) and (select app_role()) in ('owner', 'admin')
    and created_by = (select app_actor_id()));
create policy forms_update on forms for update to app_user
  using (workspace_id = (select app_workspace_id()) and (select app_role()) in ('owner', 'admin'))
  with check (workspace_id = (select app_workspace_id()));

-- The form a lead came through, and the visitor's own id for that send, so a retry finds the first lead.
alter table leads add column form_id uuid;
alter table leads add column form_ref uuid;
alter table leads add constraint ck_leads_form_ref check ((form_id is null) = (form_ref is null));
alter table leads add constraint fk_leads_form foreign key (workspace_id, form_id) references forms (workspace_id, id) on delete restrict;
create unique index uq_leads_ws_form_ref on leads (workspace_id, form_id, form_ref) where form_id is not null;

grant select on forms, custom_fields to auth_definer;
create policy auth_definer_forms on forms for select to auth_definer using (true);
create policy auth_definer_form_fields on custom_fields for select to auth_definer using (true);

/** An open form, with the workspace's live lead fields it may refer to; null when unknown or archived. */
create function public_form(p_id uuid) returns jsonb
  language sql stable security definer
  set search_path = public, pg_temp
  as $$
  select jsonb_build_object(
    'id', f.id, 'name', f.name, 'businessName', w.name, 'fields', f.fields, 'buttonLabel', f.button_label,
    'thankYou', f.thank_you, 'redirectUrl', f.redirect_url,
    'custom', coalesce((select jsonb_agg(jsonb_build_object('key', c.key, 'type', c.type, 'options', c.options))
      from custom_fields c where c.workspace_id = f.workspace_id and c.entity = 'lead' and c.archived_at is null), '[]'))
  from forms f join workspaces w on w.id = f.workspace_id and w.deleted_at is null
  where f.id = p_id and f.archived_at is null
  $$;

/** Writes one enquiry as a lead in the form's workspace. No row when the form is unknown or archived. */
create function form_create_lead(
  p_form uuid, p_id uuid, p_ref uuid, p_name text, p_email citext, p_phone text, p_company_name text,
  p_source text, p_utm jsonb, p_details jsonb, p_custom jsonb, p_ip inet
) returns table (lead_id uuid, created boolean)
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
  declare
    ws uuid;
  begin
    select f.workspace_id into ws from forms f
      join workspaces w on w.id = f.workspace_id and w.deleted_at is null
      where f.id = p_form and f.archived_at is null;
    if not found then return; end if;

    insert into leads (id, workspace_id, form_id, form_ref, name, email, phone, company_name, source, utm, details, custom)
      values (p_id, ws, p_form, p_ref, p_name, p_email, p_phone, p_company_name, p_source, p_utm, p_details, p_custom)
      on conflict (workspace_id, form_id, form_ref) where form_id is not null do nothing;
    created := found;
    if created then
      lead_id := p_id;
      insert into audit_logs (id, workspace_id, actor_type, action, entity_type, entity_id, ip)
        values (gen_random_uuid(), ws, 'system', 'lead.received', 'lead', p_id, p_ip);
    else
      select l.id into lead_id from leads l where l.workspace_id = ws and l.form_id = p_form and l.form_ref = p_ref;
    end if;
    return next;
  end
  $$;

/** Whether this send already became a lead, so a try again after a lost answer is not turned away because the questions changed. */
create function form_sent(p_form uuid, p_ref uuid) returns boolean
  language sql stable security definer
  set search_path = public, pg_temp
  as $$
    select exists (select from forms f join leads l on l.workspace_id = f.workspace_id and l.form_id = f.id and l.form_ref = p_ref
      where f.id = p_form and f.archived_at is null)
  $$;

alter function form_sent(uuid, uuid) owner to auth_definer;
revoke all on function form_sent(uuid, uuid) from public;
grant execute on function form_sent(uuid, uuid) to app_user;
alter function public_form(uuid) owner to auth_definer;
revoke all on function public_form(uuid) from public;
grant execute on function public_form(uuid) to app_user;
alter function form_create_lead(uuid, uuid, uuid, text, citext, text, text, text, jsonb, jsonb, jsonb, inet) owner to auth_definer;
revoke all on function form_create_lead(uuid, uuid, uuid, text, citext, text, text, text, jsonb, jsonb, jsonb, inet) from public;
grant execute on function form_create_lead(uuid, uuid, uuid, text, citext, text, text, text, jsonb, jsonb, jsonb, inet) to app_user;
