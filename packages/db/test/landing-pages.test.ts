import { beforeAll, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { sql } from 'drizzle-orm';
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
