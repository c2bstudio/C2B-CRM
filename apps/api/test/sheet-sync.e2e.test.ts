import { randomUUID } from 'node:crypto';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { testApp } from './helpers.js';

let app: NestFastifyApplication;
let ip = 9000;

const call = (method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, body?: object, token?: string) =>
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

const URL_ = 'https://script.google.com/macros/s/AKfycbTESTdeployment123/exec';
const SECRET = 'a-long-crm-sync-secret';

/** A stand-in for the Apps Script web app: a Leads sheet in memory, answering the crm.* actions. */
function fakeScript() {
  const sheet: Record<string, string>[] = [];
  const calls: { action: string; updates?: { ref: string; status: string }[] }[] = [];
  const fetchFake = vi.fn(async (url: string, init: { body: string }) => {
    expect(url).toBe(URL_);
    const body = JSON.parse(init.body);
    calls.push(body);
    const json = (o: unknown) => new Response(JSON.stringify(o), { status: 200, headers: { 'content-type': 'application/json' } });
    if (body.secret !== SECRET) return json({ ok: false, error: 'Unauthorized' });
    if (body.action === 'crm.ping') return json({ ok: true, rows: sheet.length });
    if (body.action === 'crm.export') return json({ ok: true, rows: sheet.map((values, i) => ({ row: i + 2, values })) });
    if (body.action === 'crm.setStatuses') {
      for (const u of body.updates) {
        const row = sheet.find((r) => r.crmRef === u.ref);
        if (row) row.status = u.status;
      }
      return json({ ok: true });
    }
    return json({ ok: false, error: 'Unknown action' });
  });
  vi.stubGlobal('fetch', fetchFake);
  return { sheet, calls };
}

/** A row as the website's Apps Script writes it. */
const row = (over: Record<string, string> = {}) => ({
  createdAt: '2026-11-02T09:15:00.000Z', name: 'Kavya Iyer', email: 'kavya@example.in', phone: '9845012345', service: 'Web App',
  timeline: '1-2 months', scheduledSlot: '', scheduledStartIso: '', meetLink: '', websiteUrl: '', leadScore: 'Hot', source: 'Website',
  utmSource: 'google', utmCampaign: 'diwali', status: 'New', message: 'Need a booking app', crmRef: randomUUID(), ...over,
});

let owner = '';
let member = '';

beforeAll(async () => {
  ({ app } = await testApp());
  owner = await signUp('Sana', 'sana@sheet.test');
  member = await join(owner, 'mani@sheet.test', 'member');
});
afterEach(() => vi.unstubAllGlobals());
afterAll(() => app?.close());

describe('Google Sheet sync', () => {
  it('refuses a wrong secret before saving anything', async () => {
    fakeScript();
    const res = await call('PUT', '/v1/sheet-sync', { url: URL_, secret: 'not-the-right-secret' }, owner);
    expect(res.statusCode).toBe(502);
    expect(res.json().error.message).toMatch(/refused the secret/);
    expect((await call('GET', '/v1/sheet-sync', undefined, owner)).json()).toEqual({ connection: null });
  });

  it('accepts only Apps Script web app addresses', async () => {
    fakeScript();
    const res = await call('PUT', '/v1/sheet-sync', { url: 'https://evil.example/macros/s/x/exec', secret: SECRET }, owner);
    expect(res.statusCode).toBe(400);
  });

  it('is for owners and admins only', async () => {
    fakeScript();
    expect((await call('PUT', '/v1/sheet-sync', { url: URL_, secret: SECRET }, member)).statusCode).toBe(403);
    expect((await call('POST', '/v1/sheet-sync/run', undefined, member)).statusCode).toBe(403);
  });

  it('brings rows in once, and writes status changes back', async () => {
    const { sheet, calls } = fakeScript();
    sheet.push(row(), row({ name: 'Rohan', email: 'rohan@example.in', status: 'Call Booked', leadScore: 'Warm' }), row({ name: '', email: '', phone: '', crmRef: randomUUID() }));

    const connected = await call('PUT', '/v1/sheet-sync', { url: URL_, secret: SECRET }, owner);
    expect(connected.statusCode).toBe(200);
    expect(connected.json()).toMatchObject({ url: URL_, lastCreated: 2, lastError: null });
    expect(JSON.stringify(connected.json())).not.toContain(SECRET);

    const { items } = (await call('GET', '/v1/leads?q=Kavya', undefined, owner)).json();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      name: 'Kavya Iyer', phone: '+919845012345', status: 'new', score: 80, source: 'Website', createdAt: '2026-11-02T09:15:00.000Z',
      utm: { utm_source: 'google', utm_campaign: 'diwali' }, details: { service: 'Web App', message: 'Need a booking app' },
    });
    expect((await call('GET', '/v1/leads?q=Rohan', undefined, owner)).json().items[0]).toMatchObject({ status: 'contacted', score: 50 });

    // A second sync adds only the new row, and writes nothing back yet.
    sheet.push(row({ name: 'Zoya', email: 'zoya@example.in' }));
    const again = (await call('POST', '/v1/sheet-sync/run', undefined, owner)).json();
    expect(again).toMatchObject({ rows: 4, created: 1, pushed: 0 });
    expect(again.failed).toEqual([{ row: 4, reason: 'No name, email or phone' }]);

    // A member moves Kavya on; the next sync tells the sheet, once.
    const patched = await call('PATCH', `/v1/leads/${items[0].id}`, { status: 'qualified' }, member);
    expect(patched.statusCode).toBe(200);
    expect((await call('POST', '/v1/sheet-sync/run', undefined, owner)).json()).toMatchObject({ created: 0, pushed: 1 });
    expect(sheet[0]!.status).toBe('Qualified');
    expect(calls.at(-1)?.action).toBe('crm.setStatuses');
    expect((await call('POST', '/v1/sheet-sync/run', undefined, owner)).json()).toMatchObject({ created: 0, pushed: 0 });

    // A lead deleted here stays deleted, though its row is still in the sheet.
    const [zoya] = (await call('GET', '/v1/leads?q=Zoya', undefined, owner)).json().items;
    expect((await call('DELETE', `/v1/leads/${zoya.id}`, undefined, owner)).statusCode).toBe(204);
    expect((await call('POST', '/v1/sheet-sync/run', undefined, owner)).json()).toMatchObject({ created: 0, pushed: 0 });
    expect((await call('GET', '/v1/leads?q=Zoya', undefined, owner)).json().items).toHaveLength(0);
  });

  it('records why a sync stopped, and clears it once it works', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('<html>Sign in</html>', { status: 200 })));
    const res = await call('POST', '/v1/sheet-sync/run', undefined, owner);
    expect(res.statusCode).toBe(502);
    expect((await call('GET', '/v1/sheet-sync', undefined, owner)).json().connection.lastError).toMatch(/Anyone can open/);
    vi.unstubAllGlobals();
    fakeScript();
    expect((await call('POST', '/v1/sheet-sync/run', undefined, owner)).statusCode).toBe(200);
    expect((await call('GET', '/v1/sheet-sync', undefined, owner)).json().connection.lastError).toBeNull();
  });

  it('disconnects, keeping the leads', async () => {
    fakeScript();
    expect((await call('DELETE', '/v1/sheet-sync', undefined, owner)).statusCode).toBe(204);
    expect((await call('GET', '/v1/sheet-sync', undefined, owner)).json()).toEqual({ connection: null });
    expect((await call('GET', '/v1/leads?q=Kavya', undefined, owner)).json().items).toHaveLength(1);
  });
});
