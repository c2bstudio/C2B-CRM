import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { newId } from '@c2b/db';
import type { Agency, Me, SnapshotPushed, SnapshotTaken, Tag, WorkflowPage } from '@c2b/schemas';
import { testApp } from './helpers.js';

let app: NestFastifyApplication;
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
  ({ app } = await testApp());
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

  const id = newId();
  const taken = await call('POST', '/v1/agency/snapshots', { id, name: 'Clinics' });
  expect([taken.statusCode, taken.json() as SnapshotTaken]).toMatchObject([201, { snapshot: { pipelines: 1, fields: 1, tags: 1, workflows: 1 }, skipped: ['Tag them'] }]);
  expect((await call('POST', '/v1/agency/snapshots', { id, name: 'Clinics' })).statusCode).toBe(200);
  expect((await call('POST', '/v1/agency/snapshots', { id: newId(), name: 'Clinics' })).json().error.code).toBe('name_taken');

  const plain = await open('Plain');
  const full = await open('Smile Dental', id);
  expect([plain.status, full.status, (await open('Smile Dental', id, full.id)).status, (await open('Other name', null, full.id)).status]).toEqual([201, 201, 200, 409]);
  const pushed = async () => ((await call('POST', `/v1/agency/snapshots/${id}/push`, { workspaceIds: [plain.id, full.id] })).json() as SnapshotPushed).results.map((r) => r.added);
  expect(await pushed()).toEqual([{ pipelines: 0, fields: 1, tags: 1, workflows: 1 }, { pipelines: 0, fields: 0, tags: 0, workflows: 0 }]);
  expect(await pushed()).toEqual([{ pipelines: 0, fields: 0, tags: 0, workflows: 0 }, { pipelines: 0, fields: 0, tags: 0, workflows: 0 }]);

  await go(full.id);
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
  expect((await call('POST', '/v1/agency/people', { userId: staffId, role: 'admin' })).statusCode).toBe(204);
  expect((await me(staff)).workspaces).toHaveLength(3);
  expect((await agency(staff)).role).toBe('admin');
  expect((await call('DELETE', `/v1/agency/people/${(await me()).user.id}`, undefined, staff)).statusCode).toBe(403);
  expect((await call('DELETE', `/v1/agency/people/${(await me()).user.id}`)).statusCode).toBe(400);
  expect((await call('DELETE', `/v1/agency/people/${staffId}`)).statusCode).toBe(204);
  expect((await call('GET', '/v1/auth/me', undefined, staff)).statusCode).toBe(401);
});

it('hands a workspace over once the client owns it, and shows clients nothing of the agency', async () => {
  const { id } = await open('Leaving');
  expect((await call('POST', `/v1/agency/accounts/${id}/release`)).json().error.code).toBe('no_owner');
  await go(id);
  const client = await invite('client', 'admin');
  const clientId = (await me(client)).user.id;
  expect((await me(client)).agency).toBe(false);
  expect((await call('GET', '/v1/agency', undefined, client)).statusCode).toBe(403);
  expect((await call('POST', '/v1/agency/accounts', { id: newId(), name: 'Mine', snapshotId: null }, client)).statusCode).toBe(403);
  expect((await call('PATCH', `/v1/members/${clientId}`, { role: 'owner' })).statusCode).toBeLessThan(300);
  expect((await call('POST', `/v1/agency/accounts/${id}/release`)).json().error.code).toBe('open_now');
  await go(home);
  expect((await call('POST', `/v1/agency/accounts/${id}/release`, undefined, other)).statusCode).toBe(404);
  expect((await call('POST', `/v1/agency/accounts/${id}/release`)).statusCode).toBe(204);
  expect((await go(id)).statusCode).toBe(403);
  expect((await me(client)).agency).toBe(true);
  expect((await agency()).accounts.map((a) => a.name)).not.toContain('Leaving');
});

it('checks what is sent, and keeps other agencies out', async () => {
  const [snapshot] = (await agency()).snapshots;
  expect((await call('POST', '/v1/agency/accounts', { id: newId(), name: ' ', snapshotId: null })).statusCode).toBe(400);
  expect((await call('POST', '/v1/agency/people', { userId: newId(), role: 'viewer' })).statusCode).toBe(400);
  expect((await call('POST', `/v1/agency/snapshots/${snapshot!.id}/push`, { workspaceIds: [] })).statusCode).toBe(400);
  expect((await call('POST', `/v1/agency/snapshots/${snapshot!.id}/push`, { workspaceIds: [(await me(other)).workspace.id] })).statusCode).toBe(404);
  expect((await call('POST', `/v1/agency/snapshots/${snapshot!.id}/push`, { workspaceIds: [home] }, other)).statusCode).toBe(404);
  expect((await call('DELETE', `/v1/agency/snapshots/${snapshot!.id}`, undefined, other)).statusCode).toBe(404);
  expect((await call('POST', '/v1/agency/accounts', { id: newId(), name: 'X', snapshotId: snapshot!.id }, other)).statusCode).toBe(404);
  expect((await call('DELETE', `/v1/agency/snapshots/${snapshot!.id}`)).statusCode).toBe(204);
  expect((await call('GET', '/v1/agency', undefined, '')).statusCode).toBe(401);
});
