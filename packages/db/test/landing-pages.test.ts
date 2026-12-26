import { beforeAll, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { eq, sql } from 'drizzle-orm';
import { landingPages, landingVisits } from '../src/schema.js';
import { newId } from '../src/ids.js';
import { withoutTenant, withTenant, type Db } from '../src/tenant.js';
import { seedWorkspaceWithOwner, testDb } from './helpers.js';

let db: Db;
let pg: PGlite;
let a: Awaited<ReturnType<typeof seedWorkspaceWithOwner>>;
let b: typeof a;
const live = { title: 'Offer', description: '', blocks: [] };
const add = async (w: typeof a, over: object = {}, actorId = w.ownerId) => {
  const id = newId();
  await withTenant(db, { workspaceId: w.workspaceId, actorId }, (tx) => tx.insert(landingPages).values({ id, workspaceId: w.workspaceId, title: 'Offer', createdBy: actorId, ...over }));
  return id;
};
const open = async (id: string) => (await withoutTenant(db, (tx) => tx.execute(sql`select public_landing_page(${id}::uuid) as page`)) as unknown as { rows: { page: { title: string } | null }[] }).rows[0]!.page;
const visit = (id: string) => withoutTenant(db, (tx) => tx.execute(sql`select landing_visit(${id}::uuid)`));
const visits = (w: typeof a) => withTenant(db, { workspaceId: w.workspaceId, actorId: w.ownerId }, (tx) => tx.select().from(landingVisits));

beforeAll(async () => {
  ({ db, pg } = await testDb());
  a = await seedWorkspaceWithOwner(db, 'Alpha');
  b = await seedWorkspaceWithOwner(db, 'Beta');
});

it('belongs to its workspace and is built by owners and admins', async () => {
  const member = newId();
  await pg.query(`insert into users (id, email, name) values ($1, 'member@land.test', 'M')`, [member]);
  await pg.query(`insert into memberships (id, workspace_id, user_id, role) values ($1, $2, $3, 'member')`, [newId(), a.workspaceId, member]);
  await add(a);
  expect(await withTenant(db, { workspaceId: b.workspaceId, actorId: b.ownerId }, (tx) => tx.select().from(landingPages))).toEqual([]);
  await expect(add(a, {}, member)).rejects.toThrow();
  await expect(add(a, { workspaceId: b.workspaceId })).rejects.toThrow();
  await expect(add(a, { title: ' ' })).rejects.toThrow();
  await expect(add(a, { blocks: {} })).rejects.toThrow();
  await expect(add(a, { live })).rejects.toThrow();
  await expect(add(a, { live, publishedAt: new Date(), deletedAt: new Date() })).rejects.toThrow();
});

it('keeps every rule in the table itself', async () => {
  const id = await add(a);
  const theirs = await add(b);
  const viewer = newId();
  await pg.query(`insert into users (id, email, name) values ($1, 'viewer@land.test', 'V')`, [viewer]);
  await pg.query(`insert into memberships (id, workspace_id, user_id, role) values ($1, $2, $3, 'viewer')`, [newId(), a.workspaceId, viewer]);
  const why = async (work: Promise<unknown>) => { const e = await work.then(() => null, (err: Error & { cause?: Error }) => err); return `${e?.message} ${e?.cause?.message}`; };
  expect(await why(add(a, {}, viewer))).toMatch(/row-level security/);
  const touch = (actorId: string) => withTenant(db, { workspaceId: a.workspaceId, actorId }, (tx) => tx.update(landingPages).set({ title: 'Changed' }).where(eq(landingPages.id, id)).returning({ id: landingPages.id }));
  expect([(await touch(viewer)).length, (await touch(a.ownerId)).length]).toEqual([0, 1]);
  const change = (set: string, value: unknown) => why(pg.query(`update landing_pages set ${set} = $1 where id = $2`, [value, id]));
  expect(await change('created_by', b.ownerId)).toMatch(/fk_landing_pages_creator/);
  expect(await change('title', 'x'.repeat(101))).toMatch(/landing_pages_title_check/);
  expect(await change('description', 'x'.repeat(201))).toMatch(/landing_pages_description_check/);
  expect(await change('blocks', JSON.stringify(Array(41).fill({})))).toMatch(/landing_pages_blocks_check/);
  expect(await change('revision', -1)).toMatch(/landing_pages_revision_check/);
  expect(await change('create_hash', Buffer.from('short'))).toMatch(/landing_pages_create_hash_check/);
  const count = (page: string, n: number) => why(pg.query(`insert into landing_visits (workspace_id, page_id, day, visits) values ($1, $2, '2020-01-01', $3)`, [a.workspaceId, page, n]));
  expect(await count(theirs, 1)).toMatch(/fk_landing_visits_page/);
  expect(await count(id, 0)).toMatch(/landing_visits_visits_check/);
});

it('leads visitors only to pages that are there for them now', async () => {
  const [draft, out] = [await add(a), await add(a, { live, publishedAt: new Date() })];
  const [text, form, away] = [{ kind: 'text', text: 'Hi' }, { kind: 'form', formId: newId(), nextPageId: out }, { kind: 'button', label: 'Site', url: 'https://x.test', pageId: null }];
  const button = (pageId: string) => ({ kind: 'button', label: 'Next', url: null, pageId });
  const page = await add(a, { live: { ...live, blocks: [button(draft), text, form, button(out), away, { ...form, nextPageId: draft }] }, publishedAt: new Date() });
  expect(await open(page)).toMatchObject({ blocks: [text, form, button(out), away, { ...form, nextPageId: null }] });
  await pg.query('update landing_pages set live = null, published_at = null where id = $1', [out]);
  expect(await open(page)).toMatchObject({ blocks: [text, { ...form, nextPageId: null }, away, { ...form, nextPageId: null }] });
});

it('shows visitors only a published page, and counts its visits by day', async () => {
  const draft = await add(a);
  const out = await add(a, { live, publishedAt: new Date() });
  expect([await open(draft), (await open(out))?.title]).toEqual([null, 'Offer']);
  await visit(draft);
  await visit(newId());
  await visit(out);
  await visit(out);
  expect((await visits(a)).map((v) => [v.pageId, v.visits])).toEqual([[out, 2]]);
  expect(await visits(b)).toEqual([]);
  await expect(withTenant(db, { workspaceId: a.workspaceId, actorId: a.ownerId }, (tx) => tx.update(landingVisits).set({ visits: 99 }))).rejects.toThrow();
});
