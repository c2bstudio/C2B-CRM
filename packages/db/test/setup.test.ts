import { beforeAll, describe, expect, it } from 'vitest';
import { sampleRecords } from '../src/schema.js';
import { newId } from '../src/ids.js';
import { withTenant, type Db } from '../src/tenant.js';
import { seedWorkspaceWithOwner, testDb } from './helpers.js';

let db: Db;
let pg: Awaited<ReturnType<typeof testDb>>['pg'];
let a: Awaited<ReturnType<typeof seedWorkspaceWithOwner>>;
let b: Awaited<ReturnType<typeof seedWorkspaceWithOwner>>;
const as = <T>(w: typeof a, fn: Parameters<typeof withTenant<T>>[2]) => withTenant(db, { workspaceId: w.workspaceId, actorId: w.ownerId }, fn);

beforeAll(async () => {
  ({ db, pg } = await testDb());
  a = await seedWorkspaceWithOwner(db, 'Alpha');
  b = await seedWorkspaceWithOwner(db, 'Beta');
});

describe('sample records', () => {
  it('stay in their workspace, and only owners and admins mark or unmark them', async () => {
    const mark = (w: typeof a, entity = 'lead') => as(w, (tx) => tx.insert(sampleRecords).values({ workspaceId: a.workspaceId, entity: entity as 'lead', recordId: newId() }));
    await mark(a);
    await expect(mark(b)).rejects.toThrow();
    await expect(mark(a, 'invoice')).rejects.toThrow();
    expect(await as(b, (tx) => tx.select().from(sampleRecords))).toEqual([]);
    expect(await as(b, (tx) => tx.delete(sampleRecords).returning())).toEqual([]);
    const member = { ...a, ownerId: newId() };
    await pg.query(`insert into users (id, email, name) values ($1, 'm@setup.test', 'M')`, [member.ownerId]);
    await pg.query(`insert into memberships (id, workspace_id, user_id, role) values ($1, $2, $3, 'member')`, [newId(), a.workspaceId, member.ownerId]);
    await expect(mark(member)).rejects.toThrow();
    expect(await as(member, (tx) => tx.delete(sampleRecords).returning())).toEqual([]);
    expect(await as(member, (tx) => tx.select().from(sampleRecords))).toHaveLength(1);
    await pg.query(`update memberships set role = 'viewer' where user_id = $1`, [member.ownerId]);
    await expect(mark(member)).rejects.toThrow();
    expect(await as(member, (tx) => tx.delete(sampleRecords).returning())).toEqual([]);
    expect(await as(member, (tx) => tx.select().from(sampleRecords))).toHaveLength(1);
  });
});
