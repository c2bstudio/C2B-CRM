import { eq, sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { companies, contacts, invitations, memberships, users } from '../src/schema.js';
import { newId } from '../src/ids.js';
import { withoutTenant, withTenant, type Db } from '../src/tenant.js';
import { createHash } from 'node:crypto';
import { seedWorkspaceWithOwner, testDb } from './helpers.js';

// Rules from migration 0010: links stay in one workspace, viewers only read,
// owners must be members, phone numbers are E.164 and unique per workspace.

async function expectDbError(work: Promise<unknown>, pattern: RegExp): Promise<void> {
  const err = await work.then(() => null, (e: unknown) => e as Error & { cause?: Error });
  expect(err, 'expected the query to fail').not.toBeNull();
  expect(`${err?.message} ${err?.cause?.message ?? ''}`).toMatch(pattern);
}

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const rows = <T>(r: unknown): T[] => ((r as { rows?: T[] }).rows ?? (r as T[]));

let db: Db;
type Seed = Awaited<ReturnType<typeof seedWorkspaceWithOwner>>;
let a: Seed;
let b: Seed;
let viewerA: string;
let memberA: string;

const as = <T>(ws: string, actor: string, fn: Parameters<typeof withTenant<T>>[2]) => withTenant(db, { workspaceId: ws, actorId: actor }, fn);

async function join(ws: string, by: string, role: 'admin' | 'member' | 'viewer'): Promise<string> {
  const id = newId();
  const email = `${role}-${id.slice(-8)}@team.test`;
  await withoutTenant(db, (tx) => tx.insert(users).values({ id, email, name: role }), { actorId: id });
  const token = `tok-${newId()}`;
  await as(ws, by, (tx) => tx.insert(invitations).values({
    id: newId(), workspaceId: ws, email, role, tokenHash: sha(token), invitedBy: by, expiresAt: new Date(Date.now() + 86_400_000),
  }));
  const [r] = await withoutTenant(db, async (tx) =>
    rows<{ status: string }>(await tx.execute(sql`select status from auth_accept_invitation(${sha(token)}, ${newId()})`)), { actorId: id });
  expect(r?.status).toBe('joined');
  return id;
}

const addCompany = (ws: string, actor: string, values: Partial<typeof companies.$inferInsert> = {}) => {
  const id = newId();
  return as(ws, actor, (tx) => tx.insert(companies).values({ id, workspaceId: ws, name: 'Acme', ...values })).then(() => id);
};
const addContact = (ws: string, actor: string, values: Partial<typeof contacts.$inferInsert> = {}) => {
  const id = newId();
  return as(ws, actor, (tx) => tx.insert(contacts).values({ id, workspaceId: ws, name: 'Asha', ...values })).then(() => id);
};

beforeAll(async () => {
  ({ db } = await testDb());
  a = await seedWorkspaceWithOwner(db, 'Alpha');
  b = await seedWorkspaceWithOwner(db, 'Beta');
  viewerA = await join(a.workspaceId, a.ownerId, 'viewer');
  memberA = await join(a.workspaceId, a.ownerId, 'member');
});

describe('roles', () => {
  it('lets a member create and change contacts and companies', async () => {
    const company = await addCompany(a.workspaceId, memberA);
    const contact = await addContact(a.workspaceId, memberA, { companyId: company });
    const changed = await as(a.workspaceId, memberA, (tx) =>
      tx.update(contacts).set({ name: 'Asha K' }).where(eq(contacts.id, contact)).returning({ id: contacts.id }));
    expect(changed).toHaveLength(1);
  });

  it('lets a viewer read but not write', async () => {
    const contact = await addContact(a.workspaceId, a.ownerId, { name: 'Read me' });
    const seen = await as(a.workspaceId, viewerA, (tx) => tx.select().from(contacts).where(eq(contacts.id, contact)));
    expect(seen).toHaveLength(1);
    await expectDbError(addContact(a.workspaceId, viewerA), /row-level security/);
    await expectDbError(addCompany(a.workspaceId, viewerA), /row-level security/);
    const changed = await as(a.workspaceId, viewerA, (tx) =>
      tx.update(contacts).set({ name: 'Changed' }).where(eq(contacts.id, contact)).returning({ id: contacts.id }));
    expect(changed).toHaveLength(0);
  });

  it('lets only owners and admins delete outright', async () => {
    const contact = await addContact(a.workspaceId, a.ownerId, { name: 'Delete me' });
    const byMember = await as(a.workspaceId, memberA, (tx) =>
      tx.delete(contacts).where(eq(contacts.id, contact)).returning({ id: contacts.id }));
    expect(byMember).toHaveLength(0);
    const byOwner = await as(a.workspaceId, a.ownerId, (tx) =>
      tx.delete(contacts).where(eq(contacts.id, contact)).returning({ id: contacts.id }));
    expect(byOwner).toHaveLength(1);
  });

  it('shows nothing to someone who is not a member, even with the workspace set', async () => {
    await addContact(a.workspaceId, a.ownerId, { name: 'Private' });
    const outsider = b.ownerId;
    const seen = await as(a.workspaceId, outsider, (tx) => tx.select().from(contacts));
    expect(seen).toHaveLength(0);
    expect(await as(a.workspaceId, outsider, (tx) => tx.select().from(companies))).toHaveLength(0);
  });
});

describe('links stay inside one workspace', () => {
  it('rejects a company from another workspace', async () => {
    const companyB = await addCompany(b.workspaceId, b.ownerId);
    await expectDbError(addContact(a.workspaceId, a.ownerId, { companyId: companyB }), /fk_contacts_company/);
  });

  it('rejects an owner who is not a member of the workspace', async () => {
    await expectDbError(addContact(a.workspaceId, a.ownerId, { ownerId: b.ownerId }), /fk_contacts_owner/);
    await expectDbError(addCompany(a.workspaceId, a.ownerId, { ownerId: b.ownerId }), /fk_companies_owner/);
  });

  it('hides another workspace\'s companies and blocks changes to them', async () => {
    const companyB = await addCompany(b.workspaceId, b.ownerId, { name: 'Beta Co' });
    const seen = await as(a.workspaceId, a.ownerId, (tx) => tx.select().from(companies).where(eq(companies.id, companyB)));
    expect(seen).toHaveLength(0);
    const changed = await as(a.workspaceId, a.ownerId, (tx) =>
      tx.update(companies).set({ name: 'Taken' }).where(eq(companies.id, companyB)).returning({ id: companies.id }));
    expect(changed).toHaveLength(0);
    await expectDbError(addCompany(a.workspaceId, a.ownerId, { workspaceId: b.workspaceId }), /row-level security/);
  });

  it('clears the owner when that member leaves, and keeps the contact', async () => {
    const leaver = await join(a.workspaceId, a.ownerId, 'member');
    const contact = await addContact(a.workspaceId, a.ownerId, { name: 'Owned', ownerId: leaver });
    const company = await addCompany(a.workspaceId, a.ownerId, { name: 'Owned Co', ownerId: leaver });
    await as(a.workspaceId, a.ownerId, (tx) => tx.delete(memberships).where(eq(memberships.userId, leaver)));
    const [c] = await as(a.workspaceId, a.ownerId, (tx) => tx.select().from(contacts).where(eq(contacts.id, contact)));
    const [co] = await as(a.workspaceId, a.ownerId, (tx) => tx.select().from(companies).where(eq(companies.id, company)));
    expect(c).toMatchObject({ ownerId: null, workspaceId: a.workspaceId });
    expect(co).toMatchObject({ ownerId: null, workspaceId: a.workspaceId });
  });

  it('clears the company when it is deleted, and keeps the contact', async () => {
    const company = await addCompany(a.workspaceId, a.ownerId, { name: 'Gone Co' });
    const contact = await addContact(a.workspaceId, a.ownerId, { name: 'Stays', companyId: company });
    await as(a.workspaceId, a.ownerId, (tx) => tx.delete(companies).where(eq(companies.id, company)));
    const [c] = await as(a.workspaceId, a.ownerId, (tx) => tx.select().from(contacts).where(eq(contacts.id, contact)));
    expect(c).toMatchObject({ companyId: null, workspaceId: a.workspaceId });
  });
});

describe('values', () => {
  it('keeps phone numbers unique per workspace among contacts that are not deleted', async () => {
    const phone = '+919800000001';
    const first = await addContact(a.workspaceId, a.ownerId, { name: 'One', phone });
    await expectDbError(addContact(a.workspaceId, a.ownerId, { name: 'Two', phone }), /uq_contacts_ws_phone/);
    await addContact(b.workspaceId, b.ownerId, { name: 'Other workspace', phone });
    await as(a.workspaceId, a.ownerId, (tx) => tx.update(contacts).set({ deletedAt: new Date() }).where(eq(contacts.id, first)));
    await addContact(a.workspaceId, a.ownerId, { name: 'After delete', phone });
  });

  it('rejects phone numbers that are not E.164, a blank name and a malformed GSTIN', async () => {
    await expectDbError(addContact(a.workspaceId, a.ownerId, { phone: '98000 00001' }), /ck_contacts_phone/);
    await expectDbError(addContact(a.workspaceId, a.ownerId, { name: '   ' }), /ck_contacts_name/);
    await expectDbError(addCompany(a.workspaceId, a.ownerId, { gstin: '27ABCDE1234F1Z' }), /companies_gstin_check/);
    await addCompany(a.workspaceId, a.ownerId, { gstin: '27ABCDE1234F1Z5' });
  });

  it('accepts only objects for custom fields and addresses', async () => {
    await expectDbError(addContact(a.workspaceId, a.ownerId, { custom: [] }), /ck_contacts_custom/);
    await expectDbError(addCompany(a.workspaceId, a.ownerId, { address: 'Mumbai' }), /companies_address_check/);
  });
});
