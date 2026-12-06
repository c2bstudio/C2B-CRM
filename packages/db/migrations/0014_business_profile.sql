-- Business profile: what a workspace's owners and admins tell us about the
-- business, used later on invoices, proposals and the client portal.
--
-- The app role could update every workspace column (0001 granted UPDATE on
-- the whole table), including agency_id, slug and id. Row-level security
-- only checked the row stayed in this workspace, so an admin could move the
-- workspace to another agency. The grant now names the columns a person may
-- change; nothing in the app changes the others.

alter table workspaces
  add column legal_name text check (char_length(legal_name) <= 200),
  add column website    text check (website ~ '^https?://[^\s]+$' and char_length(website) <= 200),
  add column phone      text check (phone ~ '^\+[1-9][0-9]{6,14}$'),
  add column email      text check (email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' and char_length(email) <= 254),
  add column industry   text check (char_length(industry) <= 60),
  add column gstin      text check (gstin ~ '^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$'),
  add column address    jsonb not null default '{}' check (jsonb_typeof(address) = 'object');

revoke update on workspaces from app_user;
grant update (name, timezone, locale, currency, legal_name, website, phone, email, industry, gstin, address, updated_at)
  on workspaces to app_user;
