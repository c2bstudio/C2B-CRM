import { createHash } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { customFields, invitations, users } from '../src/schema.js';
import { newId } from '../src/ids.js';
import { withoutTenant, withTenant, type Db } from '../src/tenant.js';
import { seedWorkspaceWithOwner, testDb } from './helpers.js';

// Rules from migration 0027: everyone in a workspace reads its field
// definitions, owners and admins manage them, and no other workspace sees them.

let db: Db;
let a: Awaited<ReturnType<typeof seedWorkspaceWithOwner>>;
let b: Awaited<ReturnType<typeof seedWorkspaceWithOwner>>;
let memberA: string;
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const rows = <T>(r: unknown): T[] => ((r as { rows?: T[] }).rows ?? (r as T[]));
const as = <T>(ws: string, actor: string, fn: Parameters<typeof withTenant<T>>[2]) => withTenant(db, { workspaceId: ws, actorId: actor }, fn);
const field = (ws: string, key: string) => ({ id: newId(), workspaceId: ws, entity: 'contact', key, label: key, type: 'text' });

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
  const email = 'member@fields.test';
  await withoutTenant(db, (tx) => tx.insert(users).values({ id: memberA, email, name: 'Member' }), { actorId: memberA });
  const token = `tok-${newId()}`;
  await as(a.workspaceId, a.ownerId, (tx) => tx.insert(invitations).values({
    id: newId(), workspaceId: a.workspaceId, email, role: 'member', tokenHash: sha(token), invitedBy: a.ownerId, expiresAt: new Date(Date.now() + 86_400_000),
  }));
  await withoutTenant(db, async (tx) => rows(await tx.execute(sql`select status from auth_accept_invitation(${sha(token)}, ${newId()})`)), { actorId: memberA });
});

describe('custom_fields', () => {
  it('owners add fields; members read but cannot add or change them', async () => {
    const f = field(a.workspaceId, 'budget');
    await as(a.workspaceId, a.ownerId, (tx) => tx.insert(customFields).values(f));
    expect((await as(a.workspaceId, memberA, (tx) => tx.select().from(customFields))).map((r) => r.id)).toContain(f.id);
    await expectDbError(as(a.workspaceId, memberA, (tx) => tx.insert(customFields).values(field(a.workspaceId, 'other'))), /row-level security/);
    const changed = await as(a.workspaceId, memberA, (tx) => tx.update(customFields).set({ label: 'Hacked' }).where(eq(customFields.id, f.id)).returning());
    expect(changed).toHaveLength(0);
  });

  it('another workspace neither sees nor writes them', async () => {
    await as(a.workspaceId, a.ownerId, (tx) => tx.insert(customFields).values(field(a.workspaceId, 'secret')));
    expect(await as(b.workspaceId, b.ownerId, (tx) => tx.select().from(customFields))).toHaveLength(0);
    await expectDbError(as(b.workspaceId, b.ownerId, (tx) => tx.insert(customFields).values(field(a.workspaceId, 'sneak'))), /row-level security/);
  });

  it('never changes a key or type, and never deletes', async () => {
    const f = field(a.workspaceId, 'fixed');
    await as(a.workspaceId, a.ownerId, (tx) => tx.insert(customFields).values(f));
    await expectDbError(as(a.workspaceId, a.ownerId, (tx) => tx.update(customFields).set({ key: 'renamed' }).where(eq(customFields.id, f.id))), /permission denied/);
    await expectDbError(as(a.workspaceId, a.ownerId, (tx) => tx.delete(customFields).where(eq(customFields.id, f.id))), /permission denied/);
  });
});
