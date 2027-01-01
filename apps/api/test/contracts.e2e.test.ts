import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import type { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { newId } from '@c2b/db';
import { CONTRACT_STARTER, contractGaps, type Contract, type ContractPage, type Journey, type PortalContractView, type PortalHome, type SentContract, type TimelinePage } from '@c2b/schemas';
import { testApp } from './helpers.js';

let app: NestFastifyApplication;
let pg: PGlite;
let ip = 0;
const nextIp = () => `10.61.${Math.floor(++ip / 250)}.${ip % 250}`;
const call = (method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, body?: object, token = owner) =>
  app.inject({ method, url, payload: body, remoteAddress: nextIp(), headers: { authorization: `Bearer ${token}` } });
const client = (method: 'GET' | 'POST', url: string, cookie: string, body?: object) =>
  app.inject({ method, url: `/v1/portal${url}`, payload: body, remoteAddress: nextIp(), headers: { 'user-agent': 'Test browser' }, cookies: cookie ? { portal_session: cookie } : {} });
let owner = '';
let viewer = '';
let other = '';
const made = async <T,>(url: string, body: object, token = owner) => {
  const res = await call('POST', url, body, token);
  expect(res.statusCode, res.body).toBeLessThan(300);
  return res.json() as T;
};
const contact = (name: string) => made<{ id: string; email: string }>('/v1/contacts', { name, email: `${newId()}@client.test` });
const join = async (contactId: string, checkedEmail?: string) => {
  const { url } = await made<{ url: string }>(`/v1/contacts/${contactId}/portal`, { checkedEmail });
  const res = await client('POST', '/link/use', '', { token: url.split('#')[1], password: 'long enough pass' });
  return res.cookies.find((c) => c.name === 'portal_session')!.value;
};
const start = (contactId?: string, over: object = {}) => made<Contract>('/v1/contracts', { id: newId(), title: 'Website', contactId, ...over });
const send = (k: Contract) => made<SentContract>(`/v1/contracts/${k.id}/send`, { expectedRevision: k.revision, senderName: 'Kiran Shah' });
const code = (res: { json: () => { error: { code: string } } }) => res.json().error.code;

beforeAll(async () => {
  ({ app, pg } = await testApp());
  const up = async (name: string, email: string) => (await app.inject({ method: 'POST', url: '/v1/auth/sign-up', payload: { workspaceName: name, name, email, password: 'long enough pass' }, remoteAddress: nextIp() })).json().token as string;
  owner = await up('Studio', 'owner@studio.test');
  other = await up('Rival', 'owner@rival.test');
  const { inviteUrl } = (await call('POST', '/v1/invitations', { email: 'viewer@studio.test', role: 'viewer' })).json();
  viewer = (await app.inject({ method: 'POST', url: '/v1/invitations/accept-new', payload: { token: inviteUrl.split('#')[1], name: 'Viewer', password: 'long enough pass' }, remoteAddress: nextIp() })).json().token;
}, 120_000);
afterAll(async () => { await app.close(); await pg.close(); });

describe('writing one', () => {
  it('starts from the proposal: its client, items and total, in our wording or theirs', async () => {
    const c = await contact('Lotus Dental');
    const q = await made<{ id: string }>('/v1/quotes', { title: 'New site', contactId: c.id, items: [{ description: 'Pages', qty: 3, unitPaise: 1_000_000, taxRateBp: 1800 }, { description: 'Hosting {{total}}', qty: 1, unitPaise: 500_000, taxRateBp: 1800 }] });
    const k = await made<Contract>('/v1/contracts', { id: newId(), quoteId: q.id });
    expect(k).toMatchObject({ title: 'New site', contactId: c.id, contactName: 'Lotus Dental', quoteId: q.id, status: 'draft', signed: null, parties: null });
    expect(k.number).toMatch(/^C-\d{4}$/);
    expect(k.body).toContain('Studio ("we", "us") and Lotus Dental ("you")');
    expect(k.body).toContain('- Pages (3)\n- Hosting {{total}}'); // an item's own braces are only text
    expect(k.body).toContain('₹41,300.00, taxes included');
    expect(contractGaps(k.body)).toContain('[city]');

    const { revision } = (await call('GET', `/v1/quotes/${q.id}`)).json() as { revision: number };
    const again = { id: newId(), quoteId: q.id, quoteRevision: revision };
    expect(code(await call('POST', '/v1/contracts', { ...again, quoteRevision: revision + 1 }))).toBe('stale');
    await made('/v1/contracts', again);
    await call('DELETE', `/v1/quotes/${q.id}`);
    expect((await call('POST', '/v1/contracts', again)).statusCode).toBe(200); // a retry after the proposal is gone
    const look = { template: 'classic', color: '#1c1917', logo: null, invoiceTerms: null, proposalTerms: null, bankDetails: null };
    expect((await call('PUT', '/v1/document-settings', { ...look, expectedRevision: 0, contractText: 'Ours: {{client}}, {{title}}.' })).statusCode).toBe(200);
    expect((await start(c.id)).body).toBe('Ours: Lotus Dental, Website.');
    // Too long once filled in: refused, never cut short.
    expect((await call('PUT', '/v1/document-settings', { ...look, expectedRevision: 1, contractText: `${'x'.repeat(29_970)} {{title}}{{title}}{{title}}` })).statusCode).toBe(200);
    expect(code(await call('POST', '/v1/contracts', { id: newId(), title: 'Website for the clinic' }))).toBe('text_too_long');
    expect((await call('PUT', '/v1/document-settings', { ...look, expectedRevision: 2, contractText: '' })).json().contractText).toBeNull();
    expect(CONTRACT_STARTER.length).toBeLessThan(30_000);
  });

  it('is made once, and gives each its own number', async () => {
    const id = newId();
    const body = { id, title: 'Once' };
    const both = await Promise.all([call('POST', '/v1/contracts', body), call('POST', '/v1/contracts', body)]);
    expect(both.map((r) => r.statusCode).sort()).toEqual([200, 201]);
    expect(code(await call('POST', '/v1/contracts', { id, title: 'Other' }))).toBe('id_reused');
    expect(code(await call('POST', '/v1/contracts', { id, title: 'Once' }, other))).toBe('id_taken');
    const [x, y] = await Promise.all([start(), start()]);
    expect(x.number).not.toBe(y.number);
  });

  it('checks what comes in, who asks, and whose it is', async () => {
    const k = await start();
    for (const bad of [{ id: newId() }, { id: newId(), title: ' ' }, { id: newId(), title: 'x', status: 'signed' }, { id: 'x', title: 'x' }]) expect((await call('POST', '/v1/contracts', bad)).statusCode).toBe(400);
    expect((await call('PATCH', `/v1/contracts/${k.id}`, { expectedRevision: 0, body: 'x'.repeat(30_001) })).statusCode).toBe(400);
    const c = await contact('Mine');
    expect((await call('POST', '/v1/contracts', { id: newId(), title: 'x', contactId: c.id }, other)).statusCode).toBe(404);
    const theirs = (await call('POST', '/v1/contracts', { id: newId(), title: 'x' }, other)).json();
    expect((await call('PATCH', `/v1/contracts/${theirs.id}`, { expectedRevision: 0, contactId: c.id }, other)).statusCode).toBe(404);
    for (const [url, body] of [['send', {}], ['send', { expectedRevision: 0 }], ['send', { expectedRevision: 0, senderName: ' ' }], ['send', { expectedRevision: 0, senderName: 'x'.repeat(201) }], ['send', { expectedRevision: -1, senderName: 'x' }], ['reopen', {}], ['reopen', { expectedRevision: '0' }], ['reopen', { expectedRevision: 0, status: 'signed' }]] as const) {
      expect((await call('POST', `/v1/contracts/${k.id}/${url}`, body)).statusCode, `${url} ${JSON.stringify(body)}`).toBe(400);
    }
    for (const [method, url, body] of [
      ['GET', '', undefined], ['PATCH', '', { expectedRevision: 0, title: 'x' }], ['POST', '/send', { expectedRevision: 0, senderName: 'x' }], ['POST', '/reopen', { expectedRevision: 0 }], ['DELETE', '', undefined],
    ] as const) {
      expect((await call(method, `/v1/contracts/${k.id}${url}`, body, other)).statusCode, `${method} ${url}`).toBe(404);
      expect((await call(method, `/v1/contracts/${k.id}${url}`, body, viewer)).statusCode, `${method} ${url}`).toBe(method === 'GET' ? 200 : 403);
    }
    expect((await call('POST', '/v1/contracts', { id: newId(), title: 'x' }, viewer)).statusCode).toBe(403);
  });

  it('takes the first of two edits, lists by status and number, and goes away once', async () => {
    const k = await start(undefined, { title: 'Findable' });
    const edit = (body: string) => call('PATCH', `/v1/contracts/${k.id}`, { expectedRevision: k.revision, body });
    expect((await edit('One')).json()).toMatchObject({ body: 'One', revision: 1 });
    expect((await edit('One')).statusCode).toBe(200); // sent again
    const race = await Promise.all(['Three', 'Four'].map((body) => call('PATCH', `/v1/contracts/${k.id}`, { expectedRevision: 1, body })));
    expect(race.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    expect((await call('POST', '/v1/contracts', { id: k.id, title: 'Findable' })).statusCode).toBe(200); // the create again, after edits
    expect((await call('GET', '/v1/contracts?owner=me')).statusCode).toBe(400);
    expect(code(await edit('Two'))).toBe('stale');
    const list = async (q: string) => ((await call('GET', `/v1/contracts?${q}`)).json() as ContractPage).items.map((i) => i.id);
    expect(await list('q=findab')).toEqual([k.id]);
    expect(await list(`q=${k.number}`)).toEqual([k.id]);
    expect(await list('q=findab&status=sent')).toEqual([]);
    const first = (await call('GET', '/v1/contracts?limit=1')).json() as ContractPage;
    const all = await list('limit=100');
    expect([first.items[0]!.id, ...await list(`limit=100&cursor=${encodeURIComponent(first.nextCursor!)}`)]).toEqual(all); // nothing twice, nothing left out
    for (let i = 0; i < 2; i++) expect((await call('DELETE', `/v1/contracts/${k.id}`)).statusCode).toBe(204);
    expect((await call('GET', `/v1/contracts/${k.id}`)).statusCode).toBe(404);
    expect(code(await call('POST', '/v1/contracts', { id: k.id, title: 'Findable' }))).toBe('contract_deleted');
  });
});

describe('signing one', () => {
  it('needs a client, a text and a client area', async () => {
    const nobody = await start();
    expect(code(await call('POST', `/v1/contracts/${nobody.id}/send`, { expectedRevision: 0, senderName: 'Kiran' }))).toBe('client_missing');
    const c = await contact('Nila');
    const k = await start(c.id);
    const empty = (await call('PATCH', `/v1/contracts/${k.id}`, { expectedRevision: 0, body: '' })).json() as Contract;
    expect(code(await call('POST', `/v1/contracts/${k.id}/send`, { expectedRevision: empty.revision, senderName: 'Kiran' }))).toBe('text_missing');
    const written = (await call('PATCH', `/v1/contracts/${k.id}`, { expectedRevision: empty.revision, body: 'Text' })).json() as Contract;
    expect(code(await call('POST', `/v1/contracts/${k.id}/send`, { expectedRevision: 0, senderName: 'Kiran' }))).toBe('stale');
    expect(await send(written)).toMatchObject({ portal: false, emailed: false, contract: { status: 'sent', senderName: 'Kiran Shah', parties: { buyer: { name: 'Nila' } } } });
    expect((await send(written)).contract.status).toBe('sent'); // sent twice
    expect(code(await call('PATCH', `/v1/contracts/${k.id}`, { expectedRevision: 3, body: 'Other' }))).toBe('contract_locked');
  });

  it('is read and signed by the client it was sent to, once', async () => {
    const c = await contact('Asha');
    const cookie = await join(c.id);
    const stranger = await join((await contact('Stranger')).id);
    const k = await start(c.id);
    const read = async () => (await client('GET', `/contracts/${k.id}`, cookie)).json() as PortalContractView;
    expect((await client('GET', `/contracts/${k.id}`, cookie)).statusCode).toBe(404); // a draft
    const { contract: sent } = await send(k);
    const seen = await read();
    expect(seen.contract).toMatchObject({ body: k.body, status: 'sent', signed: null });
    expect(seen.contract).not.toHaveProperty('declineReason');
    expect(((await client('GET', '', cookie)).json() as PortalHome).contracts).toEqual([{ id: k.id, number: k.number, title: 'Website', status: 'sent', sentAt: sent.sentAt }]);
    expect(((await client('GET', '', stranger)).json() as PortalHome).contracts).toEqual([]);
    expect((await client('GET', `/contracts/${k.id}`, '')).statusCode).toBe(401);
    expect((await client('GET', `/contracts/${k.id}`, stranger)).statusCode).toBe(404);

    const sign = (over: object = {}, who = cookie) => client('POST', `/contracts/${k.id}/sign`, who, { version: seen.version, sign: true, name: 'Asha Rao', agreed: true, ...over });
    for (const bad of [{ agreed: undefined }, { agreed: false }, { name: ' ' }, { name: undefined }, { version: 'x' }, { extra: 1 }]) expect((await sign(bad)).statusCode, JSON.stringify(bad)).toBe(400);
    expect((await sign({}, stranger)).statusCode).toBe(404);

    // Taken back and changed: the page still open cannot sign the new text.
    const back = (await call('POST', `/v1/contracts/${k.id}/reopen`, { expectedRevision: sent.revision })).json() as Contract;
    expect((await sign()).statusCode).toBe(404);
    const changed = (await call('PATCH', `/v1/contracts/${k.id}`, { expectedRevision: back.revision, body: 'A higher price' })).json() as Contract;
    await send(changed);
    expect(code(await sign())).toBe('stale');

    const { version } = await read();
    const both = await Promise.all([sign({ version }), client('POST', `/contracts/${k.id}/sign`, cookie, { version, sign: false, reason: 'No' })]);
    expect(both.map((r) => r.statusCode).sort()).toEqual([204, 409]);
    if (both[0]!.statusCode !== 204) return expect(both[0]!.statusCode).toBe(204); // the test database runs them in order
    expect((await sign({ version })).statusCode).toBe(204); // a retry
    expect(code(await sign({ version, name: 'Another' }))).toBe('answered');
    const after = (await call('GET', `/v1/contracts/${k.id}`)).json() as Contract;
    expect(after).toMatchObject({ status: 'signed', signed: { name: 'Asha Rao', email: c.email }, signedFrom: { browser: 'Test browser' } });
    expect((await read()).contract.signed).toEqual(after.signed);
    for (const [method, url, body] of [['PATCH', '', { expectedRevision: after.revision, body: 'x' }], ['POST', '/reopen', { expectedRevision: after.revision }], ['DELETE', '', undefined]] as const) {
      expect(code(await call(method, `/v1/contracts/${k.id}${url}`, body))).toBe('contract_signed');
    }
    expect(((await call('GET', `/v1/contacts/${c.id}/journey`)).json() as Journey).contract).toEqual({ id: k.id, title: 'Website', status: 'signed' });
    const actions = ((await call('GET', `/v1/timeline?entity=contact&id=${c.id}`)).json() as TimelinePage).items.map((i) => i.action);
    expect(actions).toEqual(expect.arrayContaining(['contract.signed', 'contract.sent', 'contract.reopened']));
  });

  it('stays with the address it was sent to', async () => {
    const c = await contact('Handed over');
    const k = await start(c.id);
    await send(k);
    const { version } = (await client('GET', `/contracts/${k.id}`, await join(c.id, c.email))).json() as PortalContractView;
    const email = `${newId()}@client.test`;
    await call('PATCH', `/v1/contacts/${c.id}`, { email });
    const next = await join(c.id, email);
    expect(((await client('GET', '', next)).json() as PortalHome).contracts).toEqual([]);
    expect((await client('GET', `/contracts/${k.id}`, next)).statusCode).toBe(404);
    expect((await client('POST', `/contracts/${k.id}/sign`, next, { version, sign: true, name: 'Next', agreed: true })).statusCode).toBe(404);
  });

  it('can be declined with a reason, then written again', async () => {
    const c = await contact('Ravi');
    const cookie = await join(c.id);
    const k = await start(c.id);
    await send(k);
    const { version } = (await client('GET', `/contracts/${k.id}`, cookie)).json() as PortalContractView;
    for (let i = 0; i < 2; i++) expect((await client('POST', `/contracts/${k.id}/sign`, cookie, { version, sign: false, reason: 'Too soon' })).statusCode).toBe(204);
    const no = (await call('GET', `/v1/contracts/${k.id}`)).json() as Contract;
    expect(no).toMatchObject({ status: 'declined', declineReason: 'Too soon', signed: null });
    // A page from before the answer does not delete it.
    for (const query of ['', `?expectedRevision=${no.revision - 1}`]) expect(code(await call('DELETE', `/v1/contracts/${k.id}${query}`))).toBe('stale');
    expect((await call('DELETE', `/v1/contracts/${k.id}?expectedRevision=x`)).statusCode).toBe(400);
    expect((await call('POST', `/v1/contracts/${k.id}/reopen`, { expectedRevision: no.revision })).json()).toMatchObject({ status: 'draft', declineReason: null, declinedAt: null });
    // Access taken away: nothing can be signed.
    await call('DELETE', `/v1/contacts/${c.id}/portal`);
    expect((await client('POST', `/contracts/${k.id}/sign`, cookie, { version, sign: true, name: 'Ravi', agreed: true })).statusCode).toBe(401);
  });
});

it('asks about the person before a first portal link when a contract was already sent', async () => {
  const c = await contact('Reused');
  const k = await start(c.id);
  await made(`/v1/contacts/${c.id}/portal`, {}); // a draft shows nothing yet
  const d = await contact('Reused too');
  await send(await start(d.id));
  expect(k.status).toBe('draft');
  expect(code(await call('POST', `/v1/contacts/${d.id}/portal`))).toBe('check_person');
  await made(`/v1/contacts/${d.id}/portal`, { checkedEmail: d.email });
});
