import { beforeAll, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { eq } from 'drizzle-orm';
import { segments } from '../src/schema.js';
import { newId } from '../src/ids.js';
import { withTenant, type Db } from '../src/tenant.js';
import { seedWorkspaceWithOwner, testDb } from './helpers.js';

let db: Db;
let pg: PGlite;
let a: Awaited<ReturnType<typeof seedWorkspaceWithOwner>>;
let b: typeof a;
const rules = { match: 'all', conditions: [{ kind: 'filled', field: 'email', op: 'is' }] };
const add = (w: typeof a, over: object = {}, actorId = w.ownerId) => withTenant(db, { workspaceId: w.workspaceId, actorId }, (tx) =>
  tx.insert(segments).values({ id: newId(), workspaceId: w.workspaceId, name: `Seg ${newId()}`, rules, createdBy: actorId, ...over }));
const why = async (work: Promise<unknown>) => { const e = await work.then(() => null, (err: Error & { cause?: Error }) => err); return `${e?.message} ${e?.cause?.message}`; };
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
  const member = newId();
  await pg.query(`insert into users (id, email, name) values ($1, 'member@seg.test', 'M')`, [member]);
  await pg.query(`insert into memberships (id, workspace_id, user_id, role) values ($1, $2, $3, 'member')`, [newId(), a.workspaceId, member]);
  await add(a, { name: 'Quiet' });
  expect([(await seen(a)).length, (await seen(b)).length]).toEqual([1, 0]);
  expect(await why(add(a, {}, viewer))).toMatch(/row-level security/);
  // In both workspaces, so only the workspace that is open stands in the way.
  await pg.query(`insert into memberships (id, workspace_id, user_id, role) values ($1, $2, $3, 'owner')`, [newId(), b.workspaceId, a.ownerId]);
  expect(await why(add(a, { workspaceId: b.workspaceId }))).toMatch(/row-level security/);
  const touch = (actorId: string) => withTenant(db, { workspaceId: a.workspaceId, actorId }, (tx) => tx.update(segments).set({ revision: 1 }).where(eq(segments.name, 'Quiet')).returning({ id: segments.id }));
  expect([(await touch(viewer)).length, (await touch(member)).length]).toEqual([0, 1]);
  await expect(add(a, { name: 'QUIET' })).rejects.toThrow();
  await expect(add(a, { name: ' x' })).rejects.toThrow();
  for (const bad of [[], {}, { match: 'all' }, { match: 'none', conditions: rules.conditions }, { match: 'all', conditions: [] }, { match: 'all', conditions: {} }, { conditions: rules.conditions }, { match: 'any', conditions: Array(11).fill(rules.conditions[0]) }]) {
    expect(await why(add(a, { rules: bad })), JSON.stringify(bad)).toMatch(/segments_rules_check/);
  }
  await add(b, { name: 'Quiet' });
  const change = (set: string, value: unknown) => pg.query(`update segments set ${set} = $1 where workspace_id = $2`, [value, a.workspaceId]);
  await expect(change('created_by', b.ownerId)).rejects.toThrow('fk_segments_creator');
  await expect(change('revision', -1)).rejects.toThrow('segments_revision_check');
  await expect(change('create_hash', Buffer.from('short'))).rejects.toThrow('segments_create_hash_check');
});
