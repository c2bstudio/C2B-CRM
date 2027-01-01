import { eq, sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { contacts, invitations, leads, memberships, users } from '../src/schema.js';
import { newId } from '../src/ids.js';
import { withoutTenant, withTenant, type Db } from '../src/tenant.js';
import { createHash } from 'node:crypto';
import { seedWorkspaceWithOwner, testDb } from './helpers.js';

// Rules from migration 0015: leads follow the contact rules, and a converted
// lead points at a contact of its own workspace and says when it converted.

async function expectDbError(work: Promise<unknown>, pattern: RegExp): Promise<void> {
  const err = await work.then(() => null, (e: unknown) => e as Error & { cause?: Error });
  expect(err, 'expected the query to fail').not.toBeNull();
  expect(`${err?.message} ${err?.cause?.message ?? ''}`).toMatch(pattern);
}

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const rows = <T>(r: unknown): T[] => ((r as { rows?: T[] }).rows ?? (r as T[]));

let db: Db;
let pg: Awaited<ReturnType<typeof testDb>>['pg'];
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

const addContact = (ws: string, actor: string, values: Partial<typeof contacts.$inferInsert> = {}) => {
  const id = newId();
  return as(ws, actor, (tx) => tx.insert(contacts).values({ id, workspaceId: ws, name: 'Asha', ...values })).then(() => id);
};

beforeAll(async () => {
  ({ db, pg } = await testDb());
  a = await seedWorkspaceWithOwner(db, 'Alpha');
  b = await seedWorkspaceWithOwner(db, 'Beta');
  viewerA = await join(a.workspaceId, a.ownerId, 'viewer');
  memberA = await join(a.workspaceId, a.ownerId, 'member');
});

const addLead = (ws: string, actor: string, values: Partial<typeof leads.$inferInsert> = {}) => {
  const id = newId();
  return as(ws, actor, (tx) => tx.insert(leads).values({ id, workspaceId: ws, name: 'Ravi', ...values })).then(() => id);
};
const readLead = (id: string) => as(a.workspaceId, a.ownerId, (tx) => tx.select().from(leads).where(eq(leads.id, id))).then((r) => r[0]);

describe('roles', () => {
  it('lets a member add and change leads, and a viewer only read them', async () => {
    const lead = await addLead(a.workspaceId, memberA);
    const changed = await as(a.workspaceId, memberA, (tx) =>
      tx.update(leads).set({ status: 'contacted' }).where(eq(leads.id, lead)).returning({ id: leads.id }));
    expect(changed).toHaveLength(1);
    expect(await as(a.workspaceId, viewerA, (tx) => tx.select().from(leads).where(eq(leads.id, lead)))).toHaveLength(1);
    await expectDbError(addLead(a.workspaceId, viewerA), /row-level security/);
    const byViewer = await as(a.workspaceId, viewerA, (tx) =>
      tx.update(leads).set({ name: 'Changed' }).where(eq(leads.id, lead)).returning({ id: leads.id }));
    expect(byViewer).toHaveLength(0);
  });

  it('lets nobody delete outright, only mark as deleted', async () => {
    const lead = await addLead(a.workspaceId, a.ownerId);
    await expectDbError(as(a.workspaceId, memberA, (tx) => tx.delete(leads).where(eq(leads.id, lead)).returning({ id: leads.id })), /permission denied/);
    await expectDbError(as(a.workspaceId, a.ownerId, (tx) => tx.delete(leads).where(eq(leads.id, lead)).returning({ id: leads.id })), /permission denied/);
  });

  it('hides leads from other workspaces', async () => {
    const leadB = await addLead(b.workspaceId, b.ownerId);
    expect(await as(a.workspaceId, a.ownerId, (tx) => tx.select().from(leads).where(eq(leads.id, leadB)))).toHaveLength(0);
    await expectDbError(addLead(a.workspaceId, a.ownerId, { workspaceId: b.workspaceId }), /row-level security/);
  });
});

describe('links stay inside one workspace', () => {
  it('rejects an owner or a contact from another workspace', async () => {
    await expectDbError(addLead(a.workspaceId, a.ownerId, { ownerId: b.ownerId }), /fk_leads_owner/);
    const contactB = await addContact(b.workspaceId, b.ownerId);
    await expectDbError(addLead(a.workspaceId, a.ownerId, { contactId: contactB }), /fk_leads_contact/);
  });

  it('clears the owner when that member leaves, and the contact when it is removed', async () => {
    const leaver = await join(a.workspaceId, a.ownerId, 'member');
    const contact = await addContact(a.workspaceId, a.ownerId, { name: 'Became' });
    const lead = await addLead(a.workspaceId, a.ownerId, { ownerId: leaver, contactId: contact, status: 'converted', convertedAt: new Date() });
    await as(a.workspaceId, a.ownerId, (tx) => tx.delete(memberships).where(eq(memberships.userId, leaver)));
    await pg.query('delete from contacts where id = $1', [contact]);
    expect(await readLead(lead)).toMatchObject({ ownerId: null, contactId: null, status: 'converted' });
  });
});

describe('values', () => {
  it('accepts only the known statuses, scores from 0 to 100 and E.164 phones', async () => {
    await expectDbError(addLead(a.workspaceId, a.ownerId, { status: 'won' }), /leads_status_check/);
    await expectDbError(addLead(a.workspaceId, a.ownerId, { score: 101 }), /leads_score_check/);
    await expectDbError(addLead(a.workspaceId, a.ownerId, { phone: '98000 00001' }), /leads_phone_check/);
    await expectDbError(addLead(a.workspaceId, a.ownerId, { name: ' ' }), /leads_name_check/);
    await expectDbError(addLead(a.workspaceId, a.ownerId, { instagram: '@Name' }), /leads_instagram_check/);
    await expectDbError(addLead(a.workspaceId, a.ownerId, { linkedin: 'https://x' }), /leads_linkedin_check/);
    await expectDbError(addLead(a.workspaceId, a.ownerId, { followedUpVia: 'email' }), /ck_leads_followed_up/);
    await expectDbError(addLead(a.workspaceId, a.ownerId, { followedUpVia: 'fax', followedUpAt: new Date() }), /leads_followed_up_via_check/);
    await expectDbError(addLead(a.workspaceId, a.ownerId, { utm: [] }), /leads_utm_check/);
  });

  it('records a conversion time exactly when the lead is converted', async () => {
    await expectDbError(addLead(a.workspaceId, a.ownerId, { status: 'converted' }), /ck_leads_converted/);
    await expectDbError(addLead(a.workspaceId, a.ownerId, { convertedAt: new Date() }), /ck_leads_converted/);
  });
});
