-- 0036 · Printable proposals and GST invoices, and links to share them (Phase 1, ticket 12).
--
-- Issuing an invoice now copies who it is from and to (names, GSTINs,
-- addresses, states), the place of supply and its printed date into it, so it reads the same
-- for good, whatever changes later in the business profile or the client's
-- record. The trigger does it, so every writer that issues one gets it.
--
-- document_links: expiring links a client opens without signing in. Only a
-- hash of the secret is kept; shared_document() is the one way in.

/** The GST code of an Indian state or union territory by name; null when it is not one. */
create function gst_state_code(p_name text) returns text
  language sql immutable
  set search_path = public, pg_temp
  as $$
    select v.code from (values
      ('01', 'jammu and kashmir'), ('02', 'himachal pradesh'), ('03', 'punjab'), ('04', 'chandigarh'), ('05', 'uttarakhand'),
      ('06', 'haryana'), ('07', 'delhi'), ('07', 'new delhi'), ('08', 'rajasthan'), ('09', 'uttar pradesh'), ('10', 'bihar'), ('11', 'sikkim'),
      ('12', 'arunachal pradesh'), ('13', 'nagaland'), ('14', 'manipur'), ('15', 'mizoram'), ('16', 'tripura'), ('17', 'meghalaya'),
      ('18', 'assam'), ('19', 'west bengal'), ('20', 'jharkhand'), ('21', 'odisha'), ('21', 'orissa'), ('22', 'chhattisgarh'),
      ('23', 'madhya pradesh'), ('24', 'gujarat'), ('26', 'dadra and nagar haveli and daman and diu'), ('27', 'maharashtra'),
      ('29', 'karnataka'), ('30', 'goa'), ('31', 'lakshadweep'), ('32', 'kerala'), ('33', 'tamil nadu'), ('33', 'tamilnadu'),
      ('34', 'puducherry'), ('34', 'pondicherry'), ('35', 'andaman and nicobar islands'), ('36', 'telangana'), ('37', 'andhra pradesh'),
      ('38', 'ladakh')) as v (code, name)
    where v.name = replace(regexp_replace(lower(btrim(p_name)), '\s+', ' ', 'g'), '&', 'and')
    limit 1
  $$;

/** Where a party is: the GSTIN says, or else the address; 96 is outside India. Null when unknown. */
create function gst_place(p_gstin text, p_address jsonb) returns text
  language sql immutable
  set search_path = public, pg_temp
  as $$
    select case
      when p_gstin is not null then left(p_gstin, 2)
      when coalesce(btrim(p_address ->> 'country'), '') <> '' and lower(btrim(p_address ->> 'country')) not in ('india', 'in', 'bharat') then '96'
      else gst_state_code(p_address ->> 'state') end
  $$;

/**
 * Who a document is from and to, as they are now. A client's company is the
 * buyer, with the contact as the person to reach. Place of supply: what the
 * draft chose, else where the buyer is, else where the seller is.
 */
create function document_parties(p_workspace uuid, p_contact uuid, p_place text) returns jsonb
  language sql stable
  set search_path = public, pg_temp
  as $$
    select jsonb_build_object(
      'seller', jsonb_build_object('name', coalesce(nullif(btrim(w.legal_name), ''), w.name), 'contact', null, 'gstin', w.gstin,
        'address', w.address, 'email', w.email, 'phone', w.phone, 'state', gst_place(w.gstin, w.address)),
      'buyer', case when c.id is not null then jsonb_build_object('name', coalesce(co.name, c.name), 'contact', case when co.id is not null then c.name end,
        'gstin', co.gstin, 'address', coalesce(co.address, '{}'::jsonb), 'email', c.email, 'phone', c.phone, 'state', gst_place(co.gstin, co.address)) end,
      'placeOfSupply', coalesce(p_place, gst_place(co.gstin, co.address), gst_place(w.gstin, w.address)))
    from workspaces w
    left join contacts c on c.workspace_id = w.id and c.id = p_contact
    left join companies co on co.workspace_id = c.workspace_id and co.id = c.company_id and co.deleted_at is null
    where w.id = p_workspace
  $$;

alter table invoices
  -- A state's GST code, 96 for outside India; null lets the client's address decide.
  add column place_of_supply text,
  add column parties jsonb;
-- Who a sent proposal is from and to, as on the day it was sent.
alter table quotes add column parties jsonb;

-- What was issued or sent before this keeps the details as they stand now. Nothing else about it changes.
-- An owner who is not a superuser is held to row security too, and would see no rows: lifted until this migration ends.
alter table workspaces no force row level security;
alter table contacts no force row level security;
alter table companies no force row level security;
alter table invoices no force row level security;
alter table quotes no force row level security;
alter table invoices disable trigger user;
alter table quotes disable trigger user;
update invoices i set parties = document_parties(i.workspace_id, i.contact_id, null) || jsonb_build_object('date', (i.issued_at at time zone w.timezone)::date)
  from workspaces w where w.id = i.workspace_id and i.status <> 'draft';
update quotes q set parties = document_parties(q.workspace_id, q.contact_id, null) where q.status <> 'draft';
alter table invoices enable trigger user;
alter table quotes enable trigger user;
alter table workspaces force row level security;
alter table contacts force row level security;
alter table companies force row level security;
alter table invoices force row level security;
alter table quotes force row level security;

alter table invoices
  add constraint ck_invoices_place check (place_of_supply is null or place_of_supply ~ '^(0[1-9]|[12][0-9]|3[0-8]|96|97)$'),
  add constraint ck_invoices_parties check ((status = 'draft') = (parties is null));
alter table quotes add constraint ck_quotes_parties check ((status = 'draft') = (parties is null));

/** Sending a proposal keeps who it is from and to: a link shows that, whatever becomes of the contact. In draft it follows the records again. */
create function quotes_keep_parties() returns trigger
  language plpgsql
  set search_path = public, pg_temp
  as $$
begin
  if new.status = 'draft' then
    new.parties := null;
  elsif tg_op = 'INSERT' or old.status = 'draft' then
    new.parties := document_parties(new.workspace_id, new.contact_id, null);
  else
    new.parties := old.parties;
  end if;
  return new;
end $$;
create trigger trg_quotes_parties before insert or update on quotes for each row execute function quotes_keep_parties();

create or replace function invoices_guard() returns trigger
  language plpgsql
  as $$
declare
  current_fy integer;
  next_seq integer;
begin
  if tg_op = 'DELETE' then
    if old.status <> 'draft' then
      raise exception 'An issued invoice cannot be deleted'
        using errcode = 'C2B02', constraint = 'invoices_issued_kept';
    end if;
    return old;
  end if;
  if old.status <> 'draft'
     and (new.fy, new.seq, new.title, new.contact_id, new.currency, new.items,
          new.subtotal_paise, new.tax_paise, new.total_paise, new.due_on, new.issued_at, new.deleted_at, new.place_of_supply, new.parties)
         is distinct from
         (old.fy, old.seq, old.title, old.contact_id, old.currency, old.items,
          old.subtotal_paise, old.tax_paise, old.total_paise, old.due_on, old.issued_at, old.deleted_at, old.place_of_supply, old.parties) then
    raise exception 'An issued invoice cannot be changed'
      using errcode = 'C2B02', constraint = 'invoices_issued_frozen';
  end if;
  if new.status is distinct from old.status
     and (old.status, new.status) not in (('draft', 'sent'), ('sent', 'paid'), ('paid', 'sent'), ('sent', 'void')) then
    raise exception 'An invoice cannot move from % to %', old.status, new.status
      using errcode = 'C2B02', constraint = 'invoices_status_step';
  end if;
  if old.status = 'draft' and new.status = 'sent' then
    select extract(year from (now() at time zone w.timezone) - interval '3 months')::int
      into current_fy from workspaces w where w.id = new.workspace_id;
    if new.fy is distinct from current_fy then
      raise exception 'An invoice is issued in the current financial year (%)', current_fy
        using errcode = 'C2B02', constraint = 'invoices_issue_year';
    end if;
    select coalesce(max(i.seq), 0) + 1 into next_seq
      from invoices i where i.workspace_id = new.workspace_id and i.fy = new.fy;
    if new.seq is distinct from next_seq then
      raise exception 'An invoice is issued with the next number (%)', next_seq
        using errcode = 'C2B02', constraint = 'invoices_issue_next';
    end if;
    -- The printed date too, so a later change of time zone cannot move it.
    new.parties := document_parties(new.workspace_id, new.contact_id, new.place_of_supply)
      || (select jsonb_build_object('date', (new.issued_at at time zone w.timezone)::date) from workspaces w where w.id = new.workspace_id);
  end if;
  return new;
end $$;

/** Everything a printed invoice or proposal says, or null. Team notes stay out. An issued invoice's date comes with its parties. */
create function document_json(p_workspace uuid, p_invoice uuid, p_quote uuid) returns jsonb
  language sql stable
  set search_path = public, pg_temp
  as $$
    select jsonb_build_object('kind', 'invoice', 'fy', i.fy, 'seq', i.seq, 'title', i.title, 'status', i.status, 'currency', i.currency,
        'items', i.items, 'subtotalPaise', i.subtotal_paise, 'taxPaise', i.tax_paise, 'totalPaise', i.total_paise,
        'date', null, 'until', i.due_on)
        || coalesce(i.parties, document_parties(i.workspace_id, i.contact_id, i.place_of_supply))
      from invoices i
      where p_invoice is not null and i.workspace_id = p_workspace and i.id = p_invoice and i.deleted_at is null
    union all
    select jsonb_build_object('kind', 'quote', 'fy', null, 'seq', q.number, 'title', q.title, 'status', q.status, 'currency', q.currency,
        'items', q.items, 'subtotalPaise', q.subtotal_paise, 'taxPaise', q.tax_paise, 'totalPaise', q.total_paise,
        'date', (q.sent_at at time zone w.timezone)::date, 'until', q.valid_until)
        || coalesce(q.parties, document_parties(q.workspace_id, q.contact_id, null))
      from quotes q join workspaces w on w.id = q.workspace_id
      where p_quote is not null and q.workspace_id = p_workspace and q.id = p_quote and q.deleted_at is null
  $$;

create table document_links (
  id           uuid primary key,
  workspace_id uuid not null references workspaces (id) on delete restrict,
  invoice_id   uuid,
  quote_id     uuid,
  token_hash   bytea not null constraint uq_document_links_token unique check (octet_length(token_hash) = 32),
  created_by   uuid,
  expires_at   timestamptz not null,
  revoked_at   timestamptz,
  created_at   timestamptz not null default now(),
  constraint uq_document_links_ws_id unique (workspace_id, id),
  constraint ck_document_links_one check (num_nonnulls(invoice_id, quote_id) = 1),
  constraint ck_document_links_expiry check (expires_at > created_at and expires_at <= created_at + interval '1 year'),
  constraint fk_document_links_invoice foreign key (workspace_id, invoice_id) references invoices (workspace_id, id) on delete cascade,
  constraint fk_document_links_quote foreign key (workspace_id, quote_id) references quotes (workspace_id, id) on delete cascade,
  constraint fk_document_links_creator foreign key (workspace_id, created_by) references memberships (workspace_id, user_id) on delete set null (created_by)
);
create index idx_document_links_invoice on document_links (workspace_id, invoice_id, created_at desc) where invoice_id is not null;
create index idx_document_links_quote on document_links (workspace_id, quote_id, created_at desc) where quote_id is not null;
create index idx_document_links_creator on document_links (workspace_id, created_by);

-- The hash is written but never read back by the app.
grant select (id, workspace_id, invoice_id, quote_id, created_by, expires_at, revoked_at, created_at), insert, update (revoked_at) on document_links to app_user;
alter table document_links enable row level security;
alter table document_links force row level security;
create policy document_links_read on document_links for select to app_user
  using (workspace_id = (select app_workspace_id()) and (select app_role()) is not null);
create policy document_links_insert on document_links for insert to app_user
  with check (workspace_id = (select app_workspace_id()) and created_by = (select app_actor_id())
    and (select app_role()) in ('owner', 'admin', 'member'));
create policy document_links_update on document_links for update to app_user
  using (workspace_id = (select app_workspace_id()) and (select app_role()) in ('owner', 'admin', 'member'))
  with check (workspace_id = (select app_workspace_id()));

-- A link was given for the offer as it was sent. Taken back to draft, that offer may go to someone else: its links end for good.
create function quotes_end_links() returns trigger
  language plpgsql
  set search_path = public, pg_temp
  as $$
begin
  update document_links l set revoked_at = now() where l.workspace_id = new.workspace_id and l.quote_id = new.id and l.revoked_at is null;
  return null;
end $$;
create trigger trg_quotes_end_links after update of status on quotes for each row
  when (new.status = 'draft' and old.status <> 'draft') execute function quotes_end_links();

-- What a live link shows; nothing for an unknown, expired or turned-off one, or a document back in draft.
create function shared_document(p_token_hash bytea) returns jsonb
  language sql stable security definer
  set search_path = public, pg_temp
  as $$
    select d.doc from document_links l
      join workspaces w on w.id = l.workspace_id and w.deleted_at is null
      cross join lateral (select document_json(l.workspace_id, l.invoice_id, l.quote_id) as doc) d
      where l.token_hash = p_token_hash and l.revoked_at is null and l.expires_at > now() and d.doc ->> 'status' <> 'draft'
  $$;

grant select on document_links, invoices, quotes, contacts, companies to auth_definer;
create policy auth_definer_documents on document_links for select to auth_definer using (true);
create policy auth_definer_documents on invoices for select to auth_definer using (true);
create policy auth_definer_documents on quotes for select to auth_definer using (true);
create policy auth_definer_documents on contacts for select to auth_definer using (true);
create policy auth_definer_documents on companies for select to auth_definer using (true);

revoke all on function gst_state_code(text), gst_place(text, jsonb), document_parties(uuid, uuid, text), document_json(uuid, uuid, uuid), shared_document(bytea) from public;
grant execute on function gst_state_code(text), gst_place(text, jsonb), document_parties(uuid, uuid, text), document_json(uuid, uuid, uuid) to app_user, auth_definer;
grant execute on function shared_document(bytea) to app_user;
alter function shared_document(bytea) owner to auth_definer;
