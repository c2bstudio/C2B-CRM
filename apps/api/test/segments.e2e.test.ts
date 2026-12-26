import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { contacts, newId, sql, withTenant, type Db } from '@c2b/db';
import type { Contact, ContactPage, Me, Segment, SegmentCondition, SegmentPreview, Tag } from '@c2b/schemas';
import { segmentWhere } from '../src/segments/segment-where.js';
import { testApp } from './helpers.js';

let app: NestFastifyApplication;
let pg: PGlite;
let db: Db;
let ip = 0;
const call = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, body?: object, token = owner) =>
  app.inject({ method, url, payload: body, remoteAddress: `10.49.0.${++ip}`, headers: token ? { authorization: `Bearer ${token}` } : {} });
const PASSWORD = 'long enough pass';
let owner = '';
let other = '';
let viewer = '';
let ownerId = '';
let vip: Tag;
const signUp = async (name: string) => (await call('POST', '/v1/auth/sign-up', { name, email: `${name}@seg.test`, password: PASSWORD, workspaceName: `${name} Studio` }, '')).json().token as string;
const person = async (name: string, over: object = {}) => {
  const res = await call('POST', '/v1/contacts', { id: newId(), name, ownerId: null, ...over });
  expect(res.statusCode).toBe(201);
  return res.json() as Contact;
};
const who = async (conditions: SegmentCondition[], match: 'all' | 'any' = 'all') => {
  const res = await call('POST', '/v1/segments/preview', { match, conditions });
  expect(res.statusCode).toBe(200);
  const p = res.json() as SegmentPreview;
  expect(p.count).toBe(p.sample.length);
  return p.sample.map((s) => s.name).sort();
};

beforeAll(async () => {
  ({ app, pg, db } = await testApp());
  owner = await signUp('sara');
  other = await signUp('elsewhere');
  const { inviteUrl } = (await call('POST', '/v1/invitations', { email: 'viewer@seg.test', role: 'viewer' })).json();
  viewer = (await call('POST', '/v1/invitations/accept-new', { token: inviteUrl.split('#')[1], name: 'Viewer', password: PASSWORD }, '')).json().token;
  ownerId = ((await call('GET', '/v1/auth/me')).json() as Me).user.id;
  vip = (await call('POST', '/v1/tags', { name: 'VIP', colour: 'red' })).json();
  await call('POST', '/v1/custom-fields', { entity: 'contact', key: 'city', label: 'City', type: 'text' });
  const ana = await person('Ana', { email: 'ana@x.test', source: 'Referral', ownerId, custom: { city: 'Chennai' } });
  await person('Ben', { phone: '+919876543210', source: 'referral' });
  const old = await person('Old');
  await call('POST', '/v1/tags/apply', { entity: 'contact', ids: [ana.id], add: [vip.id], remove: [] });
  await pg.query(`update contacts set created_at = now() - interval '90 days' where id = $1`, [old.id]);
  await pg.query(`update activities set occurred_at = now() - interval '60 days' where contact_id = $1`, [old.id]);
});
afterAll(() => app?.close());

it('finds who matches each kind of condition, and "is not" everyone else', async () => {
  const cases: [SegmentCondition, string[]][] = [
    [{ kind: 'tag', op: 'is', tagId: vip.id }, ['Ana']],
    [{ kind: 'owner', op: 'is', ownerId }, ['Ana']],
    [{ kind: 'owner', op: 'is', ownerId: null }, ['Ben', 'Old']],
    [{ kind: 'filled', op: 'is', field: 'email' }, ['Ana']],
    [{ kind: 'filled', op: 'is', field: 'company' }, []],
    [{ kind: 'source', op: 'is', value: 'REFERRAL' }, ['Ana', 'Ben']],
    [{ kind: 'source', op: 'is', value: 'ref%' }, []],
    [{ kind: 'custom', op: 'is', field: 'city', value: 'chen' }, ['Ana']],
    [{ kind: 'added', op: 'is', days: 30 }, ['Ana', 'Ben']],
    [{ kind: 'active', op: 'is', days: 30 }, ['Ana', 'Ben']],
  ];
  for (const [c, names] of cases) {
    expect(await who([c]), JSON.stringify(c)).toEqual(names);
    expect(await who([{ ...c, op: 'is_not' }]), JSON.stringify(c)).toEqual(['Ana', 'Ben', 'Old'].filter((n) => !names.includes(n)));
  }
  expect(await who([cases[0]![0], cases[2]![0]])).toEqual([]);
  expect(await who([cases[0]![0], cases[2]![0]], 'any')).toEqual(['Ana', 'Ben', 'Old']);
});

it('saves a segment, filters the contacts by it, and refuses one that points at nothing', async () => {
  const id = newId();
  const body = { id, name: 'Referred', rules: { match: 'all', conditions: [{ kind: 'source', op: 'is', value: 'referral' }, { kind: 'tag', op: 'is_not', tagId: vip.id }] } };
  expect((await call('POST', '/v1/segments', body, viewer)).statusCode).toBe(403);
  expect((await call('POST', '/v1/segments', body, other)).json().error.code).toBe('segment_broken');
  expect((await call('POST', '/v1/segments', body)).statusCode).toBe(201);
  expect((await call('POST', '/v1/segments', body)).statusCode).toBe(200);
  expect((await call('POST', '/v1/segments', { ...body, name: 'Else' })).json().error.code).toBe('id_taken');
  expect((await call('POST', '/v1/segments', { ...body, id: newId(), name: 'REFERRED' })).json().error.code).toBe('name_taken');
  expect((await call('POST', '/v1/segments', { ...body, id: newId(), rules: { match: 'all', conditions: [] } })).statusCode).toBe(400);
  expect(((await call('GET', '/v1/segments', undefined, viewer)).json() as Segment[]).map((s) => s.name)).toEqual(['Referred']);
  expect((await call('GET', '/v1/segments', undefined, other)).json()).toEqual([]);

  const listed = async (token = owner) => (await call('GET', `/v1/contacts?segment=${id}`, undefined, token));
  expect(((await listed()).json() as ContactPage).items.map((c) => c.name)).toEqual(['Ben']);
  expect((await listed(other)).statusCode).toBe(404);

  const change = { name: 'Friends', rules: { match: 'any', conditions: [{ kind: 'tag', op: 'is', tagId: vip.id }] }, expectedRevision: 0 };
  expect((await call('PATCH', `/v1/segments/${id}`, change, other)).statusCode).toBe(404);
  expect((await call('PATCH', `/v1/segments/${id}`, change, viewer)).statusCode).toBe(403);
  expect((await call('PATCH', `/v1/segments/${id}`, { ...change, name: ' ' })).statusCode).toBe(400);
  expect((await call('POST', '/v1/segments/preview', { match: 'none', conditions: [] })).statusCode).toBe(400);
  const both = await Promise.all([1, 2].map(() => call('PATCH', `/v1/segments/${id}`, change)));
  expect(both.map((r) => r.statusCode).sort()).toEqual([200, 409]);
  expect(both.find((r) => r.statusCode === 200)!.json()).toMatchObject({ name: 'Friends', revision: 1 });
  expect(both.find((r) => r.statusCode === 409)!.json().error.code).toBe('stale');
  // The create sent again after the change finds it, and content like it is now does not pass for it.
  const again = await call('POST', '/v1/segments', body);
  expect([again.statusCode, again.json().name]).toEqual([200, 'Friends']);
  expect((await call('POST', '/v1/segments', { id, name: change.name, rules: change.rules })).json().error.code).toBe('id_taken');
  expect(((await listed()).json() as ContactPage).items.map((c) => c.name)).toEqual(['Ana']);

  // A deleted tag must not turn "without the tag" into everyone.
  expect((await call('DELETE', `/v1/tags/${vip.id}`)).statusCode).toBeLessThan(300);
  expect((await listed()).json().error.code).toBe('segment_broken');
  const remove = (query: string, token = owner) => call('DELETE', `/v1/segments/${id}${query}`, undefined, token);
  expect((await remove('?expectedRevision=1', viewer)).statusCode).toBe(403);
  expect((await remove('?expectedRevision=1', other)).statusCode).toBe(404);
  expect((await remove('')).statusCode).toBe(400);
  expect((await remove('?expectedRevision=0')).json().error.code).toBe('stale');
  expect((await remove('?expectedRevision=1')).statusCode).toBe(204);
  expect((await remove('?expectedRevision=1')).statusCode).toBe(404);
  expect((await listed()).statusCode).toBe(404);
});

it('says so when the person or the field it looks for is gone, instead of showing nobody', async () => {
  const { workspace } = (await call('GET', '/v1/auth/me')).json() as Me;
  const mate = newId();
  await pg.query(`insert into users (id, email, name) values ($1, 'mate@seg.test', 'Mate')`, [mate]);
  await pg.query(`insert into memberships (id, workspace_id, user_id, role) values ($1, $2, $3, 'member')`, [newId(), workspace.id, mate]);
  await call('POST', '/v1/custom-fields', { entity: 'contact', key: 'plan', label: 'Plan', type: 'text' });
  const cases: [SegmentCondition, string][] = [
    [{ kind: 'owner', op: 'is_not', ownerId: mate }, `delete from memberships where user_id = '${mate}'`],
    [{ kind: 'custom', op: 'is_not', field: 'plan', value: 'gold' }, `update custom_fields set archived_at = now() where key = 'plan'`],
  ];
  for (const [condition, lose] of cases) {
    const rules = { match: 'all', conditions: [condition] };
    const id = newId();
    expect((await call('POST', '/v1/segments', { id, name: condition.kind, rules })).statusCode).toBe(201);
    expect(((await call('GET', `/v1/contacts?segment=${id}`)).json() as ContactPage).items.length).toBeGreaterThan(0);
    await pg.query(lose);
    for (const res of [await call('GET', `/v1/contacts?segment=${id}`), await call('POST', '/v1/segments/preview', rules)]) {
      expect([res.statusCode, res.json().error.code]).toEqual([400, 'segment_broken']);
    }
  }
});

it('matches nobody, instead of everybody, when a tag goes between the check and the search', async () => {
  const { workspace } = (await call('GET', '/v1/auth/me')).json() as Me;
  const tag = (await call('POST', '/v1/tags', { name: 'Passing', colour: 'red' })).json() as Tag;
  await withTenant(db, { workspaceId: workspace.id, actorId: ownerId }, async (tx) => {
    const where = await segmentWhere(tx, { match: 'any', conditions: [{ kind: 'tag', tagId: tag.id, op: 'is_not' }] });
    const count = async () => (await tx.select({ n: sql<number>`count(*)::int` }).from(contacts).where(where))[0]!.n;
    expect(await count()).toBeGreaterThan(0);
    await tx.execute(sql`delete from tags where id = ${tag.id}`);
    expect(await count()).toBe(0);
    // The list looks once more after its search, so this is an answer with a reason and not an empty list.
    await expect(segmentWhere(tx, { match: 'any', conditions: [{ kind: 'tag', tagId: tag.id, op: 'is_not' }] })).rejects.toThrow();
  });
});
