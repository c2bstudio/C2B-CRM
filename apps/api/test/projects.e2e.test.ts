import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import type { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { newId } from '@c2b/db';
import { testApp } from './helpers.js';

let app: NestFastifyApplication;
let pg: PGlite;
let ip = 3000;

const call = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, body?: object, token?: string) =>
  app.inject({
    method, url, payload: body, remoteAddress: `10.9.${Math.floor(++ip / 250)}.${ip % 250}`,
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });

const signUp = async (name: string, email: string) =>
  (await call('POST', '/v1/auth/sign-up', { name, email, password: 'long enough pass', workspaceName: `${name} Co` })).json().token as string;

async function join(owner: string, email: string, role: 'member' | 'viewer'): Promise<string> {
  const { inviteUrl } = (await call('POST', '/v1/invitations', { email, role }, owner)).json();
  const res = await call('POST', '/v1/invitations/accept-new', { token: inviteUrl.split('#')[1], name: role, password: 'long enough pass' });
  return res.json().token as string;
}
const userId = async (token: string) => (await call('GET', '/v1/auth/me', undefined, token)).json().user.id as string;

let owner = '';
let member = '';
let viewer = '';
let other = '';

beforeAll(async () => {
  ({ app, pg } = await testApp());
  owner = await signUp('Olive', 'olive@projects.test');
  member = await join(owner, 'mia@projects.test', 'member');
  viewer = await join(owner, 'vic@projects.test', 'viewer');
  other = await signUp('Otto', 'otto@elsewhere.test');
});
afterAll(() => app?.close());

describe('projects', () => {
  let project = '';
  const ms = (p: { milestones: { id: string; name: string }[] }) => p.milestones.map((m) => m.name);

  it('creates a project for a contact, planning by default, with no progress', async () => {
    const contact = (await call('POST', '/v1/contacts', { name: 'Asha' }, owner)).json().id;
    const res = await call('POST', '/v1/projects', { name: ' Website build ', contactId: contact, startOn: '2027-01-01', dueOn: '2027-03-31' }, member);
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ name: 'Website build', contactId: contact, status: 'planning', progress: 0, milestones: [] });
    project = res.json().id;
  });

  it('a retry with the same id returns the same project', async () => {
    const id = newId();
    expect((await call('POST', '/v1/projects', { id, name: 'Retry' }, owner)).statusCode).toBe(201);
    const again = await call('POST', '/v1/projects', { id, name: 'Retry' }, owner);
    const other = await call('POST', '/v1/projects', { id, name: 'Other' }, owner);
    expect([other.statusCode, other.json().error.code]).toEqual([409, 'id_reused']);
    expect([again.statusCode, again.json().id]).toEqual([200, id]);
  });

  it('refuses a due date before the start, also against the stored start', async () => {
    expect((await call('POST', '/v1/projects', { name: 'Bad', startOn: '2027-02-01', dueOn: '2027-01-01' }, owner)).statusCode).toBe(400);
    const res = await call('PATCH', `/v1/projects/${project}`, { dueOn: '2026-12-01' }, owner);
    expect([res.statusCode, res.json().error.message]).toEqual([400, 'dueOn: The due date comes before the start']);
  });

  it('works out progress from weighted milestones', async () => {
    let p = (await call('POST', `/v1/projects/${project}/milestones`, { name: 'Design', weight: 1 }, member)).json();
    p = (await call('POST', `/v1/projects/${project}/milestones`, { name: 'Build', weight: 3 }, member)).json();
    p = (await call('POST', `/v1/projects/${project}/milestones`, { name: 'Launch', clientVisible: true }, member)).json();
    expect(ms(p)).toEqual(['Design', 'Build', 'Launch']);
    const [design, build] = p.milestones;
    p = (await call('PATCH', `/v1/projects/${project}/milestones/${design.id}`, { done: true }, member)).json();
    expect(p.progress).toBe(20); // 1 of 5
    p = (await call('PATCH', `/v1/projects/${project}/milestones/${build.id}`, { done: true }, member)).json();
    expect(p.progress).toBe(80);
    const doneAt = p.milestones[1].doneAt;
    p = (await call('PATCH', `/v1/projects/${project}/milestones/${build.id}`, { done: true }, member)).json();
    expect(p.milestones[1].doneAt).toBe(doneAt);
    p = (await call('PATCH', `/v1/projects/${project}/milestones/${build.id}`, { done: false }, member)).json();
    expect([p.progress, p.milestones[1].doneAt]).toEqual([20, null]);
  });

  it('reorders milestones and closes gaps on delete', async () => {
    let p = (await call('GET', `/v1/projects/${project}`, undefined, viewer)).json();
    const launch = p.milestones[2];
    p = (await call('PATCH', `/v1/projects/${project}/milestones/${launch.id}`, { position: 0 }, member)).json();
    expect(ms(p)).toEqual(['Launch', 'Design', 'Build']);
    p = (await call('PATCH', `/v1/projects/${project}/milestones/${launch.id}`, { position: 99 }, member)).json();
    expect(ms(p)).toEqual(['Design', 'Build', 'Launch']);
    p = (await call('DELETE', `/v1/projects/${project}/milestones/${p.milestones[0].id}`, undefined, member)).json();
    expect(ms(p)).toEqual(['Build', 'Launch']);
    expect(p.milestones.map((m: { position: number }) => m.position)).toEqual([0, 1]);
    expect(p.progress).toBe(0); // Design was the done one
  });

  it('lists by status and name; viewers read only; other workspaces see nothing', async () => {
    await call('PATCH', `/v1/projects/${project}`, { status: 'active' }, member);
    const active = (await call('GET', '/v1/projects?status=active', undefined, viewer)).json();
    expect(active.items.map((x: { id: string }) => x.id)).toEqual([project]);
    expect((await call('GET', '/v1/projects?q=website', undefined, viewer)).json().items).toHaveLength(1);
    expect((await call('POST', '/v1/projects', { name: 'No' }, viewer)).statusCode).toBe(403);
    expect((await call('POST', `/v1/projects/${project}/milestones`, { name: 'No' }, viewer)).statusCode).toBe(403);
    expect((await call('GET', `/v1/projects/${project}`, undefined, other)).statusCode).toBe(404);
    expect((await call('POST', `/v1/projects/${project}/milestones`, { name: 'Sneak' }, other)).statusCode).toBe(404);
  });

  it('a retried milestone create returns the project, but a changed body is refused', async () => {
    const p = (await call('POST', '/v1/projects', { name: 'Retries' }, owner)).json();
    const id = newId();
    const first = await call('POST', `/v1/projects/${p.id}/milestones`, { id, name: 'Plan' }, member);
    const again = await call('POST', `/v1/projects/${p.id}/milestones`, { id, name: 'Plan' }, member);
    expect([first.statusCode, again.statusCode]).toEqual([200, 200]);
    expect(again.json().milestones).toHaveLength(1);
    const changed = await call('POST', `/v1/projects/${p.id}/milestones`, { id, name: 'Other' }, member);
    expect([changed.statusCode, changed.json().error.code]).toEqual([409, 'id_reused']);
  });

  it('refuses a milestone edit from an older revision, but not a retry of the same edit', async () => {
    const p = (await call('POST', '/v1/projects', { name: 'Versions' }, owner)).json();
    const m = (await call('POST', `/v1/projects/${p.id}/milestones`, { name: 'Draft' }, member)).json().milestones[0];
    expect(m.revision).toBe(0);
    const first = await call('PATCH', `/v1/projects/${p.id}/milestones/${m.id}`, { name: 'Tab one', expectedRevision: 0 }, member);
    expect([first.statusCode, first.json().milestones[0].revision]).toEqual([200, 1]);
    const retry = await call('PATCH', `/v1/projects/${p.id}/milestones/${m.id}`, { name: 'Tab one', expectedRevision: 0 }, member);
    expect(retry.statusCode).toBe(200);
    const stale = await call('PATCH', `/v1/projects/${p.id}/milestones/${m.id}`, { name: 'Tab two', expectedRevision: 0 }, member);
    expect([stale.statusCode, stale.json().error.code]).toEqual([409, 'milestone_changed']);
    expect((await call('GET', `/v1/projects/${p.id}`, undefined, member)).json().milestones[0].name).toBe('Tab one');
  });

  it('soft-deletes a project; its milestones can no longer change', async () => {
    const p = (await call('POST', '/v1/projects', { name: 'Short lived' }, owner)).json();
    expect((await call('DELETE', `/v1/projects/${p.id}`, undefined, member)).statusCode).toBe(204);
    expect((await call('DELETE', `/v1/projects/${p.id}`, undefined, member)).statusCode).toBe(204);
    expect((await call('GET', `/v1/projects/${p.id}`, undefined, owner)).statusCode).toBe(404);
    expect((await call('POST', `/v1/projects/${p.id}/milestones`, { name: 'Late' }, owner)).statusCode).toBe(404);
  });
});
