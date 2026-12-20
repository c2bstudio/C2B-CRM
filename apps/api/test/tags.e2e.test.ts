import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testApp } from './helpers.js';

let app: NestFastifyApplication;
let ip = 0;
const call = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, body?: object, token?: string) =>
  app.inject({
    method, url, payload: body, remoteAddress: `10.30.${Math.floor(++ip / 250)}.${ip % 250}`,
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });

const PASSWORD = 'long enough pass';
let owner = '';
let member = '';
let viewer = '';
let other = '';

async function join(role: 'member' | 'viewer', email: string): Promise<string> {
  const { inviteUrl } = (await call('POST', '/v1/invitations', { email, role }, owner)).json();
  return (await call('POST', '/v1/invitations/accept-new', { token: inviteUrl.split('#')[1], name: role, password: PASSWORD })).json().token;
}

beforeAll(async () => {
  ({ app } = await testApp());
  owner = (await call('POST', '/v1/auth/sign-up', { name: 'Ravi', email: 'ravi@tags.test', password: PASSWORD, workspaceName: 'Ravi Studio' })).json().token;
  other = (await call('POST', '/v1/auth/sign-up', { name: 'Other', email: 'other@tags.test', password: PASSWORD, workspaceName: 'Other Co' })).json().token;
  member = await join('member', 'member@tags.test');
  viewer = await join('viewer', 'viewer@tags.test');
});
afterAll(() => app?.close());

describe('tags', () => {
  let hot = '';
  let vip = '';
  const contactIds: string[] = [];

  it('members create tags; the same name in any case gives back the same tag; viewers only read', async () => {
    const res = await call('POST', '/v1/tags', { name: 'Hot', colour: 'red' }, member);
    expect([res.statusCode, res.json()]).toMatchObject([201, { name: 'Hot', colour: 'red', uses: { contact: 0, company: 0, lead: 0 } }]);
    hot = res.json().id;
    const again = await call('POST', '/v1/tags', { name: 'hot' }, member);
    expect([again.statusCode, again.json().id]).toEqual([200, hot]);
    vip = (await call('POST', '/v1/tags', { name: 'VIP' }, owner)).json().id;
    expect((await call('POST', '/v1/tags', { name: 'Nope' }, viewer)).statusCode).toBe(403);
    expect((await call('POST', '/v1/tags', { name: 'x', role: 'admin' }, owner)).statusCode).toBe(400);
    // The server picks ids: a client id is refused.
    expect((await call('POST', '/v1/tags', { name: 'x', id: '01a29237-7e9b-725c-8653-0d4e96eb263b' }, owner)).statusCode).toBe(400);
    expect((await call('GET', '/v1/tags', undefined, viewer)).json().map((t: { name: string }) => t.name)).toEqual(['Hot', 'VIP']);
    expect((await call('GET', '/v1/tags', undefined, other)).json()).toEqual([]);
  });

  it('bulk-tags records, shows their tags, and filters lists by any of several tags', async () => {
    for (let i = 0; i < 30; i++) contactIds.push((await call('POST', '/v1/contacts', { name: `Person ${i}` }, member)).json().id);
    const res = await call('POST', '/v1/tags/apply', { entity: 'contact', ids: contactIds, add: [hot] }, member);
    expect(res.json()).toEqual({ added: 30, removed: 0 });
    expect((await call('POST', '/v1/tags/apply', { entity: 'contact', ids: contactIds.slice(0, 2), add: [vip], remove: [hot] }, member)).json()).toEqual({ added: 2, removed: 2 });
    const list = (await call('GET', '/v1/contacts?limit=100', undefined, viewer)).json().items as { id: string; tags: string[] }[];
    expect(list.find((c) => c.id === contactIds[0])!.tags).toEqual([vip]);
    expect(list.find((c) => c.id === contactIds[5])!.tags).toEqual([hot]);
    expect((await call('GET', `/v1/contacts?limit=100&tags=${vip}`, undefined, viewer)).json().items).toHaveLength(2);
    expect((await call('GET', `/v1/contacts?limit=100&tags=${vip},${hot}`, undefined, viewer)).json().items).toHaveLength(30);
    expect((await call('GET', '/v1/contacts?tags=nope', undefined, viewer)).statusCode).toBe(400);
    const company = (await call('POST', '/v1/companies', { name: 'Acme' }, member)).json();
    await call('POST', '/v1/tags/apply', { entity: 'company', ids: [company.id], add: [vip] }, member);
    expect((await call('GET', `/v1/companies?tags=${vip}`, undefined, viewer)).json().items.map((c: { name: string }) => c.name)).toEqual(['Acme']);
    const lead = (await call('POST', '/v1/leads', { name: 'Lead' }, member)).json();
    await call('POST', '/v1/tags/apply', { entity: 'lead', ids: [lead.id], add: [vip] }, member);
    expect((await call('GET', `/v1/leads/${lead.id}`, undefined, viewer)).json().tags).toEqual([vip]);
  });

  it('refuses viewers, unknown tags, missing records and another workspace', async () => {
    expect((await call('POST', '/v1/tags/apply', { entity: 'contact', ids: [contactIds[0]], add: [hot] }, viewer)).statusCode).toBe(403);
    expect((await call('POST', '/v1/tags/apply', { entity: 'contact', ids: [contactIds[0]], add: ['00000000-0000-4000-8000-000000000000'] }, member)).statusCode).toBe(400);
    expect((await call('POST', '/v1/tags/apply', { entity: 'contact', ids: ['00000000-0000-4000-8000-000000000000'], add: [hot] }, member)).statusCode).toBe(404);
    expect((await call('POST', '/v1/tags/apply', { entity: 'contact', ids: [contactIds[0]], add: [hot], remove: [hot] }, member)).statusCode).toBe(400);
    expect((await call('POST', '/v1/tags/apply', { entity: 'contact', ids: [contactIds[0]] }, member)).statusCode).toBe(400);
    // Another workspace cannot use these tags or reach these records.
    const theirs = (await call('POST', '/v1/contacts', { name: 'Theirs' }, other)).json().id;
    expect((await call('POST', '/v1/tags/apply', { entity: 'contact', ids: [theirs], add: [hot] }, other)).statusCode).toBe(400);
    expect((await call('POST', '/v1/tags/apply', { entity: 'contact', ids: [contactIds[0]], add: [] , remove: [hot] }, other)).statusCode).toBe(404);
    expect((await call('PATCH', `/v1/tags/${hot}`, { name: 'Mine' }, other)).statusCode).toBe(404);
  });

  it('owners rename, merge and delete tags; members cannot', async () => {
    expect((await call('PATCH', `/v1/tags/${hot}`, { name: 'Warm' }, member)).statusCode).toBe(403);
    expect((await call('PATCH', `/v1/tags/${hot}`, { name: 'vip' }, owner)).statusCode).toBe(409);
    expect((await call('PATCH', `/v1/tags/${hot}`, { name: 'Warm', colour: 'amber' }, owner)).json()).toMatchObject({ name: 'Warm', colour: 'amber' });
    // Merging moves every link, keeping one where a record had both.
    const merged = await call('POST', `/v1/tags/${hot}/merge`, { into: vip }, owner);
    expect([merged.statusCode, merged.json().uses]).toEqual([200, { contact: 30, company: 1, lead: 1 }]);
    expect((await call('GET', '/v1/tags', undefined, owner)).json().map((t: { name: string }) => t.name)).toEqual(['VIP']);
    expect((await call('POST', `/v1/tags/${vip}/merge`, { into: vip }, owner)).statusCode).toBe(400);
    expect((await call('DELETE', `/v1/tags/${vip}`, undefined, member)).statusCode).toBe(403);
    expect((await call('DELETE', `/v1/tags/${vip}`, undefined, owner)).statusCode).toBe(204);
    const c = (await call('GET', `/v1/contacts/${contactIds[0]}`, undefined, owner)).json();
    expect([c.name, c.tags]).toEqual(['Person 0', []]);
    expect((await call('DELETE', `/v1/tags/${vip}`, undefined, owner)).statusCode).toBe(404);
  });
});
