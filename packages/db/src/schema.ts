/**
 * Typed mirror of migrations/*.sql for Drizzle queries. The SQL files are the
 * source of truth; test/schema-sync.test.ts checks that every column here
 * exists in the migrated database with the same name.
 */
import { sql } from 'drizzle-orm';
import { bigint, boolean, char, check, customType, date, integer, foreignKey, index, inet, jsonb, pgTable, primaryKey, smallint, text, timestamp, unique, uniqueIndex, uuid } from 'drizzle-orm/pg-core';

const citext = customType<{ data: string }>({ dataType: () => 'citext' });
const bytea = customType<{ data: Buffer }>({ dataType: () => 'bytea' });

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });
const created = () => ts('created_at').notNull().defaultNow();
const updated = () => ts('updated_at').notNull().defaultNow();

export const agencies = pgTable('agencies', {
  id: uuid('id').primaryKey(),
  name: text('name').notNull(),
  plan: text('plan', { enum: ['free', 'starter', 'growth', 'pro', 'agency'] }).notNull().default('free'),
  status: text('status', { enum: ['active', 'suspended', 'closed'] }).notNull().default('active'),
  billingRef: text('billing_ref'),
  whiteLabel: jsonb('white_label').notNull().default({}),
  createdAt: created(),
  updatedAt: updated(),
  trialPlan: text('trial_plan'),
  trialEndsAt: ts('trial_ends_at'),
  trialDone: boolean('trial_done').notNull().default(false),
}, (t) => [
  foreignKey({ name: 'agencies_trial_plan_fkey', columns: [t.trialPlan], foreignColumns: [plans.key] }),
  check('ck_agencies_trial', sql`(trial_plan is null) = (trial_ends_at is null)`),
  check('ck_agencies_trial_done', sql`not trial_done or trial_plan is not null`),
  index('idx_agencies_trial').on(t.trialEndsAt).where(sql`trial_plan is not null and not trial_done`),
]);

export const users = pgTable('users', {
  id: uuid('id').primaryKey(),
  email: citext('email').notNull(),
  name: text('name').notNull(),
  passwordHash: text('password_hash'),
  mfaSecret: bytea('mfa_secret'),
  mfaEnabled: boolean('mfa_enabled').notNull().default(false),
  mfaLastStep: bigint('mfa_last_step', { mode: 'number' }),
  jobTitle: text('job_title'),
  phone: text('phone'),
  timezone: text('timezone'),
  dateFormat: text('date_format', { enum: ['dd/mm/yyyy', 'mm/dd/yyyy', 'yyyy-mm-dd'] }).notNull().default('dd/mm/yyyy'),
  lastLoginAt: ts('last_login_at'),
  createdAt: created(),
  updatedAt: updated(),
  deletedAt: ts('deleted_at'),
  emailVerifiedAt: ts('email_verified_at'),
  mustConfirm: boolean('must_confirm').notNull().default(false),
}, () => [
  check('users_job_title_check', sql`char_length(job_title) <= 100`),
  check('users_phone_check', sql`phone ~ '^\\+[1-9][0-9]{6,14}$'`),
  check('users_timezone_check', sql`char_length(timezone) <= 64`),
  check('users_date_format_check', sql`date_format = any (array['dd/mm/yyyy', 'mm/dd/yyyy', 'yyyy-mm-dd'])`),
]);

export const agencyMembers = pgTable('agency_members', {
  id: uuid('id').primaryKey(),
  agencyId: uuid('agency_id').notNull(),
  userId: uuid('user_id').notNull(),
  role: text('role', { enum: ['owner', 'admin'] }).notNull(),
  createdAt: created(),
});

/** Setup an agency copies into its clients' workspaces; it belongs to the agency (migration 0047). */
export const snapshots = pgTable('snapshots', {
  id: uuid('id').primaryKey(),
  agencyId: uuid('agency_id').notNull(),
  name: text('name').notNull(),
  content: jsonb('content').notNull(),
  skipped: text('skipped').array().notNull().default([]),
  createdAt: created(),
}, (t) => [
  foreignKey({ name: 'snapshots_agency_id_fkey', columns: [t.agencyId], foreignColumns: [agencies.id] }).onDelete('cascade'),
  unique('uq_snapshots_agency_id').on(t.agencyId, t.id),
  unique('uq_snapshots_agency_name').on(t.agencyId, t.name),
  check('snapshots_name_check', sql`btrim(name) = name and name <> '' and char_length(name) <= 100`),
  check('snapshots_content_check', sql`jsonb_typeof(content) = 'object' and char_length(content::text) <= 1000000`),
  check('snapshots_skipped_check', sql`cardinality(skipped) <= 1000`),
]);

export const workspaces = pgTable('workspaces', {
  id: uuid('id').primaryKey(),
  agencyId: uuid('agency_id').notNull(),
  name: text('name').notNull(),
  slug: text('slug').notNull(),
  timezone: text('timezone').notNull().default('Asia/Kolkata'),
  locale: text('locale').notNull().default('en-IN'),
  currency: char('currency', { length: 3 }).notNull().default('INR'),
  settings: jsonb('settings').notNull().default({}),
  // Business profile (migration 0014).
  legalName: text('legal_name'),
  website: text('website'),
  phone: text('phone'),
  email: text('email'),
  industry: text('industry'),
  gstin: text('gstin'),
  address: jsonb('address').$type<Record<string, string>>().notNull().default({}),
  createdAt: created(),
  createHash: bytea('create_hash'),
  revision: integer('revision').notNull().default(0),
  updatedAt: updated(),
  deletedAt: ts('deleted_at'),
}, (t) => [
  index('idx_workspaces_agency_live').on(t.agencyId, t.createdAt).where(sql`deleted_at is null`),
  check('workspaces_revision_check', sql`revision >= 0`),
  check('workspaces_create_hash_check', sql`octet_length(create_hash) = 32`),
  check('workspaces_legal_name_check', sql`char_length(legal_name) <= 200`),
  check('workspaces_website_check', sql`website ~ '^https?://[^\\s]+$' and char_length(website) <= 200`),
  check('workspaces_phone_check', sql`phone ~ '^\\+[1-9][0-9]{6,14}$'`),
  check('workspaces_email_check', sql`email ~ '^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$' and char_length(email) <= 254`),
  check('workspaces_industry_check', sql`char_length(industry) <= 60`),
  check('workspaces_gstin_check', sql`gstin ~ '^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$'`),
  check('workspaces_address_check', sql`jsonb_typeof(address) = 'object'`),
]);

export const memberships = pgTable('memberships', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  userId: uuid('user_id').notNull(),
  role: text('role', { enum: ['owner', 'admin', 'member', 'viewer'] }).notNull(),
  permissions: jsonb('permissions').notNull().default({}),
  createdAt: created(),
  /** Let in by the agency, not by an invitation to this workspace. */
  fromAgency: boolean('from_agency').notNull().default(false),
  /** Came by an invitation of the agency's. */
  invitedByAgency: boolean('invited_by_agency').notNull().default(false),
}, (t) => [unique('uq_memberships_ws_user').on(t.workspaceId, t.userId)]);

export const invitations = pgTable('invitations', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  email: citext('email').notNull(),
  role: text('role', { enum: ['admin', 'member', 'viewer'] }).notNull(),
  tokenHash: text('token_hash').notNull(),
  invitedBy: uuid('invited_by'),
  byAgency: boolean('by_agency').notNull().default(false),
  expiresAt: ts('expires_at').notNull(),
  acceptedAt: ts('accepted_at'),
  createdAt: created(),
});

export const sessions = pgTable('sessions', {
  id: text('id').primaryKey(),
  userId: uuid('user_id').notNull(),
  workspaceId: uuid('workspace_id'),
  expiresAt: ts('expires_at').notNull(),
  ip: inet('ip'),
  userAgent: text('user_agent'),
  createdAt: created(),
  lastSeenAt: ts('last_seen_at').notNull().defaultNow(),
});

export const apiKeys = pgTable('api_keys', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  name: text('name').notNull(),
  prefix: text('prefix').notNull(),
  keyHash: text('key_hash').notNull(),
  scopes: text('scopes').array().notNull().default([]),
  createdBy: uuid('created_by'),
  lastUsedAt: ts('last_used_at'),
  revokedAt: ts('revoked_at'),
  createdAt: created(),
}, (t) => [
  unique('uq_api_keys_ws_id').on(t.workspaceId, t.id),
  check('api_keys_name_check', sql`btrim(name) <> '' and name = btrim(name) and char_length(name) <= 60`),
  check('api_keys_prefix_check', sql`char_length(prefix) >= 5 and char_length(prefix) <= 20`),
  check('api_keys_key_hash_check', sql`key_hash ~ '^[0-9a-f]{64}$'`),
  check('api_keys_scopes_check', sql`cardinality(scopes) >= 1 and cardinality(scopes) <= 40 and array_position(scopes, null) is null`),
  index('idx_api_keys_ws').on(t.workspaceId, t.createdAt.desc(), t.id.desc()),
  index('idx_api_keys_created_by').on(t.createdBy).where(sql`created_by is not null`),
]);

export const auditLogs = pgTable('audit_logs', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  actorType: text('actor_type', { enum: ['user', 'portal_user', 'api_key', 'system'] }).notNull(),
  actorId: uuid('actor_id'),
  action: text('action').notNull(),
  entityType: text('entity_type'),
  entityId: uuid('entity_id'),
  diff: jsonb('diff'),
  ip: inet('ip'),
  createdAt: created(),
}, (t) => [
  index('idx_audit_logs_ws_created').on(t.workspaceId, t.createdAt.desc()),
  index('idx_audit_logs_people').on(t.createdAt).where(sql`actor_type = 'user'`),
]);

const E164 = sql`phone ~ '^\\+[1-9][0-9]{6,14}$'`;

/**
 * Links include workspace_id so they cannot cross workspaces (migration 0010).
 * The company and owner keys clear only the id column on delete
 * (`on delete set null (col)`), which Drizzle cannot express, so those two
 * carry no onDelete here; the SQL is the source of truth.
 */
export const companies = pgTable('companies', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  name: text('name').notNull(),
  domain: citext('domain'),
  phone: text('phone'),
  gstin: text('gstin'),
  address: jsonb('address').notNull().default({}),
  ownerId: uuid('owner_id'),
  importRef: uuid('import_ref'),
  custom: jsonb('custom').notNull().default({}),
  createHash: bytea('create_hash'),
  createdAt: created(),
  updatedAt: updated(),
  deletedAt: ts('deleted_at'),
}, (t) => [
  unique('uq_companies_ws_id').on(t.workspaceId, t.id),
  foreignKey({ name: 'companies_workspace_id_fkey', columns: [t.workspaceId], foreignColumns: [workspaces.id] }).onDelete('restrict'),
  foreignKey({ name: 'fk_companies_owner', columns: [t.workspaceId, t.ownerId], foreignColumns: [memberships.workspaceId, memberships.userId] }),
  check('companies_name_check', sql`btrim(name) <> ''`),
  check('companies_create_hash_check', sql`octet_length(create_hash) = 32`),
  check('companies_phone_check', E164),
  check('companies_gstin_check', sql`gstin ~ '^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$'`),
  check('companies_address_check', sql`jsonb_typeof(address) = 'object'`),
  check('companies_custom_check', sql`jsonb_typeof(custom) = 'object'`),
  uniqueIndex('uq_companies_ws_import_ref').on(t.workspaceId, t.importRef).where(sql`import_ref is not null and deleted_at is null`),
  index('idx_companies_ws_created').on(t.workspaceId, t.createdAt.desc()),
  index('idx_companies_ws_domain').on(t.workspaceId, t.domain),
  index('idx_companies_ws_owner').on(t.workspaceId, t.ownerId),
  index('idx_companies_custom').using('gin', t.custom.op('jsonb_path_ops')).where(sql`deleted_at is null`),
]);

export const contacts = pgTable('contacts', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  companyId: uuid('company_id'),
  name: text('name').notNull(),
  email: citext('email'),
  phone: text('phone'),
  ownerId: uuid('owner_id'),
  source: text('source'),
  importRef: uuid('import_ref'),
  custom: jsonb('custom').notNull().default({}),
  createHash: bytea('create_hash'),
  consent: jsonb('consent').notNull().default({}),
  createdAt: created(),
  updatedAt: updated(),
  deletedAt: ts('deleted_at'),
}, (t) => [
  unique('uq_contacts_ws_id').on(t.workspaceId, t.id),
  foreignKey({ name: 'contacts_workspace_id_fkey', columns: [t.workspaceId], foreignColumns: [workspaces.id] }).onDelete('restrict'),
  foreignKey({ name: 'fk_contacts_company', columns: [t.workspaceId, t.companyId], foreignColumns: [companies.workspaceId, companies.id] }),
  foreignKey({ name: 'fk_contacts_owner', columns: [t.workspaceId, t.ownerId], foreignColumns: [memberships.workspaceId, memberships.userId] }),
  check('contacts_create_hash_check', sql`octet_length(create_hash) = 32`),
  check('ck_contacts_name', sql`btrim(name) <> ''`),
  check('ck_contacts_phone', E164),
  check('ck_contacts_custom', sql`jsonb_typeof(custom) = 'object'`),
  check('ck_contacts_consent', sql`jsonb_typeof(consent) = 'object'`),
  uniqueIndex('uq_contacts_ws_email').on(t.workspaceId, t.email).where(sql`deleted_at is null`),
  uniqueIndex('uq_contacts_ws_phone').on(t.workspaceId, t.phone).where(sql`deleted_at is null`),
  uniqueIndex('uq_contacts_ws_import_ref').on(t.workspaceId, t.importRef).where(sql`import_ref is not null and deleted_at is null`),
  index('idx_contacts_ws_created').on(t.workspaceId, t.createdAt.desc()),
  index('idx_contacts_ws_company').on(t.workspaceId, t.companyId),
  index('idx_contacts_ws_owner').on(t.workspaceId, t.ownerId),
  index('idx_contacts_name_trgm').using('gin', t.name.op('gin_trgm_ops')).where(sql`deleted_at is null`),
  index('idx_contacts_custom').using('gin', t.custom.op('jsonb_path_ops')).where(sql`deleted_at is null`),
]);

/** Enquiries that are not yet contacts (migration 0015). Same key rules as contacts. */
export const leads = pgTable('leads', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  name: text('name').notNull(),
  email: citext('email'),
  phone: text('phone'),
  companyName: text('company_name'),
  source: text('source'),
  status: text('status').notNull().default('new'),
  score: smallint('score'),
  utm: jsonb('utm').notNull().default({}),
  /** The form's own answers: service, budget, timeline, message, a booked time. */
  details: jsonb('details').notNull().default({}),
  custom: jsonb('custom').notNull().default({}),
  /** The sender's own id for an enquiry sent in, so a retried send finds the first lead. */
  intakeRef: uuid('intake_ref'),
  /** The intake key that sent it (migration 0024): refs are unique per key. */
  intakeKeyId: uuid('intake_key_id'),
  /** A fingerprint of the CSV row a lead was imported from (migration 0021). */
  importRef: uuid('import_ref'),
  /** The id of the Google Sheet row a lead came from (migration 0022). */
  sheetRef: uuid('sheet_ref'),
  /** The status the sheet last had from or gave to the CRM; a different status is written back. */
  sheetStatus: text('sheet_status'),
  /** The form it was sent through, and the visitor's own id for that send (migration 0037). */
  formId: uuid('form_id'),
  formRef: uuid('form_ref'),
  notes: text('notes'),
  ownerId: uuid('owner_id'),
  contactId: uuid('contact_id'),
  convertedAt: ts('converted_at'),
  createdAt: created(),
  updatedAt: updated(),
  deletedAt: ts('deleted_at'),
  createHash: bytea('create_hash'),
}, (t) => [
  check('leads_create_hash_check', sql`octet_length(create_hash) = 32`),
  foreignKey({ name: 'leads_workspace_id_fkey', columns: [t.workspaceId], foreignColumns: [workspaces.id] }).onDelete('restrict'),
  foreignKey({ name: 'fk_leads_owner', columns: [t.workspaceId, t.ownerId], foreignColumns: [memberships.workspaceId, memberships.userId] }),
  foreignKey({ name: 'fk_leads_contact', columns: [t.workspaceId, t.contactId], foreignColumns: [contacts.workspaceId, contacts.id] }),
  check('leads_name_check', sql`btrim(name) <> ''`),
  check('leads_phone_check', E164),
  check('leads_status_check', sql`status = any (array['new', 'contacted', 'qualified', 'unqualified', 'converted'])`),
  check('leads_score_check', sql`score >= 0 and score <= 100`),
  check('leads_company_name_check', sql`char_length(company_name) <= 200`),
  check('leads_source_check', sql`char_length(source) <= 100`),
  check('leads_notes_check', sql`char_length(notes) <= 5000`),
  check('leads_utm_check', sql`jsonb_typeof(utm) = 'object'`),
  check('leads_details_check', sql`jsonb_typeof(details) = 'object'`),
  check('leads_custom_check', sql`jsonb_typeof(custom) = 'object'`),
  check('ck_leads_converted', sql`(status = 'converted') = (converted_at is not null)`),
  index('idx_leads_ws_created').on(t.workspaceId, t.createdAt.desc()),
  index('idx_leads_ws_status').on(t.workspaceId, t.status, t.createdAt.desc()).where(sql`deleted_at is null`),
  index('idx_leads_ws_owner').on(t.workspaceId, t.ownerId),
  // Also includes source and status (migration 0038), which Drizzle cannot express.
  index('idx_leads_ws_report').on(t.workspaceId, t.createdAt).where(sql`deleted_at is null`),
  index('idx_leads_ws_contact').on(t.workspaceId, t.contactId),
  unique('uq_leads_ws_id').on(t.workspaceId, t.id),
  foreignKey({ name: 'fk_leads_form', columns: [t.workspaceId, t.formId], foreignColumns: [forms.workspaceId, forms.id] }).onDelete('restrict'),
  check('ck_leads_form_ref', sql`(form_id is null) = (form_ref is null)`),
  uniqueIndex('uq_leads_ws_form_ref').on(t.workspaceId, t.formId, t.formRef).where(sql`form_id is not null`),
  uniqueIndex('uq_leads_ws_intake_ref').on(t.workspaceId, t.intakeKeyId, t.intakeRef).where(sql`intake_ref is not null`),
  uniqueIndex('uq_leads_ws_import_ref').on(t.workspaceId, t.importRef).where(sql`import_ref is not null and deleted_at is null`),
  uniqueIndex('uq_leads_ws_sheet_ref').on(t.workspaceId, t.sheetRef).where(sql`sheet_ref is not null`),
  index('idx_leads_ws_sheet_pending').on(t.workspaceId).where(sql`sheet_ref is not null and deleted_at is null and sheet_status is distinct from status`),
  index('idx_leads_name_trgm').using('gin', t.name.op('gin_trgm_ops')).where(sql`deleted_at is null`),
  index('idx_leads_custom').using('gin', t.custom.op('jsonb_path_ops')).where(sql`deleted_at is null`),
]);

/**
 * Secrets that let a website or tool send leads into one workspace (migration 0020).
 * Only the SHA-256 hash is stored. fk_intake_keys_creator clears only created_by on
 * delete (`on delete set null (created_by)`), which Drizzle cannot express.
 */
/** Forms for any website; what visitors send becomes leads (migration 0037). fk_forms_creator clears only created_by. */
export const forms = pgTable('forms', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  name: text('name').notNull(),
  fields: jsonb('fields').notNull(),
  buttonLabel: text('button_label').notNull().default('Send'),
  thankYou: text('thank_you').notNull().default('Thank you. We will be in touch soon.'),
  redirectUrl: text('redirect_url'),
  revision: integer('revision').notNull().default(0),
  createdBy: uuid('created_by'),
  archivedAt: ts('archived_at'),
  createdAt: created(),
  updatedAt: updated(),
}, (t) => [
  foreignKey({ name: 'forms_workspace_id_fkey', columns: [t.workspaceId], foreignColumns: [workspaces.id] }).onDelete('restrict'),
  foreignKey({ name: 'fk_forms_creator', columns: [t.workspaceId, t.createdBy], foreignColumns: [memberships.workspaceId, memberships.userId] }),
  unique('uq_forms_ws_id').on(t.workspaceId, t.id),
  check('forms_name_check', sql`btrim(name) <> '' and char_length(name) <= 100`),
  check('forms_fields_check', sql`jsonb_typeof(fields) = 'array' and jsonb_array_length(fields) >= 1 and jsonb_array_length(fields) <= 30`),
  check('forms_button_label_check', sql`btrim(button_label) <> '' and char_length(button_label) <= 40`),
  check('forms_thank_you_check', sql`btrim(thank_you) <> '' and char_length(thank_you) <= 500`),
  check('forms_redirect_url_check', sql`redirect_url ~ '^https://' and char_length(redirect_url) <= 500`),
  check('forms_revision_check', sql`revision >= 0`),
  index('idx_forms_ws_created').on(t.workspaceId, t.createdAt.desc()),
  index('idx_forms_ws_creator').on(t.workspaceId, t.createdBy),
]);

export const intakeKeys = pgTable('intake_keys', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  name: text('name').notNull(),
  prefix: text('prefix').notNull(),
  keyHash: bytea('key_hash').notNull(),
  createdBy: uuid('created_by'),
  createdAt: created(),
  lastUsedAt: ts('last_used_at'),
  revokedAt: ts('revoked_at'),
}, (t) => [
  foreignKey({ name: 'intake_keys_workspace_id_fkey', columns: [t.workspaceId], foreignColumns: [workspaces.id] }).onDelete('restrict'),
  foreignKey({ name: 'fk_intake_keys_creator', columns: [t.workspaceId, t.createdBy], foreignColumns: [memberships.workspaceId, memberships.userId] }),
  unique('uq_intake_keys_hash').on(t.keyHash),
  check('intake_keys_name_check', sql`btrim(name) <> '' and char_length(name) <= 80`),
  check('intake_keys_prefix_check', sql`char_length(prefix) >= 4 and char_length(prefix) <= 16`),
  check('intake_keys_key_hash_check', sql`octet_length(key_hash) = 32`),
  index('idx_intake_keys_ws_created').on(t.workspaceId, t.createdAt.desc()),
  index('idx_intake_keys_ws_creator').on(t.workspaceId, t.createdBy),
]);

/**
 * A workspace's Google Sheet, read through its Apps Script web app (migration 0022).
 * The secret is sealed with the API's encryption key. fk_sheet_connections_member
 * clears only connected_by on delete, which Drizzle cannot express.
 */
export const sheetConnections = pgTable('sheet_connections', {
  workspaceId: uuid('workspace_id').primaryKey(),
  url: text('url').notNull(),
  secretSealed: bytea('secret_sealed').notNull(),
  connectedBy: uuid('connected_by'),
  createdAt: created(),
  updatedAt: updated(),
  lastSyncAt: ts('last_sync_at'),
  lastCreated: integer('last_created'),
  lastError: text('last_error'),
}, (t) => [
  foreignKey({ name: 'sheet_connections_workspace_id_fkey', columns: [t.workspaceId], foreignColumns: [workspaces.id] }).onDelete('restrict'),
  foreignKey({ name: 'fk_sheet_connections_member', columns: [t.workspaceId, t.connectedBy], foreignColumns: [memberships.workspaceId, memberships.userId] }),
  index('idx_sheet_connections_member').on(t.workspaceId, t.connectedBy),
]);

/**
 * Priced offers to contacts, shown as Proposals (migration 0016). Money is in paise.
 * fk_quotes_contact clears only contact_id on delete (`on delete set null (contact_id)`),
 * which Drizzle cannot express, so it carries no onDelete here; `onDelete('set null')`
 * would also null workspace_id. The SQL is the source of truth.
 */
export const quotes = pgTable('quotes', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  number: integer('number').notNull(),
  title: text('title').notNull(),
  contactId: uuid('contact_id'),
  status: text('status').notNull().default('draft'),
  currency: char('currency', { length: 3 }).notNull().default('INR'),
  items: jsonb('items').notNull().default([]),
  subtotalPaise: bigint('subtotal_paise', { mode: 'number' }).notNull().default(0),
  taxPaise: bigint('tax_paise', { mode: 'number' }).notNull().default(0),
  totalPaise: bigint('total_paise', { mode: 'number' }).notNull().default(0),
  notes: text('notes'),
  validUntil: date('valid_until'),
  sentAt: ts('sent_at'),
  acceptedAt: ts('accepted_at'),
  /** Kept from when it was sent; a draft follows the settings. */
  terms: text('terms'),
  template: text('template', { enum: ['classic', 'modern', 'minimal', 'bold', 'compact', 'detailed'] }),
  declinedAt: ts('declined_at'),
  /** Goes up with every change; set by the database. */
  revision: integer('revision').notNull().default(1),
  /** Who a sent proposal is from and to; set by the database. */
  parties: jsonb('parties'),
  createdAt: created(),
  updatedAt: updated(),
  deletedAt: ts('deleted_at'),
  createHash: bytea('create_hash'),
}, (t) => [
  check('quotes_create_hash_check', sql`octet_length(create_hash) = 32`),
  unique('uq_quotes_ws_number').on(t.workspaceId, t.number),
  unique('uq_quotes_ws_id').on(t.workspaceId, t.id),
  foreignKey({ name: 'quotes_workspace_id_fkey', columns: [t.workspaceId], foreignColumns: [workspaces.id] }).onDelete('restrict'),
  foreignKey({ name: 'fk_quotes_contact', columns: [t.workspaceId, t.contactId], foreignColumns: [contacts.workspaceId, contacts.id] }),
  check('quotes_revision_check', sql`revision >= 1`),
  check('quotes_template_check', sql`template = any (array['classic', 'modern', 'minimal', 'bold', 'compact', 'detailed'])`),
  check('quotes_terms_check', sql`char_length(terms) <= 5000`),
  check('quotes_number_check', sql`number > 0`),
  check('quotes_title_check', sql`btrim(title) <> '' and char_length(title) <= 200`),
  check('quotes_status_check', sql`status = any (array['draft', 'sent', 'accepted', 'declined'])`),
  check('quotes_items_check', sql`jsonb_typeof(items) = 'array'`),
  check('quotes_subtotal_paise_check', sql`subtotal_paise >= 0`),
  check('quotes_tax_paise_check', sql`tax_paise >= 0`),
  check('ck_quotes_total', sql`total_paise = subtotal_paise + tax_paise`),
  check('quotes_notes_check', sql`char_length(notes) <= 5000`),
  check('ck_quotes_accepted', sql`(status = 'accepted') = (accepted_at is not null)`),
  check('ck_quotes_declined', sql`(status = 'declined') = (declined_at is not null)`),
  check('ck_quotes_parties', sql`status <> 'draft' or parties is null`),
  check('ck_quotes_sent', sql`status = 'draft' or sent_at is not null`),
  index('idx_quotes_ws_created').on(t.workspaceId, t.createdAt.desc()),
  index('idx_quotes_ws_status').on(t.workspaceId, t.status, t.createdAt.desc()).where(sql`deleted_at is null`),
  index('idx_quotes_ws_sent').on(t.workspaceId, t.sentAt).where(sql`deleted_at is null and sent_at is not null`),
  index('idx_quotes_ws_accepted').on(t.workspaceId, t.acceptedAt).where(sql`deleted_at is null and accepted_at is not null`),
  index('idx_quotes_ws_contact').on(t.workspaceId, t.contactId),
]);

/** Delivery work for a contact (migration 0017). Progress is stored, worked out from milestones by the API. */
export const projects = pgTable('projects', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  name: text('name').notNull(),
  contactId: uuid('contact_id'),
  status: text('status').notNull().default('planning'),
  progress: smallint('progress').notNull().default(0),
  startOn: date('start_on'),
  dueOn: date('due_on'),
  notes: text('notes'),
  createdAt: created(),
  updatedAt: updated(),
  deletedAt: ts('deleted_at'),
  createHash: bytea('create_hash'),
}, (t) => [
  check('projects_create_hash_check', sql`octet_length(create_hash) = 32`),
  unique('uq_projects_ws_id').on(t.workspaceId, t.id),
  foreignKey({ name: 'projects_workspace_id_fkey', columns: [t.workspaceId], foreignColumns: [workspaces.id] }).onDelete('restrict'),
  foreignKey({ name: 'fk_projects_contact', columns: [t.workspaceId, t.contactId], foreignColumns: [contacts.workspaceId, contacts.id] }),
  check('projects_name_check', sql`btrim(name) <> '' and char_length(name) <= 200`),
  check('projects_status_check', sql`status = any (array['planning', 'active', 'on_hold', 'done'])`),
  check('projects_progress_check', sql`progress >= 0 and progress <= 100`),
  check('projects_notes_check', sql`char_length(notes) <= 5000`),
  check('ck_projects_dates', sql`due_on is null or start_on is null or due_on >= start_on`),
  index('idx_projects_ws_created').on(t.workspaceId, t.createdAt.desc()),
  index('idx_projects_ws_status').on(t.workspaceId, t.status, t.createdAt.desc()).where(sql`deleted_at is null`),
  index('idx_projects_ws_contact').on(t.workspaceId, t.contactId),
  index('idx_projects_name_trgm').using('gin', t.name.op('gin_trgm_ops')).where(sql`deleted_at is null`),
]);

/** Weighted steps of a project; they go with it. */
export const milestones = pgTable('milestones', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  projectId: uuid('project_id').notNull(),
  name: text('name').notNull(),
  position: integer('position').notNull(),
  weight: smallint('weight').notNull().default(1),
  dueOn: date('due_on'),
  doneAt: ts('done_at'),
  clientVisible: boolean('client_visible').notNull().default(false),
  createHash: bytea('create_hash'),
  revision: integer('revision').notNull().default(0),
  createdAt: created(),
  updatedAt: updated(),
}, (t) => [
  foreignKey({ name: 'milestones_workspace_id_fkey', columns: [t.workspaceId], foreignColumns: [workspaces.id] }).onDelete('restrict'),
  foreignKey({ name: 'fk_milestones_project', columns: [t.workspaceId, t.projectId], foreignColumns: [projects.workspaceId, projects.id] }).onDelete('cascade'),
  check('milestones_create_hash_check', sql`octet_length(create_hash) = 32`),
  check('milestones_revision_check', sql`revision >= 0`),
  check('milestones_name_check', sql`btrim(name) <> '' and char_length(name) <= 200`),
  check('milestones_position_check', sql`"position" >= 0`),
  check('milestones_weight_check', sql`weight >= 1 and weight <= 100`),
  index('idx_milestones_project').on(t.workspaceId, t.projectId, t.position),
]);

/**
 * Bills to a contact (migration 0018). A draft has no number; issuing takes
 * the next one in its financial year. A trigger freezes issued invoices.
 */
export const retainers = pgTable('retainers', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  title: text('title').notNull(),
  contactId: uuid('contact_id').notNull(),
  projectId: uuid('project_id'),
  currency: char('currency', { length: 3 }).notNull().default('INR'),
  items: jsonb('items').notNull(),
  subtotalPaise: bigint('subtotal_paise', { mode: 'number' }).notNull(),
  taxPaise: bigint('tax_paise', { mode: 'number' }).notNull(),
  totalPaise: bigint('total_paise', { mode: 'number' }).notNull(),
  placeOfSupply: text('place_of_supply'),
  notes: text('notes'),
  everyMonths: smallint('every_months').notNull(),
  startsOn: date('starts_on').notNull(),
  nextN: integer('next_n').notNull().default(0),
  nextOn: date('next_on').notNull(),
  endsOn: date('ends_on'),
  dueDays: smallint('due_days').notNull().default(15),
  autoIssue: boolean('auto_issue').notNull().default(false),
  pausedAt: ts('paused_at'),
  failedAt: ts('failed_at'),
  revision: integer('revision').notNull().default(0),
  createHash: bytea('create_hash').notNull(),
  createdAt: created(),
  updatedAt: updated(),
  deletedAt: ts('deleted_at'),
}, (t) => [
  unique('uq_retainers_ws_id').on(t.workspaceId, t.id),
  foreignKey({ name: 'retainers_workspace_id_fkey', columns: [t.workspaceId], foreignColumns: [workspaces.id] }).onDelete('restrict'),
  foreignKey({ name: 'fk_retainers_contact', columns: [t.workspaceId, t.contactId], foreignColumns: [contacts.workspaceId, contacts.id] }).onDelete('restrict'),
  // "on delete set null (project_id)" in the migration, which Drizzle cannot express.
  foreignKey({ name: 'fk_retainers_project', columns: [t.workspaceId, t.projectId], foreignColumns: [projects.workspaceId, projects.id] }),
  check('retainers_title_check', sql`btrim(title) <> '' and char_length(title) <= 200`),
  check('retainers_items_check', sql`jsonb_typeof(items) = 'array' and jsonb_array_length(items) >= 1 and jsonb_array_length(items) <= 100`),
  check('retainers_subtotal_paise_check', sql`subtotal_paise >= 0`),
  check('retainers_tax_paise_check', sql`tax_paise >= 0`),
  check('retainers_notes_check', sql`char_length(notes) <= 5000`),
  check('retainers_every_months_check', sql`every_months = any (array[1, 3])`),
  check('retainers_next_n_check', sql`next_n >= 0`),
  check('retainers_due_days_check', sql`due_days >= 0 and due_days <= 365`),
  check('retainers_revision_check', sql`revision >= 0`),
  check('retainers_create_hash_check', sql`octet_length(create_hash) = 32`),
  check('ck_retainers_total', sql`total_paise = subtotal_paise + tax_paise`),
  check('ck_retainers_next', sql`next_on = (starts_on + next_n * every_months::double precision * '1 mon'::interval)::date`),
  check('ck_retainers_place', sql`place_of_supply is null or place_of_supply ~ '^(0[1-9]|[12][0-9]|3[0-8]|96|97)$'`),
  index('idx_retainers_ws_created').on(t.workspaceId, t.createdAt.desc()).where(sql`deleted_at is null`),
  index('idx_retainers_ws_contact').on(t.workspaceId, t.contactId),
  index('idx_retainers_ws_project').on(t.workspaceId, t.projectId).where(sql`project_id is not null`),
  index('idx_retainers_due').on(t.nextOn).where(sql`deleted_at is null and paused_at is null`),
]);

export const expenses = pgTable('expenses', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  spentOn: date('spent_on').notNull(),
  category: text('category').notNull(),
  description: text('description').notNull(),
  vendor: text('vendor'),
  currency: char('currency', { length: 3 }).notNull().default('INR'),
  /** What was paid, GST included. */
  amountPaise: bigint('amount_paise', { mode: 'number' }).notNull(),
  gstPaise: bigint('gst_paise', { mode: 'number' }).notNull().default(0),
  projectId: uuid('project_id'),
  notes: text('notes'),
  createdBy: uuid('created_by'),
  revision: integer('revision').notNull().default(0),
  createHash: bytea('create_hash').notNull(),
  createdAt: created(),
  updatedAt: updated(),
  deletedAt: ts('deleted_at'),
}, (t) => [
  unique('uq_expenses_ws_id').on(t.workspaceId, t.id),
  foreignKey({ name: 'expenses_workspace_id_fkey', columns: [t.workspaceId], foreignColumns: [workspaces.id] }).onDelete('restrict'),
  // The next two are "on delete set null (column)" in the migration, which Drizzle cannot express.
  foreignKey({ name: 'fk_expenses_project', columns: [t.workspaceId, t.projectId], foreignColumns: [projects.workspaceId, projects.id] }),
  foreignKey({ name: 'fk_expenses_creator', columns: [t.workspaceId, t.createdBy], foreignColumns: [memberships.workspaceId, memberships.userId] }),
  check('expenses_spent_on_check', sql`spent_on >= '2000-01-01'::date and spent_on < '2100-01-01'::date`),
  check('expenses_category_check', sql`category = any (array['software', 'advertising', 'contractors', 'salaries', 'travel', 'rent', 'equipment', 'fees', 'taxes', 'other'])`),
  check('expenses_description_check', sql`btrim(description) <> '' and char_length(description) <= 200`),
  check('expenses_vendor_check', sql`btrim(vendor) <> '' and char_length(vendor) <= 200`),
  check('expenses_amount_paise_check', sql`amount_paise > 0`),
  check('expenses_notes_check', sql`char_length(notes) <= 5000`),
  check('expenses_revision_check', sql`revision >= 0`),
  check('expenses_create_hash_check', sql`octet_length(create_hash) = 32`),
  check('ck_expenses_gst', sql`gst_paise >= 0 and gst_paise <= amount_paise`),
  index('idx_expenses_ws_spent').on(t.workspaceId, t.spentOn.desc(), t.id.desc()).where(sql`deleted_at is null`),
  index('idx_expenses_ws_project').on(t.workspaceId, t.projectId, t.spentOn.desc()).where(sql`project_id is not null`),
  index('idx_expenses_ws_creator').on(t.workspaceId, t.createdBy),
]);

export const invoices = pgTable('invoices', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  fy: smallint('fy'),
  seq: integer('seq'),
  title: text('title').notNull(),
  contactId: uuid('contact_id'),
  quoteId: uuid('quote_id'),
  projectId: uuid('project_id'),
  status: text('status').notNull().default('draft'),
  currency: char('currency', { length: 3 }).notNull().default('INR'),
  items: jsonb('items').notNull().default([]),
  subtotalPaise: bigint('subtotal_paise', { mode: 'number' }).notNull().default(0),
  taxPaise: bigint('tax_paise', { mode: 'number' }).notNull().default(0),
  totalPaise: bigint('total_paise', { mode: 'number' }).notNull().default(0),
  notes: text('notes'),
  dueOn: date('due_on'),
  issuedAt: ts('issued_at'),
  paidAt: ts('paid_at'),
  voidedAt: ts('voided_at'),
  revision: integer('revision').notNull().default(0),
  createdAt: created(),
  updatedAt: updated(),
  deletedAt: ts('deleted_at'),
  placeOfSupply: text('place_of_supply'),
  /** Seller, buyer and place of supply as they were when issued; the database fills it (migration 0036). */
  parties: jsonb('parties'),
  template: text('template', { enum: ['classic', 'modern', 'minimal', 'bold', 'compact', 'detailed'] }),
  retainerId: uuid('retainer_id'),
  retainerDay: date('retainer_day'),
  createHash: bytea('create_hash'),
  /** What came in and went back; the database adds the payments up (migration 0055). */
  paidPaise: bigint('paid_paise', { mode: 'number' }).notNull().default(0),
  refundedPaise: bigint('refunded_paise', { mode: 'number' }).notNull().default(0),
}, (t) => [
  check('invoices_create_hash_check', sql`octet_length(create_hash) = 32`),
  check('ck_invoices_paid_paise', sql`refunded_paise >= 0 and paid_paise >= refunded_paise`),
  check('ck_invoices_retainer', sql`(retainer_id is null) = (retainer_day is null)`),
  foreignKey({ name: 'fk_invoices_retainer', columns: [t.workspaceId, t.retainerId], foreignColumns: [retainers.workspaceId, retainers.id] }).onDelete('restrict'),
  uniqueIndex('uq_invoices_ws_retainer_day').on(t.workspaceId, t.retainerId, t.retainerDay).where(sql`retainer_id is not null`),
  check('ck_invoices_place', sql`place_of_supply is null or place_of_supply ~ '^(0[1-9]|[12][0-9]|3[0-8]|96|97)$'`),
  check('ck_invoices_parties', sql`(status = 'draft') = (parties is null)`),
  check('invoices_template_check', sql`template = any (array['classic', 'modern', 'minimal', 'bold', 'compact', 'detailed'])`),
  check('invoices_revision_check', sql`revision >= 0`),
  unique('uq_invoices_ws_id').on(t.workspaceId, t.id),
  unique('uq_invoices_ws_number').on(t.workspaceId, t.fy, t.seq),
  foreignKey({ name: 'invoices_workspace_id_fkey', columns: [t.workspaceId], foreignColumns: [workspaces.id] }).onDelete('restrict'),
  foreignKey({ name: 'fk_invoices_contact', columns: [t.workspaceId, t.contactId], foreignColumns: [contacts.workspaceId, contacts.id] }).onDelete('restrict'),
  // The next two are "on delete set null (column)" in the migration, which Drizzle cannot express.
  foreignKey({ name: 'fk_invoices_quote', columns: [t.workspaceId, t.quoteId], foreignColumns: [quotes.workspaceId, quotes.id] }),
  foreignKey({ name: 'fk_invoices_project', columns: [t.workspaceId, t.projectId], foreignColumns: [projects.workspaceId, projects.id] }),
  check('invoices_fy_check', sql`fy >= 2000 and fy <= 9999`),
  check('invoices_seq_check', sql`seq > 0`),
  check('ck_invoices_seq_max', sql`seq <= 99999`),
  check('invoices_title_check', sql`btrim(title) <> '' and char_length(title) <= 200`),
  check('invoices_status_check', sql`status = any (array['draft', 'sent', 'paid', 'void'])`),
  check('invoices_items_check', sql`jsonb_typeof(items) = 'array'`),
  check('invoices_subtotal_paise_check', sql`subtotal_paise >= 0`),
  check('invoices_tax_paise_check', sql`tax_paise >= 0`),
  check('invoices_notes_check', sql`char_length(notes) <= 5000`),
  check('ck_invoices_total', sql`total_paise = subtotal_paise + tax_paise`),
  check('ck_invoices_number', sql`(status = 'draft') = (seq is null)`),
  check('ck_invoices_fy', sql`(fy is null) = (seq is null)`),
  check('ck_invoices_issued', sql`(status = 'draft') = (issued_at is null)`),
  check('ck_invoices_paid', sql`(status = 'paid') = (paid_at is not null)`),
  check('ck_invoices_void', sql`(status = 'void') = (voided_at is not null)`),
  check('ck_invoices_ready', sql`status = 'draft' or contact_id is not null and jsonb_array_length(items) > 0`),
  check('ck_invoices_deleted', sql`deleted_at is null or status = 'draft'`),
  index('idx_invoices_ws_created').on(t.workspaceId, t.createdAt.desc()),
  index('idx_invoices_ws_status').on(t.workspaceId, t.status, t.createdAt.desc()).where(sql`deleted_at is null`),
  index('idx_invoices_ws_issued').on(t.workspaceId, t.issuedAt).where(sql`status = any (array['sent', 'paid'])`),
  index('idx_invoices_ws_contact').on(t.workspaceId, t.contactId),
  index('idx_invoices_ws_project').on(t.workspaceId, t.projectId).where(sql`project_id is not null`),
  index('idx_invoices_ws_quote').on(t.workspaceId, t.quoteId).where(sql`quote_id is not null`),
  uniqueIndex('uq_invoices_ws_quote').on(t.workspaceId, t.quoteId).where(sql`quote_id is not null and deleted_at is null and status <> 'void'`),
]);

export const mfaRecoveryCodes = pgTable('mfa_recovery_codes', {
  id: uuid('id').primaryKey(),
  userId: uuid('user_id').notNull(),
  codeHash: text('code_hash').notNull(),
  usedAt: ts('used_at'),
  createdAt: created(),
}, (t) => [
  foreignKey({ name: 'mfa_recovery_codes_user_id_fkey', columns: [t.userId], foreignColumns: [users.id] }).onDelete('cascade'),
  unique('mfa_recovery_codes_user_id_code_hash_key').on(t.userId, t.codeHash),
]);

/** One value sealed with MFA_ENCRYPTION_KEY; the API refuses to start with a different key. */
export const mfaKeyCheck = pgTable('mfa_key_check', {
  id: smallint('id').primaryKey(),
  sealed: bytea('sealed').notNull(),
  createdAt: created(),
}, () => [check('mfa_key_check_id_check', sql`id = 1`)]);


/** A workspace's own field on contacts, companies or leads (migration 0027). Archived, never deleted. */
export const customFields = pgTable('custom_fields', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  entity: text('entity').notNull(),
  key: text('key').notNull(),
  label: text('label').notNull(),
  type: text('type').notNull(),
  options: jsonb('options').notNull().default([]),
  position: integer('position').notNull().default(0),
  archivedAt: ts('archived_at'),
  createdAt: created(),
  updatedAt: updated(),
}, (t) => [
  unique('uq_custom_fields_ws_id').on(t.workspaceId, t.id),
  unique('uq_custom_fields_ws_entity_key').on(t.workspaceId, t.entity, t.key),
  foreignKey({ name: 'custom_fields_workspace_id_fkey', columns: [t.workspaceId], foreignColumns: [workspaces.id] }).onDelete('restrict'),
  check('custom_fields_entity_check', sql`entity = any (array['contact', 'company', 'lead'])`),
  check('custom_fields_key_check', sql`key ~ '^[a-z][a-z0-9_]{0,39}$'`),
  check('custom_fields_label_check', sql`btrim(label) <> '' and char_length(label) <= 80`),
  check('custom_fields_type_check', sql`type = any (array['text', 'number', 'date', 'select', 'checkbox'])`),
  check('custom_fields_options_check', sql`jsonb_typeof(options) = 'array' and jsonb_array_length(options) <= 50`),
  check('custom_fields_position_check', sql`"position" >= 0`),
  index('idx_custom_fields_ws_entity').on(t.workspaceId, t.entity, t.position),
]);

/** A workspace's tags (migration 0030): a name unique ignoring case, and a colour. */
export const TAG_COLOURS = ['gray', 'red', 'orange', 'amber', 'green', 'teal', 'blue', 'violet', 'pink'] as const;
export const tags = pgTable('tags', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  name: citext('name').notNull(),
  colour: text('colour').notNull().default('gray'),
  createdAt: created(),
  updatedAt: updated(),
}, (t) => [
  unique('uq_tags_ws_id').on(t.workspaceId, t.id),
  unique('uq_tags_ws_name').on(t.workspaceId, t.name),
  foreignKey({ name: 'tags_workspace_id_fkey', columns: [t.workspaceId], foreignColumns: [workspaces.id] }).onDelete('restrict'),
  check('tags_name_check', sql`btrim(name::text) = name::text and name::text <> '' and char_length(name::text) <= 40`),
  check('tags_colour_check', sql`colour = any (array['gray', 'red', 'orange', 'amber', 'green', 'teal', 'blue', 'violet', 'pink'])`),
]);

/** A link from a record to a tag; one table per record type, removed with either side. */
function tagLinks<N extends string>(name: N, entity: string, records: typeof contacts | typeof companies | typeof leads) {
  const column = `${entity}_id`;
  return pgTable(name, {
    workspaceId: uuid('workspace_id').notNull(),
    recordId: uuid(column).notNull(),
    tagId: uuid('tag_id').notNull(),
    createdAt: created(),
  }, (t) => [
    primaryKey({ name: `${name}_pkey`, columns: [t.workspaceId, t.recordId, t.tagId] }),
    foreignKey({ name: `${name}_workspace_id_${column}_fkey`, columns: [t.workspaceId, t.recordId], foreignColumns: [records.workspaceId, records.id] }).onDelete('cascade'),
    foreignKey({ name: `${name}_workspace_id_tag_id_fkey`, columns: [t.workspaceId, t.tagId], foreignColumns: [tags.workspaceId, tags.id] }).onDelete('cascade'),
    index(`idx_${name}_tag`).on(t.workspaceId, t.tagId, t.recordId),
  ]);
}
export const contactTags = tagLinks('contact_tags', 'contact', contacts);
export const companyTags = tagLinks('company_tags', 'company', companies);
export const leadTags = tagLinks('lead_tags', 'lead', leads);

/**
 * A record's history (migration 0032): a trigger copies each audit entry about a contact,
 * company, lead, quote, invoice or project here; kept while the workspace exists.
 */
export const activities = pgTable('activities', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  contactId: uuid('contact_id'),
  companyId: uuid('company_id'),
  leadId: uuid('lead_id'),
  subjectType: text('subject_type').notNull(),
  subjectId: uuid('subject_id').notNull(),
  action: text('action').notNull(),
  actorType: text('actor_type').notNull(),
  actorId: uuid('actor_id'),
  fields: jsonb('fields'),
  occurredAt: ts('occurred_at').notNull(),
}, (t) => [
  foreignKey({ name: 'activities_workspace_id_fkey', columns: [t.workspaceId], foreignColumns: [workspaces.id] }).onDelete('restrict'),
  foreignKey({ name: 'fk_activities_contact', columns: [t.workspaceId, t.contactId], foreignColumns: [contacts.workspaceId, contacts.id] }).onDelete('cascade'),
  foreignKey({ name: 'fk_activities_company', columns: [t.workspaceId, t.companyId], foreignColumns: [companies.workspaceId, companies.id] }).onDelete('cascade'),
  foreignKey({ name: 'fk_activities_lead', columns: [t.workspaceId, t.leadId], foreignColumns: [leads.workspaceId, leads.id] }).onDelete('cascade'),
  check('activities_record_check', sql`CASE subject_type WHEN 'contact'::text THEN (NOT (contact_id IS DISTINCT FROM subject_id)) WHEN 'company'::text THEN (NOT (company_id IS DISTINCT FROM subject_id)) WHEN 'lead'::text THEN (NOT (lead_id IS DISTINCT FROM subject_id)) ELSE (num_nonnulls(contact_id, company_id, lead_id) = 0) END`),
  check('activities_fields_check', sql`fields is null or jsonb_typeof(fields) = 'array'`),
  index('idx_activities_contact').on(t.workspaceId, t.contactId, t.occurredAt.desc(), t.id.desc()).where(sql`contact_id is not null`),
  index('idx_activities_company').on(t.workspaceId, t.companyId, t.occurredAt.desc(), t.id.desc()).where(sql`company_id is not null`),
  index('idx_activities_lead').on(t.workspaceId, t.leadId, t.occurredAt.desc(), t.id.desc()).where(sql`lead_id is not null`),
  index('idx_activities_subject').on(t.workspaceId, t.subjectType, t.subjectId),
]);

/** A note or logged call on one contact, company or lead (migration 0032). */
export const notes = pgTable('notes', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  contactId: uuid('contact_id'),
  companyId: uuid('company_id'),
  leadId: uuid('lead_id'),
  kind: text('kind', { enum: ['note', 'call'] }).notNull(),
  body: text('body'),
  authorId: uuid('author_id'),
  deletedAt: ts('deleted_at'),
  occurredAt: ts('occurred_at').notNull().defaultNow(),
  createdAt: created(),
  updatedAt: updated(),
}, (t) => [
  unique('uq_notes_ws_id').on(t.workspaceId, t.id),
  foreignKey({ name: 'notes_workspace_id_fkey', columns: [t.workspaceId], foreignColumns: [workspaces.id] }).onDelete('restrict'),
  foreignKey({ name: 'fk_notes_contact', columns: [t.workspaceId, t.contactId], foreignColumns: [contacts.workspaceId, contacts.id] }).onDelete('cascade'),
  foreignKey({ name: 'fk_notes_company', columns: [t.workspaceId, t.companyId], foreignColumns: [companies.workspaceId, companies.id] }).onDelete('cascade'),
  foreignKey({ name: 'fk_notes_lead', columns: [t.workspaceId, t.leadId], foreignColumns: [leads.workspaceId, leads.id] }).onDelete('cascade'),
  // on delete set null (author_id) lives in the SQL; Drizzle cannot express the column list.
  foreignKey({ name: 'fk_notes_author', columns: [t.workspaceId, t.authorId], foreignColumns: [memberships.workspaceId, memberships.userId] }),
  check('notes_record_check', sql`num_nonnulls(contact_id, company_id, lead_id) = 1`),
  check('notes_kind_check', sql`kind = any (array['note', 'call'])`),
  check('notes_body_check', sql`CASE WHEN (deleted_at IS NULL) THEN ((body IS NOT NULL) AND (btrim(body) <> ''::text) AND (char_length(body) <= 10000)) ELSE (body IS NULL) END`),
  index('idx_notes_contact').on(t.workspaceId, t.contactId, t.occurredAt.desc(), t.id.desc()).where(sql`contact_id is not null`),
  index('idx_notes_company').on(t.workspaceId, t.companyId, t.occurredAt.desc(), t.id.desc()).where(sql`company_id is not null`),
  index('idx_notes_lead').on(t.workspaceId, t.leadId, t.occurredAt.desc(), t.id.desc()).where(sql`lead_id is not null`),
  index('idx_notes_author').on(t.workspaceId, t.authorId),
]);

export const pipelines = pgTable('pipelines', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  name: citext('name').notNull(),
  position: integer('position').notNull(),
  archivedAt: ts('archived_at'),
  createdAt: created(),
  updatedAt: updated(),
}, (t) => [
  unique('uq_pipelines_ws_id').on(t.workspaceId, t.id),
  foreignKey({ name: 'pipelines_workspace_id_fkey', columns: [t.workspaceId], foreignColumns: [workspaces.id] }).onDelete('restrict'),
  check('pipelines_name_check', sql`btrim(name::text) = name::text and name::text <> '' and char_length(name::text) <= 60`),
  check('pipelines_position_check', sql`"position" >= 0`),
  uniqueIndex('uq_pipelines_ws_name').on(t.workspaceId, t.name).where(sql`archived_at is null`),
  index('idx_pipelines_ws_position').on(t.workspaceId, t.position, t.createdAt.asc()),
]);

export const stages = pgTable('stages', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  pipelineId: uuid('pipeline_id').notNull(),
  name: text('name').notNull(),
  position: integer('position').notNull(),
  probability: smallint('probability').notNull(),
  kind: text('kind', { enum: ['open', 'won', 'lost'] }).notNull().default('open'),
  archivedAt: ts('archived_at'),
  createdAt: created(),
  updatedAt: updated(),
}, (t) => [
  unique('uq_stages_ws_id').on(t.workspaceId, t.id),
  unique('uq_stages_ws_pipeline_id').on(t.workspaceId, t.pipelineId, t.id),
  foreignKey({ name: 'stages_workspace_id_fkey', columns: [t.workspaceId], foreignColumns: [workspaces.id] }).onDelete('restrict'),
  foreignKey({ name: 'fk_stages_pipeline', columns: [t.workspaceId, t.pipelineId], foreignColumns: [pipelines.workspaceId, pipelines.id] }).onDelete('restrict'),
  check('stages_name_check', sql`btrim(name) = name and name <> '' and char_length(name) <= 60`),
  check('stages_position_check', sql`"position" >= 0`),
  check('stages_probability_check', sql`probability >= 0 and probability <= 100`),
  check('stages_kind_check', sql`kind = any (array['open', 'won', 'lost'])`),
  check('ck_stages_kind_archived', sql`kind = 'open' or archived_at is null`),
  uniqueIndex('uq_stages_ws_pipeline_terminal').on(t.workspaceId, t.pipelineId, t.kind).where(sql`kind <> 'open'`),
  index('idx_stages_ws_pipeline_position').on(t.workspaceId, t.pipelineId, t.position),
]);

/**
 * Deals moving through a pipeline's stages (migration 0033). The optional links
 * clear only their own column (`on delete set null (col)`), which Drizzle cannot
 * express, so they carry no onDelete here; the SQL is the source of truth.
 */
export const deals = pgTable('deals', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  pipelineId: uuid('pipeline_id').notNull(),
  stageId: uuid('stage_id').notNull(),
  title: text('title').notNull(),
  contactId: uuid('contact_id'),
  companyId: uuid('company_id'),
  valuePaise: bigint('value_paise', { mode: 'number' }).notNull().default(0),
  currency: char('currency', { length: 3 }).notNull().default('INR'),
  ownerId: uuid('owner_id'),
  expectedClose: date('expected_close'),
  status: text('status', { enum: ['open', 'won', 'lost'] }).notNull().default('open'),
  lostReason: text('lost_reason'),
  wonAt: ts('won_at'),
  lostAt: ts('lost_at'),
  projectId: uuid('project_id'),
  quoteId: uuid('quote_id'),
  createHash: bytea('create_hash'),
  revision: integer('revision').notNull().default(0),
  deletedAt: ts('deleted_at'),
  createdAt: created(),
  updatedAt: updated(),
}, (t) => [
  unique('uq_deals_ws_id').on(t.workspaceId, t.id),
  foreignKey({ name: 'deals_workspace_id_fkey', columns: [t.workspaceId], foreignColumns: [workspaces.id] }).onDelete('restrict'),
  foreignKey({ name: 'fk_deals_stage', columns: [t.workspaceId, t.pipelineId, t.stageId], foreignColumns: [stages.workspaceId, stages.pipelineId, stages.id] }).onDelete('restrict'),
  // The next five are "on delete set null (column)" in the migration, which Drizzle cannot express.
  foreignKey({ name: 'fk_deals_contact', columns: [t.workspaceId, t.contactId], foreignColumns: [contacts.workspaceId, contacts.id] }),
  foreignKey({ name: 'fk_deals_company', columns: [t.workspaceId, t.companyId], foreignColumns: [companies.workspaceId, companies.id] }),
  foreignKey({ name: 'fk_deals_owner', columns: [t.workspaceId, t.ownerId], foreignColumns: [memberships.workspaceId, memberships.userId] }),
  foreignKey({ name: 'fk_deals_project', columns: [t.workspaceId, t.projectId], foreignColumns: [projects.workspaceId, projects.id] }),
  foreignKey({ name: 'fk_deals_quote', columns: [t.workspaceId, t.quoteId], foreignColumns: [quotes.workspaceId, quotes.id] }),
  check('deals_title_check', sql`btrim(title) = title and title <> '' and char_length(title) <= 200`),
  check('deals_value_paise_check', sql`value_paise >= 0`),
  check('deals_status_check', sql`status = any (array['open', 'won', 'lost'])`),
  check('deals_lost_reason_check', sql`char_length(lost_reason) <= 500`),
  check('deals_create_hash_check', sql`octet_length(create_hash) = 32`),
  check('deals_revision_check', sql`revision >= 0`),
  check('ck_deals_won', sql`(status = 'won') = (won_at is not null)`),
  check('ck_deals_lost', sql`(status = 'lost') = (lost_at is not null)`),
  check('ck_deals_lost_reason_only', sql`status = 'lost' or lost_reason is null`),
  check('ck_deals_lost_reason_required', sql`status <> 'lost' or (lost_reason is not null and btrim(lost_reason) <> '')`),
  index('idx_deals_board').on(t.workspaceId, t.pipelineId, t.stageId, t.updatedAt.desc(), t.id.desc()).where(sql`deleted_at is null`),
  index('idx_deals_ws_stage').on(t.workspaceId, t.pipelineId, t.stageId),
  index('idx_deals_ws_project').on(t.workspaceId, t.projectId),
  index('idx_deals_ws_quote').on(t.workspaceId, t.quoteId),
  index('idx_deals_ws_updated').on(t.workspaceId, t.updatedAt.desc(), t.id.desc()).where(sql`deleted_at is null`),
  index('idx_deals_ws_won').on(t.workspaceId, t.wonAt).where(sql`status = 'won' and deleted_at is null`),
  index('idx_deals_ws_owner').on(t.workspaceId, t.ownerId),
  index('idx_deals_ws_contact').on(t.workspaceId, t.contactId),
  index('idx_deals_ws_company').on(t.workspaceId, t.companyId),
  index('idx_deals_ws_status_close').on(t.workspaceId, t.status, t.expectedClose).where(sql`deleted_at is null`),
]);

/** To-dos, each about at most one record (migration 0035). Due on a whole day or at an exact time, never both. */
export const tasks = pgTable('tasks', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  title: text('title').notNull(),
  priority: text('priority', { enum: ['low', 'normal', 'high'] }).notNull().default('normal'),
  assigneeId: uuid('assignee_id'),
  dueOn: date('due_on'),
  dueAt: ts('due_at'),
  contactId: uuid('contact_id'),
  companyId: uuid('company_id'),
  leadId: uuid('lead_id'),
  dealId: uuid('deal_id'),
  projectId: uuid('project_id'),
  quoteId: uuid('quote_id'),
  invoiceId: uuid('invoice_id'),
  doneAt: ts('done_at'),
  remindedAt: ts('reminded_at'),
  revision: integer('revision').notNull().default(0),
  createHash: bytea('create_hash').notNull(),
  deletedAt: ts('deleted_at'),
  createdAt: created(),
  updatedAt: updated(),
}, (t) => [
  unique('uq_tasks_ws_id').on(t.workspaceId, t.id),
  foreignKey({ name: 'tasks_workspace_id_fkey', columns: [t.workspaceId], foreignColumns: [workspaces.id] }).onDelete('restrict'),
  // "on delete set null (assignee_id)" in the migration, which Drizzle cannot express.
  foreignKey({ name: 'fk_tasks_assignee', columns: [t.workspaceId, t.assigneeId], foreignColumns: [memberships.workspaceId, memberships.userId] }),
  foreignKey({ name: 'fk_tasks_contact', columns: [t.workspaceId, t.contactId], foreignColumns: [contacts.workspaceId, contacts.id] }).onDelete('cascade'),
  foreignKey({ name: 'fk_tasks_company', columns: [t.workspaceId, t.companyId], foreignColumns: [companies.workspaceId, companies.id] }).onDelete('cascade'),
  foreignKey({ name: 'fk_tasks_lead', columns: [t.workspaceId, t.leadId], foreignColumns: [leads.workspaceId, leads.id] }).onDelete('cascade'),
  foreignKey({ name: 'fk_tasks_deal', columns: [t.workspaceId, t.dealId], foreignColumns: [deals.workspaceId, deals.id] }).onDelete('cascade'),
  foreignKey({ name: 'fk_tasks_project', columns: [t.workspaceId, t.projectId], foreignColumns: [projects.workspaceId, projects.id] }).onDelete('cascade'),
  foreignKey({ name: 'fk_tasks_quote', columns: [t.workspaceId, t.quoteId], foreignColumns: [quotes.workspaceId, quotes.id] }).onDelete('cascade'),
  foreignKey({ name: 'fk_tasks_invoice', columns: [t.workspaceId, t.invoiceId], foreignColumns: [invoices.workspaceId, invoices.id] }).onDelete('cascade'),
  check('tasks_revision_check', sql`revision >= 0`),
  check('tasks_title_check', sql`btrim(title) = title and title <> '' and char_length(title) <= 200`),
  check('tasks_priority_check', sql`priority = any (array['low', 'normal', 'high'])`),
  check('tasks_create_hash_check', sql`octet_length(create_hash) = 32`),
  check('ck_tasks_due', sql`num_nonnulls(due_on, due_at) <= 1`),
  check('ck_tasks_link', sql`num_nonnulls(contact_id, company_id, lead_id, deal_id, project_id, quote_id, invoice_id) <= 1`),
  index('idx_tasks_ws_open').on(t.workspaceId, t.assigneeId).where(sql`done_at is null and deleted_at is null`),
  index('idx_tasks_ws_done').on(t.workspaceId, t.doneAt.desc(), t.id.desc()).where(sql`done_at is not null and deleted_at is null`),
  index('idx_tasks_assignee').on(t.workspaceId, t.assigneeId),
  index('idx_tasks_contact').on(t.workspaceId, t.contactId).where(sql`contact_id is not null`),
  index('idx_tasks_company').on(t.workspaceId, t.companyId).where(sql`company_id is not null`),
  index('idx_tasks_lead').on(t.workspaceId, t.leadId).where(sql`lead_id is not null`),
  index('idx_tasks_deal').on(t.workspaceId, t.dealId).where(sql`deal_id is not null`),
  index('idx_tasks_project').on(t.workspaceId, t.projectId).where(sql`project_id is not null`),
  index('idx_tasks_quote').on(t.workspaceId, t.quoteId).where(sql`quote_id is not null`),
  index('idx_tasks_invoice').on(t.workspaceId, t.invoiceId).where(sql`invoice_id is not null`),
  index('idx_tasks_remind_at').on(t.dueAt).where(sql`due_at is not null and reminded_at is null and done_at is null and deleted_at is null and assignee_id is not null`),
  index('idx_tasks_remind_on').on(t.dueOn).where(sql`due_on is not null and reminded_at is null and done_at is null and deleted_at is null and assignee_id is not null`),
]);

/** In-app notices for one person (migration 0035); the reminder job makes them. */
export const notifications = pgTable('notifications', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  userId: uuid('user_id').notNull(),
  kind: text('kind', { enum: ['task_due', 'lead_new', 'message_new', 'support_reply', 'booking_new', 'booking_moved', 'booking_cancelled', 'google_broken', 'whatsapp_alert'] }).notNull(),
  taskId: uuid('task_id'),
  leadId: uuid('lead_id'),
  conversationId: uuid('conversation_id'),
  bookingId: uuid('booking_id'),
  readAt: ts('read_at'),
  pushedAt: ts('pushed_at'),
  createdAt: created(),
}, (t) => [
  foreignKey({ name: 'notifications_workspace_id_fkey', columns: [t.workspaceId], foreignColumns: [workspaces.id] }).onDelete('restrict'),
  foreignKey({ name: 'fk_notifications_user', columns: [t.workspaceId, t.userId], foreignColumns: [memberships.workspaceId, memberships.userId] }).onDelete('cascade'),
  foreignKey({ name: 'fk_notifications_task', columns: [t.workspaceId, t.taskId], foreignColumns: [tasks.workspaceId, tasks.id] }).onDelete('cascade'),
  foreignKey({ name: 'fk_notifications_lead', columns: [t.workspaceId, t.leadId], foreignColumns: [leads.workspaceId, leads.id] }).onDelete('cascade'),
  foreignKey({ name: 'fk_notifications_conversation', columns: [t.workspaceId, t.conversationId], foreignColumns: [conversations.workspaceId, conversations.id] }).onDelete('cascade'),
  foreignKey({ name: 'fk_notifications_booking', columns: [t.workspaceId, t.bookingId], foreignColumns: [bookings.workspaceId, bookings.id] }).onDelete('cascade'),
  check('notifications_kind_check', sql`kind = any (array['task_due', 'lead_new', 'message_new', 'support_reply', 'booking_new', 'booking_moved', 'booking_cancelled', 'google_broken', 'whatsapp_alert'])`),
  check('ck_notifications_about', sql`num_nonnulls(task_id, lead_id, conversation_id, booking_id) = (case when kind = any (array['support_reply', 'google_broken', 'whatsapp_alert']) then 0 else 1 end) and (kind = 'task_due') = (task_id is not null) and (kind = 'lead_new') = (lead_id is not null) and (kind = any (array['booking_new', 'booking_moved', 'booking_cancelled'])) = (booking_id is not null)`),
  index('idx_notifications_mine').on(t.workspaceId, t.userId, t.createdAt.desc(), t.id.desc()),
  index('idx_notifications_unread').on(t.workspaceId, t.userId).where(sql`read_at is null`),
  index('idx_notifications_task').on(t.workspaceId, t.taskId),
  index('idx_notifications_lead').on(t.workspaceId, t.leadId).where(sql`lead_id is not null`),
  index('idx_notifications_conversation').on(t.workspaceId, t.conversationId).where(sql`conversation_id is not null`),
  index('idx_notifications_booking').on(t.workspaceId, t.bookingId).where(sql`booking_id is not null`),
  index('idx_notifications_to_push').on(t.createdAt).where(sql`pushed_at is null`),
]);

/** A page built from blocks; `live` is the published copy (migration 0050). */
export const landingPages = pgTable('landing_pages', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  title: text('title').notNull(),
  description: text('description').notNull().default(''),
  blocks: jsonb('blocks').notNull().default([]),
  live: jsonb('live'),
  createHash: bytea('create_hash'),
  publishedAt: ts('published_at'),
  revision: integer('revision').notNull().default(0),
  createdBy: uuid('created_by'),
  deletedAt: ts('deleted_at'),
  createdAt: created(),
  updatedAt: updated(),
}, (t) => [
  unique('uq_landing_pages_ws_id').on(t.workspaceId, t.id),
  foreignKey({ name: 'landing_pages_workspace_id_fkey', columns: [t.workspaceId], foreignColumns: [workspaces.id] }).onDelete('restrict'),
  // "on delete set null (created_by)" in the migration, which Drizzle cannot express.
  foreignKey({ name: 'fk_landing_pages_creator', columns: [t.workspaceId, t.createdBy], foreignColumns: [memberships.workspaceId, memberships.userId] }),
  check('landing_pages_title_check', sql`btrim(title) = title and title <> '' and char_length(title) <= 100`),
  check('landing_pages_description_check', sql`char_length(description) <= 200`),
  check('landing_pages_blocks_check', sql`jsonb_typeof(blocks) = 'array' and jsonb_array_length(blocks) <= 40`),
  check('landing_pages_live_check', sql`jsonb_typeof(live) = 'object'`),
  check('landing_pages_revision_check', sql`revision >= 0`),
  check('landing_pages_create_hash_check', sql`octet_length(create_hash) = 32`),
  check('ck_landing_pages_live', sql`(live is null) = (published_at is null) and (deleted_at is null or live is null)`),
  index('idx_landing_pages_list').on(t.workspaceId, t.createdAt.desc()).where(sql`deleted_at is null`),
  index('idx_landing_pages_creator').on(t.workspaceId, t.createdBy),
]);

/** Visits of a landing page on one day. */
export const landingVisits = pgTable('landing_visits', {
  workspaceId: uuid('workspace_id').notNull(),
  pageId: uuid('page_id').notNull(),
  day: date('day').notNull(),
  visits: integer('visits').notNull(),
}, (t) => [
  primaryKey({ name: 'landing_visits_pkey', columns: [t.workspaceId, t.pageId, t.day] }),
  foreignKey({ name: 'fk_landing_visits_page', columns: [t.workspaceId, t.pageId], foreignColumns: [landingPages.workspaceId, landingPages.id] }).onDelete('cascade'),
  check('landing_visits_visits_check', sql`visits > 0`),
]);

/** A saved group of contacts, kept as rules (migration 0049). */
export const segments = pgTable('segments', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  name: text('name').notNull(),
  rules: jsonb('rules').notNull(),
  createHash: bytea('create_hash'),
  revision: integer('revision').notNull().default(0),
  createdBy: uuid('created_by'),
  deletedAt: ts('deleted_at'),
  createdAt: created(),
  updatedAt: updated(),
}, (t) => [
  unique('uq_segments_ws_id').on(t.workspaceId, t.id),
  uniqueIndex('uq_segments_ws_name').on(t.workspaceId, sql`lower(name)`).where(sql`deleted_at is null`),
  foreignKey({ name: 'segments_workspace_id_fkey', columns: [t.workspaceId], foreignColumns: [workspaces.id] }).onDelete('restrict'),
  // "on delete set null (created_by)" in the migration, which Drizzle cannot express.
  foreignKey({ name: 'fk_segments_creator', columns: [t.workspaceId, t.createdBy], foreignColumns: [memberships.workspaceId, memberships.userId] }),
  check('segments_name_check', sql`btrim(name) = name and name <> '' and char_length(name) <= 100`),
  check('segments_rules_check', sql`jsonb_typeof(rules) = 'object' and char_length(rules::text) <= 20000 and coalesce(rules ->> 'match' = any (array['all', 'any']), false) and case when jsonb_typeof(rules -> 'conditions') = 'array' then jsonb_array_length(rules -> 'conditions') >= 1 and jsonb_array_length(rules -> 'conditions') <= 10 else false end`),
  check('segments_revision_check', sql`revision >= 0`),
  check('segments_create_hash_check', sql`octet_length(create_hash) = 32`),
  index('idx_segments_creator').on(t.workspaceId, t.createdBy),
]);

/** A page that offers one person's free times to visitors (migration 0048). */
export const bookingPages = pgTable('booking_pages', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  name: text('name').notNull(),
  description: text('description'),
  ownerId: uuid('owner_id'),
  durationMin: integer('duration_min').notNull().default(30),
  bufferMin: integer('buffer_min').notNull().default(0),
  noticeMin: integer('notice_min').notNull().default(240),
  daysAhead: integer('days_ahead').notNull().default(30),
  maxPerDay: integer('max_per_day'),
  timeZone: text('time_zone').notNull(),
  hours: jsonb('hours').notNull(),
  createHash: bytea('create_hash'),
  questions: jsonb('questions').notNull().default([]),
  location: text('location'),
  revision: integer('revision').notNull().default(0),
  createdBy: uuid('created_by'),
  archivedAt: ts('archived_at'),
  createdAt: created(),
  updatedAt: updated(),
}, (t) => [
  unique('uq_booking_pages_ws_id').on(t.workspaceId, t.id),
  foreignKey({ name: 'booking_pages_workspace_id_fkey', columns: [t.workspaceId], foreignColumns: [workspaces.id] }).onDelete('restrict'),
  // Both "on delete set null" of the one column in the migration, which Drizzle cannot express.
  foreignKey({ name: 'fk_booking_pages_owner', columns: [t.workspaceId, t.ownerId], foreignColumns: [memberships.workspaceId, memberships.userId] }),
  foreignKey({ name: 'fk_booking_pages_creator', columns: [t.workspaceId, t.createdBy], foreignColumns: [memberships.workspaceId, memberships.userId] }),
  check('booking_pages_name_check', sql`btrim(name) = name and name <> '' and char_length(name) <= 100`),
  check('booking_pages_description_check', sql`btrim(description) <> '' and char_length(description) <= 1000`),
  check('booking_pages_duration_min_check', sql`duration_min >= 5 and duration_min <= 480`),
  check('booking_pages_buffer_min_check', sql`buffer_min >= 0 and buffer_min <= 240`),
  check('booking_pages_notice_min_check', sql`notice_min >= 0 and notice_min <= 43200`),
  check('booking_pages_days_ahead_check', sql`days_ahead >= 1 and days_ahead <= 180`),
  check('booking_pages_max_per_day_check', sql`max_per_day >= 1 and max_per_day <= 50`),
  check('booking_pages_time_zone_check', sql`btrim(time_zone) <> '' and char_length(time_zone) <= 64`),
  check('booking_pages_create_hash_check', sql`octet_length(create_hash) = 32`),
  check('booking_pages_hours_check', sql`jsonb_typeof(hours) = 'array' and jsonb_array_length(hours) = 7 and char_length(hours::text) <= 2000`),
  check('booking_pages_questions_check', sql`jsonb_typeof(questions) = 'array' and jsonb_array_length(questions) <= 10 and char_length(questions::text) <= 10000`),
  check('booking_pages_location_check', sql`btrim(location) <> '' and char_length(location) <= 500`),
  check('booking_pages_revision_check', sql`revision >= 0`),
  index('idx_booking_pages_ws_created').on(t.workspaceId, t.createdAt.desc()),
  index('idx_booking_pages_owner').on(t.workspaceId, t.ownerId),
  index('idx_booking_pages_creator').on(t.workspaceId, t.createdBy),
]);

/** A meeting a visitor booked; its time is only ever written by the functions of migration 0048. */
export const bookings = pgTable('bookings', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  pageId: uuid('page_id').notNull(),
  ownerId: uuid('owner_id'),
  contactId: uuid('contact_id'),
  leadId: uuid('lead_id'),
  taskId: uuid('task_id'),
  startsAt: ts('starts_at').notNull(),
  endsAt: ts('ends_at').notNull(),
  status: text('status', { enum: ['booked', 'cancelled', 'no_show'] }).notNull().default('booked'),
  cancelledBy: text('cancelled_by', { enum: ['visitor', 'team'] }),
  name: text('name').notNull(),
  email: citext('email').notNull(),
  phone: text('phone'),
  answers: jsonb('answers').notNull().default([]),
  timeZone: text('time_zone').notNull(),
  createHash: bytea('create_hash').notNull(),
  revision: integer('revision').notNull().default(0),
  meetUrl: text('meet_url'),
  createdAt: created(),
  updatedAt: updated(),
}, (t) => [
  unique('uq_bookings_ws_id').on(t.workspaceId, t.id),
  foreignKey({ name: 'bookings_workspace_id_fkey', columns: [t.workspaceId], foreignColumns: [workspaces.id] }).onDelete('restrict'),
  foreignKey({ name: 'fk_bookings_page', columns: [t.workspaceId, t.pageId], foreignColumns: [bookingPages.workspaceId, bookingPages.id] }).onDelete('restrict'),
  // "on delete set null" of the one column in the migration, as is the task's.
  foreignKey({ name: 'fk_bookings_owner', columns: [t.workspaceId, t.ownerId], foreignColumns: [memberships.workspaceId, memberships.userId] }),
  foreignKey({ name: 'fk_bookings_contact', columns: [t.workspaceId, t.contactId], foreignColumns: [contacts.workspaceId, contacts.id] }).onDelete('cascade'),
  foreignKey({ name: 'fk_bookings_lead', columns: [t.workspaceId, t.leadId], foreignColumns: [leads.workspaceId, leads.id] }).onDelete('cascade'),
  foreignKey({ name: 'fk_bookings_task', columns: [t.workspaceId, t.taskId], foreignColumns: [tasks.workspaceId, tasks.id] }),
  check('bookings_status_check', sql`status = any (array['booked', 'cancelled', 'no_show'])`),
  check('bookings_cancelled_by_check', sql`cancelled_by = any (array['visitor', 'team'])`),
  check('bookings_name_check', sql`btrim(name) <> '' and char_length(name) <= 200`),
  check('bookings_email_check', sql`char_length(email) >= 3 and char_length(email) <= 254`),
  check('bookings_phone_check', sql`btrim(phone) <> '' and char_length(phone) <= 40`),
  check('bookings_answers_check', sql`jsonb_typeof(answers) = 'array' and char_length(answers::text) <= 30000`),
  check('bookings_time_zone_check', sql`btrim(time_zone) <> '' and char_length(time_zone) <= 64`),
  check('bookings_create_hash_check', sql`octet_length(create_hash) = 32`),
  check('bookings_revision_check', sql`revision >= 0`),
  check('bookings_meet_url_check', sql`meet_url ~ '^https://meet\\.google\\.com/' and char_length(meet_url) <= 300`),
  check('ck_bookings_span', sql`ends_at > starts_at and ends_at <= starts_at + '08:00:00'::interval`),
  check('ck_bookings_cancelled', sql`(status = 'cancelled') = (cancelled_by is not null)`),
  check('ck_bookings_who', sql`num_nonnulls(contact_id, lead_id) = 1`),
  index('idx_bookings_ws_starts').on(t.workspaceId, t.startsAt, t.id),
  index('idx_bookings_owner_booked').on(t.workspaceId, t.ownerId, t.startsAt).where(sql`status = 'booked'`),
  index('idx_bookings_owner').on(t.workspaceId, t.ownerId),
  index('idx_bookings_page').on(t.workspaceId, t.pageId, t.startsAt),
  index('idx_bookings_contact').on(t.workspaceId, t.contactId).where(sql`contact_id is not null`),
  index('idx_bookings_lead').on(t.workspaceId, t.leadId).where(sql`lead_id is not null`),
  index('idx_bookings_task').on(t.workspaceId, t.taskId).where(sql`task_id is not null`),
]);

/** The one workspace that runs the product, set by hand (migration 0046). */
export const productOperator = pgTable('product_operator', {
  onlyOne: boolean('only_one').primaryKey().default(true),
  workspaceId: uuid('workspace_id').notNull(),
  replyWithinHours: integer('reply_within_hours').notNull().default(24),
}, (t) => [
  foreignKey({ name: 'product_operator_workspace_id_fkey', columns: [t.workspaceId], foreignColumns: [workspaces.id] }).onDelete('restrict'),
  check('product_operator_only_one_check', sql`only_one`),
  check('product_operator_reply_within_hours_check', sql`reply_within_hours >= 1 and reply_within_hours <= 168`),
  index('idx_product_operator_ws').on(t.workspaceId),
]);

/** One browser or phone of one person that may be woken for a notice (migration 0045). */
export const pushSubscriptions = pgTable('push_subscriptions', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  userId: uuid('user_id').notNull(),
  endpoint: text('endpoint').notNull(),
  createdAt: created(),
}, (t) => [
  foreignKey({ name: 'push_subscriptions_workspace_id_fkey', columns: [t.workspaceId], foreignColumns: [workspaces.id] }).onDelete('restrict'),
  foreignKey({ name: 'fk_push_subscriptions_user', columns: [t.workspaceId, t.userId], foreignColumns: [memberships.workspaceId, memberships.userId] }).onDelete('cascade'),
  unique('uq_push_subscriptions_ws_id').on(t.workspaceId, t.id),
  unique('uq_push_subscriptions_endpoint').on(t.workspaceId, t.userId, t.endpoint),
  index('idx_push_subscriptions_endpoint').on(t.endpoint),
  check('push_subscriptions_endpoint_check', sql`endpoint ~ '^https://[^\\s]+$' and char_length(endpoint) <= 1000`),
]);

/** Expiring links to one invoice or proposal, opened without signing in (migration 0036). Only the secret's hash is kept. */
export const documentLinks = pgTable('document_links', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  invoiceId: uuid('invoice_id'),
  quoteId: uuid('quote_id'),
  tokenHash: bytea('token_hash').notNull(),
  createdBy: uuid('created_by'),
  expiresAt: ts('expires_at').notNull(),
  revokedAt: ts('revoked_at'),
  createdAt: created(),
}, (t) => [
  unique('uq_document_links_token').on(t.tokenHash),
  unique('uq_document_links_ws_id').on(t.workspaceId, t.id),
  foreignKey({ name: 'document_links_workspace_id_fkey', columns: [t.workspaceId], foreignColumns: [workspaces.id] }).onDelete('restrict'),
  foreignKey({ name: 'fk_document_links_invoice', columns: [t.workspaceId, t.invoiceId], foreignColumns: [invoices.workspaceId, invoices.id] }).onDelete('cascade'),
  foreignKey({ name: 'fk_document_links_quote', columns: [t.workspaceId, t.quoteId], foreignColumns: [quotes.workspaceId, quotes.id] }).onDelete('cascade'),
  // "on delete set null (created_by)" in the migration, which Drizzle cannot express.
  foreignKey({ name: 'fk_document_links_creator', columns: [t.workspaceId, t.createdBy], foreignColumns: [memberships.workspaceId, memberships.userId] }),
  check('document_links_token_hash_check', sql`octet_length(token_hash) = 32`),
  check('ck_document_links_one', sql`num_nonnulls(invoice_id, quote_id) = 1`),
  check('ck_document_links_expiry', sql`expires_at > created_at and expires_at <= created_at + '1 year'::interval`),
  index('idx_document_links_invoice').on(t.workspaceId, t.invoiceId, t.createdAt.desc()).where(sql`invoice_id is not null`),
  index('idx_document_links_quote').on(t.workspaceId, t.quoteId, t.createdAt.desc()).where(sql`quote_id is not null`),
  index('idx_document_links_creator').on(t.workspaceId, t.createdBy),
]);

/** Workflows (migration 0040): a draft, versions that never change, and their runs. */
export const workflows = pgTable('workflows', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  name: text('name').notNull(),
  trigger: jsonb('trigger').notNull(),
  steps: jsonb('steps').notNull(),
  liveVersion: integer('live_version'),
  lastVersion: integer('last_version').notNull().default(0),
  revision: integer('revision').notNull().default(0),
  createHash: bytea('create_hash').notNull(),
  createdAt: created(),
  updatedAt: updated(),
  deletedAt: ts('deleted_at'),
}, (t) => [
  unique('uq_workflows_ws_id').on(t.workspaceId, t.id),
  foreignKey({ name: 'workflows_workspace_id_fkey', columns: [t.workspaceId], foreignColumns: [workspaces.id] }).onDelete('restrict'),
  check('workflows_name_check', sql`btrim(name) = name and name <> '' and char_length(name) <= 100`),
  check('workflows_trigger_check', sql`jsonb_typeof(trigger) = 'object'`),
  check('workflows_steps_check', sql`jsonb_typeof(steps) = 'array' and jsonb_array_length(steps) <= 30`),
  check('workflows_last_version_check', sql`last_version >= 0`),
  check('workflows_revision_check', sql`revision >= 0`),
  check('workflows_create_hash_check', sql`octet_length(create_hash) = 32`),
  check('ck_workflows_live', sql`live_version is null or (live_version >= 1 and live_version <= last_version and deleted_at is null)`),
  index('idx_workflows_ws_created').on(t.workspaceId, t.createdAt.desc()).where(sql`deleted_at is null`),
]);

export const workflowVersions = pgTable('workflow_versions', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  workflowId: uuid('workflow_id').notNull(),
  version: integer('version').notNull(),
  triggerKind: text('trigger_kind').notNull(),
  triggerMatch: text('trigger_match'),
  steps: jsonb('steps').notNull(),
  publishedBy: uuid('published_by'),
  createdAt: created(),
}, (t) => [
  unique('uq_workflow_versions_ws_id').on(t.workspaceId, t.id),
  unique('uq_workflow_versions_number').on(t.workspaceId, t.workflowId, t.version),
  foreignKey({ name: 'workflow_versions_workspace_id_fkey', columns: [t.workspaceId], foreignColumns: [workspaces.id] }).onDelete('restrict'),
  foreignKey({ name: 'fk_workflow_versions_workflow', columns: [t.workspaceId, t.workflowId], foreignColumns: [workflows.workspaceId, workflows.id] }).onDelete('cascade'),
  // "on delete set null (published_by)" in the migration, which Drizzle cannot express.
  foreignKey({ name: 'fk_workflow_versions_publisher', columns: [t.workspaceId, t.publishedBy], foreignColumns: [memberships.workspaceId, memberships.userId] }),
  check('workflow_versions_version_check', sql`version >= 1`),
  check('workflow_versions_trigger_kind_check', sql`trigger_kind = any (array['lead_created', 'form_submitted', 'lead_status', 'lead_tagged', 'lead_booked', 'lead_missed', 'contact_tagged', 'contact_missed', 'deal_stage', 'deal_won', 'quote_sent', 'project_done', 'invoice_overdue'])`),
  check('workflow_versions_trigger_match_check', sql`char_length(trigger_match) <= 100`),
  check('workflow_versions_steps_check', sql`jsonb_typeof(steps) = 'array' and jsonb_array_length(steps) >= 1 and jsonb_array_length(steps) <= 30`),
  index('idx_workflow_versions_trigger').on(t.workspaceId, t.triggerKind),
  index('idx_workflow_versions_publisher').on(t.workspaceId, t.publishedBy),
]);

export const workflowRuns = pgTable('workflow_runs', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  workflowId: uuid('workflow_id').notNull(),
  version: integer('version').notNull(),
  subjectType: text('subject_type').notNull(),
  subjectId: uuid('subject_id').notNull(),
  eventKey: text('event_key').notNull(),
  chain: uuid('chain').array().notNull().default([]),
  status: text('status').notNull().default('waiting'),
  todo: jsonb('todo').notNull(),
  dueAt: ts('due_at').notNull().defaultNow(),
  attempts: integer('attempts').notNull().default(0),
  lockedUntil: ts('locked_until'),
  lease: integer('lease').notNull().default(0),
  stepsDone: integer('steps_done').notNull().default(0),
  error: text('error'),
  createdAt: created(),
  finishedAt: ts('finished_at'),
}, (t) => [
  unique('uq_workflow_runs_ws_id').on(t.workspaceId, t.id),
  unique('uq_workflow_runs_event').on(t.workspaceId, t.workflowId, t.eventKey),
  foreignKey({ name: 'workflow_runs_workspace_id_fkey', columns: [t.workspaceId], foreignColumns: [workspaces.id] }).onDelete('restrict'),
  foreignKey({ name: 'fk_workflow_runs_version', columns: [t.workspaceId, t.workflowId, t.version], foreignColumns: [workflowVersions.workspaceId, workflowVersions.workflowId, workflowVersions.version] }).onDelete('cascade'),
  check('workflow_runs_subject_type_check', sql`subject_type = any (array['lead', 'contact', 'deal', 'quote', 'project', 'invoice'])`),
  check('workflow_runs_event_key_check', sql`event_key <> '' and char_length(event_key) <= 200`),
  check('workflow_runs_status_check', sql`status = any (array['waiting', 'done', 'failed', 'stopped'])`),
  check('workflow_runs_todo_check', sql`jsonb_typeof(todo) = 'array'`),
  check('workflow_runs_attempts_check', sql`attempts >= 0`),
  check('workflow_runs_steps_done_check', sql`steps_done >= 0`),
  check('workflow_runs_error_check', sql`char_length(error) <= 300`),
  check('ck_workflow_runs_finished', sql`(status = 'waiting') = (finished_at is null)`),
  index('idx_workflow_runs_due').on(t.dueAt).where(sql`status = 'waiting'`),
  index('idx_workflow_runs_open').on(t.workspaceId, t.workflowId, t.status).where(sql`status in ('waiting', 'failed')`),
  index('idx_workflow_runs_ws_workflow').on(t.workspaceId, t.workflowId, t.createdAt.desc(), t.id.desc()),
]);

export const workflowRunSteps = pgTable('workflow_run_steps', {
  workspaceId: uuid('workspace_id').notNull(),
  runId: uuid('run_id').notNull(),
  n: integer('n').notNull(),
  stepId: text('step_id').notNull(),
  kind: text('kind').notNull(),
  outcome: text('outcome', { enum: ['done', 'failed'] }).notNull(),
  detail: text('detail'),
  at: ts('at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ name: 'workflow_run_steps_pkey', columns: [t.workspaceId, t.runId, t.n] }),
  foreignKey({ name: 'fk_workflow_run_steps_run', columns: [t.workspaceId, t.runId], foreignColumns: [workflowRuns.workspaceId, workflowRuns.id] }).onDelete('cascade'),
  check('workflow_run_steps_n_check', sql`n >= 1`),
  check('workflow_run_steps_step_id_check', sql`char_length(step_id) <= 40`),
  check('workflow_run_steps_kind_check', sql`char_length(kind) <= 40`),
  check('workflow_run_steps_outcome_check', sql`outcome = any (array['done', 'failed'])`),
  check('workflow_run_steps_detail_check', sql`char_length(detail) <= 300`),
]);

/** The workspace's chat bubble for its websites (migration 0041). */
export const chatWidgets = pgTable('chat_widgets', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  enabled: boolean('enabled').notNull().default(true),
  greeting: text('greeting').notNull().default('Hi! How can we help?'),
  assign: text('assign', { enum: ['nobody', 'in_turn'] }).notNull().default('nobody'),
  revision: integer('revision').notNull().default(0),
  createdAt: created(),
  updatedAt: updated(),
}, (t) => [
  foreignKey({ name: 'chat_widgets_workspace_id_fkey', columns: [t.workspaceId], foreignColumns: [workspaces.id] }).onDelete('restrict'),
  unique('uq_chat_widgets_ws_id').on(t.workspaceId, t.id),
  unique('uq_chat_widgets_ws').on(t.workspaceId),
  check('chat_widgets_greeting_check', sql`btrim(greeting) <> '' and char_length(greeting) <= 300`),
  check('chat_widgets_assign_check', sql`assign = any (array['nobody', 'in_turn'])`),
  check('chat_widgets_revision_check', sql`revision >= 0`),
]);

/** One visitor's talk with the team. fk_conversations_assignee clears only assignee_id. */
export const conversations = pgTable('conversations', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  channel: text('channel', { enum: ['chat', 'email', 'whatsapp'] }).notNull(),
  widgetId: uuid('widget_id'),
  tokenHash: bytea('token_hash'),
  name: text('name'),
  email: citext('email'),
  status: text('status', { enum: ['open', 'pending', 'snoozed', 'closed'] }).notNull().default('open'),
  snoozedUntil: ts('snoozed_until'),
  assigneeId: uuid('assignee_id'),
  assignedAt: ts('assigned_at'),
  preview: text('preview').notNull().default(''),
  lastMessageAt: ts('last_message_at').notNull().defaultNow(),
  lastInboundAt: ts('last_inbound_at'),
  revision: integer('revision').notNull().default(0),
  createdAt: created(),
  updatedAt: updated(),
  customerWorkspaceId: uuid('customer_workspace_id'),
  customerWorkspace: text('customer_workspace'),
  customerUserId: uuid('customer_user_id'),
  rating: text('rating', { enum: ['good', 'bad'] }),
  accountId: uuid('account_id'),
  mailbox: citext('mailbox'),
  threadKey: text('thread_key'),
  subject: text('subject'),
  contactId: uuid('contact_id'),
  leadId: uuid('lead_id'),
  phone: text('phone'),
  answerUntil: ts('answer_until'),
}, (t) => [
  check('conversations_phone_check', sql`phone ~ '^\\+[1-9][0-9]{6,14}$'`),
  check('ck_conversations_whatsapp', sql`(channel = 'whatsapp') = (phone is not null) and (channel = 'whatsapp' or answer_until is null)`),
  uniqueIndex('uq_conversations_phone').on(t.workspaceId, t.phone).where(sql`phone is not null`),
  foreignKey({ name: 'conversations_workspace_id_fkey', columns: [t.workspaceId], foreignColumns: [workspaces.id] }).onDelete('restrict'),
  foreignKey({ name: 'fk_conversations_widget', columns: [t.workspaceId, t.widgetId], foreignColumns: [chatWidgets.workspaceId, chatWidgets.id] }).onDelete('restrict'),
  foreignKey({ name: 'fk_conversations_assignee', columns: [t.workspaceId, t.assigneeId], foreignColumns: [memberships.workspaceId, memberships.userId] }),
  unique('uq_conversations_ws_id').on(t.workspaceId, t.id),
  unique('uq_conversations_token').on(t.tokenHash),
  check('conversations_channel_check', sql`channel = any (array['chat', 'email', 'whatsapp'])`),
  // "on delete set null (account_id)" in the migration, which Drizzle cannot express.
  foreignKey({ name: 'fk_conversations_account', columns: [t.workspaceId, t.accountId], foreignColumns: [googleAccounts.workspaceId, googleAccounts.id] }),
  foreignKey({ name: 'fk_conversations_contact', columns: [t.workspaceId, t.contactId], foreignColumns: [contacts.workspaceId, contacts.id] }).onDelete('cascade'),
  foreignKey({ name: 'fk_conversations_lead', columns: [t.workspaceId, t.leadId], foreignColumns: [leads.workspaceId, leads.id] }).onDelete('cascade'),
  check('conversations_mailbox_check', sql`char_length(mailbox::text) <= 254`),
  check('conversations_thread_key_check', sql`char_length(thread_key) >= 1 and char_length(thread_key) <= 200`),
  check('conversations_subject_check', sql`char_length(subject) <= 300`),
  check('ck_conversations_chat', sql`(channel = 'chat') = (widget_id is not null) and (channel = 'chat') = (token_hash is not null)`),
  check('ck_conversations_mail', sql`(channel = 'email') = (mailbox is not null) and (channel = 'email' or account_id is null)`),
  check('ck_conversations_who', sql`num_nonnulls(contact_id, lead_id) <= 1`),
  uniqueIndex('uq_conversations_thread').on(t.workspaceId, t.accountId, t.threadKey).where(sql`account_id is not null`),
  index('idx_conversations_contact').on(t.workspaceId, t.contactId, t.lastMessageAt.desc()).where(sql`contact_id is not null`),
  index('idx_conversations_lead').on(t.workspaceId, t.leadId, t.lastMessageAt.desc()).where(sql`lead_id is not null`),
  index('idx_conversations_mail_with').on(t.workspaceId, t.email, t.lastMessageAt.desc()).where(sql`channel = 'email'`),
  check('conversations_token_hash_check', sql`octet_length(token_hash) = 32`),
  check('conversations_name_check', sql`btrim(name) <> '' and char_length(name) <= 100`),
  check('conversations_email_check', sql`char_length(email::text) <= 254`),
  check('conversations_status_check', sql`status = any (array['open', 'pending', 'snoozed', 'closed'])`),
  check('conversations_preview_check', sql`char_length(preview) <= 200`),
  check('conversations_revision_check', sql`revision >= 0`),
  check('conversations_customer_workspace_check', sql`btrim(customer_workspace) <> '' and char_length(customer_workspace) <= 200`),
  check('conversations_rating_check', sql`rating = any (array['good', 'bad'])`),
  check('ck_conversations_customer', sql`num_nonnulls(customer_workspace_id, customer_workspace, customer_user_id) = any (array[0, 3])`),
  check('ck_conversations_snoozed', sql`(status = 'snoozed') = (snoozed_until is not null)`),
  index('idx_conversations_ws_last').on(t.workspaceId, t.lastMessageAt.desc(), t.id.desc()),
  index('idx_conversations_ws_status').on(t.workspaceId, t.status, t.lastMessageAt.desc(), t.id.desc()),
  index('idx_conversations_ws_assignee').on(t.workspaceId, t.assigneeId, t.lastMessageAt.desc(), t.id.desc()),
  index('idx_conversations_ws_widget').on(t.workspaceId, t.widgetId),
  index('idx_conversations_ws_turn').on(t.workspaceId, t.assigneeId, t.assignedAt),
]);

/** What was said, and the team's own notes. fk_messages_author clears only author_id. */
export const messages = pgTable('messages', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  conversationId: uuid('conversation_id').notNull(),
  direction: text('direction', { enum: ['in', 'out', 'note'] }).notNull(),
  authorId: uuid('author_id'),
  body: text('body').notNull(),
  mentions: uuid('mentions').array().notNull().default([]),
  createdAt: created(),
  sender: text('sender'),
  externalId: text('external_id'),
  rfcId: text('rfc_id'),
  delivery: text('delivery', { enum: ['queued', 'sent', 'delivered', 'read', 'failed'] }),
  error: text('error'),
  fileIds: uuid('file_ids').array().notNull().default([]),
  toEmail: citext('to_email'),
  sentBy: uuid('sent_by'),
  sending: boolean('sending').notNull().default(false),
  lease: integer('lease').notNull().default(0),
  tries: integer('tries').notNull().default(0),
  nextAt: ts('next_at').notNull().defaultNow(),
  askedAt: ts('asked_at').notNull().defaultNow(),
  asked: integer('asked').notNull().default(1),
  template: jsonb('template').$type<{ name: string; language: string; params: { name: string; text: string }[] }>(),
  createHash: bytea('create_hash'),
}, (t) => [
  check('messages_create_hash_check', sql`octet_length(create_hash) = 32`),
  check('messages_template_check', sql`jsonb_typeof(template) = 'object' and char_length(template::text) <= 20000`),
  check('ck_messages_template', sql`template is null or direction = 'out'`),
  index('idx_messages_queued_in').on(t.workspaceId, t.conversationId, t.createdAt, t.id).where(sql`delivery = 'queued'`),
  foreignKey({ name: 'messages_workspace_id_fkey', columns: [t.workspaceId], foreignColumns: [workspaces.id] }).onDelete('restrict'),
  foreignKey({ name: 'fk_messages_conversation', columns: [t.workspaceId, t.conversationId], foreignColumns: [conversations.workspaceId, conversations.id] }).onDelete('cascade'),
  foreignKey({ name: 'fk_messages_author', columns: [t.workspaceId, t.authorId], foreignColumns: [memberships.workspaceId, memberships.userId] }),
  unique('uq_messages_ws_id').on(t.workspaceId, t.id),
  check('messages_direction_check', sql`direction = any (array['in', 'out', 'note'])`),
  check('messages_body_check', sql`btrim(body) <> '' and char_length(body) <= 50000`),
  check('messages_sender_check', sql`btrim(sender) <> '' and char_length(sender) <= 320`),
  check('messages_external_id_check', sql`char_length(external_id) >= 1 and char_length(external_id) <= 300`),
  check('messages_rfc_id_check', sql`char_length(rfc_id) <= 500`),
  check('messages_delivery_check', sql`delivery = any (array['queued', 'sent', 'delivered', 'read', 'failed'])`),
  check('messages_error_check', sql`btrim(error) <> '' and char_length(error) <= 300`),
  check('messages_file_ids_check', sql`cardinality(file_ids) <= 10`),
  check('messages_to_email_check', sql`char_length(to_email::text) <= 254`),
  check('messages_lease_check', sql`lease >= 0`),
  check('messages_tries_check', sql`tries >= 0`),
  check('ck_messages_delivery', sql`direction = 'out' or delivery is null`),
  check('ck_messages_error', sql`error is null or not (delivery is distinct from 'failed')`),
  check('messages_asked_check', sql`asked >= 1`),
  uniqueIndex('uq_messages_external').on(t.workspaceId, t.externalId).where(sql`external_id is not null`),
  index('idx_messages_rfc').on(t.workspaceId, t.rfcId).where(sql`rfc_id is not null`),
  index('idx_messages_queued').on(t.nextAt).where(sql`delivery = 'queued'`),
  index('idx_messages_sent_day').on(t.workspaceId, t.askedAt).where(sql`sent_by is not null`),
  index('idx_messages_sender_day').on(t.sentBy, t.askedAt).where(sql`sent_by is not null`),
  index('idx_messages_sent_to').on(t.toEmail, t.askedAt).where(sql`sent_by is not null`),
  index('idx_messages_ses').on(t.externalId).where(sql`direction = 'out' and external_id like 'ses:%'`),
  check('messages_mentions_check', sql`cardinality(mentions) <= 20`),
  check('ck_messages_author', sql`direction <> 'in' or author_id is null`),
  check('ck_messages_mentions', sql`direction = 'note' or cardinality(mentions) = 0`),
  index('idx_messages_conversation').on(t.workspaceId, t.conversationId, t.createdAt.desc(), t.id.desc()),
  index('idx_messages_author').on(t.workspaceId, t.authorId),
]);

/** How far each person has read a conversation. */
export const conversationReads = pgTable('conversation_reads', {
  workspaceId: uuid('workspace_id').notNull(),
  conversationId: uuid('conversation_id').notNull(),
  userId: uuid('user_id').notNull(),
  readAt: ts('read_at').notNull(),
}, (t) => [
  primaryKey({ name: 'conversation_reads_pkey', columns: [t.workspaceId, t.conversationId, t.userId] }),
  foreignKey({ name: 'fk_conversation_reads_conversation', columns: [t.workspaceId, t.conversationId], foreignColumns: [conversations.workspaceId, conversations.id] }).onDelete('cascade'),
  foreignKey({ name: 'fk_conversation_reads_user', columns: [t.workspaceId, t.userId], foreignColumns: [memberships.workspaceId, memberships.userId] }).onDelete('cascade'),
  index('idx_conversation_reads_user').on(t.workspaceId, t.userId),
]);

/** Which records are samples (migration 0042), so only they go when the samples are removed. */
export const sampleRecords = pgTable('sample_records', {
  workspaceId: uuid('workspace_id').notNull(),
  entity: text('entity', { enum: ['company', 'contact', 'lead', 'deal', 'project', 'task'] }).notNull(),
  recordId: uuid('record_id').notNull(),
  createdAt: created(),
}, (t) => [
  primaryKey({ name: 'sample_records_pkey', columns: [t.workspaceId, t.entity, t.recordId] }),
  foreignKey({ name: 'sample_records_workspace_id_fkey', columns: [t.workspaceId], foreignColumns: [workspaces.id] }).onDelete('restrict'),
  check('sample_records_entity_check', sql`entity = any (array['company', 'contact', 'lead', 'deal', 'project', 'task'])`),
]);

/** Clients who sign in to the portal (migration 0043). The app never reads the two hashes. */
export const portalUsers = pgTable('portal_users', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  contactId: uuid('contact_id').notNull(),
  email: citext('email').notNull(),
  passwordHash: text('password_hash'),
  passwordSetAt: ts('password_set_at'),
  linkHash: bytea('link_hash'),
  linkExpiresAt: ts('link_expires_at'),
  disabledAt: ts('disabled_at'),
  holder: integer('holder').notNull().default(1),
  lastSignInAt: ts('last_sign_in_at'),
  createdAt: created(),
  updatedAt: updated(),
}, (t) => [
  foreignKey({ name: 'portal_users_workspace_id_fkey', columns: [t.workspaceId], foreignColumns: [workspaces.id] }).onDelete('restrict'),
  foreignKey({ name: 'fk_portal_users_contact', columns: [t.workspaceId, t.contactId], foreignColumns: [contacts.workspaceId, contacts.id] }).onDelete('cascade'),
  unique('uq_portal_users_link').on(t.linkHash),
  unique('uq_portal_users_ws_id').on(t.workspaceId, t.id),
  unique('uq_portal_users_contact').on(t.workspaceId, t.contactId),
  uniqueIndex('uq_portal_users_email').on(t.workspaceId, t.email).where(sql`disabled_at is null`),
  check('portal_users_holder_check', sql`holder >= 1`),
  check('portal_users_email_check', sql`char_length(email) >= 3 and char_length(email) <= 254`),
  check('portal_users_link_hash_check', sql`octet_length(link_hash) = 32`),
  check('ck_portal_users_password', sql`(password_hash is null) = (password_set_at is null)`),
  check('ck_portal_users_link', sql`(link_hash is null) = (link_expires_at is null)`),
]);

/** Portal sign-ins, reached only through database functions. */
export const portalSessions = pgTable('portal_sessions', {
  tokenHash: bytea('token_hash').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  portalUserId: uuid('portal_user_id').notNull(),
  expiresAt: ts('expires_at').notNull(),
  lastSeenAt: ts('last_seen_at').notNull().defaultNow(),
  createdAt: created(),
}, (t) => [
  foreignKey({ name: 'portal_sessions_workspace_id_fkey', columns: [t.workspaceId], foreignColumns: [workspaces.id] }).onDelete('restrict'),
  foreignKey({ name: 'fk_portal_sessions_user', columns: [t.workspaceId, t.portalUserId], foreignColumns: [portalUsers.workspaceId, portalUsers.id] }).onDelete('cascade'),
  check('portal_sessions_token_hash_check', sql`octet_length(token_hash) = 32`),
  index('idx_portal_sessions_user').on(t.workspaceId, t.portalUserId),
]);

/** What a client accepted, declined, approved or asked to change, and which version. */
export const clientAnswers = pgTable('client_answers', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  portalUserId: uuid('portal_user_id').notNull(),
  holder: integer('holder').notNull(),
  signedAs: text('signed_as').notNull(),
  quoteId: uuid('quote_id'),
  milestoneId: uuid('milestone_id'),
  projectId: uuid('project_id'),
  subject: text('subject').notNull(),
  version: text('version').notNull(),
  answer: text('answer', { enum: ['accepted', 'declined', 'approved', 'changes'] }).notNull(),
  comment: text('comment'),
  ip: inet('ip'),
  createdAt: created(),
}, (t) => [
  foreignKey({ name: 'client_answers_workspace_id_fkey', columns: [t.workspaceId], foreignColumns: [workspaces.id] }).onDelete('restrict'),
  foreignKey({ name: 'fk_client_answers_user', columns: [t.workspaceId, t.portalUserId], foreignColumns: [portalUsers.workspaceId, portalUsers.id] }).onDelete('cascade'),
  foreignKey({ name: 'fk_client_answers_quote', columns: [t.workspaceId, t.quoteId], foreignColumns: [quotes.workspaceId, quotes.id] }).onDelete('cascade'),
  foreignKey({ name: 'fk_client_answers_project', columns: [t.workspaceId, t.projectId], foreignColumns: [projects.workspaceId, projects.id] }).onDelete('cascade'),
  unique('uq_client_answers_ws_id').on(t.workspaceId, t.id),
  check('client_answers_holder_check', sql`holder >= 1`),
  check('client_answers_signed_as_check', sql`char_length(signed_as) >= 1 and char_length(signed_as) <= 500`),
  check('client_answers_subject_check', sql`char_length(subject) >= 1 and char_length(subject) <= 200`),
  check('client_answers_version_check', sql`char_length(version) >= 1 and char_length(version) <= 40`),
  check('client_answers_answer_check', sql`answer = any (array['accepted', 'declined', 'approved', 'changes'])`),
  check('client_answers_comment_check', sql`btrim(comment) <> '' and char_length(comment) <= 2000`),
  check('ck_client_answers_about', sql`case when quote_id is not null then project_id is null and milestone_id is null and answer = any (array['accepted', 'declined']) else project_id is not null and answer = any (array['approved', 'changes']) end`),
  check('ck_client_answers_changes', sql`answer <> 'changes' or comment is not null`),
  index('idx_client_answers_quote').on(t.workspaceId, t.quoteId, t.createdAt.desc()).where(sql`quote_id is not null`),
  index('idx_client_answers_project').on(t.workspaceId, t.projectId, t.createdAt.desc()).where(sql`project_id is not null`),
  index('idx_client_answers_user').on(t.workspaceId, t.portalUserId),
]);

/** Addresses told about events. fk_webhooks_created_by clears only created_by. The signing secret is worked out, never stored. */
export const webhooks = pgTable('webhooks', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  url: text('url').notNull(),
  events: text('events').array().notNull(),
  active: boolean('active').notNull().default(true),
  gaveUpAt: ts('gave_up_at'),
  failingSince: ts('failing_since'),
  secretVersion: integer('secret_version').notNull().default(1),
  /** The secrets from this one on sign too until then. */
  oldSecretVersion: integer('old_secret_version'),
  oldSecretUntil: ts('old_secret_until'),
  createdBy: uuid('created_by'),
  /** The key it ends with; null once a person saved it. */
  apiKeyId: uuid('api_key_id'),
  createHash: bytea('create_hash').notNull(),
  revision: integer('revision').notNull().default(0),
  deletedAt: ts('deleted_at'),
  createdAt: created(),
  updatedAt: updated(),
}, (t) => [
  foreignKey({ name: 'webhooks_workspace_id_fkey', columns: [t.workspaceId], foreignColumns: [workspaces.id] }).onDelete('restrict'),
  foreignKey({ name: 'fk_webhooks_api_key', columns: [t.workspaceId, t.apiKeyId], foreignColumns: [apiKeys.workspaceId, apiKeys.id] }).onDelete('set null'),
  foreignKey({ name: 'fk_webhooks_created_by', columns: [t.workspaceId, t.createdBy], foreignColumns: [memberships.workspaceId, memberships.userId] }).onDelete('set null'),
  unique('uq_webhooks_ws_id').on(t.workspaceId, t.id),
  check('webhooks_url_check', sql`url ~ '^https://[^\\s]+$' and char_length(url) <= 500`),
  check('webhooks_events_check', sql`cardinality(events) >= 1 and cardinality(events) <= 40 and array_position(events, null) is null`),
  check('webhooks_secret_version_check', sql`secret_version >= 1`),
  check('webhooks_old_secret_version_check', sql`old_secret_version >= 1`),
  check('ck_webhooks_old_secret', sql`(old_secret_version is null) = (old_secret_until is null) and (old_secret_version is null or old_secret_version < secret_version)`),
  check('webhooks_create_hash_check', sql`octet_length(create_hash) = 32`),
  check('webhooks_revision_check', sql`revision >= 0`),
  check('ck_webhooks_gave_up', sql`gave_up_at is null or not active`),
  index('idx_webhooks_live').on(t.workspaceId, t.createdAt.desc(), t.id.desc()).where(sql`deleted_at is null`),
  index('idx_webhooks_created_by').on(t.workspaceId, t.createdBy).where(sql`created_by is not null`),
  index('idx_webhooks_api_key').on(t.workspaceId, t.apiKeyId).where(sql`api_key_id is not null`),
]);

/** One event for one webhook: waiting, sent, or given up on. */
export const webhookDeliveries = pgTable('webhook_deliveries', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  webhookId: uuid('webhook_id').notNull(),
  eventId: uuid('event_id').notNull(),
  event: text('event').notNull(),
  data: jsonb('data').notNull(),
  status: text('status', { enum: ['pending', 'sent', 'failed'] }).notNull().default('pending'),
  attempts: integer('attempts').notNull().default(0),
  nextAt: ts('next_at').notNull().defaultNow(),
  lastStatus: integer('last_status'),
  lastError: text('last_error'),
  sentTo: text('sent_to'),
  secretVersion: integer('secret_version'),
  sentAt: ts('sent_at'),
  /** Set while a call is out, new for every call. */
  claim: uuid('claim'),
  createdAt: created(),
}, (t) => [
  foreignKey({ name: 'webhook_deliveries_workspace_id_fkey', columns: [t.workspaceId], foreignColumns: [workspaces.id] }).onDelete('restrict'),
  foreignKey({ name: 'fk_webhook_deliveries_webhook', columns: [t.workspaceId, t.webhookId], foreignColumns: [webhooks.workspaceId, webhooks.id] }).onDelete('cascade'),
  unique('uq_webhook_deliveries_ws_id').on(t.workspaceId, t.id),
  check('webhook_deliveries_event_check', sql`btrim(event) <> '' and char_length(event) <= 60`),
  check('webhook_deliveries_data_check', sql`jsonb_typeof(data) = 'object'`),
  check('webhook_deliveries_status_check', sql`status = any (array['pending', 'sent', 'failed'])`),
  check('webhook_deliveries_attempts_check', sql`attempts >= 0`),
  check('webhook_deliveries_last_status_check', sql`last_status >= 100 and last_status <= 599`),
  check('webhook_deliveries_last_error_check', sql`char_length(last_error) <= 60`),
  check('webhook_deliveries_sent_to_check', sql`char_length(sent_to) <= 500`),
  check('webhook_deliveries_secret_version_check', sql`secret_version >= 1`),
  check('ck_webhook_deliveries_sent', sql`(status = 'sent') = (sent_at is not null)`),
  index('idx_webhook_deliveries_log').on(t.workspaceId, t.webhookId, t.createdAt.desc(), t.id.desc()),
  index('idx_webhook_deliveries_due').on(t.webhookId, t.nextAt).where(sql`status = 'pending'`),
  index('idx_webhook_deliveries_old').on(t.createdAt),
  index('idx_webhook_deliveries_out').on(t.webhookId).where(sql`claim is not null`),
]);

/** Email waiting to go and gone (migration 0052). The text is wiped once sent; no app role reads it. */
export const emails = pgTable('emails', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  kind: text('kind', { enum: ['invitation', 'password_reset', 'portal_link', 'document', 'booking', 'booking_reminder', 'workflow', 'billing', 'verify_email'] }).notNull(),
  toEmail: citext('to_email').notNull(),
  subject: text('subject').notNull(),
  content: jsonb('content'),
  aboutId: uuid('about_id'),
  personId: uuid('person_id'),
  optional: boolean('optional').notNull().default(false),
  status: text('status', { enum: ['pending', 'sent', 'failed', 'suppressed', 'cancelled'] }).notNull().default('pending'),
  attempts: integer('attempts').notNull().default(0),
  nextAt: ts('next_at').notNull().defaultNow(),
  providerId: text('provider_id'),
  lastError: text('last_error'),
  sentAt: ts('sent_at'),
  createdBy: uuid('created_by'),
  /** The same person, kept after they leave; a trigger fills it. */
  sentBy: uuid('sent_by'),
  createdAt: created(),
}, (t) => [
  foreignKey({ name: 'emails_workspace_id_fkey', columns: [t.workspaceId], foreignColumns: [workspaces.id] }).onDelete('restrict'),
  // "on delete set null (created_by)" in the migration, which Drizzle cannot express.
  foreignKey({ name: 'fk_emails_creator', columns: [t.workspaceId, t.createdBy], foreignColumns: [memberships.workspaceId, memberships.userId] }),
  unique('uq_emails_ws_id').on(t.workspaceId, t.id),
  check('emails_kind_check', sql`kind = any (array['invitation', 'password_reset', 'portal_link', 'document', 'booking', 'booking_reminder', 'workflow', 'billing', 'verify_email'])`),
  check('emails_to_email_check', sql`to_email::text ~ '^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$' and char_length(to_email::text) <= 254`),
  check('emails_subject_check', sql`btrim(subject) <> '' and char_length(subject) <= 200 and subject !~ '[\\r\\n]'`),
  check('emails_content_check', sql`jsonb_typeof(content) = 'object'`),
  check('emails_status_check', sql`status = any (array['pending', 'sent', 'failed', 'suppressed', 'cancelled'])`),
  check('emails_attempts_check', sql`attempts >= 0`),
  check('emails_provider_id_check', sql`char_length(provider_id) <= 200`),
  check('emails_last_error_check', sql`char_length(last_error) <= 60`),
  check('ck_emails_sent', sql`(status = 'sent') = (sent_at is not null)`),
  check('ck_emails_content', sql`(status = 'pending') = (content is not null)`),
  index('idx_emails_due').on(t.nextAt).where(sql`status = 'pending'`),
  index('idx_emails_ws_created').on(t.workspaceId, t.createdAt.desc(), t.id.desc()),
  index('idx_emails_to').on(t.toEmail, t.createdAt),
  index('idx_emails_sender_day').on(t.sentBy, t.createdAt).where(sql`sent_by is not null`),
  index('idx_emails_about').on(t.workspaceId, t.aboutId, t.createdAt.desc()).where(sql`about_id is not null`),
  index('idx_emails_creator').on(t.workspaceId, t.createdBy).where(sql`created_by is not null`),
  uniqueIndex('uq_emails_provider').on(t.providerId).where(sql`provider_id is not null`),
]);

/** Addresses a workspace must not write to again (migration 0052). */
export const emailSuppressions = pgTable('email_suppressions', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  email: citext('email').notNull(),
  reason: text('reason', { enum: ['bounce', 'complaint', 'unsubscribe'] }).notNull(),
  createdAt: created(),
}, (t) => [
  foreignKey({ name: 'email_suppressions_workspace_id_fkey', columns: [t.workspaceId], foreignColumns: [workspaces.id] }).onDelete('restrict'),
  unique('uq_email_suppressions_ws_id').on(t.workspaceId, t.id),
  unique('uq_email_suppressions_email').on(t.workspaceId, t.email, t.reason),
  check('email_suppressions_email_check', sql`char_length(email::text) <= 254`),
  check('email_suppressions_reason_check', sql`reason = any (array['bounce', 'complaint', 'unsubscribe'])`),
]);

/** Links to choose a new password (migration 0052). Reached only through the auth_* functions. */
export const passwordResets = pgTable('password_resets', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  userId: uuid('user_id').notNull(),
  tokenHash: text('token_hash').notNull(),
  expiresAt: ts('expires_at').notNull(),
  createdAt: created(),
}, (t) => [
  foreignKey({ name: 'password_resets_workspace_id_fkey', columns: [t.workspaceId], foreignColumns: [workspaces.id] }).onDelete('cascade'),
  foreignKey({ name: 'password_resets_user_id_fkey', columns: [t.userId], foreignColumns: [users.id] }).onDelete('cascade'),
  unique('password_resets_token_hash_key').on(t.tokenHash),
  unique('uq_password_resets_ws_id').on(t.workspaceId, t.id),
  check('password_resets_token_hash_check', sql`token_hash ~ '^[0-9a-f]{64}$'`),
  check('ck_password_resets_expiry', sql`expires_at > created_at and expires_at <= created_at + '01:00:00'::interval`),
  index('idx_password_resets_user').on(t.userId),
  index('idx_password_resets_ws').on(t.workspaceId),
]);

/** Links that confirm the address of a new account (migration 0057). */
export const emailVerifications = pgTable('email_verifications', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  userId: uuid('user_id').notNull(),
  tokenHash: text('token_hash').notNull(),
  expiresAt: ts('expires_at').notNull(),
  createdAt: created(),
}, (t) => [
  foreignKey({ name: 'email_verifications_workspace_id_fkey', columns: [t.workspaceId], foreignColumns: [workspaces.id] }).onDelete('cascade'),
  foreignKey({ name: 'email_verifications_user_id_fkey', columns: [t.userId], foreignColumns: [users.id] }).onDelete('cascade'),
  unique('email_verifications_token_hash_key').on(t.tokenHash),
  unique('uq_email_verifications_ws_id').on(t.workspaceId, t.id),
  check('email_verifications_token_hash_check', sql`token_hash ~ '^[0-9a-f]{64}$'`),
  check('ck_email_verifications_expiry', sql`expires_at > created_at and expires_at <= created_at + '01:00:00'::interval`),
  index('idx_email_verifications_user').on(t.userId),
  index('idx_email_verifications_ws').on(t.workspaceId),
]);

/** Files in the bucket and the record each belongs to (migration 0053). The worker's functions move `status` on. */
export const files = pgTable('files', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  contactId: uuid('contact_id'),
  companyId: uuid('company_id'),
  leadId: uuid('lead_id'),
  projectId: uuid('project_id'),
  expenseId: uuid('expense_id'),
  name: text('name'),
  contentType: text('content_type').notNull(),
  sizeBytes: bigint('size_bytes', { mode: 'number' }).notNull(),
  status: text('status', { enum: ['uploading', 'checking', 'ready', 'blocked'] }).notNull().default('uploading'),
  blockedFor: text('blocked_for', { enum: ['virus', 'type', 'size', 'missing', 'unchecked'] }),
  clientVisible: boolean('client_visible').notNull().default(false),
  attempts: integer('attempts').notNull().default(0),
  nextAt: ts('next_at').notNull().defaultNow(),
  uploadedBy: uuid('uploaded_by'),
  deletedAt: ts('deleted_at'),
  createdAt: created(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
  conversationId: uuid('conversation_id'),
}, (t) => [
  foreignKey({ name: 'fk_files_conversation', columns: [t.workspaceId, t.conversationId], foreignColumns: [conversations.workspaceId, conversations.id] }).onDelete('cascade'),
  index('idx_files_conversation').on(t.workspaceId, t.conversationId, t.createdAt.desc(), t.id.desc()).where(sql`conversation_id is not null`),
  foreignKey({ name: 'files_workspace_id_fkey', columns: [t.workspaceId], foreignColumns: [workspaces.id] }).onDelete('restrict'),
  foreignKey({ name: 'fk_files_contact', columns: [t.workspaceId, t.contactId], foreignColumns: [contacts.workspaceId, contacts.id] }).onDelete('cascade'),
  foreignKey({ name: 'fk_files_company', columns: [t.workspaceId, t.companyId], foreignColumns: [companies.workspaceId, companies.id] }).onDelete('cascade'),
  foreignKey({ name: 'fk_files_lead', columns: [t.workspaceId, t.leadId], foreignColumns: [leads.workspaceId, leads.id] }).onDelete('cascade'),
  foreignKey({ name: 'fk_files_project', columns: [t.workspaceId, t.projectId], foreignColumns: [projects.workspaceId, projects.id] }).onDelete('cascade'),
  foreignKey({ name: 'fk_files_expense', columns: [t.workspaceId, t.expenseId], foreignColumns: [expenses.workspaceId, expenses.id] }).onDelete('cascade'),
  // "on delete set null (uploaded_by)" in the migration, which Drizzle cannot express.
  foreignKey({ name: 'fk_files_uploader', columns: [t.workspaceId, t.uploadedBy], foreignColumns: [memberships.workspaceId, memberships.userId] }),
  unique('uq_files_ws_id').on(t.workspaceId, t.id),
  check('files_name_check', sql`btrim(name) <> '' and char_length(name) <= 200 and name !~ '[\\u0001-\\u001f\\u007f/\\\\]'`),
  check('files_content_type_check', sql`char_length(content_type) >= 3 and char_length(content_type) <= 100`),
  check('files_size_bytes_check', sql`size_bytes >= 1 and size_bytes <= 26214400`),
  check('files_status_check', sql`status = any (array['uploading', 'checking', 'ready', 'blocked'])`),
  check('files_blocked_for_check', sql`blocked_for = any (array['virus', 'type', 'size', 'missing', 'unchecked'])`),
  check('files_attempts_check', sql`attempts >= 0`),
  check('ck_files_record', sql`num_nonnulls(contact_id, company_id, lead_id, project_id, expense_id, conversation_id) = 1`),
  check('ck_files_name', sql`(deleted_at is null) = (name is not null)`),
  check('ck_files_blocked', sql`(status = 'blocked') = (blocked_for is not null)`),
  check('ck_files_client', sql`not client_visible or project_id is not null`),
  index('idx_files_contact').on(t.workspaceId, t.contactId, t.createdAt.desc(), t.id.desc()).where(sql`contact_id is not null`),
  index('idx_files_company').on(t.workspaceId, t.companyId, t.createdAt.desc(), t.id.desc()).where(sql`company_id is not null`),
  index('idx_files_lead').on(t.workspaceId, t.leadId, t.createdAt.desc(), t.id.desc()).where(sql`lead_id is not null`),
  index('idx_files_project').on(t.workspaceId, t.projectId, t.createdAt.desc(), t.id.desc()).where(sql`project_id is not null`),
  index('idx_files_expense').on(t.workspaceId, t.expenseId, t.createdAt.desc(), t.id.desc()).where(sql`expense_id is not null`),
  index('idx_files_uploader').on(t.workspaceId, t.uploadedBy).where(sql`uploaded_by is not null`),
  index('idx_files_live').on(t.workspaceId).where(sql`deleted_at is null`),
  index('idx_files_due').on(t.nextAt).where(sql`status = 'checking' and deleted_at is null`),
  index('idx_files_unfinished').on(t.createdAt).where(sql`status = 'uploading'`),
]);

/** Deleted files to be taken out of the bucket, and those that were (migration 0053). */
export const fileRemovals = pgTable('file_removals', {
  fileId: uuid('file_id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  copies: integer('copies').notNull().default(0),
  attempts: integer('attempts').notNull().default(0),
  nextAt: ts('next_at').notNull().defaultNow(),
  beganAt: ts('began_at'),
  doneAt: ts('done_at'),
  createdAt: created(),
}, (t) => [
  foreignKey({ name: 'file_removals_workspace_id_fkey', columns: [t.workspaceId], foreignColumns: [workspaces.id] }).onDelete('restrict'),
  unique('uq_file_removals_ws_id').on(t.workspaceId, t.fileId),
  check('file_removals_copies_check', sql`copies >= 0`),
  check('file_removals_attempts_check', sql`attempts >= 0`),
  index('idx_file_removals_due').on(t.nextAt).where(sql`done_at is null`),
]);

/** How printed proposals and invoices look, and what they always say (migration 0054). */
export const documentSettings = pgTable('document_settings', {
  workspaceId: uuid('workspace_id').primaryKey(),
  template: text('template', { enum: ['classic', 'modern', 'minimal', 'bold', 'compact', 'detailed'] }).notNull().default('classic'),
  color: text('color').notNull().default('#1c1917'),
  logo: text('logo'),
  invoiceTerms: text('invoice_terms'),
  proposalTerms: text('proposal_terms'),
  bankDetails: text('bank_details'),
  revision: integer('revision').notNull().default(1),
  createdAt: created(),
  updatedAt: updated(),
}, (t) => [
  foreignKey({ name: 'document_settings_workspace_id_fkey', columns: [t.workspaceId], foreignColumns: [workspaces.id] }).onDelete('restrict'),
  check('document_settings_template_check', sql`template = any (array['classic', 'modern', 'minimal', 'bold', 'compact', 'detailed'])`),
  check('document_settings_color_check', sql`color ~ '^#[0-9a-f]{6}$'`),
  check('document_settings_logo_check', sql`logo ~ '^data:image/png;base64,[A-Za-z0-9+/]+={0,2}$' and char_length(logo) <= 100000`),
  check('document_settings_invoice_terms_check', sql`btrim(invoice_terms) <> '' and char_length(invoice_terms) <= 5000`),
  check('document_settings_proposal_terms_check', sql`btrim(proposal_terms) <> '' and char_length(proposal_terms) <= 5000`),
  check('document_settings_bank_details_check', sql`btrim(bank_details) <> '' and char_length(bank_details) <= 1000`),
]);

/** A workspace's own Razorpay keys (migration 0055); the secret is sealed and never read by requests. */
export const paymentAccounts = pgTable('payment_accounts', {
  workspaceId: uuid('workspace_id').primaryKey(),
  id: uuid('id').notNull(),
  keyId: text('key_id').notNull(),
  keySecret: bytea('key_secret'),
  autoLink: boolean('auto_link').notNull().default(true),
  refused: boolean('refused').notNull().default(false),
  closing: boolean('closing').notNull().default(false),
  /** The keys are gone; the next connection takes this row with a new id. */
  disconnectedAt: ts('disconnected_at'),
  revision: integer('revision').notNull().default(1),
  createdAt: created(),
  updatedAt: updated(),
}, (t) => [
  foreignKey({ name: 'payment_accounts_workspace_id_fkey', columns: [t.workspaceId], foreignColumns: [workspaces.id] }).onDelete('restrict'),
  unique('uq_payment_accounts_id').on(t.id),
  check('payment_accounts_key_id_check', sql`key_id ~ '^rzp_(test|live)_[A-Za-z0-9]{6,40}$'`),
  check('payment_accounts_key_secret_check', sql`octet_length(key_secret) >= 29 and octet_length(key_secret) <= 300`),
  check('payment_accounts_revision_check', sql`revision >= 1`),
  check('ck_payment_accounts_disconnected', sql`(disconnected_at is null) = (key_secret is not null) and (disconnected_at is null or closing)`),
]);

/** Razorpay links on invoices; the worker makes, checks and cancels them. */
export const paymentLinks = pgTable('payment_links', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  invoiceId: uuid('invoice_id').notNull(),
  /** The connection that made it; a trigger fills it in. */
  accountId: uuid('account_id').notNull(),
  amountPaise: bigint('amount_paise', { mode: 'number' }).notNull(),
  currency: char('currency', { length: 3 }).notNull(),
  state: text('state', { enum: ['making', 'open', 'paid', 'cancelling', 'stuck', 'closed', 'failed'] }).notNull().default('making'),
  providerId: text('provider_id'),
  url: text('url'),
  error: text('error'),
  /** Not for requests: the keys it still has to be cancelled with. */
  keyId: text('key_id'),
  keySecret: bytea('key_secret'),
  mark: uuid('mark').notNull().defaultRandom(),
  lease: integer('lease').notNull().default(0),
  answered: integer('answered').notNull().default(0),
  tries: integer('tries').notNull().default(0),
  nextAt: ts('next_at').notNull().defaultNow(),
  createdBy: uuid('created_by'),
  createdAt: created(),
  updatedAt: updated(),
}, (t) => [
  foreignKey({ name: 'payment_links_workspace_id_fkey', columns: [t.workspaceId], foreignColumns: [workspaces.id] }).onDelete('restrict'),
  unique('uq_payment_links_ws_id').on(t.workspaceId, t.id),
  unique('uq_payment_links_provider').on(t.workspaceId, t.providerId),
  foreignKey({ name: 'fk_payment_links_invoice', columns: [t.workspaceId, t.invoiceId], foreignColumns: [invoices.workspaceId, invoices.id] }).onDelete('restrict'),
  // "on delete set null (created_by)" in the migration, which Drizzle cannot express.
  foreignKey({ name: 'fk_payment_links_creator', columns: [t.workspaceId, t.createdBy], foreignColumns: [memberships.workspaceId, memberships.userId] }),
  check('payment_links_amount_paise_check', sql`amount_paise >= 100`),
  check('payment_links_currency_check', sql`currency ~ '^[A-Z]{3}$'`),
  check('payment_links_state_check', sql`state = any (array['making', 'open', 'paid', 'cancelling', 'stuck', 'closed', 'failed'])`),
  check('payment_links_provider_id_check', sql`char_length(provider_id) >= 1 and char_length(provider_id) <= 60`),
  check('payment_links_url_check', sql`url ~ '^https://' and char_length(url) <= 500`),
  check('payment_links_error_check', sql`char_length(error) <= 300`),
  check('payment_links_key_id_check', sql`key_id ~ '^rzp_(test|live)_[A-Za-z0-9]{6,40}$'`),
  check('payment_links_key_secret_check', sql`octet_length(key_secret) >= 29 and octet_length(key_secret) <= 300`),
  check('payment_links_lease_check', sql`lease >= 0`),
  check('payment_links_answered_check', sql`answered >= 0`),
  check('payment_links_tries_check', sql`tries >= 0`),
  check('ck_payment_links_open', sql`state <> 'open' or (provider_id is not null and url is not null)`),
  check('ck_payment_links_failed', sql`(state = any (array['failed', 'stuck'])) = (error is not null)`),
  check('ck_payment_links_keys', sql`(key_id is null) = (key_secret is null) and (key_id is null or state = 'cancelling')`),
  uniqueIndex('uq_payment_links_live').on(t.workspaceId, t.invoiceId).where(sql`state = any (array['making', 'open'])`),
  index('idx_payment_links_invoice').on(t.workspaceId, t.invoiceId, t.createdAt.desc()),
  index('idx_payment_links_account').on(t.accountId),
  index('idx_payment_links_creator').on(t.workspaceId, t.createdBy).where(sql`created_by is not null`),
  index('idx_payment_links_due').on(t.nextAt).where(sql`state = any (array['making', 'open', 'cancelling'])`),
]);

export const payments = pgTable('payments', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  invoiceId: uuid('invoice_id').notNull(),
  linkId: uuid('link_id'),
  amountPaise: bigint('amount_paise', { mode: 'number' }).notNull(),
  currency: char('currency', { length: 3 }).notNull(),
  method: text('method', { enum: ['razorpay', 'bank_transfer', 'upi', 'cash', 'cheque', 'card', 'other'] }).notNull(),
  channel: text('channel'),
  providerId: text('provider_id'),
  paidOn: date('paid_on').notNull(),
  reference: text('reference'),
  createHash: bytea('create_hash'),
  createdBy: uuid('created_by'),
  createdAt: created(),
  updatedAt: updated(),
  deletedAt: ts('deleted_at'),
}, (t) => [
  foreignKey({ name: 'payments_workspace_id_fkey', columns: [t.workspaceId], foreignColumns: [workspaces.id] }).onDelete('restrict'),
  unique('uq_payments_ws_id').on(t.workspaceId, t.id),
  unique('uq_payments_provider').on(t.workspaceId, t.providerId),
  foreignKey({ name: 'fk_payments_invoice', columns: [t.workspaceId, t.invoiceId], foreignColumns: [invoices.workspaceId, invoices.id] }).onDelete('restrict'),
  foreignKey({ name: 'fk_payments_link', columns: [t.workspaceId, t.linkId], foreignColumns: [paymentLinks.workspaceId, paymentLinks.id] }).onDelete('restrict'),
  // "on delete set null (created_by)" in the migration, which Drizzle cannot express.
  foreignKey({ name: 'fk_payments_creator', columns: [t.workspaceId, t.createdBy], foreignColumns: [memberships.workspaceId, memberships.userId] }),
  check('payments_amount_paise_check', sql`amount_paise > 0 and amount_paise <= '9007199254740991'::bigint`),
  check('payments_currency_check', sql`currency ~ '^[A-Z]{3}$'`),
  check('payments_method_check', sql`method = any (array['razorpay', 'bank_transfer', 'upi', 'cash', 'cheque', 'card', 'other'])`),
  check('payments_channel_check', sql`char_length(channel) <= 40`),
  check('payments_provider_id_check', sql`char_length(provider_id) >= 1 and char_length(provider_id) <= 60`),
  check('payments_paid_on_check', sql`paid_on >= '2000-01-01'::date and paid_on < '2100-01-01'::date`),
  check('payments_reference_check', sql`btrim(reference) <> '' and char_length(reference) <= 100`),
  check('payments_create_hash_check', sql`octet_length(create_hash) = 32`),
  check('ck_payments_provider', sql`(method = 'razorpay') = (provider_id is not null)`),
  check('ck_payments_manual', sql`(method = 'razorpay') = (create_hash is null)`),
  check('ck_payments_deleted', sql`deleted_at is null or method <> 'razorpay'`),
  index('idx_payments_ws_day').on(t.workspaceId, t.paidOn.desc(), t.id.desc()).where(sql`deleted_at is null`),
  index('idx_payments_invoice').on(t.workspaceId, t.invoiceId),
  index('idx_payments_link').on(t.workspaceId, t.linkId).where(sql`link_id is not null`),
  index('idx_payments_creator').on(t.workspaceId, t.createdBy).where(sql`created_by is not null`),
]);

/** Refunds told before their payment; only database functions use them. */
export const paymentRefundsEarly = pgTable('payment_refunds_early', {
  workspaceId: uuid('workspace_id').notNull(),
  accountId: uuid('account_id').notNull(),
  providerId: text('provider_id').notNull(),
  paymentProviderId: text('payment_provider_id').notNull(),
  amountPaise: bigint('amount_paise', { mode: 'number' }).notNull(),
  refundedAt: ts('refunded_at').notNull(),
  createdAt: created(),
}, (t) => [
  primaryKey({ name: 'uq_payment_refunds_early', columns: [t.accountId, t.providerId] }),
  foreignKey({ name: 'payment_refunds_early_workspace_id_fkey', columns: [t.workspaceId], foreignColumns: [workspaces.id] }).onDelete('restrict'),
  check('payment_refunds_early_provider_id_check', sql`char_length(provider_id) >= 1 and char_length(provider_id) <= 60`),
  check('payment_refunds_early_payment_provider_id_check', sql`char_length(payment_provider_id) >= 1 and char_length(payment_provider_id) <= 60`),
  check('payment_refunds_early_amount_paise_check', sql`amount_paise > 0`),
  index('idx_payment_refunds_early_payment').on(t.workspaceId, t.paymentProviderId),
  index('idx_payment_refunds_early_created').on(t.createdAt),
]);

export const paymentRefunds = pgTable('payment_refunds', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  paymentId: uuid('payment_id').notNull(),
  amountPaise: bigint('amount_paise', { mode: 'number' }).notNull(),
  providerId: text('provider_id'),
  refundedOn: date('refunded_on').notNull(),
  verified: boolean('verified').notNull().default(false),
  createdBy: uuid('created_by'),
  createdAt: created(),
}, (t) => [
  foreignKey({ name: 'payment_refunds_workspace_id_fkey', columns: [t.workspaceId], foreignColumns: [workspaces.id] }).onDelete('restrict'),
  unique('uq_payment_refunds_ws_id').on(t.workspaceId, t.id),
  unique('uq_payment_refunds_provider').on(t.workspaceId, t.providerId),
  foreignKey({ name: 'fk_payment_refunds_payment', columns: [t.workspaceId, t.paymentId], foreignColumns: [payments.workspaceId, payments.id] }).onDelete('restrict'),
  // "on delete set null (created_by)" in the migration, which Drizzle cannot express.
  foreignKey({ name: 'fk_payment_refunds_creator', columns: [t.workspaceId, t.createdBy], foreignColumns: [memberships.workspaceId, memberships.userId] }),
  check('payment_refunds_amount_paise_check', sql`amount_paise > 0`),
  check('payment_refunds_provider_id_check', sql`char_length(provider_id) >= 1 and char_length(provider_id) <= 60`),
  check('payment_refunds_refunded_on_check', sql`refunded_on >= '2000-01-01'::date and refunded_on < '2100-01-01'::date`),
  index('idx_payment_refunds_payment').on(t.workspaceId, t.paymentId),
  index('idx_payment_refunds_creator').on(t.workspaceId, t.createdBy).where(sql`created_by is not null`),
]);

// What the product costs (migration 0056).
const PLAN_KEYS = ['free', 'starter', 'growth', 'pro', 'agency'] as const;
const PERIODS = ['monthly', 'yearly'] as const;
const GATEWAYS = ['razorpay', 'stripe'] as const;
const periodCheck = sql`period = any (array['monthly', 'yearly'])`;
const gatewayCheck = sql`gateway = any (array['razorpay', 'stripe'])`;
const gatewayIdCheck = sql`gateway_id ~ '^[A-Za-z0-9_]{1,100}$'`;
const payUrlCheck = sql`pay_url ~ '^https://' and char_length(pay_url) <= 1000`;

export const plans = pgTable('plans', {
  key: text('key', { enum: PLAN_KEYS }).primaryKey(),
  position: integer('position').notNull().unique('plans_position_key'),
  monthlyPaise: bigint('monthly_paise', { mode: 'number' }).notNull(),
  yearlyPaise: bigint('yearly_paise', { mode: 'number' }).notNull(),
  seats: integer('seats').notNull(),
  contacts: integer('contacts').notNull(),
  workflows: integer('workflows'),
  portalClients: integer('portal_clients'),
  workspaces: integer('workspaces').notNull(),
}, () => [
  check('plans_key_check', sql`key = any (array['free', 'starter', 'growth', 'pro', 'agency'])`),
  check('plans_monthly_paise_check', sql`monthly_paise >= 0`),
  check('plans_yearly_paise_check', sql`yearly_paise >= 0`),
  check('plans_seats_check', sql`seats > 0`),
  check('plans_contacts_check', sql`contacts > 0`),
  check('plans_workflows_check', sql`workflows >= 0`),
  check('plans_portal_clients_check', sql`portal_clients >= 0`),
  check('plans_workspaces_check', sql`workspaces > 0`),
]);

export const billingState = pgTable('billing_state', {
  onlyOne: boolean('only_one').primaryKey().default(true),
  enforcedUntil: ts('enforced_until'),
  refusedAt: ts('refused_at'),
  keyId: text('key_id'),
}, () => [check('billing_state_only_one_check', sql`only_one`)]);

export const subscriptions = pgTable('subscriptions', {
  id: uuid('id').primaryKey(),
  agencyId: uuid('agency_id').notNull(),
  plan: text('plan', { enum: PLAN_KEYS }).notNull(),
  period: text('period', { enum: PERIODS }).notNull(),
  gateway: text('gateway', { enum: GATEWAYS }).notNull(),
  gatewayId: text('gateway_id'),
  status: text('status', { enum: ['made', 'active', 'past_due', 'ended'] }).notNull().default('made'),
  payUrl: text('pay_url'),
  currentEnd: ts('current_end'),
  ends: boolean('ends').notNull().default(false),
  startedAt: ts('started_at'),
  kept: boolean('kept').notNull().default(false),
  nextPlan: text('next_plan', { enum: PLAN_KEYS }),
  nextPeriod: text('next_period', { enum: PERIODS }),
  syncedAt: ts('synced_at').notNull().defaultNow(),
  checkedAt: ts('checked_at').notNull().defaultNow(),
  createdBy: uuid('created_by').notNull(),
  createdAt: created(),
  updatedAt: updated(),
}, (t) => [
  foreignKey({ name: 'subscriptions_agency_id_fkey', columns: [t.agencyId], foreignColumns: [agencies.id] }).onDelete('restrict'),
  foreignKey({ name: 'subscriptions_created_by_fkey', columns: [t.createdBy], foreignColumns: [users.id] }).onDelete('restrict'),
  foreignKey({ name: 'subscriptions_plan_fkey', columns: [t.plan], foreignColumns: [plans.key] }),
  foreignKey({ name: 'subscriptions_next_plan_fkey', columns: [t.nextPlan], foreignColumns: [plans.key] }),
  unique('uq_subscriptions_gateway').on(t.gateway, t.gatewayId),
  unique('uq_subscriptions_agency_id').on(t.agencyId, t.id),
  index('idx_subscriptions_agency').on(t.agencyId, t.createdAt.desc()),
  index('idx_subscriptions_creator').on(t.createdBy),
  index('idx_subscriptions_check').on(t.checkedAt).where(sql`status <> 'ended' and gateway_id is not null`),
  check('subscriptions_plan_check', sql`plan <> 'free'`),
  check('subscriptions_period_check', periodCheck),
  check('subscriptions_gateway_check', gatewayCheck),
  check('subscriptions_gateway_id_check', gatewayIdCheck),
  check('subscriptions_status_check', sql`status = any (array['made', 'active', 'past_due', 'ended'])`),
  check('subscriptions_pay_url_check', payUrlCheck),
  check('subscriptions_next_period_check', sql`next_period = any (array['monthly', 'yearly'])`),
  check('ck_subscriptions_next', sql`(next_plan is null) = (next_period is null)`),
  check('ck_subscriptions_started', sql`status = any (array['made', 'ended']) or started_at is not null`),
  check('ck_subscriptions_known', sql`status = 'made' or gateway_id is not null`),
]);

export const gatewayPlans = pgTable('gateway_plans', {
  keyId: text('key_id').notNull(),
  plan: text('plan', { enum: PLAN_KEYS }).notNull(),
  period: text('period', { enum: PERIODS }).notNull(),
  amountPaise: bigint('amount_paise', { mode: 'number' }).notNull(),
  gatewayId: text('gateway_id').notNull(),
}, (t) => [
  primaryKey({ name: 'gateway_plans_pkey', columns: [t.keyId, t.plan, t.period, t.amountPaise] }),
  foreignKey({ name: 'gateway_plans_plan_fkey', columns: [t.plan], foreignColumns: [plans.key] }),
  check('gateway_plans_key_id_check', sql`key_id ~ '^[A-Za-z0-9_]{1,100}$'`),
  check('gateway_plans_period_check', periodCheck),
  check('gateway_plans_amount_paise_check', sql`amount_paise > 0`),
  check('gateway_plans_gateway_id_check', gatewayIdCheck),
]);

export const wallets = pgTable('wallets', {
  agencyId: uuid('agency_id').primaryKey(),
  balancePaise: bigint('balance_paise', { mode: 'number' }).notNull().default(0),
  capPaise: bigint('cap_paise', { mode: 'number' }),
  lowPaise: bigint('low_paise', { mode: 'number' }).notNull().default(10000),
  lowToldAt: ts('low_told_at'),
  updatedAt: updated(),
}, (t) => [
  foreignKey({ name: 'wallets_agency_id_fkey', columns: [t.agencyId], foreignColumns: [agencies.id] }).onDelete('restrict'),
  check('wallets_balance_paise_check', sql`balance_paise >= 0`),
  check('wallets_cap_paise_check', sql`cap_paise >= 0 and cap_paise <= 100000000`),
  check('wallets_low_paise_check', sql`low_paise >= 0 and low_paise <= 100000000`),
]);

export const creditLedger = pgTable('credit_ledger', {
  id: uuid('id').primaryKey(),
  agencyId: uuid('agency_id').notNull(),
  workspaceId: uuid('workspace_id'),
  reason: text('reason', { enum: ['top_up', 'whatsapp', 'sms', 'email', 'ai', 'returned', 'refund'] }).notNull(),
  quantity: integer('quantity').notNull().default(1),
  deltaPaise: bigint('delta_paise', { mode: 'number' }).notNull(),
  balanceAfterPaise: bigint('balance_after_paise', { mode: 'number' }).notNull(),
  ref: text('ref').notNull(),
  createdAt: created(),
}, (t) => [
  foreignKey({ name: 'credit_ledger_agency_id_fkey', columns: [t.agencyId], foreignColumns: [agencies.id] }).onDelete('restrict'),
  unique('uq_credit_ledger_ref').on(t.agencyId, t.reason, t.ref),
  index('idx_credit_ledger_agency').on(t.agencyId, t.createdAt.desc(), t.id.desc()),
  index('idx_credit_ledger_ref').on(t.reason, t.ref),
  check('credit_ledger_reason_check', sql`reason = any (array['top_up', 'whatsapp', 'sms', 'email', 'ai', 'returned', 'refund'])`),
  check('credit_ledger_quantity_check', sql`quantity > 0`),
  check('credit_ledger_delta_paise_check', sql`delta_paise <> 0`),
  check('credit_ledger_balance_after_paise_check', sql`balance_after_paise >= 0`),
  check('credit_ledger_ref_check', sql`ref <> '' and char_length(ref) <= 220`),
  check('ck_credit_ledger_way', sql`(reason = any (array['top_up', 'returned'])) = (delta_paise > 0)`),
]);

export const walletTopUps = pgTable('wallet_top_ups', {
  id: uuid('id').primaryKey(),
  agencyId: uuid('agency_id').notNull(),
  amountPaise: bigint('amount_paise', { mode: 'number' }).notNull(),
  gateway: text('gateway', { enum: GATEWAYS }).notNull(),
  gatewayId: text('gateway_id'),
  payUrl: text('pay_url'),
  paidAt: ts('paid_at'),
  closedAt: ts('closed_at'),
  checkedAt: ts('checked_at').notNull().defaultNow(),
  createdBy: uuid('created_by').notNull(),
  createdAt: created(),
}, (t) => [
  foreignKey({ name: 'wallet_top_ups_agency_id_fkey', columns: [t.agencyId], foreignColumns: [agencies.id] }).onDelete('restrict'),
  foreignKey({ name: 'wallet_top_ups_created_by_fkey', columns: [t.createdBy], foreignColumns: [users.id] }).onDelete('restrict'),
  unique('uq_wallet_top_ups_gateway').on(t.gateway, t.gatewayId),
  index('idx_wallet_top_ups_agency').on(t.agencyId, t.createdAt.desc()),
  index('idx_wallet_top_ups_creator').on(t.createdBy),
  index('idx_wallet_top_ups_due').on(t.checkedAt).where(sql`paid_at is null and closed_at is null and gateway_id is not null`),
  check('wallet_top_ups_amount_paise_check', sql`amount_paise >= 10000 and amount_paise <= 10000000`),
  check('wallet_top_ups_gateway_check', gatewayCheck),
  check('wallet_top_ups_gateway_id_check', gatewayIdCheck),
  check('wallet_top_ups_pay_url_check', payUrlCheck),
]);

export const billingCharges = pgTable('billing_charges', {
  id: uuid('id').primaryKey(),
  agencyId: uuid('agency_id').notNull(),
  kind: text('kind', { enum: ['plan', 'top_up'] }).notNull(),
  about: text('about').notNull(),
  gateway: text('gateway', { enum: GATEWAYS }).notNull(),
  paymentId: text('payment_id').notNull(),
  currency: char('currency', { length: 3 }).notNull().default('INR'),
  amountPaise: bigint('amount_paise', { mode: 'number' }).notNull(),
  refundedPaise: bigint('refunded_paise', { mode: 'number' }).notNull().default(0),
  fy: integer('fy').notNull(),
  seq: integer('seq').notNull(),
  buyer: jsonb('buyer').$type<{ name: string; gstin: string | null; address: Record<string, string>; email: string | null }>().notNull(),
  seller: jsonb('seller').$type<{ name?: string; gstin?: string; address?: string }>().notNull(),
  paidAt: ts('paid_at').notNull(),
  createdAt: created(),
}, (t) => [
  foreignKey({ name: 'billing_charges_agency_id_fkey', columns: [t.agencyId], foreignColumns: [agencies.id] }).onDelete('restrict'),
  unique('uq_billing_charges_payment').on(t.gateway, t.paymentId),
  unique('uq_billing_charges_number').on(t.fy, t.seq),
  index('idx_billing_charges_agency').on(t.agencyId, t.paidAt.desc(), t.id.desc()),
  check('billing_charges_kind_check', sql`kind = any (array['plan', 'top_up'])`),
  check('billing_charges_about_check', sql`about <> '' and char_length(about) <= 200`),
  check('billing_charges_gateway_check', gatewayCheck),
  check('billing_charges_payment_id_check', sql`payment_id ~ '^[A-Za-z0-9_]{1,100}$'`),
  check('billing_charges_currency_check', sql`currency ~ '^[A-Z]{3}$'`),
  check('billing_charges_amount_paise_check', sql`amount_paise > 0`),
  check('billing_charges_refunded_paise_check', sql`refunded_paise >= 0`),
  check('billing_charges_fy_check', sql`fy >= 2020 and fy <= 2100`),
  check('billing_charges_seq_check', sql`seq > 0`),
  check('billing_charges_buyer_check', sql`jsonb_typeof(buyer) = 'object'`),
  check('billing_charges_seller_check', sql`jsonb_typeof(seller) = 'object'`),
  check('ck_billing_charges_refund', sql`refunded_paise <= amount_paise`),
]);

/** Someone's Google account in one workspace (migration 0058); the token is sealed. */
export const googleAccounts = pgTable('google_accounts', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  userId: uuid('user_id').notNull(),
  email: citext('email').notNull(),
  refreshToken: bytea('refresh_token').notNull(),
  calendar: boolean('calendar').notNull().default(true),
  broken: boolean('broken').notNull().default(false),
  busyAt: ts('busy_at'),
  busyUntil: ts('busy_until'),
  checkingAt: ts('checking_at'),
  createdAt: created(),
  updatedAt: updated(),
  mail: boolean('mail').notNull().default(false),
  mailAll: boolean('mail_all').notNull().default(false),
  mailHistory: text('mail_history'),
  mailPage: text('mail_page'),
  mailLease: integer('mail_lease').notNull().default(0),
  mailTries: integer('mail_tries').notNull().default(0),
  mailNextAt: ts('mail_next_at').notNull().defaultNow(),
  mailAt: ts('mail_at'),
}, (t) => [
  check('google_accounts_mail_history_check', sql`mail_history ~ '^[0-9]{1,20}$'`),
  check('google_accounts_mail_page_check', sql`char_length(mail_page) <= 500`),
  check('google_accounts_mail_lease_check', sql`mail_lease >= 0`),
  check('google_accounts_mail_tries_check', sql`mail_tries >= 0`),
  check('ck_google_accounts_use', sql`calendar or mail`),
  index('idx_google_accounts_mail').on(t.mailNextAt).where(sql`mail and not broken`),
  unique('uq_google_accounts_ws_id').on(t.workspaceId, t.id),
  unique('uq_google_accounts_user').on(t.workspaceId, t.userId),
  foreignKey({ name: 'google_accounts_workspace_id_fkey', columns: [t.workspaceId], foreignColumns: [workspaces.id] }).onDelete('restrict'),
  foreignKey({ name: 'fk_google_accounts_user', columns: [t.workspaceId, t.userId], foreignColumns: [memberships.workspaceId, memberships.userId] }).onDelete('cascade'),
  check('google_accounts_email_check', sql`char_length(email::text) >= 3 and char_length(email::text) <= 254`),
  check('google_accounts_refresh_token_check', sql`octet_length(refresh_token) >= 29 and octet_length(refresh_token) <= 2100`),
]);

/** When that calendar is taken, as last read. */
export const calendarBusy = pgTable('calendar_busy', {
  workspaceId: uuid('workspace_id').notNull(),
  accountId: uuid('account_id').notNull(),
  startsAt: ts('starts_at').notNull(),
  endsAt: ts('ends_at').notNull(),
}, (t) => [
  primaryKey({ name: 'calendar_busy_pkey', columns: [t.accountId, t.startsAt] }),
  foreignKey({ name: 'calendar_busy_workspace_id_fkey', columns: [t.workspaceId], foreignColumns: [workspaces.id] }).onDelete('restrict'),
  foreignKey({ name: 'fk_calendar_busy_account', columns: [t.workspaceId, t.accountId], foreignColumns: [googleAccounts.workspaceId, googleAccounts.id] }).onDelete('cascade'),
  check('ck_calendar_busy_span', sql`ends_at > starts_at`),
  index('idx_calendar_busy_account').on(t.workspaceId, t.accountId, t.endsAt),
]);

/** Meetings to write to a calendar; the worker works through them. */
export const calendarEvents = pgTable('calendar_events', {
  workspaceId: uuid('workspace_id').notNull(),
  bookingId: uuid('booking_id').notNull(),
  accountId: uuid('account_id').notNull(),
  due: boolean('due').notNull().default(true),
  there: boolean('there').notNull().default(false),
  lease: integer('lease').notNull().default(0),
  tries: integer('tries').notNull().default(0),
  nextAt: ts('next_at').notNull().defaultNow(),
  createdAt: created(),
}, (t) => [
  primaryKey({ name: 'calendar_events_pkey', columns: [t.bookingId, t.accountId] }),
  foreignKey({ name: 'calendar_events_workspace_id_fkey', columns: [t.workspaceId], foreignColumns: [workspaces.id] }).onDelete('restrict'),
  foreignKey({ name: 'fk_calendar_events_booking', columns: [t.workspaceId, t.bookingId], foreignColumns: [bookings.workspaceId, bookings.id] }).onDelete('cascade'),
  foreignKey({ name: 'fk_calendar_events_account', columns: [t.workspaceId, t.accountId], foreignColumns: [googleAccounts.workspaceId, googleAccounts.id] }).onDelete('cascade'),
  check('calendar_events_lease_check', sql`lease >= 0`),
  check('calendar_events_tries_check', sql`tries >= 0`),
  index('idx_calendar_events_due').on(t.nextAt).where(sql`due`),
  index('idx_calendar_events_booking').on(t.workspaceId, t.bookingId),
  index('idx_calendar_events_account').on(t.workspaceId, t.accountId),
]);

/** Meetings to take out of a calendar that is no longer connected; app_user cannot see them. */
export const calendarLeftovers = pgTable('calendar_leftovers', {
  workspaceId: uuid('workspace_id').notNull(),
  bookingId: uuid('booking_id').notNull(),
  accountId: uuid('account_id').notNull(),
  userId: uuid('user_id').notNull(),
  email: citext('email').notNull(),
  refreshToken: bytea('refresh_token').notNull(),
  meetUrl: text('meet_url'),
  lease: integer('lease').notNull().default(0),
  nextAt: ts('next_at').notNull().defaultNow(),
  createdAt: created(),
}, (t) => [
  primaryKey({ name: 'calendar_leftovers_pkey', columns: [t.bookingId, t.accountId] }),
  foreignKey({ name: 'calendar_leftovers_workspace_id_fkey', columns: [t.workspaceId], foreignColumns: [workspaces.id] }).onDelete('restrict'),
  foreignKey({ name: 'fk_calendar_leftovers_booking', columns: [t.workspaceId, t.bookingId], foreignColumns: [bookings.workspaceId, bookings.id] }).onDelete('cascade'),
  check('calendar_leftovers_email_check', sql`char_length(email::text) >= 3 and char_length(email::text) <= 254`),
  check('calendar_leftovers_refresh_token_check', sql`octet_length(refresh_token) >= 29 and octet_length(refresh_token) <= 2100`),
  check('calendar_leftovers_meet_url_check', sql`meet_url ~ '^https://meet\\.google\\.com/' and char_length(meet_url) <= 300`),
  check('calendar_leftovers_lease_check', sql`lease >= 0`),
  index('idx_calendar_leftovers_due').on(t.nextAt),
  index('idx_calendar_leftovers_booking').on(t.workspaceId, t.bookingId),
  index('idx_calendar_leftovers_account').on(t.accountId),
]);

/** What a worker is asking of another service right now with an account someone connected. Neither the account nor the item is a link: they can be gone meanwhile. */
export const accountCalls = pgTable('account_calls', {
  id: uuid('id').primaryKey().defaultRandom(),
  workspaceId: uuid('workspace_id').notNull(),
  accountId: uuid('account_id').notNull(),
  itemId: uuid('item_id').notNull(),
  kind: text('kind').notNull(),
  claim: text('claim').notNull(),
  until: ts('until').notNull(),
  createdAt: created(),
}, (t) => [
  foreignKey({ name: 'account_calls_workspace_id_fkey', columns: [t.workspaceId], foreignColumns: [workspaces.id] }).onDelete('restrict'),
  check('account_calls_kind_check', sql`kind = any (array['calendar', 'busy', 'mail', 'read', 'whatsapp'])`),
  unique('uq_account_calls_ws_id').on(t.workspaceId, t.id),
  check('account_calls_claim_check', sql`char_length(claim) >= 1 and char_length(claim) <= 60`),
  unique('uq_account_calls_try').on(t.accountId, t.itemId, t.kind, t.claim),
  index('idx_account_calls_until').on(t.workspaceId, t.until),
]);

/** The address a workspace's mail is forwarded to. */
export const mailAddresses = pgTable('mail_addresses', {
  workspaceId: uuid('workspace_id').primaryKey(),
  local: text('local').notNull(),
  createdAt: created(),
}, (t) => [
  foreignKey({ name: 'mail_addresses_workspace_id_fkey', columns: [t.workspaceId], foreignColumns: [workspaces.id] }).onDelete('restrict'),
  unique('uq_mail_addresses_local').on(t.local),
  check('mail_addresses_local_check', sql`local ~ '^[a-z0-9]{12,32}$'`),
]);

/** Answers kept to be used again. fk_saved_replies_creator clears only created_by. */
export const savedReplies = pgTable('saved_replies', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  name: text('name').notNull(),
  body: text('body').notNull(),
  createHash: bytea('create_hash').notNull(),
  revision: integer('revision').notNull().default(0),
  createdBy: uuid('created_by'),
  deletedAt: ts('deleted_at'),
  createdAt: created(),
  updatedAt: updated(),
}, (t) => [
  foreignKey({ name: 'saved_replies_workspace_id_fkey', columns: [t.workspaceId], foreignColumns: [workspaces.id] }).onDelete('restrict'),
  foreignKey({ name: 'fk_saved_replies_creator', columns: [t.workspaceId, t.createdBy], foreignColumns: [memberships.workspaceId, memberships.userId] }),
  unique('uq_saved_replies_ws_id').on(t.workspaceId, t.id),
  check('saved_replies_name_check', sql`btrim(name) = name and name <> '' and char_length(name) <= 100`),
  check('saved_replies_body_check', sql`btrim(body) <> '' and char_length(body) <= 5000`),
  check('saved_replies_create_hash_check', sql`octet_length(create_hash) = 32`),
  check('saved_replies_revision_check', sql`revision >= 0`),
  uniqueIndex('uq_saved_replies_name').on(t.workspaceId, sql`lower(name)`).where(sql`deleted_at is null`),
  index('idx_saved_replies_creator').on(t.workspaceId, t.createdBy),
]);

/** One row: whether mail for workspaces really gets here. */
export const mailIntake = pgTable('mail_intake', {
  onlyOne: boolean('only_one').primaryKey().default(true),
  setup: text('setup').notNull().default(''),
  domain: text('domain').notNull().default(''),
  local: text('local'),
  object: text('object'),
  askedAt: ts('asked_at'),
  provenUntil: ts('proven_until'),
}, () => [
  check('mail_intake_only_one_check', sql`only_one`),
  check('mail_intake_setup_check', sql`char_length(setup) <= 400`),
  check('mail_intake_domain_check', sql`char_length(domain) <= 190`),
  check('mail_intake_local_check', sql`local ~ '^[a-z0-9]{32}$'`),
  check('mail_intake_object_check', sql`char_length(object) >= 1 and char_length(object) <= 1024`),
]);

/** News from other services that the worker still has to read. */
export const channelEvents = pgTable('channel_events', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  kind: text('kind', { enum: ['ses', 'whatsapp'] }).notNull(),
  key: text('key').notNull(),
  payload: jsonb('payload').notNull(),
  lease: integer('lease').notNull().default(0),
  nextAt: ts('next_at').notNull().defaultNow(),
  createdAt: created(),
}, (t) => [
  foreignKey({ name: 'channel_events_workspace_id_fkey', columns: [t.workspaceId], foreignColumns: [workspaces.id] }).onDelete('restrict'),
  unique('uq_channel_events_ws_id').on(t.workspaceId, t.id),
  unique('uq_channel_events_key').on(t.workspaceId, t.kind, t.key),
  check('channel_events_kind_check', sql`kind = any (array['ses', 'whatsapp'])`),
  check('channel_events_key_check', sql`char_length(key) >= 1 and char_length(key) <= 300`),
  check('channel_events_payload_check', sql`jsonb_typeof(payload) = 'object' and char_length(payload::text) <= 200000`),
  check('channel_events_lease_check', sql`lease >= 0`),
  index('idx_channel_events_due').on(t.kind, t.nextAt),
]);

export const whatsappAccounts = pgTable('whatsapp_accounts', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  wabaId: text('waba_id').notNull(),
  numberId: text('number_id').notNull(),
  phone: text('phone').notNull(),
  name: text('name').notNull(),
  secret: bytea('secret').notNull(),
  quality: text('quality', { enum: ['green', 'yellow', 'red'] }),
  broken: boolean('broken').notNull().default(false),
  createdBy: uuid('created_by'),
  syncedAt: ts('synced_at'),
  syncNextAt: ts('sync_next_at').notNull().defaultNow(),
  syncLease: integer('sync_lease').notNull().default(0),
  createdAt: created(),
  updatedAt: updated(),
}, (t) => [
  foreignKey({ name: 'whatsapp_accounts_workspace_id_fkey', columns: [t.workspaceId], foreignColumns: [workspaces.id] }).onDelete('restrict'),
  // "on delete set null (created_by)" in the migration, which Drizzle cannot express.
  foreignKey({ name: 'fk_whatsapp_accounts_creator', columns: [t.workspaceId, t.createdBy], foreignColumns: [memberships.workspaceId, memberships.userId] }),
  unique('uq_whatsapp_accounts_ws_id').on(t.workspaceId, t.id),
  unique('uq_whatsapp_accounts_ws').on(t.workspaceId),
  unique('uq_whatsapp_accounts_number').on(t.numberId),
  check('whatsapp_accounts_waba_id_check', sql`waba_id ~ '^[0-9]{5,30}$'`),
  check('whatsapp_accounts_number_id_check', sql`number_id ~ '^[0-9]{5,30}$'`),
  check('whatsapp_accounts_phone_check', sql`phone ~ '^\\+[1-9][0-9]{6,14}$'`),
  check('whatsapp_accounts_name_check', sql`btrim(name) <> '' and char_length(name) <= 200`),
  check('whatsapp_accounts_secret_check', sql`octet_length(secret) >= 29 and octet_length(secret) <= 4096`),
  check('whatsapp_accounts_quality_check', sql`quality = any (array['green', 'yellow', 'red'])`),
  check('whatsapp_accounts_sync_lease_check', sql`sync_lease >= 0`),
  index('idx_whatsapp_accounts_creator').on(t.workspaceId, t.createdBy),
  index('idx_whatsapp_accounts_waba').on(t.wabaId),
  index('idx_whatsapp_accounts_sync').on(t.syncNextAt).where(sql`not broken`),
]);

export const whatsappTemplates = pgTable('whatsapp_templates', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  accountId: uuid('account_id').notNull(),
  metaId: text('meta_id').notNull(),
  name: text('name').notNull(),
  language: text('language').notNull(),
  category: text('category', { enum: ['marketing', 'utility', 'authentication'] }).notNull(),
  status: text('status', { enum: ['pending', 'approved', 'rejected', 'paused', 'disabled'] }).notNull(),
  reason: text('reason'),
  body: text('body').notNull(),
  footer: text('footer'),
  params: text('params').array().notNull().default([]),
  usable: boolean('usable').notNull(),
  createdAt: created(),
}, (t) => [
  foreignKey({ name: 'whatsapp_templates_workspace_id_fkey', columns: [t.workspaceId], foreignColumns: [workspaces.id] }).onDelete('restrict'),
  foreignKey({ name: 'fk_whatsapp_templates_account', columns: [t.workspaceId, t.accountId], foreignColumns: [whatsappAccounts.workspaceId, whatsappAccounts.id] }).onDelete('cascade'),
  unique('uq_whatsapp_templates_ws_id').on(t.workspaceId, t.id),
  unique('uq_whatsapp_templates_name').on(t.workspaceId, t.accountId, t.name, t.language),
  check('whatsapp_templates_meta_id_check', sql`meta_id ~ '^[0-9]{1,30}$'`),
  check('whatsapp_templates_name_check', sql`name ~ '^[a-z0-9_]+$' and char_length(name) <= 512`),
  check('whatsapp_templates_language_check', sql`language ~ '^[a-z]{2,3}(_[A-Z]{2,4})?$'`),
  check('whatsapp_templates_category_check', sql`category = any (array['marketing', 'utility', 'authentication'])`),
  check('whatsapp_templates_status_check', sql`status = any (array['pending', 'approved', 'rejected', 'paused', 'disabled'])`),
  check('whatsapp_templates_reason_check', sql`btrim(reason) <> '' and char_length(reason) <= 300`),
  check('whatsapp_templates_body_check', sql`btrim(body) <> '' and char_length(body) <= 2000`),
  check('whatsapp_templates_footer_check', sql`btrim(footer) <> '' and char_length(footer) <= 200`),
  check('whatsapp_templates_params_check', sql`cardinality(params) <= 20`),
]);

export const channelConsents = pgTable('channel_consents', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  channel: text('channel', { enum: ['whatsapp', 'sms'] }).notNull(),
  phone: text('phone').notNull(),
  state: text('state', { enum: ['in', 'out'] }).notNull(),
  source: text('source', { enum: ['team', 'person', 'provider'] }).notNull(),
  notedBy: uuid('noted_by'),
  updatedAt: updated(),
  createdAt: created(),
}, (t) => [
  foreignKey({ name: 'channel_consents_workspace_id_fkey', columns: [t.workspaceId], foreignColumns: [workspaces.id] }).onDelete('restrict'),
  // "on delete set null (noted_by)" in the migration, which Drizzle cannot express.
  foreignKey({ name: 'fk_channel_consents_noter', columns: [t.workspaceId, t.notedBy], foreignColumns: [memberships.workspaceId, memberships.userId] }),
  unique('uq_channel_consents_ws_id').on(t.workspaceId, t.id),
  unique('uq_channel_consents_phone').on(t.workspaceId, t.channel, t.phone),
  check('channel_consents_channel_check', sql`channel = any (array['whatsapp', 'sms'])`),
  check('channel_consents_phone_check', sql`phone ~ '^\\+[1-9][0-9]{6,14}$'`),
  check('channel_consents_state_check', sql`state = any (array['in', 'out'])`),
  check('channel_consents_source_check', sql`source = any (array['team', 'person', 'provider'])`),
  index('idx_channel_consents_noter').on(t.workspaceId, t.notedBy),
]);

export const tables = {
  whatsappAccounts, whatsappTemplates, channelConsents,
  mailAddresses, savedReplies, channelEvents, mailIntake,
  agencies, users, agencyMembers, snapshots, workspaces, bookingPages, bookings, segments, landingPages, landingVisits, memberships, invitations, sessions, apiKeys, auditLogs, companies, contacts, leads, quotes, projects, milestones, invoices,
  mfaRecoveryCodes, mfaKeyCheck, customFields, tags, contactTags, companyTags, leadTags, notes, activities,
  pipelines, stages, deals, tasks, notifications, documentLinks, forms, retainers, expenses,
  workflows, workflowVersions, workflowRuns, workflowRunSteps,
  chatWidgets, conversations, messages, conversationReads, sampleRecords, portalUsers, portalSessions, clientAnswers,
  webhooks, webhookDeliveries, pushSubscriptions, productOperator,
  emails, emailSuppressions, passwordResets, emailVerifications, files, fileRemovals, documentSettings,
  paymentAccounts, paymentLinks, payments, paymentRefunds, paymentRefundsEarly,
  plans, billingState, subscriptions, gatewayPlans, wallets, creditLedger, walletTopUps, billingCharges,
  googleAccounts, calendarBusy, calendarEvents, calendarLeftovers, accountCalls,
};
