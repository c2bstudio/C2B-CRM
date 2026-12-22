-- 0054 · How proposals and invoices look (ticket 13): a layout, colour, logo, terms and bank details per workspace.
--
-- The layout, colour and logo are looks only and may change at any time, also
-- on an issued invoice. Terms and bank details are part of what was agreed:
-- an invoice keeps them from the day it is issued, a proposal from when it is sent.

create table document_settings (
  workspace_id   uuid primary key references workspaces (id) on delete restrict,
  template       text not null default 'classic' check (template = any (array['classic', 'modern', 'minimal', 'bold', 'compact', 'detailed'])),
  color          text not null default '#1c1917' check (color ~ '^#[0-9a-f]{6}$'),
  -- A small PNG, made by the browser from whatever was picked. Kept here, so a document shows it without another request.
  logo           text check (logo ~ '^data:image/png;base64,[A-Za-z0-9+/]+={0,2}$' and char_length(logo) <= 100000),
  invoice_terms  text check (btrim(invoice_terms) <> '' and char_length(invoice_terms) <= 5000),
  proposal_terms text check (btrim(proposal_terms) <> '' and char_length(proposal_terms) <= 5000),
  bank_details   text check (btrim(bank_details) <> '' and char_length(bank_details) <= 1000),
  revision       integer not null default 1,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now()
);
create trigger trg_document_settings_updated before update on document_settings for each row execute function set_updated_at();
grant select, insert, update (template, color, logo, invoice_terms, proposal_terms, bank_details, revision, updated_at) on document_settings to app_user;
grant select on document_settings to auth_definer;
alter table document_settings enable row level security;
alter table document_settings force row level security;
create policy document_settings_read on document_settings for select to app_user
  using (workspace_id = (select app_workspace_id()) and (select app_role()) is not null);
create policy document_settings_insert on document_settings for insert to app_user
  with check (workspace_id = (select app_workspace_id()) and (select app_role()) in ('owner', 'admin'));
create policy document_settings_update on document_settings for update to app_user
  using (workspace_id = (select app_workspace_id()) and (select app_role()) in ('owner', 'admin'))
  with check (workspace_id = (select app_workspace_id()));
create policy auth_definer_documents on document_settings for select to auth_definer using (true);

alter table invoices add column template text check (template = any (array['classic', 'modern', 'minimal', 'bold', 'compact', 'detailed']));
alter table quotes
  add column template text check (template = any (array['classic', 'modern', 'minimal', 'bold', 'compact', 'detailed'])),
  add column terms text check (char_length(terms) <= 5000);

-- A layout is looks only, so choosing one, and nothing else, does not make an open proposal page out of date.
create or replace trigger trg_quotes_revision before update on quotes for each row
  when (new.template is not distinct from old.template or to_jsonb(new) - 'template' - 'updated_at' is distinct from to_jsonb(old) - 'template' - 'updated_at')
  execute function bump_quote_revision();

/** Now also an invoice's terms and bank details, so issuing one keeps them with the rest. */
create or replace function document_parties(p_workspace uuid, p_contact uuid, p_place text) returns jsonb
  language sql stable
  set search_path = public, pg_temp
  as $$
    select jsonb_build_object(
      'seller', jsonb_build_object('name', coalesce(nullif(btrim(w.legal_name), ''), w.name), 'contact', null, 'gstin', w.gstin,
        'address', w.address, 'email', w.email, 'phone', w.phone, 'state', gst_place(w.gstin, w.address)),
      'buyer', case when c.id is not null then jsonb_build_object('name', coalesce(co.name, c.name), 'contact', case when co.id is not null then c.name end,
        'gstin', co.gstin, 'address', coalesce(co.address, '{}'::jsonb), 'email', c.email, 'phone', c.phone, 'state', gst_place(co.gstin, co.address)) end,
      'placeOfSupply', coalesce(p_place, gst_place(co.gstin, co.address), gst_place(w.gstin, w.address)),
      'terms', s.invoice_terms, 'bank', s.bank_details)
    from workspaces w
    left join document_settings s on s.workspace_id = w.id
    left join contacts c on c.workspace_id = w.id and c.id = p_contact
    left join companies co on co.workspace_id = c.workspace_id and co.id = c.company_id and co.deleted_at is null
    where w.id = p_workspace
  $$;

/** Sending a proposal keeps its terms; taking it back to draft lets them follow the settings again. */
create function quotes_keep_terms() returns trigger
  language plpgsql
  set search_path = public, pg_temp
  as $$
begin
  if new.status = 'draft' then
    new.terms := null;
  elsif old.status = 'draft' then
    new.terms := (select s.proposal_terms from document_settings s where s.workspace_id = new.workspace_id);
  else
    new.terms := old.terms;
  end if;
  return new;
end $$;
create trigger trg_quotes_terms before update on quotes for each row execute function quotes_keep_terms();

create or replace function document_json(p_workspace uuid, p_invoice uuid, p_quote uuid) returns jsonb
  language sql stable
  set search_path = public, pg_temp
  as $$
    select d.doc || jsonb_build_object('template', coalesce(d.template, s.template, 'classic'), 'color', coalesce(s.color, '#1c1917'), 'logo', s.logo)
    from (
      select i.template, jsonb_build_object('kind', 'invoice', 'fy', i.fy, 'seq', i.seq, 'title', i.title, 'status', i.status, 'currency', i.currency,
          'items', i.items, 'subtotalPaise', i.subtotal_paise, 'taxPaise', i.tax_paise, 'totalPaise', i.total_paise,
          'date', null, 'until', i.due_on, 'terms', null, 'bank', null)
          || coalesce(i.parties, document_parties(i.workspace_id, i.contact_id, i.place_of_supply)) as doc
        from invoices i
        where p_invoice is not null and i.workspace_id = p_workspace and i.id = p_invoice and i.deleted_at is null
      union all
      select q.template, jsonb_build_object('kind', 'quote', 'fy', null, 'seq', q.number, 'title', q.title, 'status', q.status, 'currency', q.currency,
          'items', q.items, 'subtotalPaise', q.subtotal_paise, 'taxPaise', q.tax_paise, 'totalPaise', q.total_paise,
          'date', (q.sent_at at time zone w.timezone)::date, 'until', q.valid_until)
          || coalesce(q.parties, document_parties(q.workspace_id, q.contact_id, null))
          || jsonb_build_object('bank', null, 'terms', case when q.status = 'draft' then (select x.proposal_terms from document_settings x where x.workspace_id = q.workspace_id) else q.terms end)
        from quotes q join workspaces w on w.id = q.workspace_id
        where p_quote is not null and q.workspace_id = p_workspace and q.id = p_quote and q.deleted_at is null
    ) d left join document_settings s on s.workspace_id = p_workspace
  $$;
