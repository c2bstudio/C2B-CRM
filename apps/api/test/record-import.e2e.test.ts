import { randomUUID } from 'node:crypto';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testApp } from './helpers.js';

let app: NestFastifyApplication;
let ip = 7000;

const call = (method: 'GET' | 'POST' | 'PATCH', url: string, body?: object, token?: string) =>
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

const contactRow = (over: Record<string, string> = {}) => ({ ref: randomUUID(), name: 'Ravi Kumar', email: 'Ravi@Kumar.in', phone: '98450 11111', company: 'Kumar Traders', ...over });

let owner = '';
let member = '';
let other = '';

beforeAll(async () => {
  ({ app } = await testApp());
  owner = await signUp('Ira', 'ira@records-import.test');
  member = await join(owner, 'max@records-import.test', 'member');
  other = await signUp('Oz', 'oz@elsewhere-records.test');
});
afterAll(() => app?.close());

describe('POST /v1/contacts/import', () => {
  it('adds contacts, links or makes their company, and adds nothing when the file is sent again', async () => {
    const rows = [contactRow(), contactRow({ name: 'Sana', email: '', phone: '', company: 'kumar traders' }), contactRow({ name: '', email: 'bad', phone: '' })];
    const first = await call('POST', '/v1/contacts/import', { rows }, owner);
    expect([first.statusCode, first.json()]).toEqual([200, { created: 2, updated: 0, skipped: 0, failed: [{ index: 2, reason: '“bad” is not an email address' }] }]);
    const again = await call('POST', '/v1/contacts/import', { rows }, owner);
    expect(again.json()).toEqual({ created: 0, updated: 0, skipped: 2, failed: [{ index: 2, reason: '“bad” is not an email address' }] });

    const { items } = (await call('GET', '/v1/contacts?q=Ravi', undefined, owner)).json();
    expect(items[0]).toMatchObject({ name: 'Ravi Kumar', email: 'ravi@kumar.in', phone: '+919845011111' });
    const companies = (await call('GET', '/v1/companies?q=Kumar', undefined, owner)).json().items;
    expect(companies).toHaveLength(1);
    const sana = (await call('GET', '/v1/contacts?q=Sana', undefined, owner)).json().items[0];
    expect([items[0].companyId, sana.companyId]).toEqual([companies[0].id, companies[0].id]);
    expect((await call('GET', '/v1/contacts?q=Ravi', undefined, other)).json().items).toHaveLength(0);
  });

  it('skips a matching contact, or fills only its empty fields when asked', async () => {
    await call('POST', '/v1/contacts', { name: 'Meera', email: 'meera@x.in' }, owner);
    const row = contactRow({ name: 'Meera Again', email: 'MEERA@x.in', phone: '98450 22222', company: '', source: 'expo' });
    expect((await call('POST', '/v1/contacts/import', { rows: [row] }, owner)).json()).toMatchObject({ created: 0, updated: 0, skipped: 1 });
    expect((await call('POST', '/v1/contacts/import', { rows: [{ ...row, ref: randomUUID() }], onMatch: 'fill' }, owner)).json()).toMatchObject({ created: 0, updated: 1 });
    const meera = (await call('GET', '/v1/contacts?q=meera', undefined, owner)).json().items;
    expect(meera).toHaveLength(1);
    expect(meera[0]).toMatchObject({ name: 'Meera', email: 'meera@x.in', phone: '+919845022222', source: 'expo' });
  });

  it('fails only the row whose phone belongs to another contact', async () => {
    await call('POST', '/v1/contacts', { name: 'Phone Owner', phone: '+919845033333' }, owner);
    await call('POST', '/v1/contacts', { name: 'No Phone', email: 'nophone@x.in' }, owner);
    const res = await call('POST', '/v1/contacts/import', { onMatch: 'fill', rows: [
      contactRow({ name: 'x', email: 'nophone@x.in', phone: '98450 33333', company: '' }),
      contactRow({ name: 'Fresh', email: 'fresh@x.in', phone: '', company: '' }),
    ] }, owner);
    expect(res.json()).toEqual({ created: 1, updated: 0, skipped: 0, failed: [{ index: 0, reason: 'Its email and phone belong to two different contacts' }] });
  });

  it('skips a row imported before even after its contact changed email, and keeps no unlinked new company', async () => {
    const row = contactRow({ name: 'Ref Test', email: 'old@ref.in', phone: '', company: '' });
    await call('POST', '/v1/contacts/import', { rows: [row] }, owner);
    const first = (await call('GET', '/v1/contacts?q=Ref Test', undefined, owner)).json().items[0];
    await call('PATCH', `/v1/contacts/${first.id}`, { email: 'new@ref.in' }, owner);
    await call('POST', '/v1/contacts', { name: 'Other', email: 'old@ref.in' }, owner);
    const replay = await call('POST', '/v1/contacts/import', { rows: [{ ...row, source: 'expo', company: 'Ghost Co' }], onMatch: 'fill' }, owner);
    expect(replay.json()).toMatchObject({ created: 0, updated: 0, skipped: 1 });
    expect((await call('GET', '/v1/contacts?q=Other', undefined, owner)).json().items[0].source).toBeNull();
    expect((await call('GET', '/v1/companies?q=Ghost', undefined, owner)).json().items).toHaveLength(0);
    expect((await call('POST', '/v1/contacts/import', { rows: [contactRow({ email: '', phone: '123', company: '' })] }, owner)).json().failed)
      .toEqual([{ index: 0, reason: '“123” is not a phone number' }]);
  });

  it('fails a row whose email and phone belong to two different contacts', async () => {
    await call('POST', '/v1/contacts', { name: 'By Mail', email: 'split@x.in' }, owner);
    await call('POST', '/v1/contacts', { name: 'By Phone', phone: '+919845044444' }, owner);
    const res = await call('POST', '/v1/contacts/import', { onMatch: 'fill', rows: [contactRow({ email: 'split@x.in', phone: '98450 44444', company: '' })] }, owner);
    expect(res.json()).toEqual({ created: 0, updated: 0, skipped: 0, failed: [{ index: 0, reason: 'Its email and phone belong to two different contacts' }] });
  });

  it('is for owners and admins only', async () => {
    const res = await call('POST', '/v1/contacts/import', { rows: [contactRow({ email: 'mem@x.in', phone: '' })] }, member);
    expect(res.statusCode).toBe(403);
    expect((await call('POST', '/v1/contacts/import', { rows: [], onMatch: 'skip' }, owner)).statusCode).toBe(400);
    expect((await call('POST', '/v1/contacts/import', { rows: [contactRow()], role: 'admin' }, owner)).statusCode).toBe(400);
  });
});

describe('POST /v1/companies/import', () => {
  it('matches by name or domain, fills when asked, and adds nothing on a second run', async () => {
    const rows = [
      { ref: randomUUID(), name: 'Acme Labs', domain: 'https://www.acme.in/about', phone: '', gstin: '' },
      { ref: randomUUID(), name: 'acme labs', domain: '', phone: '', gstin: '' },
      { ref: randomUUID(), name: 'Bad GST', gstin: 'nope' },
      { ref: randomUUID(), name: 'Acme Trading', domain: 'acme.in' },
    ];
    expect((await call('POST', '/v1/companies/import', { rows }, owner)).json())
      .toEqual({ created: 1, updated: 0, skipped: 2, failed: [{ index: 2, reason: '“nope” is not a GSTIN' }] });
    expect((await call('POST', '/v1/companies/import', { rows }, owner)).json()).toMatchObject({ created: 0, skipped: 3 });
    const fill = await call('POST', '/v1/companies/import', { onMatch: 'fill', rows: [{ ref: randomUUID(), name: 'Other Name', domain: 'www.acme.in', phone: '080 1234 5678' }] }, owner);
    expect(fill.json()).toMatchObject({ created: 0, updated: 1 });
    const acme = (await call('GET', '/v1/companies?q=Acme', undefined, owner)).json().items;
    expect(acme).toHaveLength(1);
    expect(acme[0]).toMatchObject({ name: 'Acme Labs', domain: 'acme.in' });
    expect(acme[0].phone).toBeTruthy();
    expect((await call('POST', '/v1/companies/import', { rows }, member)).statusCode).toBe(403);
    await call('POST', '/v1/companies', { name: 'Twin' }, owner);
    await call('POST', '/v1/companies', { name: 'twin' }, owner);
    expect((await call('POST', '/v1/companies/import', { rows: [{ ref: randomUUID(), name: 'Twin' }] }, owner)).json().failed)
      .toEqual([{ index: 0, reason: 'Its name and domain match more than one company' }]);
    expect((await call('POST', '/v1/contacts/import', { rows: [contactRow({ email: 'twin@x.in', phone: '', company: 'TWIN' })] }, owner)).json())
      .toMatchObject({ created: 0, failed: [{ index: 0, reason: 'More than one company is named “TWIN”' }] });
  });
});
