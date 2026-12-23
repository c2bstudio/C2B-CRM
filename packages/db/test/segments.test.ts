import { beforeAll, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { segments } from '../src/schema.js';
import { newId } from '../src/ids.js';
import { withTenant, type Db } from '../src/tenant.js';
import { seedWorkspaceWithOwner, testDb } from './helpers.js';

let db: Db;
let pg: PGlite;
let a: Awaited<ReturnType<typeof seedWorkspaceWithOwner>>;
let b: typeof a;
const add = (w: typeof a, over: object = {}, actorId = w.ownerId) => withTenant(db, { workspaceId: w.workspaceId, actorId }, (tx) =>
  tx.insert(segments).values({ id: newId(), workspaceId: w.workspaceId, name: `Seg ${newId()}`, rules: {}, createdBy: actorId, ...over }));
const seen = (w: typeof a) => withTenant(db, { workspaceId: w.workspaceId, actorId: w.ownerId }, (tx) => tx.select().from(segments));

beforeAll(async () => {
  ({ db, pg } = await testDb());
  a = await seedWorkspaceWithOwner(db, 'Alpha');
  b = await seedWorkspaceWithOwner(db, 'Beta');
});

it('belongs to its workspace, is written by members, and has one name', async () => {
  const viewer = newId();
  await pg.query(`insert into users (id, email, name) values ($1, 'viewer@seg.test', 'V')`, [viewer]);
  await pg.query(`insert into memberships (id, workspace_id, user_id, role) values ($1, $2, $3, 'viewer')`, [newId(), a.workspaceId, viewer]);
  await add(a, { name: 'Quiet' });
  expect([(await seen(a)).length, (await seen(b)).length]).toEqual([1, 0]);
  await expect(add(a, {}, viewer)).rejects.toThrow();
  await expect(add(a, { workspaceId: b.workspaceId })).rejects.toThrow();
  await expect(add(a, { name: 'QUIET' })).rejects.toThrow();
  await expect(add(a, { name: ' x' })).rejects.toThrow();
  await expect(add(a, { rules: [] })).rejects.toThrow();
  await add(b, { name: 'Quiet' });
  const change = (set: string, value: unknown) => pg.query(`update segments set ${set} = $1 where workspace_id = $2`, [value, a.workspaceId]);
  await expect(change('created_by', b.ownerId)).rejects.toThrow('fk_segments_creator');
  await expect(change('revision', -1)).rejects.toThrow('segments_revision_check');
  await expect(change('create_hash', Buffer.from('short'))).rejects.toThrow('segments_create_hash_check');
});
