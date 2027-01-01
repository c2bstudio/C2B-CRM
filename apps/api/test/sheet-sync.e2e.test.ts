import { randomUUID } from 'node:crypto';
import type { PGlite } from '@electric-sql/pglite';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { testApp } from './helpers.js';
import { sheetRow } from '../src/sheet-sync/sheet-sync.service.js';

let app: NestFastifyApplication;
let pg: PGlite;
const dbExec = (q: string) => pg.exec(q);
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
function fakeScript(opts: { duringSetStatuses?: () => Promise<void> } = {}) {
  const sheet: Record<string, string>[] = [];
  const calls: { action: string; updates?: { ref: string; status: string }[]; size: number }[] = [];
  const fetchFake = vi.fn(async (url: string, init: { body: string }) => {
    expect(url).toBe(URL_);
    const json = (o: unknown) => new Response(JSON.stringify(o), { status: 200, headers: { 'content-type': 'application/json' } });
    // Code.gs refuses anything longer before it looks at the action.
    if (init.body.length > 20000) return json({ ok: false, error: 'Payload too large' });
    const body = JSON.parse(init.body);
    calls.push({ ...body, size: init.body.length });
    if (body.secret !== SECRET) return json({ ok: false, error: 'Unauthorized' });
    if (body.action === 'crm.ping') return json({ ok: true, rows: sheet.length });
    if (body.action === 'crm.export') return json({ ok: true, rows: sheet.map((values, i) => ({ row: i + 2, values })) });
    if (body.action === 'crm.setStatuses') {
      await opts.duringSetStatuses?.();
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
  ({ app, pg } = await testApp());
  owner = await signUp('Sana', 'sana@sheet.test');
  member = await join(owner, 'mani@sheet.test', 'member');
});
afterEach(() => vi.unstubAllGlobals());
afterAll(() => app?.close());

describe('Google Sheet sync', () => {
  it('reads a row with a column named custom like any unknown column', () => {
    expect(sheetRow({ crmRef: randomUUID(), name: 'Asha', custom: 'anything' })).toMatchObject({ name: 'Asha' });
  });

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

  it('writes a big backlog back in requests the script accepts', async () => {
    const { sheet, calls } = fakeScript();
    for (let i = 0; i < 300; i++) sheet.push(row({ name: `Bulk ${i}`, email: `bulk${i}@example.in` }));
    expect((await call('POST', '/v1/sheet-sync/run', undefined, owner)).json()).toMatchObject({ created: 300, pushed: 0 });
    const { items } = (await call('GET', '/v1/leads?q=Bulk&limit=100', undefined, owner)).json();
    expect(items.length).toBeGreaterThan(0);
    // Simulate an outage's worth of changes: every Bulk lead moved on while the sheet was unreachable.
    for (const r of sheet.filter((x) => x.name?.startsWith('Bulk'))) r.status = 'New';
    await dbExec(`update leads set status = 'contacted' where name like 'Bulk %'`);
    const res = (await call('POST', '/v1/sheet-sync/run', undefined, owner)).json();
    expect(res).toMatchObject({ pushed: 300 });
    const writes = calls.filter((c) => c.action === 'crm.setStatuses');
    expect(writes.length).toBeGreaterThan(1);
    for (const w of writes) expect(w.size).toBeLessThanOrEqual(20000);
    expect(sheet.filter((x) => x.name?.startsWith('Bulk') && x.status !== 'Contacted')).toHaveLength(0);
  });

  it('keeps a status pending when it changed again while being written', async () => {
    const { sheet } = fakeScript({
      // While the sheet takes "Contacted", the lead is moved back to New.
      duringSetStatuses: async () => {
        if (flipped) return;
        flipped = true;
        expect((await call('PATCH', `/v1/leads/${lead.id}`, { status: 'new' }, owner)).statusCode).toBe(200);
      },
    });
    let flipped = false;
    sheet.push(row({ name: 'Flip Flop', email: 'flip@example.in' }));
    await call('POST', '/v1/sheet-sync/run', undefined, owner);
    const [lead] = (await call('GET', '/v1/leads?q=Flip', undefined, owner)).json().items;
    await call('PATCH', `/v1/leads/${lead.id}`, { status: 'contacted' }, owner);
    // The run sends Contacted, then sees the lead is New again and sends that too.
    await call('POST', '/v1/sheet-sync/run', undefined, owner);
    expect(sheet.find((x) => x.name === 'Flip Flop')!.status).toBe('New');
    expect((await call('POST', '/v1/sheet-sync/run', undefined, owner)).json()).toMatchObject({ pushed: 0 });
  });

  it('lets the web app save a connection with PUT across origins', async () => {
    const res = await app.inject({
      method: 'OPTIONS', url: '/v1/sheet-sync',
      headers: { origin: 'http://localhost:3000', 'access-control-request-method': 'PUT', 'access-control-request-headers': 'content-type' },
    });
    expect(res.statusCode).toBeLessThan(300);
    expect(String(res.headers['access-control-allow-methods'])).toContain('PUT');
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

  it('says so when whoever connected it may no longer do that', async () => {
    fakeScript();
    const stopped = async () => (await call('GET', '/v1/sheet-sync', undefined, owner)).json().connection.stopped;
    expect(await stopped()).toBe(false);
    await pg.query(`update sheet_connections set connected_by = (select id from users where email = 'mani@sheet.test')`);
    expect(await stopped()).toBe(true);
    await pg.query(`update sheet_connections set connected_by = null`);
    expect(await stopped()).toBe(true);
    expect((await call('PUT', '/v1/sheet-sync', { url: URL_, secret: SECRET }, owner)).json().stopped).toBe(false);
  });

  it('stops at once when the sheet is disconnected or connected anew while it syncs', async () => {
    let during = async () => {};
    const { sheet, calls } = fakeScript({ duringSetStatuses: () => during() });
    const writes = () => calls.filter((c) => c.action === 'crm.setStatuses').length;
    await dbExec(`update leads set status = 'qualified' where name like 'Bulk %'`);
    during = async () => { expect((await call('DELETE', '/v1/sheet-sync', undefined, owner)).statusCode).toBe(204); };
    expect((await call('POST', '/v1/sheet-sync/run', undefined, owner)).statusCode).toBe(404);
    expect(writes()).toBe(1);
    // Nothing counts as written for the next sheet.
    const waiting = async () => Number((await pg.query<{ n: string }>(`select count(*) as n from leads where name like 'Bulk %' and sheet_status is distinct from status`)).rows[0]!.n);
    expect(await waiting()).toBe(300);
    during = async () => {};
    expect((await call('PUT', '/v1/sheet-sync', { url: URL_, secret: SECRET }, owner)).statusCode).toBe(200);
    expect(await waiting()).toBe(0);
    // A late end of the old one says nothing about the new one.
    await dbExec(`update leads set status = 'new' where name like 'Bulk %'`);
    let once = false;
    during = async () => {
      if (once) return;
      once = true;
      await dbExec(`update sheet_connections set secret_sealed = secret_sealed || '\\x00'::bytea, last_error = null`);
    };
    sheet.push(row({ name: 'Late', email: 'late@example.in' }));
    expect((await call('POST', '/v1/sheet-sync/run', undefined, owner)).statusCode).toBe(404);
    expect((await pg.query('select last_error from sheet_connections')).rows).toEqual([{ last_error: null }]);
  });

  it('disconnects, keeping the leads', async () => {
    fakeScript();
    expect((await call('DELETE', '/v1/sheet-sync', undefined, owner)).statusCode).toBe(204);
    expect((await call('GET', '/v1/sheet-sync', undefined, owner)).json()).toEqual({ connection: null });
    expect((await call('GET', '/v1/leads?q=Kavya', undefined, owner)).json().items).toHaveLength(1);
  });
});
