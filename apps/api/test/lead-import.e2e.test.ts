import { randomUUID } from 'node:crypto';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testApp } from './helpers.js';

let app: NestFastifyApplication;
let ip = 5000;

const call = (method: 'GET' | 'POST', url: string, body?: object, token?: string) =>
  app.inject({
    method, url, payload: body, remoteAddress: `10.7.${Math.floor(++ip / 250)}.${ip % 250}`,
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });

const signUp = async (name: string, email: string) =>
  (await call('POST', '/v1/auth/sign-up', { name, email, password: 'long enough pass', workspaceName: `${name} Co` })).json().token as string;

async function join(owner: string, email: string, role: 'member' | 'viewer'): Promise<string> {
  const { inviteUrl } = (await call('POST', '/v1/invitations', { email, role }, owner)).json();
  const res = await call('POST', '/v1/invitations/accept-new', { token: inviteUrl.split('#')[1], name: role, password: 'long enough pass' });
  return res.json().token as string;
}

/** A row from the website's Leads sheet, the way the import screen sends it. */
const sheetRow = (over: Record<string, string> = {}) => ({
  ref: randomUUID(), createdAt: '2026-03-14T10:20:00.000Z', name: 'Anita Rao', email: 'Anita@Example.in', phone: '98450 12345',
  service: 'Website', timeline: 'ASAP', scheduledSlot: 'Fri 14 Mar, 16:00', scheduledStartIso: '2026-03-14T10:30:00.000Z',
  meetLink: 'https://meet.google.com/abc-defg-hij', leadScore: 'Hot', source: 'contact-form', utm_source: 'google', utm_campaign: 'spring',
  status: 'Call Booked', message: "'=Please call", ...over,
});

let owner = '';
let member = '';
let other = '';

beforeAll(async () => {
  ({ app } = await testApp());
  owner = await signUp('Olive', 'olive@import.test');
  member = await join(owner, 'mia@import.test', 'member');
  other = await signUp('Otto', 'otto@elsewhere-import.test');
});
afterAll(() => app?.close());

describe('POST /v1/leads/import', () => {
  it('adds sheet rows as leads, keeping their dates and form answers', async () => {
    const row = sheetRow();
    const res = await call('POST', '/v1/leads/import', { rows: [row] }, owner);
    expect([res.statusCode, res.json()]).toEqual([200, { created: 1, skipped: 0, failed: [] }]);
    const { items } = (await call('GET', '/v1/leads?q=Anita', undefined, owner)).json();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      name: 'Anita Rao', email: 'anita@example.in', phone: '+919845012345', status: 'contacted', score: 80, source: 'contact-form',
      createdAt: '2026-03-14T10:20:00.000Z',
      utm: { utm_source: 'google', utm_campaign: 'spring' },
      details: { service: 'Website', timeline: 'ASAP', meetLink: 'https://meet.google.com/abc-defg-hij', rating: 'Hot', message: '=Please call', scheduledStart: '2026-03-14T10:30:00.000Z' },
    });
    expect((await call('GET', '/v1/leads?q=Anita', undefined, other)).json().items).toHaveLength(0);
  });

  it('skips rows imported before, so the same file can be sent again', async () => {
    const rows = [sheetRow({ name: 'Bala' }), sheetRow({ name: 'Chitra', email: 'chitra@example.in' })];
    expect((await call('POST', '/v1/leads/import', { rows }, owner)).json()).toEqual({ created: 2, skipped: 0, failed: [] });
    expect((await call('POST', '/v1/leads/import', { rows: [...rows, rows[0]] }, owner)).json()).toEqual({ created: 0, skipped: 3, failed: [] });
  });

  it('brings a deleted lead back when its row is imported again', async () => {
    const row = sheetRow({ name: 'Eshan' });
    await call('POST', '/v1/leads/import', { rows: [row] }, owner);
    const [lead] = (await call('GET', '/v1/leads?q=Eshan', undefined, owner)).json().items;
    expect((await app.inject({ method: 'DELETE', url: `/v1/leads/${lead.id}`, headers: { authorization: `Bearer ${owner}` }, remoteAddress: '10.7.200.1' })).statusCode).toBe(204);
    expect((await call('POST', '/v1/leads/import', { rows: [row] }, owner)).json()).toEqual({ created: 1, skipped: 0, failed: [] });
  });

  it('treats an unknown status that names an object property as unknown', async () => {
    const res = (await call('POST', '/v1/leads/import', { rows: [sheetRow({ name: 'Proto', status: 'constructor' })] }, owner)).json();
    expect(res).toEqual({ created: 1, skipped: 0, failed: [] });
    expect((await call('GET', '/v1/leads?q=Proto', undefined, owner)).json().items[0]).toMatchObject({ status: 'new', details: { sheetStatus: 'constructor' } });
  });

  it('reports rows it cannot read and adds the rest', async () => {
    const rows = [
      sheetRow({ name: 'Good' }),
      sheetRow({ name: 'Bad email', email: 'nope' }),
      sheetRow({ name: '', email: '', phone: '' }),
      sheetRow({ name: 'Old', createdAt: 'yesterday-ish' }),
    ];
    const res = (await call('POST', '/v1/leads/import', { rows }, owner)).json();
    expect(res.created).toBe(1);
    expect(res.failed.map((f: { index: number }) => f.index)).toEqual([1, 2, 3]);
  });

  it('keeps unknown statuses and phones as they were', async () => {
    await call('POST', '/v1/leads/import', { rows: [sheetRow({ name: 'Dev', status: 'Waiting on quote', phone: 'office line', leadScore: '65' })] }, owner);
    const [lead] = (await call('GET', '/v1/leads?q=Dev', undefined, owner)).json().items;
    expect(lead).toMatchObject({ status: 'new', phone: null, score: 65, details: { sheetStatus: 'Waiting on quote', phoneAsTyped: 'office line' } });
  });

  it('is for owners and admins, in batches of at most 200', async () => {
    expect((await call('POST', '/v1/leads/import', { rows: [sheetRow()] }, member)).statusCode).toBe(403);
    const many = Array.from({ length: 201 }, () => sheetRow());
    expect((await call('POST', '/v1/leads/import', { rows: many }, owner)).statusCode).toBe(400);
  });
});
