import { createHash } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { contacts, contactTags, invitations, leads, leadTags, tags, users } from '../src/schema.js';
import { newId } from '../src/ids.js';
import { withoutTenant, withTenant, type Db } from '../src/tenant.js';
import { seedWorkspaceWithOwner, testDb } from './helpers.js';

// Rules from migration 0030: everyone in a workspace reads its tags, members
// create tags and tag records, owners and admins rename and delete tags, links
// go with either side, and no other workspace sees or uses them.

let db: Db;
let a: Awaited<ReturnType<typeof seedWorkspaceWithOwner>>;
let b: Awaited<ReturnType<typeof seedWorkspaceWithOwner>>;
let memberA: string;
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const rows = <T>(r: unknown): T[] => ((r as { rows?: T[] }).rows ?? (r as T[]));
const as = <T>(ws: string, actor: string, fn: Parameters<typeof withTenant<T>>[2]) => withTenant(db, { workspaceId: ws, actorId: actor }, fn);
const tag = (ws: string, name: string) => ({ id: newId(), workspaceId: ws, name });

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
  const email = 'member@tags.test';
  await withoutTenant(db, (tx) => tx.insert(users).values({ id: memberA, email, name: 'Member' }), { actorId: memberA });
  const token = `tok-${newId()}`;
  await as(a.workspaceId, a.ownerId, (tx) => tx.insert(invitations).values({
    id: newId(), workspaceId: a.workspaceId, email, role: 'member', tokenHash: sha(token), invitedBy: a.ownerId, expiresAt: new Date(Date.now() + 86_400_000),
  }));
  await withoutTenant(db, async (tx) => rows(await tx.execute(sql`select status from auth_accept_invitation(${sha(token)}, ${newId()})`)), { actorId: memberA });
});

describe('tags', () => {
  it('members create tags and tag records; only owners and admins rename or delete tags', async () => {
    const t = tag(a.workspaceId, 'Hot');
    const c = { id: newId(), workspaceId: a.workspaceId, name: 'Asha' };
    await as(a.workspaceId, memberA, async (tx) => {
      await tx.insert(tags).values(t);
      await tx.insert(contacts).values(c);
      await tx.insert(contactTags).values({ workspaceId: a.workspaceId, recordId: c.id, tagId: t.id });
    });
    expect(await as(a.workspaceId, memberA, (tx) => tx.update(tags).set({ name: 'Cold' }).where(eq(tags.id, t.id)).returning())).toHaveLength(0);
    expect(await as(a.workspaceId, memberA, (tx) => tx.delete(tags).where(eq(tags.id, t.id)).returning())).toHaveLength(0);
    // Deleting the tag takes its links with it.
    expect(await as(a.workspaceId, a.ownerId, (tx) => tx.delete(tags).where(eq(tags.id, t.id)).returning())).toHaveLength(1);
    expect(await as(a.workspaceId, a.ownerId, (tx) => tx.select().from(contactTags).where(eq(contactTags.recordId, c.id)))).toHaveLength(0);
  });

  it('a name differing only in case is the same tag', async () => {
    await as(a.workspaceId, a.ownerId, (tx) => tx.insert(tags).values(tag(a.workspaceId, 'VIP')));
    await expectDbError(as(a.workspaceId, a.ownerId, (tx) => tx.insert(tags).values(tag(a.workspaceId, 'vip'))), /uq_tags_ws_name|duplicate/);
    await expectDbError(as(a.workspaceId, a.ownerId, (tx) => tx.insert(tags).values(tag(a.workspaceId, ' padded'))), /tags_name_check|check/);
  });

  it('a deleted record leaves no links', async () => {
    const t = tag(a.workspaceId, 'Lead tag');
    const l = { id: newId(), workspaceId: a.workspaceId, name: 'Lead' };
    await as(a.workspaceId, a.ownerId, async (tx) => {
      await tx.insert(tags).values(t);
      await tx.insert(leads).values(l);
      await tx.insert(leadTags).values({ workspaceId: a.workspaceId, recordId: l.id, tagId: t.id });
    });
    expect(await as(a.workspaceId, a.ownerId, (tx) => tx.delete(leads).where(eq(leads.id, l.id)).returning())).toHaveLength(1);
    expect(await as(a.workspaceId, a.ownerId, (tx) => tx.select().from(leadTags).where(eq(leadTags.tagId, t.id)))).toHaveLength(0);
  });

  it('another workspace neither sees tags nor links to them', async () => {
    const t = tag(a.workspaceId, 'Secret');
    await as(a.workspaceId, a.ownerId, (tx) => tx.insert(tags).values(t));
    expect((await as(b.workspaceId, b.ownerId, (tx) => tx.select().from(tags))).map((r) => r.id)).not.toContain(t.id);
    const c = { id: newId(), workspaceId: b.workspaceId, name: 'Bob' };
    await as(b.workspaceId, b.ownerId, (tx) => tx.insert(contacts).values(c));
    // The link's workspace must match both the record's and the tag's.
    await expectDbError(as(b.workspaceId, b.ownerId, (tx) => tx.insert(contactTags).values({ workspaceId: b.workspaceId, recordId: c.id, tagId: t.id })), /foreign key|violates/);
    await expectDbError(as(b.workspaceId, b.ownerId, (tx) => tx.insert(contactTags).values({ workspaceId: a.workspaceId, recordId: c.id, tagId: t.id })), /row-level security/);
  });
});
