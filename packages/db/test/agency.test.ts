import { eq, sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { memberships, snapshots, workspaces } from '../src/schema.js';
import { newId } from '../src/ids.js';
import { withTenant, type Db } from '../src/tenant.js';
import { seedWorkspaceWithOwner, testDb } from './helpers.js';

// Migration 0047: an agency's people reach its own workspaces only, and leave no way back in.

let db: Db;
let pg: PGlite;
let a: Awaited<ReturnType<typeof seedWorkspaceWithOwner>>;
let b: typeof a;
let agency = '';
const as = <T>(workspaceId: string, actorId: string, fn: Parameters<typeof withTenant<T>>[2]) => withTenant(db, { workspaceId, actorId }, fn);
const one = async <T>(workspaceId: string, actorId: string, query: ReturnType<typeof sql>) => ((await as(workspaceId, actorId, (tx) => tx.execute(query))) as unknown as { rows: T[] }).rows;
const person = async (name: string) => { const id = newId(); await pg.query(`insert into users (id, email, name) values ($1, $2, $3)`, [id, `${name}@agency.test`, name]); return id; };
const join = (workspaceId: string, userId: string, role: string) => pg.query(`insert into memberships (id, workspace_id, user_id, role) values ($1, $2, $3, $4)`, [newId(), workspaceId, userId, role]);
const open = async (by = a.ownerId) => {
  const id = newId();
  await as(id, by, async (tx) => {
    await tx.insert(workspaces).values({ id, agencyId: agency, name: 'Client', slug: id });
    await tx.insert(memberships).values({ id: newId(), workspaceId: id, userId: by, role: 'owner' });
    await tx.execute(sql`select agency_fill_workspace()`);
  });
  return id;
};
const roles = async (workspaceId: string) => Object.fromEntries((await pg.query<{ user_id: string; role: string }>(`select user_id, role from memberships where workspace_id = $1`, [workspaceId])).rows.map((r) => [r.user_id, r.role]));
const add = async (by: string, user: string, role = 'admin') => (await one<{ ok: boolean }>(a.workspaceId, by, sql`select agency_add_person(${user}::uuid, ${role}) as ok`))[0]!.ok;
const remove = async (by: string, user: string) => (await one<{ ok: boolean }>(a.workspaceId, by, sql`select agency_remove_person(${user}::uuid) as ok`))[0]!.ok;
const release = async (by: string, workspace: string, from = a.workspaceId) => (await one<{ said: string }>(from, by, sql`select agency_release(${workspace}::uuid) as said`))[0]!.said;

beforeAll(async () => {
  ({ db, pg } = await testDb());
  a = await seedWorkspaceWithOwner(db, 'Alpha');
  b = await seedWorkspaceWithOwner(db, 'Beta');
  agency = (await pg.query<{ agency_id: string }>(`select agency_id from workspaces where id = $1`, [a.workspaceId])).rows[0]!.agency_id;
});

describe('an agency', () => {
  it('has its people in each of its workspaces, and nobody else', async () => {
    const [staff, client] = [await person('staff'), await person('client')];
    const first = await open();
    expect(await add(a.ownerId, staff)).toBe(false); // not in the workspace yet
    await join(a.workspaceId, staff, 'viewer');
    expect(await add(staff, staff)).toBe(false);
    expect(await add(b.ownerId, staff)).toBe(false);
    expect(await add(a.ownerId, staff)).toBe(true);
    expect([(await roles(a.workspaceId))[staff], (await roles(first))[staff]]).toEqual(['admin', 'admin']);
    const second = await open(staff);
    expect(await roles(second)).toEqual({ [staff]: 'owner', [a.ownerId]: 'owner' });
    await join(first, client, 'owner');

    const seen = async (workspace: string, who: string) => (await one(workspace, who, sql`select id from agency_accounts()`)).length;
    expect([await seen(a.workspaceId, a.ownerId), await seen(first, staff), await seen(first, client), await seen(b.workspaceId, b.ownerId), await seen(a.workspaceId, b.ownerId)]).toEqual([3, 3, 0, 1, 0]);
    expect(await add(client, client)).toBe(false);
    await expect(as(newId(), client, (tx) => tx.insert(workspaces).values({ id: newId(), agencyId: agency, name: 'X', slug: 'x' }))).rejects.toThrow();
  });

  it('lets nobody in where a client has given the agency less', async () => {
    const late = await person('late');
    const theirs = await open();
    await join(theirs, await person('strict'), 'owner');
    await pg.query(`update memberships set role = 'viewer' where workspace_id = $1 and user_id = $2`, [theirs, a.ownerId]);
    await join(a.workspaceId, late, 'viewer');
    expect(await add(a.ownerId, late, 'owner')).toBe(true);
    expect([(await roles(a.workspaceId))[late], (await roles(theirs))[late]]).toEqual(['owner', undefined]);
    expect(await remove(a.ownerId, late)).toBe(true);
  });

  it('takes someone out everywhere at once and never leaves a workspace without an owner', async () => {
    const staff = await person('leaver');
    await join(a.workspaceId, staff, 'member');
    await add(a.ownerId, staff);
    const theirs = await open(staff);
    await pg.query(`delete from memberships where workspace_id = $1 and user_id = $2`, [theirs, a.ownerId]);
    expect(await remove(staff, a.ownerId)).toBe(false);
    expect(await remove(a.ownerId, a.ownerId)).toBe(false);
    expect(await remove(a.ownerId, staff)).toBe(true);
    expect((await pg.query(`select 1 from memberships where user_id = $1`, [staff])).rows).toEqual([]);
    expect((await roles(theirs))[a.ownerId]).toBe('owner');
    expect(await remove(a.ownerId, staff)).toBe(false);
  });

  it('hands a workspace over to its client, data and all', async () => {
    const client = await person('newowner');
    const id = await open();
    await pg.query(`insert into leads (id, workspace_id, name) values ($1, $2, 'Kept')`, [newId(), id]);
    expect(await release(a.ownerId, id)).toBe('no_owner');
    await join(id, client, 'owner');
    expect(await release(b.ownerId, id, b.workspaceId)).toBe('not_found');
    expect(await release(client, id, id)).toBe('forbidden');
    expect(await release(a.ownerId, id, id)).toBe('open_now');
    expect(await release(a.ownerId, id)).toBe('done');
    expect(await roles(id)).toEqual({ [client]: 'owner' });
    expect(await one(id, client, sql`select name from leads`)).toEqual([{ name: 'Kept' }]);
    expect(await one(id, client, sql`select id from agency_accounts()`)).toEqual([{ id }]);
    expect(await release(a.ownerId, id)).toBe('not_found');
  });
});

it('keeps snapshots to the people of the agency', async () => {
  const client = await person('peek');
  const id = await open();
  await join(id, client, 'owner');
  const row = { id: newId(), agencyId: agency, name: 'Clinics', content: {} };
  await as(a.workspaceId, a.ownerId, (tx) => tx.insert(snapshots).values(row));
  const seen = async (w: string, who: string) => (await as(w, who, (tx) => tx.select().from(snapshots))).length;
  expect([await seen(a.workspaceId, a.ownerId), await seen(id, a.ownerId), await seen(id, client), await seen(b.workspaceId, b.ownerId)]).toEqual([1, 1, 0, 0]);
  await expect(as(b.workspaceId, b.ownerId, (tx) => tx.insert(snapshots).values({ ...row, id: newId(), name: 'Other' }))).rejects.toThrow();
  await expect(as(a.workspaceId, a.ownerId, (tx) => tx.insert(snapshots).values({ ...row, id: newId() }))).rejects.toThrow();
  await expect(as(a.workspaceId, a.ownerId, (tx) => tx.insert(snapshots).values({ ...row, id: newId(), name: ' ' }))).rejects.toThrow();
  await as(id, client, (tx) => tx.delete(snapshots).where(eq(snapshots.id, row.id)));
  expect(await seen(a.workspaceId, a.ownerId)).toBe(1);
});
