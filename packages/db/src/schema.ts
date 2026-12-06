/**
 * Typed mirror of migrations/*.sql for Drizzle queries. The SQL files are the
 * source of truth; test/schema-sync.test.ts checks that every column here
 * exists in the migrated database with the same name.
 */
import { sql } from 'drizzle-orm';
import { bigint, boolean, char, check, customType, inet, jsonb, pgTable, smallint, text, timestamp, unique, uuid } from 'drizzle-orm/pg-core';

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
});

export const users = pgTable('users', {
  id: uuid('id').primaryKey(),
  email: citext('email').notNull(),
  name: text('name').notNull(),
  passwordHash: text('password_hash'),
  mfaSecret: bytea('mfa_secret'),
  mfaEnabled: boolean('mfa_enabled').notNull().default(false),
  mfaLastStep: bigint('mfa_last_step', { mode: 'number' }),
  lastLoginAt: ts('last_login_at'),
  createdAt: created(),
  updatedAt: updated(),
  deletedAt: ts('deleted_at'),
});

export const agencyMembers = pgTable('agency_members', {
  id: uuid('id').primaryKey(),
  agencyId: uuid('agency_id').notNull(),
  userId: uuid('user_id').notNull(),
  role: text('role', { enum: ['owner', 'admin'] }).notNull(),
  createdAt: created(),
});

export const workspaces = pgTable('workspaces', {
  id: uuid('id').primaryKey(),
  agencyId: uuid('agency_id').notNull(),
  name: text('name').notNull(),
  slug: text('slug').notNull(),
  timezone: text('timezone').notNull().default('Asia/Kolkata'),
  locale: text('locale').notNull().default('en-IN'),
  currency: char('currency', { length: 3 }).notNull().default('INR'),
  settings: jsonb('settings').notNull().default({}),
  createdAt: created(),
  updatedAt: updated(),
  deletedAt: ts('deleted_at'),
});

export const memberships = pgTable('memberships', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  userId: uuid('user_id').notNull(),
  role: text('role', { enum: ['owner', 'admin', 'member', 'viewer'] }).notNull(),
  permissions: jsonb('permissions').notNull().default({}),
  createdAt: created(),
});

export const invitations = pgTable('invitations', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  email: citext('email').notNull(),
  role: text('role', { enum: ['admin', 'member', 'viewer'] }).notNull(),
  tokenHash: text('token_hash').notNull(),
  invitedBy: uuid('invited_by'),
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
});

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
});

export const contacts = pgTable('contacts', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  name: text('name').notNull(),
  email: citext('email'),
  phone: text('phone'),
  ownerId: uuid('owner_id'),
  source: text('source'),
  custom: jsonb('custom').notNull().default({}),
  consent: jsonb('consent').notNull().default({}),
  createdAt: created(),
  updatedAt: updated(),
  deletedAt: ts('deleted_at'),
});

export const mfaRecoveryCodes = pgTable('mfa_recovery_codes', {
  id: uuid('id').primaryKey(),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  codeHash: text('code_hash').notNull(),
  usedAt: ts('used_at'),
  createdAt: created(),
}, (t) => [unique().on(t.userId, t.codeHash)]);

/** One value sealed with MFA_ENCRYPTION_KEY; the API refuses to start with a different key. */
export const mfaKeyCheck = pgTable('mfa_key_check', {
  id: smallint('id').primaryKey(),
  sealed: bytea('sealed').notNull(),
  createdAt: created(),
}, () => [check('mfa_key_check_id_check', sql`id = 1`)]);

export const tables = {
  agencies, users, agencyMembers, workspaces, memberships, invitations, sessions, apiKeys, auditLogs, contacts,
  mfaRecoveryCodes, mfaKeyCheck,
};
