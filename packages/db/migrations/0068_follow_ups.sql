-- 0068 · Where a lead or contact is on Instagram and LinkedIn, and when a lead was last followed up.
-- Each follow-up is also in the lead's timeline, through the audit log.
alter table leads
  add column instagram text,
  add column linkedin text,
  add column followed_up_at timestamptz,
  add column followed_up_via text,
  -- A user name, and the end of a profile's address: links are built from these, never stored whole.
  add constraint leads_instagram_check check (instagram ~ '^[a-z0-9._]{1,30}$'),
  add constraint leads_linkedin_check check (linkedin ~ '^(in|company)/[A-Za-z0-9%._~-]{1,200}$'),
  add constraint leads_followed_up_via_check check (followed_up_via = any (array['whatsapp', 'instagram', 'linkedin', 'email', 'phone'])),
  add constraint ck_leads_followed_up check ((followed_up_at is null) = (followed_up_via is null));

alter table contacts
  add column instagram text,
  add column linkedin text,
  add constraint ck_contacts_instagram check (instagram ~ '^[a-z0-9._]{1,30}$'),
  add constraint ck_contacts_linkedin check (linkedin ~ '^(in|company)/[A-Za-z0-9%._~-]{1,200}$');
