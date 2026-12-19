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
  owner = await signUp('Olive', 'olive@companies.test');
  member = await join(owner, 'mia@companies.test', 'member');
  viewer = await join(owner, 'vic@companies.test', 'viewer');
  other = await signUp('Otto', 'otto@elsewhere.test');
});
afterAll(() => app?.close());

describe('companies', () => {
  let acme = '';

  it('creates a company, cleaning up what people type', async () => {
    const res = await call('POST', '/v1/companies', {
      name: ' Acme Traders ', domain: 'https://www.Acme.in:443/about', phone: '+91 80 4000 1234', gstin: '29abcde1234f1z5',
      address: { city: ' Bengaluru ', line2: '' }, ownerId: await userId(member),
    }, owner);
    expect(res.statusCode).toBe(201);
    const c = res.json();
    expect(c).toMatchObject({ name: 'Acme Traders', domain: 'acme.in', phone: '+918040001234', gstin: '29ABCDE1234F1Z5', address: { city: 'Bengaluru' }, contactCount: 0 });
    acme = c.id;
  });

  it('a retry with the same id returns the same company', async () => {
    const id = newId();
    expect((await call('POST', '/v1/companies', { id, name: 'Retry Ltd' }, member)).statusCode).toBe(201);
    const again = await call('POST', '/v1/companies', { id, name: 'Retry Ltd' }, member);
    expect([again.statusCode, again.json().id]).toEqual([200, id]);
  });

  it('refuses a retried create whose body changed', async () => {
    const id = newId();
    expect((await call('POST', '/v1/companies', { id, name: 'First Ltd' }, member)).statusCode).toBe(201);
    const again = await call('POST', '/v1/companies', { id, name: 'Second Ltd' }, member);
    expect([again.statusCode, again.json().error.code]).toEqual([409, 'id_reused']);
  });

  it('lists only the companies named by ids, in one request', async () => {
    const a = (await call('POST', '/v1/companies', { name: 'Ids A' }, member)).json().id as string;
    const b = (await call('POST', '/v1/companies', { name: 'Ids B' }, member)).json().id as string;
    const theirs = (await call('POST', '/v1/companies', { name: 'Ids Theirs' }, other)).json().id as string;
    const res = await call('GET', `/v1/companies?ids=${[a, b, theirs].join(',')}`, undefined, member);
    expect(res.json().items.map((c: { id: string }) => c.id).sort()).toEqual([a, b].sort());
    expect((await call('GET', '/v1/companies?ids=not-an-id', undefined, member)).statusCode).toBe(400);
    expect((await call('DELETE', `/v1/companies/${theirs}`, undefined, other)).statusCode).toBe(204);
  });

  it('counts its contacts, and searches by name or domain', async () => {
    await call('POST', '/v1/contacts', { name: 'Ann', companyId: acme }, owner);
    await call('POST', '/v1/contacts', { name: 'Ben', companyId: acme }, owner);
    expect((await call('GET', `/v1/companies/${acme}`, undefined, viewer)).json().contactCount).toBe(2);
    const byName = (await call('GET', '/v1/companies?q=trad', undefined, viewer)).json();
    const byDomain = (await call('GET', '/v1/companies?q=acme.', undefined, viewer)).json();
    expect([byName.items.map((c: { id: string }) => c.id), byDomain.items.map((c: { id: string }) => c.id)]).toEqual([[acme], [acme]]);
  });

  it('pages through with a cursor', async () => {
    for (const n of ['P1', 'P2', 'P3']) await call('POST', '/v1/companies', { name: n }, owner);
    const first = (await call('GET', '/v1/companies?limit=2', undefined, owner)).json();
    const second = (await call('GET', `/v1/companies?limit=2&cursor=${first.nextCursor}`, undefined, owner)).json();
    const names = [...first.items, ...second.items].map((c: { name: string }) => c.name);
    expect(names.slice(0, 3)).toEqual(['P3', 'P2', 'P1']);
    expect(new Set(names).size).toBe(names.length);
  });

  it('updates fields and refuses bad input', async () => {
    const res = await call('PATCH', `/v1/companies/${acme}`, { domain: '', phone: null }, member);
    expect(res.json()).toMatchObject({ domain: null, phone: null, name: 'Acme Traders' });
    for (const body of [{ name: ' ' }, { domain: 'acme' }, { gstin: '29ABC' }, { phone: '123' }]) {
      expect((await call('PATCH', `/v1/companies/${acme}`, body, owner)).statusCode).toBe(400);
    }
    expect((await call('PATCH', `/v1/companies/${acme}`, { ownerId: await userId(other) }, owner)).json().error.code).toBe('owner_not_member');
  });

  it('viewers read only; other workspaces see nothing', async () => {
    expect((await call('POST', '/v1/companies', { name: 'Nope' }, viewer)).statusCode).toBe(403);
    expect((await call('PATCH', `/v1/companies/${acme}`, { name: 'Nope' }, viewer)).statusCode).toBe(403);
    expect((await call('GET', `/v1/companies/${acme}`, undefined, other)).statusCode).toBe(404);
    expect((await call('GET', '/v1/companies', undefined, other)).json().items).toEqual([]);
    expect((await call('DELETE', `/v1/companies/${acme}`, undefined, other)).statusCode).toBe(404);
  });

  it('deleting keeps its contacts, without the link, and is safe to retry', async () => {
    expect((await call('DELETE', `/v1/companies/${acme}`, undefined, member)).statusCode).toBe(204);
    expect((await call('DELETE', `/v1/companies/${acme}`, undefined, member)).statusCode).toBe(204);
    expect((await call('GET', `/v1/companies/${acme}`, undefined, owner)).statusCode).toBe(404);
    const ann = (await call('GET', '/v1/contacts?q=Ann', undefined, owner)).json().items[0];
    expect(ann).toMatchObject({ name: 'Ann', companyId: null });
    // A deleted company cannot be linked again, on create or update.
    const relink = await call('PATCH', `/v1/contacts/${ann.id}`, { companyId: acme }, owner);
    const fresh = await call('POST', '/v1/contacts', { name: 'Cal', companyId: acme }, owner);
    expect([relink.statusCode, relink.json().error.code, fresh.statusCode]).toEqual([400, 'company_not_found', 400]);
    const rows = (await pg.query<{ action: string }>(`select action from audit_logs where entity_id = '${acme}' order by created_at`)).rows;
    expect(rows.map((r) => r.action)).toEqual(['company.created', 'company.updated', 'company.deleted']);
  });
});
