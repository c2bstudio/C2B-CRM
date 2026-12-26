import type { PGlite } from '@electric-sql/pglite';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { newId } from '@c2b/db';
import { contrast, gstKind, gstSummary, inkOf, rupeesInWords, textOn, type IssuedDocumentLink, type PrintDocument } from '@c2b/schemas';
import { testApp } from './helpers.js';

let app: NestFastifyApplication;
let pg: PGlite;
let ip = 0;
const call = (method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, body?: object, token?: string) =>
  app.inject({
    method, url, payload: body, remoteAddress: `10.36.${Math.floor(++ip / 250)}.${ip % 250}`,
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });

const PASSWORD = 'long enough pass';
let owner = '';
let viewer = '';
let other = '';
let contactId = '';
let companyId = '';

beforeAll(async () => {
  ({ app, pg } = await testApp());
  const signUp = async (name: string) => (await call('POST', '/v1/auth/sign-up', { name, email: `${name}@docs.test`, password: PASSWORD, workspaceName: `${name} Studio` })).json().token;
  owner = await signUp('ravi');
  other = await signUp('other');
  const { inviteUrl } = (await call('POST', '/v1/invitations', { email: 'viewer@docs.test', role: 'viewer' }, owner)).json();
  viewer = (await call('POST', '/v1/invitations/accept-new', { token: inviteUrl.split('#')[1], name: 'viewer', password: PASSWORD })).json().token;
  const business = await call('PATCH', '/v1/business', { legalName: 'Ravi Studio LLP', gstin: '33ABCDE1234F1Z5', address: { line1: '1 Main Rd', city: 'Chennai', state: 'Tamil Nadu' } }, owner);
  expect(business.statusCode, business.body).toBe(200);
  companyId = (await call('POST', '/v1/companies', { name: 'Acme', gstin: '29ABCDE1234F1Z5', address: { city: 'Bengaluru', state: 'Karnataka' } }, owner)).json().id;
  contactId = (await call('POST', '/v1/contacts', { name: 'Asha', companyId }, owner)).json().id;
});
afterAll(() => app?.close());

const ITEMS = [
  { description: 'Design', qty: 1, unitPaise: 10_000_01, taxRateBp: 1800, hsn: '998314' },
  { description: 'Print', qty: 2, unitPaise: 500_00, taxRateBp: 500 },
];
async function issued(over: Record<string, unknown> = {}): Promise<string> {
  const id = newId();
  const made = await call('POST', '/v1/invoices', { id, title: 'Website', contactId, items: ITEMS, notes: 'team only', ...over }, owner);
  expect(made.statusCode, made.body).toBe(201);
  expect((await call('PATCH', `/v1/invoices/${id}`, { status: 'sent' }, owner)).statusCode).toBe(200);
  return id;
}
const doc = async (id: string, kind = 'invoices') => (await call('GET', `/v1/${kind}/${id}/document`, undefined, viewer)).json() as PrintDocument;
const open = (url: string) => call('POST', '/v1/shared-documents/open', { token: url.split('#')[1] });

describe('printed documents', () => {
  it('an issued invoice keeps its parties whatever changes later', async () => {
    const id = await issued();
    const before = await doc(id);
    expect(before).toMatchObject({
      kind: 'invoice', title: 'Website', placeOfSupply: '29', items: ITEMS,
      seller: { name: 'Ravi Studio LLP', gstin: '33ABCDE1234F1Z5', state: '33' },
      buyer: { name: 'Acme', contact: 'Asha', gstin: '29ABCDE1234F1Z5', state: '29' },
    });
    expect(before.number).toMatch(/^INV\/\d\d-\d\d\/\d{4}$/);
    expect(before.date).toMatch(/^\d{4}-\d\d-\d\d$/);
    expect(JSON.stringify(before)).not.toContain('team only');
    expect(gstKind(before)).toBe('inter');

    await call('PATCH', '/v1/business', { legalName: 'New Name LLP' }, owner);
    await call('PATCH', `/v1/companies/${companyId}`, { name: 'Acme Renamed' }, owner);
    expect(await doc(id)).toEqual(before);
    await call('PATCH', '/v1/business', { legalName: 'Ravi Studio LLP' }, owner);
    await call('PATCH', `/v1/companies/${companyId}`, { name: 'Acme' }, owner);
  });

  it('a chosen place of supply decides the split, and is fixed once issued', async () => {
    const id = await issued({ placeOfSupply: '33' });
    expect(gstKind(await doc(id))).toBe('intra');
    const late = await call('PATCH', `/v1/invoices/${id}`, { placeOfSupply: '29' }, owner);
    expect([late.statusCode, late.json().error.code]).toEqual([409, 'invoice_locked']);
    expect((await call('POST', '/v1/invoices', { title: 'x', placeOfSupply: '25' }, owner)).statusCode).toBe(400);
    expect((await call('POST', '/v1/invoices', { title: 'x', items: [{ ...ITEMS[0], hsn: '99831' }] }, owner)).statusCode).toBe(400);
  });

  it('tax by rate adds up to the stored totals, and amounts read out in Indian words', async () => {
    const d = await doc(await issued());
    const rows = gstSummary(d.items);
    expect(rows.map((r) => r.taxRateBp)).toEqual([500, 1800]);
    expect(rows.reduce((t, r) => t + r.taxPaise, 0)).toBe(d.taxPaise);
    for (const r of rows) expect(r.cgstPaise + r.sgstPaise).toBe(r.taxPaise);
    expect([0, 100, 50, 1_23_456_50, 1_00_00_000_00, 10_15_00_00_00_019_00].map(rupeesInWords)).toEqual([
      'Rupees zero only', 'Rupees one only', 'Rupees zero and fifty paise only',
      'Rupees one lakh twenty-three thousand four hundred fifty-six and fifty paise only', 'Rupees one crore only',
      'Rupees one lakh one thousand five hundred crore nineteen only',
    ]);
  });

  it('a link shows a proposal without signing in until it is turned off', async () => {
    const quote = (await call('POST', '/v1/quotes', { id: newId(), title: 'Proposal', contactId, items: ITEMS }, owner)).json();
    const draft = await call('POST', `/v1/quotes/${quote.id}/links`, { days: 7 }, owner);
    expect([draft.statusCode, draft.json().error.code]).toEqual([409, 'still_draft']);
    const { sentAt } = (await call('PATCH', `/v1/quotes/${quote.id}`, { status: 'sent' }, owner)).json();

    const made = await call('POST', `/v1/quotes/${quote.id}/links`, { days: 7, sentAt }, owner);
    expect([made.statusCode, made.headers['cache-control']]).toEqual([201, 'no-store']);
    const { link, url } = made.json() as IssuedDocumentLink;
    const shown = await open(url);
    expect([shown.statusCode, shown.json()]).toEqual([200, await doc(quote.id, 'quotes')]);
    expect((await call('GET', `/v1/quotes/${quote.id}/links`, undefined, viewer)).json()).toEqual([link]);

    expect((await call('DELETE', `/v1/quotes/${quote.id}/links/${link.id}`, undefined, viewer)).statusCode).toBe(403);
    expect((await call('DELETE', `/v1/quotes/${quote.id}/links/nonsense`, undefined, owner)).statusCode).toBe(404);
    // Someone else's id, or the wrong document's, turns off nothing.
    expect((await call('DELETE', `/v1/quotes/${quote.id}/links/${link.id}`, undefined, other)).statusCode).toBe(404);
    expect((await call('DELETE', `/v1/invoices/${await issued()}/links/${link.id}`, undefined, owner)).statusCode).toBe(404);
    expect((await open(url)).statusCode).toBe(200);
    for (let i = 0; i < 2; i++) expect((await call('DELETE', `/v1/quotes/${quote.id}/links/${link.id}`, undefined, owner)).statusCode).toBe(204);
    const closed = await open(url);
    expect([closed.statusCode, closed.json().error.code]).toEqual([404, 'link_closed']);
  });

  it('a proposal opened again and sent to someone else stays closed to the first client', async () => {
    const quote = (await call('POST', '/v1/quotes', { id: newId(), title: 'Offer', contactId, items: ITEMS }, owner)).json();
    const to = (status: string) => call('PATCH', `/v1/quotes/${quote.id}`, { status }, owner);
    const share = (sentAt?: string) => call('POST', `/v1/quotes/${quote.id}/links`, { days: 7, sentAt }, owner);
    const { sentAt } = (await to('sent')).json();
    const { url } = (await share(sentAt)).json() as IssuedDocumentLink;
    expect((await open(url)).statusCode).toBe(200);
    expect((await to('draft')).statusCode).toBe(200);
    const again = await to('sent');
    expect(again.statusCode).toBe(200);
    expect((await open(url)).statusCode).toBe(404);
    // Shared from a screen that still shows the first sending.
    for (const old of [sentAt, undefined]) expect((await share(old)).json().error.code).toBe('stale');
    expect((await call('GET', `/v1/quotes/${quote.id}/links`, undefined, owner)).json()).toEqual([]);
    expect((await share(again.json().sentAt)).statusCode).toBe(201);

    // Sent before proposals kept who they were for: not shared on a guess.
    await pg.query('alter table quotes disable trigger user');
    await pg.query('update quotes set parties = null where id = $1', [quote.id]);
    await pg.query('alter table quotes enable trigger user');
    expect((await share(again.json().sentAt)).json().error.code).toBe('send_again');
    await to('draft');
    expect((await share((await to('sent')).json().sentAt)).statusCode).toBe(201);
  });

  it('asks who the buyer was before sharing an invoice from before invoices kept it', async () => {
    const id = await issued();
    await pg.query('alter table invoices disable trigger user');
    await pg.query(`update invoices set parties = parties || '{"assumed": true}' where id = $1`, [id]);
    await pg.query('alter table invoices enable trigger user');
    const share = (over = {}) => call('POST', `/v1/invoices/${id}/links`, { days: 7, ...over }, owner);
    for (const over of [{}, { checked: false }]) {
      const res = await share(over);
      expect([res.statusCode, res.json().error]).toEqual([409, { code: 'check_buyer', message: expect.stringContaining('“Acme”, GSTIN 29ABCDE1234F1Z5') }]);
    }
    const made = await share({ checked: true });
    expect(made.statusCode).toBe(201);
    // The team is told before it prints, the client is not.
    expect((await call('GET', `/v1/invoices/${id}/document`, undefined, owner)).json()).toMatchObject({ buyerAssumed: true });
    const seen = (await open(made.json().url)).json();
    for (const key of ['assumed', 'buyerAssumed']) expect(seen).not.toHaveProperty(key);
  });

  it('keeps at most 20 live links to a document', async () => {
    const id = await issued();
    for (let i = 0; i < 20; i++) expect((await call('POST', `/v1/invoices/${id}/links`, { days: 7 }, owner)).statusCode).toBe(201);
    const more = await call('POST', `/v1/invoices/${id}/links`, { days: 7 }, owner);
    expect([more.statusCode, more.json().error.code]).toEqual([409, 'too_many_links']);
  });

  it('refuses viewers, other workspaces, strangers and bad input', async () => {
    const id = await issued();
    expect((await call('POST', `/v1/invoices/${id}/links`, { days: 7 }, viewer)).statusCode).toBe(403);
    expect((await call('GET', `/v1/invoices/${id}/document`)).statusCode).toBe(401);
    for (const path of ['document', 'links']) expect((await call('GET', `/v1/invoices/${id}/${path}`, undefined, other)).statusCode).toBe(404);
    expect((await call('POST', `/v1/invoices/${id}/links`, { days: 7 }, other)).statusCode).toBe(404);
    for (const days of [0, 366, 1.5]) expect((await call('POST', `/v1/invoices/${id}/links`, { days }, owner)).statusCode).toBe(400);
    expect((await open('#short')).statusCode).toBe(400);
    expect((await open(`#${'A'.repeat(43)}`)).statusCode).toBe(404);
  });

  it('limits how often one address opens links', async () => {
    const tries = await Promise.all(Array.from({ length: 61 }, () => app.inject({
      method: 'POST', url: '/v1/shared-documents/open', payload: { token: 'B'.repeat(43) }, remoteAddress: '10.99.0.1' })));
    expect(tries.filter((r) => r.statusCode === 429)).toHaveLength(1);
  });
});

describe('how documents look', () => {
  const png = (w: number, h: number) => {
    const head = Buffer.alloc(33);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]).copy(head);
    head.writeUInt32BE(w, 16);
    head.writeUInt32BE(h, 20);
    return `data:image/png;base64,${head.toString('base64')}`;
  };
  const input = (over: object = {}) => ({ expectedRevision: 0, template: 'modern', color: '#0a7d5a', logo: png(400, 100), invoiceTerms: ' Pay in 15 days ', proposalTerms: '', bankDetails: 'HDFC 0001', ...over });

  it('is set by owners and admins, one change at a time', async () => {
    expect((await call('GET', '/v1/document-settings', undefined, viewer)).json()).toMatchObject({ template: 'classic', revision: 0 });
    expect((await call('PUT', '/v1/document-settings', input(), viewer)).statusCode).toBe(403);
    for (const bad of [{ color: 'red' }, { logo: png(5000, 10) }, { logo: 'data:image/png;base64,AAAA' }, { logo: 'https://x.test/a.png' }, { template: 'x' }, { invoiceTerms: 'x'.repeat(5001) }]) {
      expect((await call('PUT', '/v1/document-settings', input(bad), owner)).statusCode, JSON.stringify(bad).slice(0, 60)).toBe(400);
    }
    const saved = await call('PUT', '/v1/document-settings', input(), owner);
    expect(saved.json()).toMatchObject({ template: 'modern', invoiceTerms: 'Pay in 15 days', proposalTerms: null, revision: 1 });
    expect((await call('PUT', '/v1/document-settings', input(), owner)).json().revision).toBe(1); // a retry
    expect((await call('PUT', '/v1/document-settings', input({ template: 'bold' }), owner)).json().error.code).toBe('stale');
    expect((await call('PUT', '/v1/document-settings', input({ template: 'bold', expectedRevision: 1 }), owner)).json()).toMatchObject({ template: 'bold', revision: 2 });
    // Two at once from the same page: one is kept, the other is told.
    const both = await Promise.all(['#111111', '#0a7d5a'].map((color) => call('PUT', '/v1/document-settings', input({ template: 'bold', color, expectedRevision: 2 }), owner)));
    expect(both.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    const won = both.find((r) => r.statusCode === 200)!.json();
    expect(both.find((r) => r.statusCode === 409)!.json().error.code).toBe('stale');
    expect((await call('GET', '/v1/document-settings', undefined, owner)).json()).toMatchObject({ color: won.color, revision: 3 });
    expect((await call('PUT', '/v1/document-settings', input({ template: 'bold', expectedRevision: 3 }), owner)).statusCode).toBe(200);
  });

  it('lets one document have its own layout', async () => {
    const { id, revision } = (await call('POST', '/v1/invoices', { id: newId(), title: 'Look at me', contactId, items: ITEMS }, owner)).json();
    const seen = async () => (await call('GET', `/v1/invoices/${id}/document`, undefined, viewer)).json();
    expect(await seen()).toMatchObject({ template: 'bold', color: '#0a7d5a', terms: 'Pay in 15 days', bank: 'HDFC 0001' });
    expect((await call('PATCH', `/v1/invoices/${id}/look`, { template: 'minimal' }, viewer)).statusCode).toBe(403);
    expect((await call('PATCH', `/v1/invoices/${newId()}/look`, { template: 'minimal' }, owner)).statusCode).toBe(404);
    expect((await call('PATCH', `/v1/invoices/${id}/look`, { template: 'minimal' }, other)).statusCode).toBe(404);
    for (const bad of [{}, { template: 'fancy' }, { template: null, title: 'x' }]) expect((await call('PATCH', `/v1/invoices/${id}/look`, bad, owner)).statusCode).toBe(400);
    expect((await call('PATCH', `/v1/invoices/${id}/look`, { template: 'minimal' }, owner)).statusCode).toBe(204);
    expect((await seen()).template).toBe('minimal');
    // An open editor is not made stale by it.
    expect((await call('GET', `/v1/invoices/${id}`, undefined, owner)).json()).toMatchObject({ template: 'minimal', revision });
    expect((await call('PATCH', `/v1/invoices/${id}/look`, { template: null }, owner)).statusCode).toBe(204);
    expect((await seen()).template).toBe('bold');
    const quote = (await call('POST', '/v1/quotes', { id: newId(), title: 'Look at me too', contactId, items: ITEMS }, owner)).json();
    // Chosen twice, from two tabs or a retry: the proposal is as it was for whoever has it open.
    for (let i = 0; i < 2; i++) expect((await call('PATCH', `/v1/quotes/${quote.id}/look`, { template: 'minimal' }, owner)).statusCode).toBe(204);
    expect((await call('GET', `/v1/quotes/${quote.id}`, undefined, owner)).json().revision).toBe(quote.revision);
    expect((await call('GET', `/v1/quotes/${quote.id}`, undefined, owner)).json()).toMatchObject({ template: 'minimal', revision: quote.revision });
  });

  it('keeps text readable on any colour', () => {
    for (const color of ['#000000', '#ffffff', '#ffff00', '#0a7d5a', '#777777', '#ff0000', '#00ff00', '#1c1917']) {
      expect(contrast(color, textOn(color)), color).toBeGreaterThanOrEqual(4.5);
      expect(contrast(inkOf(color), '#ffffff'), color).toBeGreaterThanOrEqual(4.5);
    }
    expect([inkOf('#0a4d3a'), Math.round(contrast('#000000', '#ffffff'))]).toEqual(['#0a4d3a', 21]);
  });
});
