import { createHash } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { invitations, memberships, notes, users } from '../src/schema.js';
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
const note = (ws: string, author: string) => ({ id: newId(), workspaceId: ws, entityType: 'contact' as const, entityId: newId(), kind: 'note' as const, body: 'Called, keen', authorId: author });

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
});

describe('notes', () => {
  it('only the author edits or deletes a note; everyone in the workspace reads it', async () => {
    const n = note(a.workspaceId, memberA);
    await as(a.workspaceId, memberA, (tx) => tx.insert(notes).values(n));
    expect(await as(a.workspaceId, a.ownerId, (tx) => tx.select().from(notes).where(eq(notes.id, n.id)))).toHaveLength(1);
    expect(await as(a.workspaceId, a.ownerId, (tx) => tx.update(notes).set({ body: 'Changed' }).where(eq(notes.id, n.id)).returning())).toHaveLength(0);
    expect(await as(a.workspaceId, a.ownerId, (tx) => tx.delete(notes).where(eq(notes.id, n.id)).returning())).toHaveLength(0);
    expect(await as(a.workspaceId, memberA, (tx) => tx.update(notes).set({ body: 'Changed' }).where(eq(notes.id, n.id)).returning())).toHaveLength(1);
    expect(await as(a.workspaceId, memberA, (tx) => tx.delete(notes).where(eq(notes.id, n.id)).returning())).toHaveLength(1);
  });

  it('nobody adds a note in someone else\'s name, and other workspaces see none', async () => {
    await expectDbError(as(a.workspaceId, memberA, (tx) => tx.insert(notes).values(note(a.workspaceId, a.ownerId))), /row-level security/);
    await expectDbError(as(b.workspaceId, b.ownerId, (tx) => tx.insert(notes).values(note(a.workspaceId, b.ownerId))), /row-level security/);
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
});
