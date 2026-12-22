import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CustomField, Pipeline, SetupState, StarterResult, Tag, WorkflowPage } from '@c2b/schemas';
import { testApp } from './helpers.js';

let app: NestFastifyApplication;
let ip = 0;
const call = (method: 'GET' | 'POST' | 'DELETE', url: string, body?: object, token?: string) =>
  app.inject({ method, url, payload: body, remoteAddress: `10.42.0.${++ip}`, headers: token ? { authorization: `Bearer ${token}` } : {} });
const PASSWORD = 'long enough pass';
let owner = '';
let member = '';
let other = '';
const get = async <T>(url: string, token = owner) => (await call('GET', url, undefined, token)).json() as T;
const names = async (token = owner) => {
  const list = async (url: string) => (await get<{ items: { name?: string; title?: string }[] }>(url, token)).items.map((x) => x.name ?? x.title);
  return { leads: await list('/v1/leads'), contacts: await list('/v1/contacts'), companies: await list('/v1/companies'), projects: await list('/v1/projects'), deals: await list('/v1/deals'), tasks: await list('/v1/tasks') };
};

beforeAll(async () => {
  ({ app } = await testApp());
  const signUp = async (name: string) => (await call('POST', '/v1/auth/sign-up', { name, email: `${name}@setup.test`, password: PASSWORD, workspaceName: `${name} Studio` })).json().token;
  owner = await signUp('ravi');
  other = await signUp('other');
  const { inviteUrl } = (await call('POST', '/v1/invitations', { email: 'member@setup.test', role: 'member' }, owner)).json();
  member = (await call('POST', '/v1/invitations/accept-new', { token: inviteUrl.split('#')[1], name: 'member', password: PASSWORD })).json().token;
});
afterAll(() => app?.close());

describe('setting up', () => {
  it('adds a starter set once, keeps what is there, and adds only what another set lacks', async () => {
    await call('POST', '/v1/tags', { name: 'REFERRAL', colour: 'red' }, owner);
    const both = await Promise.all([call('POST', '/v1/setup/starter', { industry: 'agency' }, owner), call('POST', '/v1/setup/starter', { industry: 'agency' }, owner)]);
    const results = both.map((r) => r.json() as StarterResult).sort((x, y) => y.fields - x.fields);
    expect(results).toEqual([{ pipelines: 1, fields: 3, tags: 2, workflows: 5 }, { pipelines: 0, fields: 0, tags: 0, workflows: 0 }]);
    expect((await get<Tag[]>('/v1/tags')).find((t) => t.name === 'REFERRAL')?.colour).toBe('red');
    const made = (await get<Pipeline[]>('/v1/pipelines')).find((p) => p.name === 'New business')!;
    expect(made.stages.map((s) => [s.name, s.kind])).toEqual([['Enquiry', 'open'], ['Discovery call', 'open'], ['Proposal sent', 'open'], ['Negotiation', 'open'], ['Won', 'won'], ['Lost', 'lost']]);
    expect((await get<WorkflowPage>('/v1/workflows')).items.every((w) => !w.live)).toBe(true);
    expect((await call('POST', '/v1/setup/starter', { industry: 'clinic' }, owner)).json()).toEqual({ pipelines: 1, fields: 3, tags: 2, workflows: 0 });
    for (const industry of ['real_estate', 'coaching']) expect((await call('POST', '/v1/setup/starter', { industry }, owner)).json()).toMatchObject({ pipelines: 1 });
    expect(await get<CustomField[]>('/v1/custom-fields', other)).toEqual([]);
    expect((await call('POST', '/v1/setup/starter', { industry: 'constructor' }, owner)).statusCode).toBe(400);
  });

  it('adds sample data once, and removes only that', async () => {
    const real = (await call('POST', '/v1/leads', { name: 'Real lead' }, owner)).json();
    const before = await names();
    expect((await Promise.all([call('POST', '/v1/setup/sample', undefined, owner), call('POST', '/v1/setup/sample', undefined, owner)])).map((r) => r.statusCode)).toEqual([204, 204]);
    const now = await names();
    expect([now.leads.length, now.contacts.length, now.companies.length, now.projects.length, now.deals.length, now.tasks.length]).toEqual([4, 2, 2, 1, 2, 2]);
    expect(Object.values(await names(other)).flat()).toEqual([]);
    expect(await get<SetupState>('/v1/setup', member)).toEqual({ business: false, leads: true, workflow: false, sample: true });
    expect((await call('DELETE', '/v1/setup/sample', undefined, other)).statusCode).toBe(204); // removes its own, which is none
    expect((await names()).leads).toHaveLength(4);
    expect((await call('DELETE', '/v1/setup/sample', undefined, owner)).statusCode).toBe(204);
    expect(await names()).toEqual(before);
    expect((await call('GET', `/v1/leads/${real.id}`, undefined, owner)).statusCode).toBe(200);
    expect((await get<SetupState>('/v1/setup')).sample).toBe(false);
    expect((await call('POST', '/v1/setup/sample', undefined, other)).statusCode).toBe(204);
    expect(await get<SetupState>('/v1/setup', other)).toMatchObject({ leads: false, sample: true }); // samples are not first leads
  });

  it('is for owners and admins', async () => {
    const codes = [await call('POST', '/v1/setup/starter', { industry: 'agency' }, member), await call('POST', '/v1/setup/sample', undefined, member), await call('DELETE', '/v1/setup/sample', undefined, member)];
    expect(codes.map((r) => r.statusCode)).toEqual([403, 403, 403]);
    expect((await call('GET', '/v1/setup')).statusCode).toBe(401);
  });
});
