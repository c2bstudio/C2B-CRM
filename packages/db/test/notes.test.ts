import { createHash } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { activities, auditLogs, contacts, invitations, leads, memberships, notes, users } from '../src/schema.js';
import { newId } from '../src/ids.js';
import { withoutTenant, withTenant, type Db } from '../src/tenant.js';
import { seedWorkspaceWithOwner, testDb } from './helpers.js';

// Rules from migration 0032: everyone in a workspace reads its notes, anyone who
// edits records adds them as themself, only the author edits or deletes one, a
// removed member's notes stay without an author, and no other workspace sees them.

let db: Db;
let a: Awaited<ReturnType<typeof seedWorkspaceWithOwner>>;
let b: Awaited<ReturnType<typeof seedWorkspaceWithOwner>>;
let memberA: string;
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const rows = <T>(r: unknown): T[] => ((r as { rows?: T[] }).rows ?? (r as T[]));
const as = <T>(ws: string, actor: string, fn: Parameters<typeof withTenant<T>>[2]) => withTenant(db, { workspaceId: ws, actorId: actor }, fn);
let contactA = '';
const note = (ws: string, author: string, contactId = contactA) => ({ id: newId(), workspaceId: ws, contactId, kind: 'note' as const, body: 'Called, keen', authorId: author });
const audit = (ws: string, actor: string, type: string, id: string, action: string) =>
  ({ id: newId(), workspaceId: ws, actorType: 'user' as const, actorId: actor, action, entityType: type, entityId: id, diff: { fields: ['name'], email: 'secret@x.in' } });

async function expectDbError(work: Promise<unknown>, pattern: RegExp): Promise<void> {
  const err = await work.then(() => null, (e: unknown) => e as Error & { cause?: Error });
  expect(err, 'expected the query to fail').not.toBeNull();
  expect(`${err?.message} ${err?.cause?.message ?? ''}`).toMatch(pattern);
}

beforeAll(async () => {
  ({ db } = await testDb());
  a = await seedWorkspaceWithOwner(db, 'Alpha');
  b = await seedWorkspaceWithOwner(db, 'Beta');
  memberA = newId();
  const email = 'member@notes.test';
  await withoutTenant(db, (tx) => tx.insert(users).values({ id: memberA, email, name: 'Member' }), { actorId: memberA });
  const token = `tok-${newId()}`;
  await as(a.workspaceId, a.ownerId, (tx) => tx.insert(invitations).values({
    id: newId(), workspaceId: a.workspaceId, email, role: 'member', tokenHash: sha(token), invitedBy: a.ownerId, expiresAt: new Date(Date.now() + 86_400_000),
  }));
  await withoutTenant(db, async (tx) => rows(await tx.execute(sql`select status from auth_accept_invitation(${sha(token)}, ${newId()})`)), { actorId: memberA });
  contactA = newId();
  await as(a.workspaceId, a.ownerId, (tx) => tx.insert(contacts).values({ id: contactA, workspaceId: a.workspaceId, name: 'Asha' }));
});

describe('notes', () => {
  it('only the author edits or deletes a note; everyone in the workspace reads it', async () => {
    const n = note(a.workspaceId, memberA);
    await as(a.workspaceId, memberA, (tx) => tx.insert(notes).values(n));
    expect(await as(a.workspaceId, a.ownerId, (tx) => tx.select().from(notes).where(eq(notes.id, n.id)))).toHaveLength(1);
    expect(await as(a.workspaceId, a.ownerId, (tx) => tx.update(notes).set({ body: 'Changed' }).where(eq(notes.id, n.id)).returning())).toHaveLength(0);
    expect(await as(a.workspaceId, a.ownerId, (tx) => tx.update(notes).set({ body: null, deletedAt: new Date() }).where(eq(notes.id, n.id)).returning())).toHaveLength(0);
    expect(await as(a.workspaceId, memberA, (tx) => tx.update(notes).set({ body: 'Changed' }).where(eq(notes.id, n.id)).returning())).toHaveLength(1);
    // Deleting clears the text and keeps the id; a deleted note cannot be edited back.
    expect(await as(a.workspaceId, memberA, (tx) => tx.update(notes).set({ body: null, deletedAt: new Date() }).where(eq(notes.id, n.id)).returning())).toHaveLength(1);
    expect(await as(a.workspaceId, memberA, (tx) => tx.update(notes).set({ body: 'Back', deletedAt: null }).where(eq(notes.id, n.id)).returning())).toHaveLength(0);
    await expectDbError(as(a.workspaceId, memberA, (tx) => tx.delete(notes).where(eq(notes.id, n.id))), /permission denied/);
  });

  it('nobody adds a note in someone else\'s name, and other workspaces see none', async () => {
    await expectDbError(as(a.workspaceId, memberA, (tx) => tx.insert(notes).values(note(a.workspaceId, a.ownerId))), /row-level security/);
    await expectDbError(as(b.workspaceId, b.ownerId, (tx) => tx.insert(notes).values(note(a.workspaceId, b.ownerId))), /row-level security/);
    // A record in another workspace cannot be pointed at.
    await expectDbError(as(b.workspaceId, b.ownerId, (tx) => tx.insert(notes).values(note(b.workspaceId, b.ownerId))), /fk_notes_contact|foreign key/);
    const n = note(a.workspaceId, a.ownerId);
    await as(a.workspaceId, a.ownerId, (tx) => tx.insert(notes).values(n));
    expect(await as(b.workspaceId, b.ownerId, (tx) => tx.select().from(notes).where(eq(notes.id, n.id)))).toHaveLength(0);
  });

  it('rejects an empty body, and keeps a removed member\'s notes without an author', async () => {
    await expectDbError(as(a.workspaceId, a.ownerId, (tx) => tx.insert(notes).values({ ...note(a.workspaceId, a.ownerId), body: '  ' })), /notes_body_check/);
    const n = note(a.workspaceId, memberA);
    await as(a.workspaceId, memberA, (tx) => tx.insert(notes).values(n));
    await as(a.workspaceId, a.ownerId, (tx) => tx.delete(memberships).where(eq(memberships.userId, memberA)));
    const [kept] = await as(a.workspaceId, a.ownerId, (tx) => tx.select().from(notes).where(eq(notes.id, n.id)));
    expect(kept?.authorId).toBeNull();
  });

  it('copies each audit entry about a record into its history once, field names only', async () => {
    const lead = { id: newId(), workspaceId: a.workspaceId, name: 'Lead for Asha', contactId: contactA };
    await as(a.workspaceId, a.ownerId, async (tx) => {
      await tx.insert(leads).values(lead);
      await tx.insert(auditLogs).values([audit(a.workspaceId, a.ownerId, 'contact', contactA, 'contact.updated'), audit(a.workspaceId, a.ownerId, 'lead', lead.id, 'lead.created'),
        audit(a.workspaceId, a.ownerId, 'user', a.ownerId, 'auth.sign_in')]);
    });
    const got = await as(a.workspaceId, a.ownerId, (tx) => tx.select().from(activities).where(eq(activities.contactId, contactA)));
    expect(got.map((g) => g.action)).toEqual(['contact.updated']);
    const [leadAct] = await as(a.workspaceId, a.ownerId, (tx) => tx.select().from(activities).where(eq(activities.leadId, lead.id)));
    expect(leadAct).toMatchObject({ action: 'lead.created', contactId: null, fields: ['name'] });
    expect(JSON.stringify([got, leadAct])).not.toContain('secret@x.in');
    expect(await as(b.workspaceId, b.ownerId, (tx) => tx.select().from(activities).where(eq(activities.contactId, contactA)))).toHaveLength(0);
    // Append-only.
    await expectDbError(as(a.workspaceId, a.ownerId, (tx) => tx.delete(activities).where(eq(activities.contactId, contactA))), /permission denied/);
  });

  it('a quote\'s history belongs to the quote, so erasing a former contact keeps it', async () => {
    const quoteId = newId();
    await as(a.workspaceId, a.ownerId, (tx) => tx.insert(auditLogs).values(audit(a.workspaceId, a.ownerId, 'quote', quoteId, 'quote.created')));
    const [q] = await as(a.workspaceId, a.ownerId, (tx) => tx.select().from(activities).where(eq(activities.subjectId, quoteId)));
    expect(q).toMatchObject({ subjectType: 'quote', contactId: null, companyId: null, leadId: null });
  });

  it('erasing a contact erases its notes and history', async () => {
    const c = newId();
    await as(a.workspaceId, a.ownerId, async (tx) => {
      await tx.insert(contacts).values({ id: c, workspaceId: a.workspaceId, name: 'To erase' });
      await tx.insert(auditLogs).values(audit(a.workspaceId, a.ownerId, 'contact', c, 'contact.created'));
    });
    await as(a.workspaceId, a.ownerId, (tx) => tx.insert(notes).values(note(a.workspaceId, a.ownerId, c)));
    expect(await as(a.workspaceId, a.ownerId, (tx) => tx.delete(contacts).where(eq(contacts.id, c)).returning())).toHaveLength(1);
    expect(await as(a.workspaceId, a.ownerId, (tx) => tx.select().from(notes).where(eq(notes.contactId, c)))).toHaveLength(0);
    expect(await as(a.workspaceId, a.ownerId, (tx) => tx.select().from(activities).where(eq(activities.contactId, c)))).toHaveLength(0);
  });
});
