import type { PGlite } from '@electric-sql/pglite';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { newId } from '@c2b/db';
import type { Invoice, InvoicePage, Rebilling, RebillingReport, Retainer } from '@c2b/schemas';
import { testApp } from './helpers.js';

let app: NestFastifyApplication;
let pg: PGlite;
let ip = 0;
let [owner, member, viewer, other] = ['', '', '', ''];
let home = '';
let contactId = '';
const smile = newId();
const PASSWORD = 'long enough pass';
const call = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, body?: object, token = owner) =>
  app.inject({ method, url, payload: body, remoteAddress: `10.65.0.${++ip}`, headers: token ? { authorization: `Bearer ${token}` } : {} });
const code = async (res: ReturnType<typeof call>) => { const r = await res; return `${r.statusCode} ${r.body ? r.json().error?.code : ''}`.trim(); };
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(Date.now());
const body = (over: object = {}, retainer: object = {}) => ({
  accountId: smile, markupBp: 2500,
  retainer: { id: newId(), title: 'CRM for Smile Dental', contactId, items: [{ description: 'CRM', qty: 1, unitPaise: 2000_00, taxRateBp: 1800 }], everyMonths: 1, nextOn: today(), autoIssue: true, ...retainer },
  ...over,
});
const list = async (token = owner) => (await call('GET', '/v1/agency/billing', undefined, token)).json() as Rebilling[];
const report = async () => ((await call('GET', `/v1/agency/billing/report?from=${today()}&to=${today()}`)).json() as RebillingReport).rows;
const signUp = async (name: string) => (await call('POST', '/v1/auth/sign-up', { name, email: `${name}@rebilling.test`, password: PASSWORD, workspaceName: `${name} Studio` }, '')).json().token as string;
const invite = async (role: string) => {
  const { inviteUrl } = (await call('POST', '/v1/invitations', { email: `${role}@rebilling.test`, role })).json();
  return (await call('POST', '/v1/invitations/accept-new', { token: inviteUrl.split('#')[1], name: role, password: PASSWORD }, '')).json().token as string;
};

beforeAll(async () => {
  ({ app, pg } = await testApp());
  owner = await signUp('ravi');
  other = await signUp('other');
  member = await invite('member');
  viewer = await invite('viewer');
  home = (await call('GET', '/v1/auth/me')).json().workspace.id;
  await pg.query("update workspaces set timezone = 'Asia/Kolkata'");
  contactId = (await call('POST', '/v1/contacts', { name: 'Smile Dental' })).json().id;
  expect((await call('POST', '/v1/agency/accounts', { id: smile, name: 'Smile Dental', snapshotId: null })).statusCode).toBe(201);
  first = body();
  await pg.query('insert into wallets (agency_id, balance_paise) select agency_id, 100000 from workspaces where id = $1', [home]);
});
afterAll(() => app?.close());

let first: ReturnType<typeof body>;
it('starts billing a client once, for people of the agency only', async () => {
  expect(await code(call('POST', '/v1/agency/billing', { ...first, markupBp: -1 }))).toMatch(/^400/);
  expect(await code(call('POST', '/v1/agency/billing', body({}, { currency: 'USD' })))).toMatch(/^400/);
  expect(await code(call('POST', '/v1/agency/billing', first, member))).toBe('403 forbidden');
  expect(await code(call('POST', '/v1/agency/billing', first, viewer))).toMatch(/^403/);
  expect(await code(call('POST', '/v1/agency/billing', first, other))).toBe('400 contact_not_found');
  const theirs = (await call('POST', '/v1/contacts', { name: 'Theirs' }, other)).json().id;
  expect(await code(call('POST', '/v1/agency/billing', body({}, { contactId: theirs }), other))).toBe('404 not_found');
  expect(await code(call('POST', '/v1/agency/billing', body({ accountId: home })))).toBe('409 itself');
  expect(await code(call('POST', '/v1/agency/billing', body({ accountId: newId() })))).toBe('404 not_found');
  // Nothing is left behind by one that was refused.
  expect((await call('GET', '/v1/retainers')).json().items).toEqual([]);
  expect((await call('POST', '/v1/agency/billing', first)).statusCode).toBe(201);
  expect((await call('POST', '/v1/agency/billing', first)).statusCode).toBe(200);
  expect(await code(call('POST', '/v1/agency/billing', { ...first, markupBp: 5000 }))).toBe('409 id_taken');
  const tooth = newId();
  expect((await call('POST', '/v1/agency/accounts', { id: tooth, name: 'Tooth', snapshotId: null })).statusCode).toBe(201);
  expect(await code(call('POST', '/v1/agency/billing', { ...first, accountId: tooth }))).toBe('409 id_taken');
  expect(await code(call('POST', '/v1/agency/billing', body()))).toBe('409 already_billed');
  expect(await list()).toMatchObject([{ accountName: 'Smile Dental', contactName: 'Smile Dental', pricePaise: 2000_00, markupBp: 2500, nextMarkupBp: null, status: 'active' }]);
  expect(await code(call('GET', '/v1/agency/billing', undefined, member))).toBe('403 forbidden');
  expect(await list(other)).toEqual([]);
});

it('puts usage on the bill, and the report agrees with the invoice through a refund', async () => {
  await pg.query("select wallet_spend($1, 'whatsapp', 10, 1000, 'w1')", [smile]);
  expect((await list())[0]!.usage).toEqual({ costPaise: 1000, pricePaise: 1250, about: '10 WhatsApp' });
  // A new markup is for later: what is used already keeps the old one.
  const markup = (markupBp: number, wasBp: number) => call('PATCH', `/v1/agency/billing/${first.retainer.id}`, { markupBp, wasBp });
  expect(await code(markup(-1, 2500))).toMatch(/^400/);
  const both = await Promise.all([markup(3000, 2500), markup(4000, 2500)]);
  expect(both.map((r) => r.statusCode).sort()).toEqual([204, 409]);
  const won = both[0]!.statusCode === 204 ? 3000 : 4000;
  expect((await list())[0]!.nextMarkupBp).toBe(won);
  expect([(await markup(5000, won)).statusCode, (await markup(5000, won)).statusCode]).toEqual([204, 204]); // the second after a lost answer
  expect(await code(call('PATCH', `/v1/agency/billing/${first.retainer.id}`, { markupBp: 1000, wasBp: 2500 }))).toBe('409 stale');
  expect((await list())[0]).toMatchObject({ markupBp: 2500, nextMarkupBp: 5000, usage: { pricePaise: 1250 } });
  expect(await code(call('PATCH', `/v1/agency/billing/${first.retainer.id}`, { markupBp: 5000, wasBp: 2500 }, other))).toBe('404 not_found');
  expect(await code(call('PATCH', `/v1/agency/billing/${first.retainer.id}`, { markupBp: 5000, wasBp: 2500 }, member))).toBe('403 forbidden');

  await pg.query("update credit_ledger set created_at = now() - interval '1 hour'");
  await pg.query("update rebillings set usage_from = now() - interval '2 hours'");
  await pg.query('select bill_next_retainer($1)', [newId()]);
  const [made] = ((await call('GET', `/v1/invoices?retainerId=${first.retainer.id}`)).json() as InvoicePage).items;
  const invoice = (await call('GET', `/v1/invoices/${made!.id}`)).json() as Invoice;
  expect(invoice).toMatchObject({ status: 'sent', subtotalPaise: 2012_50, taxPaise: 362_25, totalPaise: 2374_75 });
  expect(await list()).toMatchObject([{ markupBp: 5000, nextMarkupBp: null, usage: { costPaise: 0 } }]);
  expect(await report()).toEqual([{ accountId: smile, accountName: 'Smile Dental', bills: 1, drafts: 0, chargedPaise: 2012_50, refundedPaise: 0, costPaise: 1000, marginPaise: 2002_50, duePaise: 2374_75 }]);

  const payment = newId();
  expect((await call('POST', '/v1/payments', { id: payment, invoiceId: made!.id, amountPaise: 2374_75, method: 'upi', paidOn: today() })).statusCode).toBe(201);
  expect((await call('POST', `/v1/payments/${payment}/refunds`, { id: newId(), amountPaise: 2374_75, refundedOn: today() })).statusCode).toBeLessThan(300);
  expect(await report()).toMatchObject([{ chargedPaise: 2012_50, refundedPaise: 2012_50, marginPaise: -1000, duePaise: 0 }]);
  expect(await code(call('GET', '/v1/agency/billing/report?from=2026-02-01&to=2026-01-01'))).toMatch(/^400/);
  expect(await code(call('GET', `/v1/agency/billing/report?from=${today()}&to=${today()}`, undefined, viewer))).toBe('403 forbidden');
});

it('keeps a client’s bill in rupees and stops with its retainer', async () => {
  const r = (await call('GET', `/v1/retainers/${first.retainer.id}`)).json() as Retainer;
  expect(await code(call('PATCH', `/v1/retainers/${r.id}`, { expectedRevision: r.revision, currency: 'USD' }))).toBe('409 billed_in_rupees');
  expect((await call('DELETE', `/v1/retainers/${r.id}`)).statusCode).toBe(204);
  expect(await list()).toEqual([]);
  expect(await report()).toHaveLength(1);
  // By a retainer that was there before: the start of the billing is in the log all the same.
  const next = body({}, { autoIssue: false });
  const started = async () => (await pg.query("select 1 from audit_logs where action = 'client_billing.started' and entity_id = $1", [next.retainer.id])).rows.length;
  expect((await call('POST', '/v1/retainers', next.retainer)).statusCode).toBe(201);
  expect([(await call('POST', '/v1/agency/billing', next)).statusCode, await started()]).toEqual([201, 1]);
  expect([(await call('POST', '/v1/agency/billing', next)).statusCode, await started()]).toEqual([200, 1]);

  // The draft it makes stays in rupees too, or the report would add dollars to rupees.
  await pg.query('select bill_next_retainer($1)', [newId()]);
  const [draft] = ((await call('GET', `/v1/invoices?retainerId=${next.retainer.id}`)).json() as InvoicePage).items;
  const { revision, status } = (await call('GET', `/v1/invoices/${draft!.id}`)).json() as Invoice;
  expect(status).toBe('draft');
  expect(await code(call('PATCH', `/v1/invoices/${draft!.id}`, { expectedRevision: revision, currency: 'USD' }))).toBe('409 billed_in_rupees');
  expect((await call('PATCH', `/v1/invoices/${draft!.id}`, { expectedRevision: revision, title: 'August' })).statusCode).toBe(200);
});
