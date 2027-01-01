import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import type { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { newId } from '@c2b/db';
import type { Agency, IssuedWebhook, Me, Pipeline, SnapshotPushed, SnapshotTaken, Tag, Webhook, WorkflowPage } from '@c2b/schemas';
import { testApp } from './helpers.js';

let app: NestFastifyApplication;
let pg: PGlite;
let ip = 0;
const call = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, body?: object, token = owner) =>
  app.inject({ method, url, payload: body, remoteAddress: `10.47.0.${++ip}`, headers: token ? { authorization: `Bearer ${token}` } : {} });
const PASSWORD = 'long enough pass';
let owner = '';
let staff = '';
let other = '';
let home = '';
const me = async (token = owner) => (await call('GET', '/v1/auth/me', undefined, token)).json() as Me;
const agency = async (token = owner) => (await call('GET', '/v1/agency', undefined, token)).json() as Agency;
const go = (workspaceId: string, token = owner) => call('POST', '/v1/auth/switch-workspace', { workspaceId }, token);
const signUp = async (name: string) => (await call('POST', '/v1/auth/sign-up', { name, email: `${name}@agency.test`, password: PASSWORD, workspaceName: `${name} Studio` }, '')).json().token as string;
const invite = async (name: string, role: string) => {
  const { inviteUrl } = (await call('POST', '/v1/invitations', { email: `${name}@agency.test`, role })).json();
  return (await call('POST', '/v1/invitations/accept-new', { token: inviteUrl.split('#')[1], name, password: PASSWORD }, '')).json().token as string;
};
const open = async (name: string, snapshotId: string | null = null, id = newId()) => { const res = await call('POST', '/v1/agency/accounts', { id, name, snapshotId }); return { id, status: res.statusCode, res }; };

beforeAll(async () => {
  ({ app, pg } = await testApp());
  owner = await signUp('ravi');
  other = await signUp('other');
  staff = await invite('staff', 'member');
  home = (await me()).workspace.id;
});
afterAll(() => app?.close());

it('copies a workspace’s setup into new and existing client workspaces, adding only what is missing', async () => {
  const tag = (await call('POST', '/v1/tags', { name: 'VIP', colour: 'red' })).json() as Tag;
  await call('POST', '/v1/custom-fields', { entity: 'lead', key: 'treatment', label: 'Treatment', type: 'text' });
  const flow = (name: string, steps: object[]) => call('POST', '/v1/workflows', { id: newId(), name, trigger: { kind: 'lead_created', match: null }, steps });
  expect((await flow('Call back', [{ id: 'a', kind: 'create_task', title: 'Call', dueInDays: 0, priority: 'high', assign: 'owner' }])).statusCode).toBe(201);
  expect((await flow('Tag them', [{ id: 'a', kind: 'add_tag', tagId: tag.id }])).statusCode).toBe(201);

  const lines = async () => ((await call('GET', '/v1/pipelines')).json() as Pipeline[]).map((p) => [p.name, p.stages.map((s) => s.name)]);
  const [sales] = (await call('GET', '/v1/pipelines')).json() as Pipeline[];
  expect((await call('POST', `/v1/pipelines/${sales!.id}/stages`, { name: 'Site visit', probability: 60 })).statusCode).toBe(201);
  const ours = await lines();
  const id = newId();
  const taken = await call('POST', '/v1/agency/snapshots', { id, name: 'Clinics' });
  expect([taken.statusCode, taken.json() as SnapshotTaken]).toMatchObject([201, { snapshot: { pipelines: 1, fields: 1, tags: 1, workflows: 1 }, skipped: ['Tag them'] }]);
  // Asked again after more was left out: what this one left out.
  expect((await flow('Tag them too', [{ id: 'a', kind: 'add_tag', tagId: tag.id }])).statusCode).toBe(201);
  const again = await call('POST', '/v1/agency/snapshots', { id, name: 'Clinics' });
  expect([again.statusCode, (again.json() as SnapshotTaken).skipped]).toEqual([200, ['Tag them']]);
  expect((await call('POST', '/v1/agency/snapshots', { id: newId(), name: 'Clinics' })).json().error.code).toBe('name_taken');
  const twice = await Promise.all([newId(), newId()].map((x) => call('POST', '/v1/agency/snapshots', { id: x, name: 'Twice' })));
  expect(twice.map((r) => r.statusCode).toSorted()).toEqual([201, 409]);
  expect((await call('DELETE', `/v1/agency/snapshots/${twice.find((r) => r.statusCode === 201)!.json().snapshot.id}`)).statusCode).toBe(204);

  const plain = await open('Plain');
  const full = await open('Smile Dental', id);
  expect([plain.status, full.status, (await open('Smile Dental', id, full.id)).status, (await open('Other name', null, full.id)).status, (await open('Smile Dental', null, full.id)).status]).toEqual([201, 201, 200, 409, 409]);
  const pushed = async () => ((await call('POST', `/v1/agency/snapshots/${id}/push`, { workspaceIds: [plain.id, full.id] })).json() as SnapshotPushed).results.map((r) => r.added);
  expect(await pushed()).toEqual([{ pipelines: 0, fields: 1, tags: 1, workflows: 1 }, { pipelines: 0, fields: 0, tags: 0, workflows: 0 }]);
  expect(await pushed()).toEqual([{ pipelines: 0, fields: 0, tags: 0, workflows: 0 }, { pipelines: 0, fields: 0, tags: 0, workflows: 0 }]);

  // A role the client lowered adds nothing, not even tags, which members may make.
  const owned = [plain.id, (await me()).user.id];
  await pg.query(`insert into memberships (id, workspace_id, user_id, role) select $1, $2, user_id, 'owner' from memberships where user_id <> $3 limit 1`, [newId(), ...owned]);
  await pg.query(`update memberships set role = 'member' where workspace_id = $1 and user_id = $2`, owned);
  await pg.query('delete from tags where workspace_id = $1', [plain.id]);
  expect((await pushed())[0]).toBeNull();
  await pg.query(`update memberships set role = 'owner' where workspace_id = $1 and user_id = $2`, owned);
  await pg.query('delete from memberships where workspace_id = $1 and user_id <> $2', owned);

  await go(full.id);
  // Its own stages, not the ones every workspace starts with.
  expect(await lines()).toEqual(ours);
  expect(ours).toMatchObject([['Sales', expect.arrayContaining(['Site visit'])]]);
  expect(((await call('GET', '/v1/tags')).json() as Tag[]).map((t) => t.name)).toEqual(['VIP']);
  expect(((await call('GET', '/v1/workflows')).json() as WorkflowPage).items.map((w) => w.name)).toEqual(['Call back']);
  expect((await agency()).accounts.map((a) => a.name)).toEqual(['ravi Studio', 'Plain', 'Smile Dental']);
  await go(home);
});

it('lets people in and out of the agency’s workspaces', async () => {
  const staffId = (await me(staff)).user.id;
  expect([(await me(staff)).agency, (await me()).agency]).toEqual([false, true]);
  expect((await call('GET', '/v1/agency', undefined, staff)).statusCode).toBe(403);
  expect((await call('POST', '/v1/agency/people', { userId: staffId, role: 'owner' }, staff)).statusCode).toBe(403);
  expect((await call('POST', '/v1/agency/people', { userId: (await me(other)).user.id, role: 'admin' })).statusCode).toBe(404);
  // Two at once with different roles: one of them is told so.
  const both = await Promise.all(['admin', 'owner'].map((role) => call('POST', '/v1/agency/people', { userId: staffId, role })));
  expect(both.map((r) => r.statusCode).sort()).toEqual([204, 409]);
  await pg.query(`update agency_members set role = 'admin' where user_id = $1`, [staffId]); // whoever came first
  expect((await me(staff)).workspaces).toHaveLength(3);
  expect((await agency(staff)).role).toBe('admin');
  expect((await call('DELETE', `/v1/agency/people/${(await me()).user.id}`, undefined, staff)).statusCode).toBe(403);
  expect((await call('DELETE', `/v1/agency/people/${(await me()).user.id}`)).statusCode).toBe(400);
  const out = await call('DELETE', `/v1/agency/people/${staffId}`);
  expect([out.statusCode, out.json()]).toEqual([200, { keptIn: [] }]);
  expect((await call('GET', '/v1/auth/me', undefined, staff)).statusCode).toBe(401);
});

it('shows clients nothing of the agency, and leaves their invitations to them', async () => {
  const { id } = await open('Clinic');
  await go(id);
  const client = await invite('client', 'admin');
  expect((await me(client)).agency).toBe(false);
  expect((await call('GET', '/v1/agency', undefined, client)).statusCode).toBe(403);
  expect((await call('POST', '/v1/agency/accounts', { id: newId(), name: 'Mine', snapshotId: null }, client)).statusCode).toBe(403);
  const [snapshot] = (await agency()).snapshots;
  for (const [method, path, body] of [['POST', 'snapshots', { id: newId(), name: 'Mine' }], ['DELETE', `snapshots/${snapshot!.id}`], ['POST', `snapshots/${snapshot!.id}/push`, { workspaceIds: [id] }]] as const) {
    expect((await call(method, `/v1/agency/${path}`, body, client)).statusCode).toBe(403);
  }
  // Whom the client's own people invited is not invited over it by the agency: that would make them the agency's, with another role.
  const ask = (role: string, token = owner) => call('POST', '/v1/invitations', { email: 'Colleague@agency.test', role }, token);
  expect((await ask('viewer', client)).statusCode).toBe(201);
  const no = await ask('admin');
  expect([no.statusCode, no.json().error.code]).toEqual([409, 'already_invited']);
  const kept = (await pg.query<{ role: string; by_agency: boolean }>("select role, by_agency from invitations where email = 'colleague@agency.test'")).rows;
  expect(kept).toMatchObject([{ role: 'viewer', by_agency: false }]);
  expect((await ask('member', client)).statusCode).toBe(201);
  await pg.query("update invitations set expires_at = now() - interval '1 minute' where email = 'colleague@agency.test'");
  expect((await ask('admin')).statusCode).toBe(201); // theirs had run out
  expect((await ask('viewer', client)).statusCode).toBe(201); // the client may
  await go(home);
});

it('hands a workspace over once the client owns it', async () => {
  const { id } = await open('Leaving');
  const release = (ownerId: string, token = owner, keepIds: string[] = []) => call('POST', `/v1/agency/accounts/${id}/release`, { ownerId, keepIds }, token);
  const owners = async () => (await agency()).accounts.find((a) => a.id === id)!.owners;
  expect((await release((await me()).user.id)).json().error.code).toBe('no_owner');
  for (const bad of [undefined, { ownerId: newId() }, { ownerId: newId(), keepIds: ['x'] }]) expect((await call('POST', `/v1/agency/accounts/${id}/release`, bad)).statusCode).toBe(400);
  expect(await owners()).toEqual([]);
  await go(id);
  const hook = (await call('POST', '/v1/webhooks', { id: newId(), url: 'https://x.example.com/x', events: ['lead.created'] })).json() as IssuedWebhook;
  const client = await invite('heir', 'admin');
  const clientId = (await me(client)).user.id;
  const [works, helps] = [await invite('works', 'member'), await invite('helps', 'admin')];
  const worksId = (await me(works)).user.id;
  expect((await call('PATCH', `/v1/members/${clientId}`, { role: 'owner' })).statusCode).toBeLessThan(300);
  expect((await release(clientId)).json().error.code).toBe('open_now');
  await go(home);
  expect((await release(clientId, other)).statusCode).toBe(404);
  expect(await owners()).toEqual([{ userId: clientId, name: 'heir', email: 'heir@agency.test' }]);
  expect((await agency()).accounts.find((a) => a.id === id)!.invited.map((p) => p.name)).toEqual(['heir', 'works', 'helps']);
  // A client who gave the agency less has not left this to it.
  const mine = async (role: string) => pg.query('update memberships set role = $1 where workspace_id = $2 and user_id = $3', [role, id, (await me()).user.id]);
  await mine('admin');
  expect((await release(clientId)).statusCode).toBe(403);
  await mine('owner');
  const both = await Promise.all([release(clientId, owner, [worksId]), release(clientId, owner, [worksId])]);
  expect(both.filter((r) => r.statusCode === 204)).toHaveLength(1);
  expect(both.filter((r) => r.statusCode !== 204)).toHaveLength(1);
  // Repeating a completed handover changes nothing and refuses cleanly.
  expect((await release(clientId, owner, [worksId])).statusCode).toBeGreaterThanOrEqual(400);
  // Whoever the agency invited stays only when it was said they are the client's.
  expect([(await call('GET', '/v1/auth/me', undefined, works)).statusCode, (await call('GET', '/v1/auth/me', undefined, helps)).statusCode]).toEqual([200, 401]);
  expect((await go(id)).statusCode).toBe(403);
  expect((await me(client)).agency).toBe(true);
  expect((await agency()).accounts.map((a) => a.name)).not.toContain('Leaving');
  // The agency knows where its webhooks go and what they sign with: on again only with an address and a secret given since.
  const [off] = (await call('GET', '/v1/webhooks', undefined, client)).json() as Webhook[];
  expect(off).toMatchObject({ id: hook.id, active: false, handedOver: true });
  const edit = (body: object) => call('PATCH', `/v1/webhooks/${hook.id}`, body, client);
  for (const half of [{}, { newSecret: true }, { url: off!.url }, { url: off!.url, newSecret: true }]) {
    const no = await edit({ active: true, expectedRevision: off!.revision, ...half });
    expect([no.statusCode, no.json().error.code]).toEqual([409, 'handed_over']);
  }
  // Partial reconfiguration without active: true keeps handedOver true until both url and secret are replaced.
  const halfUrl = (await edit({ url: off!.url, expectedRevision: off!.revision })).json() as Webhook;
  expect(halfUrl).toMatchObject({ active: false, handedOver: true });
  const ready = (await edit({ url: off!.url, newSecret: true, expectedRevision: halfUrl.revision })).json() as IssuedWebhook;
  expect(ready).toMatchObject({ active: false, handedOver: false });
  expect(ready.secret).not.toBe(hook.secret);
  expect((await pg.query('select old_secret_version from webhooks where id = $1', [hook.id])).rows).toEqual([{ old_secret_version: null }]);
  expect((await edit({ active: true, expectedRevision: ready.revision })).json()).toMatchObject({ active: true });
  expect((await call('GET', `/v1/webhooks/${hook.id}/deliveries`, undefined, client)).statusCode).toBe(200);
});

it('checks what is sent, and keeps other agencies out', async () => {
  const [snapshot] = (await agency()).snapshots;
  expect((await call('POST', '/v1/agency/accounts', { id: newId(), name: ' ', snapshotId: null })).statusCode).toBe(400);
  const plain = { id: newId(), name: 'Without a setup' };
  const sent = [];
  for (const id of [plain.id, plain.id, plain.id.toUpperCase()]) sent.push((await call('POST', '/v1/agency/accounts', { ...plain, id })).statusCode);
  expect(sent).toEqual([201, 200, 200]);
  // The same request twice at once is one workspace; with another name it is refused.
  const same = newId();
  const both = await Promise.all([0, 1].map(() => call('POST', '/v1/agency/accounts', { id: same, name: 'At once', snapshotId: snapshot!.id })));
  expect(both.map((r) => r.statusCode).toSorted()).toEqual([200, 201]);
  expect((await call('POST', '/v1/agency/accounts', { id: same, name: 'At twice', snapshotId: snapshot!.id })).json().error.code).toBe('id_taken');
  // What it was asked for with counts, not what it is called by now.
  await pg.query("update workspaces set name = 'Renamed' where id = $1", [same]);
  expect((await call('POST', '/v1/agency/accounts', { id: same, name: 'At once', snapshotId: snapshot!.id })).statusCode).toBe(200);
  expect((await pg.query("select diff from audit_logs where entity_id = $1 and action = 'workspace.created'", [same])).rows).toEqual([{ diff: null }]);
  expect((await call('POST', '/v1/agency/people', { userId: newId(), role: 'viewer' })).statusCode).toBe(400);
  expect((await call('POST', '/v1/agency/snapshots', { id: newId(), name: ' ' })).statusCode).toBe(400);
  expect((await call('POST', '/v1/agency/accounts/x/release', { ownerId: newId(), keepIds: [] })).statusCode).toBe(404);
  expect((await call('DELETE', '/v1/agency/snapshots/x')).statusCode).toBe(404);
  expect((await call('POST', `/v1/agency/snapshots/${snapshot!.id}/push`, { workspaceIds: [] })).statusCode).toBe(400);
  expect((await call('POST', `/v1/agency/snapshots/${snapshot!.id}/push`, { workspaceIds: [(await me(other)).workspace.id] })).statusCode).toBe(404);
  expect((await call('POST', `/v1/agency/snapshots/${snapshot!.id}/push`, { workspaceIds: [home] }, other)).statusCode).toBe(404);
  expect((await call('DELETE', `/v1/agency/snapshots/${snapshot!.id}`, undefined, other)).statusCode).toBe(404);
  expect((await call('POST', '/v1/agency/accounts', { id: newId(), name: 'X', snapshotId: snapshot!.id }, other)).statusCode).toBe(404);
  expect((await call('DELETE', `/v1/agency/snapshots/${snapshot!.id}`)).statusCode).toBe(204);
  expect((await call('GET', '/v1/agency', undefined, '')).statusCode).toBe(401);
});

it('waits for a webhook call that is out when accepting the client’s invitation lowers someone', async () => {
  for (const door of ['signed in', 'signing in'] as const) {
    const name = door.replace(' ', '-');
    const person = await invite(name, 'member');
    const { user } = await me(person);
    const { id } = await open(`Clinic ${name}`);
    await go(id);
    // The client's own owner invites them, before the agency lets them in with more.
    const client = await invite(`client-${name}`, 'admin');
    await call('PATCH', `/v1/members/${(await me(client)).user.id}`, { role: 'owner' });
    const { inviteUrl } = (await call('POST', '/v1/invitations', { email: user.email, role: 'member' }, client)).json();
    const token = inviteUrl.split('#')[1];
    await go(home);
    expect((await call('POST', '/v1/agency/people', { userId: user.id, role: 'admin' })).statusCode).toBe(204);
    await go(id, person);
    const hook = (await call('POST', '/v1/webhooks', { id: newId(), url: 'https://hooks.example.com/x', events: ['lead.created'] }, person)).json() as IssuedWebhook;
    await call('POST', '/v1/leads', { name: 'Asha' }, person);
    await pg.query(`update webhook_deliveries set claim = $2, next_at = now() + interval '1 minute' where webhook_id = $1`, [hook.id, newId()]);

    let done = false;
    const accepted = (door === 'signed in' ? call('POST', '/v1/invitations/accept', { token }, person) : call('POST', '/v1/auth/sign-in', { email: user.email, password: PASSWORD, invite: token }, ''))
      .then((r) => { done = true; return r.statusCode; });
    await expect.poll(async () => (await pg.query('select role from memberships where workspace_id = $1 and user_id = $2', [id, user.id])).rows, { timeout: 5000 }).toEqual([{ role: 'member' }]);
    await new Promise((later) => setTimeout(later, 700));
    expect([door, done]).toEqual([door, false]);
    await pg.query('update webhook_deliveries set claim = null where webhook_id = $1', [hook.id]);
    expect(await accepted).toBeLessThan(300);
    expect((await pg.query('select active from webhooks where id = $1', [hook.id])).rows).toEqual([{ active: false }]);
  }
});
