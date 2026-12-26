import { createHmac } from 'node:crypto';
import type { PGlite } from '@electric-sql/pglite';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { newId } from '@c2b/db';
import type { InvoicePayments, Payment, PaymentAccount, PaymentPage } from '@c2b/schemas';
import { PaymentsService } from '../src/payments/payments.service.js';
import { testApp } from './helpers.js';

// Keys are changed more often here than one person may; the limits have tests of their own.
vi.mock('../src/auth/rate-limit.js', async (real) => ({ ...(await real<object>()), limitPaymentKeys: async () => {} }));

let app: NestFastifyApplication;
let pg: PGlite;
let ip = 0;
let [owner, member, viewer, other] = ['', '', '', ''];
let contactId = '';
let account: PaymentAccount;
let razorpaySays = 200;
let linkSays = 200;
/** What the connected Razorpay account has, by id; null leaves the plain answers above. */
let atRazorpay: Record<string, object> | null = null;
/** Happens while Razorpay is being asked. */
let meanwhile: (() => Promise<unknown>) | null = null;
const PASSWORD = 'long enough pass';
const call = (method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, body?: object, token = owner) =>
  app.inject({ method, url, payload: body, remoteAddress: `10.55.${Math.floor(++ip / 250)}.${(ip % 250) + 1}`, headers: token ? { authorization: `Bearer ${token}` } : {} });
const code = async (res: ReturnType<typeof call>) => { const r = await res; return `${r.statusCode} ${r.json().error?.code}`; };
const issue = async (rupees = 100) => {
  const made = (await call('POST', '/v1/invoices', { id: newId(), title: 'Site', contactId, items: [{ description: 'Work', qty: 1, unitPaise: rupees * 100, taxRateBp: 0 }] })).json();
  const res = await call('PATCH', `/v1/invoices/${made.id}`, { status: 'sent' });
  expect(res.statusCode, res.body).toBe(200);
  return made.id as string;
};
const cash = (invoiceId: string, amountPaise: number, over: object = {}) => ({ id: newId(), invoiceId, amountPaise, method: 'cash', paidOn: '2026-12-01', ...over });
const of = async (invoiceId: string) => (await call('GET', `/v1/invoices/${invoiceId}/payments`)).json() as InvoicePayments;
const razorpay = (body: object | string, { secret = account.webhookSecret!, id = account.id } = {}) => {
  const payload = typeof body === 'string' ? body : JSON.stringify(body, null, 1); // spaces and all: the bytes are what is signed
  return app.inject({ method: 'POST', url: `/v1/webhooks/razorpay/${id}`, payload, headers: { 'content-type': 'application/json', 'x-razorpay-signature': createHmac('sha256', secret).update(payload).digest('hex') } });
};
/** What really happened there, whether or not anyone tells us. */
const there: Record<string, object> = {};
const paidEvent = (link: string, id: string, amount: number, plink = 'plink_1') => {
  there[plink] = { id: plink, reference_id: link, currency: 'INR', payments: [{ payment_id: id, amount: String(amount), method: 'upi', status: 'captured', created_at: 1_796_000_000 }] };
  return { event: 'payment_link.paid', payload: { payment_link: { entity: { id: plink, reference_id: link } }, payment: { entity: { id, amount, currency: 'INR', method: 'upi', created_at: 1_796_000_000 } } } };
};
const refundEvent = (r: { id: string; payment_id: string; amount: number; status?: string; created_at?: number }, event = 'refund.processed') => {
  there[r.id] = { status: 'processed', ...r };
  return { event, payload: { refund: { entity: r } } };
};
const keys = (over: object = {}) => ({ keyId: 'rzp_test_abcdef123', keySecret: 'notarealsecret1', autoLink: true, expectedRevision: null, ...over });

beforeAll(async () => {
  ({ app, pg } = await testApp());
  app.get(PaymentsService).fetcher = (async (url: string) => {
    await meanwhile?.();
    const [, kind, id] = /\/(refunds|payments|payment_links)\/(\w+)$/.exec(url) ?? [];
    if (kind && !atRazorpay && id! in there) return new Response(JSON.stringify(there[id!]), { status: 200 });
    if (kind && atRazorpay && !(kind === 'payment_links' && !(id! in atRazorpay))) return id! in atRazorpay ? new Response(JSON.stringify(atRazorpay[id!]), { status: 200 }) : new Response('{}', { status: razorpaySays === 200 ? 400 : razorpaySays });
    return new Response('{}', { status: url.includes('/plink_') ? linkSays : razorpaySays });
  }) as unknown as typeof fetch;
  const signUp = async (name: string) => (await call('POST', '/v1/auth/sign-up', { name, email: `${name}@pay.test`, password: PASSWORD, workspaceName: `${name} Studio` }, '')).json().token;
  owner = await signUp('mira');
  other = await signUp('other');
  const join = async (role: string) => {
    const { inviteUrl } = (await call('POST', '/v1/invitations', { email: `${role}@pay.test`, role })).json();
    return (await call('POST', '/v1/invitations/accept-new', { token: inviteUrl.split('#')[1], name: role, password: PASSWORD }, '')).json().token;
  };
  member = await join('member');
  viewer = await join('viewer');
  contactId = (await call('POST', '/v1/contacts', { id: newId(), name: 'Asha' })).json().id;
});
afterAll(() => app?.close());

it('connects Razorpay with keys that work, and never shows the secret', async () => {
  expect((await call('GET', '/v1/features', undefined, '')).json().payments).toBe(true);
  expect((await call('GET', '/v1/payment-account', undefined, viewer)).json()).toEqual({ account: null });
  expect(await code(call('PUT', '/v1/payment-account', keys(), member))).toBe('403 forbidden');
  for (const bad of [{ keyId: 'rzp_x' }, { keySecret: 'a b' }, { keySecret: undefined }, { extra: 1 }]) expect((await call('PUT', '/v1/payment-account', keys(bad))).statusCode, JSON.stringify(bad)).toBe(400);
  razorpaySays = 401;
  expect(await code(call('PUT', '/v1/payment-account', keys()))).toBe('400 keys_refused');
  razorpaySays = 503;
  expect(await code(call('PUT', '/v1/payment-account', keys()))).toBe('502 razorpay_unreachable');
  razorpaySays = 200;
  const saved = await call('PUT', '/v1/payment-account', keys());
  expect(saved.body).not.toContain('notarealsecret1');
  account = saved.json();
  expect(account).toMatchObject({ mode: 'test', autoLink: true, revision: 1, webhookSecret: expect.any(String) });
  expect((await call('GET', '/v1/payment-account', undefined, member)).json().account.webhookSecret).toBeNull();
  expect((await call('GET', '/v1/payment-account', undefined, other)).json()).toEqual({ account: null });
  expect(await code(call('PUT', '/v1/payment-account', keys()))).toBe('409 stale');
  expect((await call('PUT', '/v1/payment-account', keys({ keySecret: undefined, autoLink: false, expectedRevision: 1 }))).json()).toMatchObject({ autoLink: false, revision: 2 });
  const raw = (await pg.query<{ s: Uint8Array }>('select key_secret as s from payment_accounts')).rows[0]!.s;
  expect(Buffer.from(raw).toString('latin1')).not.toContain('notarealsecret1');
});

it('records payments by hand and settles the invoice', async () => {
  const id = await issue();
  const first = cash(id, 4000, { reference: 'Receipt 7' });
  expect((await call('POST', '/v1/payments', first, member)).statusCode).toBe(201);
  expect((await call('POST', '/v1/payments', first, member)).statusCode).toBe(200);
  expect(await code(call('POST', '/v1/payments', { ...first, amountPaise: 1 }, member))).toBe('409 id_taken');
  expect(await code(call('POST', '/v1/payments', first, other))).toBe('404 not_found');
  expect(await code(call('POST', '/v1/payments', cash(id, 100), viewer))).toBe('403 forbidden');
  for (const bad of [{ amountPaise: 0 }, { amountPaise: 1.5 }, { method: 'razorpay' }, { paidOn: '2026-02-31' }, { providerId: 'x' }]) expect((await call('POST', '/v1/payments', cash(id, 100, bad))).statusCode).toBe(400);
  expect(await code(call('POST', '/v1/payments', cash(id, 6001)))).toBe('409 more_than_owed');
  // Two at once for the last of it: only one fits.
  const both = await Promise.all([cash(id, 6000), cash(id, 6000)].map((p) => call('POST', '/v1/payments', p)));
  expect(both.map((r) => r.statusCode).sort()).toEqual([201, 409]);
  let invoice = (await call('GET', `/v1/invoices/${id}`)).json();
  expect(invoice).toMatchObject({ status: 'paid', paidPaise: 10_000 });
  expect(await code(call('PATCH', `/v1/invoices/${id}`, { status: 'sent', expectedRevision: invoice.revision }))).toBe('409 invoice_has_payments');
  const refund = { id: newId(), amountPaise: 1500, refundedOn: '2026-12-02' };
  for (let i = 0; i < 2; i++) expect((await call('POST', `/v1/payments/${first.id}/refunds`, refund)).json()).toMatchObject({ refundedPaise: 1500 });
  expect(await code(call('POST', `/v1/payments/${first.id}/refunds`, { ...refund, id: newId(), amountPaise: 2501 }))).toBe('409 more_than_paid');
  expect(await code(call('POST', `/v1/payments/${first.id}/refunds`, refund, viewer))).toBe('403 forbidden');
  const drop = (seen: number | string, as?: string) => call('DELETE', `/v1/payments/${first.id}?refundedPaise=${seen}`, undefined, as);
  expect(await code(drop(1500, other))).toBe('404 not_found');
  expect(await code(drop(1500, viewer))).toBe('403 forbidden');
  expect(await code(drop('x'))).toBe('400 invalid_input');
  // A page from before the refund does not take the refund away with it.
  expect(await code(drop(0))).toBe('409 stale');
  for (let i = 0; i < 2; i++) expect((await drop(1500)).statusCode).toBe(204);
  invoice = (await call('GET', `/v1/invoices/${id}`)).json();
  expect(invoice).toMatchObject({ status: 'sent', paidPaise: 6000, refundedPaise: 0 });
  expect(await code(call('PATCH', `/v1/invoices/${id}`, { status: 'void', expectedRevision: invoice.revision }))).toBe('409 invoice_has_payments');
  const page = (await call('GET', '/v1/payments?limit=1&method=cash', undefined, viewer)).json() as PaymentPage;
  expect(page.totals).toEqual([{ currency: 'INR', payments: 1, amountPaise: 6000, refundedPaise: 0 }]);
  expect(page.items[0]).toMatchObject({ invoiceId: id, invoiceNumber: expect.stringMatching(/^INV\//) });
  expect((await call('GET', '/v1/payments', undefined, other)).json().items).toEqual([]);
  const draft = (await call('POST', '/v1/invoices', { id: newId(), title: 'D' })).json().id;
  expect(await code(call('POST', '/v1/payments', cash(draft, 100)))).toBe('409 invoice_draft');
});

it('voids nothing while the client can still pay by a link', async () => {
  const id = await issue();
  const link = newId();
  expect((await call('POST', `/v1/invoices/${id}/payment-link`, { id: link, amountPaise: 10_000 })).statusCode).toBeLessThan(300);
  const voids = () => call('PATCH', `/v1/invoices/${id}`, { status: 'void' });
  const first = (await voids()).json().error;
  expect([first.code, first.message]).toEqual(['link_open', expect.stringContaining('Cancel the link first')]);
  await call('DELETE', `/v1/invoices/${id}/payment-link/${link}`);
  // Nor is there a second one to pay meanwhile.
  const another = () => call('POST', `/v1/invoices/${id}/payment-link`, { id: newId(), amountPaise: 10_000 });
  expect(await code(another())).toBe('409 link_closing');
  const second = (await voids()).json().error;
  expect([second.code, second.message]).toEqual(['link_open', expect.stringContaining('still closing')]);
  // Razorpay did not cancel it: pressing the button again changes nothing about that.
  await pg.query("update payment_links set state = 'stuck', error = 'Connect it again.' where id = $1", [link]);
  await call('DELETE', `/v1/invoices/${id}/payment-link/${link}`);
  expect((await voids()).json().error.message).toContain('did not let us cancel');
  expect(await code(another())).toBe('409 link_stuck');
  expect((await call('GET', `/v1/invoices/${id}/payments`)).json().link).toMatchObject({ id: link, state: 'stuck', error: 'Connect it again.' });
  await pg.query("update payment_links set state = 'closed', error = null where id = $1", [link]);
  expect((await voids()).json()).toMatchObject({ status: 'void' });
});

it('voids a paid invoice once all of it went back, and only then', async () => {
  const id = await issue();
  const p = cash(id, 10_000);
  await call('POST', '/v1/payments', p);
  const now = async () => (await call('GET', `/v1/invoices/${id}`)).json() as { status: string; revision: number };
  const step = async (status: string, seen = true) => call('PATCH', `/v1/invoices/${id}`, { status, ...(seen && { expectedRevision: (await now()).revision }) });
  expect(await code(step('void'))).toBe('409 invoice_has_payments');
  await call('POST', `/v1/payments/${p.id}/refunds`, { id: newId(), amountPaise: 9999, refundedOn: '2026-12-02' });
  expect(await code(step('void'))).toBe('409 invoice_has_payments');
  await call('POST', `/v1/payments/${p.id}/refunds`, { id: newId(), amountPaise: 1, refundedOn: '2026-12-02' });
  expect(await code(step('void', false))).toBe('409 invoice_changed');
  expect((await step('void')).json()).toMatchObject({ status: 'void', paidPaise: 10_000, refundedPaise: 10_000 });
  // Paid by hand without a payment: marked unpaid first. One for nothing can go back too.
  const free = await issue(0);
  for (const [status, answer] of [['paid', 200], ['void', 409], ['sent', 200]] as const) {
    const { revision } = (await call('GET', `/v1/invoices/${free}`)).json();
    expect([status, (await call('PATCH', `/v1/invoices/${free}`, { status, expectedRevision: revision })).statusCode]).toEqual([status, answer]);
  }
});

it('makes and cancels a link on request', async () => {
  const id = await issue();
  expect(await of(id)).toEqual({ payments: [], link: null, canLink: true });
  const ask = { id: newId(), amountPaise: 5000 };
  expect(await code(call('POST', `/v1/invoices/${id}/payment-link`, ask, viewer))).toBe('403 forbidden');
  expect(await code(call('POST', `/v1/invoices/${id}/payment-link`, ask, other))).toBe('404 not_found');
  expect(await code(call('POST', `/v1/invoices/${id}/payment-link`, { ...ask, amountPaise: 10_001 }))).toBe('409 more_than_owed');
  expect((await call('POST', `/v1/invoices/${id}/payment-link`, ask, member)).statusCode).toBe(201);
  expect((await call('POST', `/v1/invoices/${id}/payment-link`, ask, member)).statusCode).toBe(200);
  expect(await code(call('POST', `/v1/invoices/${id}/payment-link`, { ...ask, id: newId() }))).toBe('409 link_exists');
  expect((await of(id)).link).toMatchObject({ id: ask.id, state: 'making', amountPaise: 5000 });
  const cancel = (link: string, as?: string, invoice = id) => call('DELETE', `/v1/invoices/${invoice}/payment-link/${link}`, undefined, as);
  expect(await code(cancel(ask.id, viewer))).toBe('403 forbidden');
  expect(await code(cancel(ask.id, other))).toBe('404 not_found');
  expect(await code(cancel(newId()))).toBe('404 not_found');
  expect(await code(cancel(ask.id, member, await issue()))).toBe('404 not_found');
  expect((await cancel(ask.id)).statusCode).toBe(204);
  expect((await of(id)).link!.state).toBe('cancelling');
  // A page that still shows the first link leaves the next one alone.
  const second = { id: newId(), amountPaise: 7000 };
  expect(await code(call('POST', `/v1/invoices/${id}/payment-link`, second))).toBe('409 link_closing');
  await pg.query("update payment_links set state = 'closed' where id = $1", [ask.id]);
  expect((await call('POST', `/v1/invoices/${id}/payment-link`, second)).statusCode).toBe(201);
  expect((await cancel(ask.id)).statusCode).toBe(204);
  expect((await of(id)).link).toMatchObject({ id: second.id, state: 'making' });
});

it('believes only what Razorpay signed', async () => {
  const id = await issue();
  const link = newId();
  await call('POST', `/v1/invoices/${id}/payment-link`, { id: link, amountPaise: 10_000 });
  expect((await razorpay(paidEvent(link, 'pay_1', 10_000), { secret: 'guess' })).statusCode).toBe(403);
  expect((await razorpay(paidEvent(link, 'pay_1', 10_000), { id: newId() })).statusCode).toBe(403);
  expect((await call('GET', `/v1/invoices/${id}`)).json().status).toBe('sent');
  for (let i = 0; i < 2; i++) expect((await razorpay(paidEvent(link, 'pay_1', 10_000))).statusCode).toBe(204);
  expect((await call('GET', `/v1/invoices/${id}`)).json()).toMatchObject({ status: 'paid', paidPaise: 10_000 });
  const paid = (await of(id)).payments;
  expect(paid).toMatchObject([{ method: 'razorpay', channel: 'upi', providerId: 'pay_1' }]);
  expect(await code(call('DELETE', `/v1/payments/${paid[0]!.id}?refundedPaise=0`))).toBe('409 from_razorpay');
  const back = refundEvent({ id: 'rfnd_1', payment_id: 'pay_1', amount: 2500, created_at: 1_796_000_100 });
  for (let i = 0; i < 2; i++) expect((await razorpay(back)).statusCode).toBe(204);
  expect((await call('GET', `/v1/invoices/${id}`)).json()).toMatchObject({ status: 'paid', refundedPaise: 2500 });
  // Whoever sees the settings knows the secret: what it signs counts only when Razorpay has it too.
  const [unpaid, theirs] = [await issue(), newId()];
  await call('POST', `/v1/invoices/${unpaid}/payment-link`, { id: theirs, amountPaise: 10_000 });
  const made = paidEvent(theirs, 'pay_made_up', 10_000, 'plink_mine');
  for (const has of [undefined, { reference_id: theirs, currency: 'INR', payments: [] }, { reference_id: newId(), currency: 'INR', payments: [{ payment_id: 'pay_made_up', amount: 10_000, status: 'captured' }] },
    { reference_id: theirs, currency: 'INR', payments: [{ payment_id: 'pay_made_up', amount: 10_000, status: 'failed' }] }]) {
    if (has) there.plink_mine = has; else delete there.plink_mine;
    expect((await razorpay(made)).statusCode).toBe(204);
  }
  expect((await razorpay({ event: 'refund.processed', payload: { refund: { entity: { id: 'rfnd_made_up', payment_id: 'pay_1', amount: 100 } } } })).statusCode).toBe(204);
  expect([(await call('GET', `/v1/invoices/${unpaid}`)).json().status, (await of(unpaid)).link!.state, (await call('GET', `/v1/invoices/${id}`)).json().refundedPaise]).toEqual(['sent', 'making', 2500]);
  // Told of less than was paid: what Razorpay has counts.
  there.plink_mine = { reference_id: theirs, currency: 'INR', payments: [{ payment_id: 'pay_true', amount: '10000', method: 'card', status: 'captured', created_at: 1_796_000_000 }] };
  razorpaySays = 503;
  delete there.plink_1;
  expect((await razorpay({ ...made, payload: { ...made.payload, payment_link: { entity: { id: 'x', reference_id: theirs } } } })).statusCode).toBe(502);
  razorpaySays = 200;
  expect((await razorpay(made)).statusCode).toBe(204);
  expect((await of(unpaid)).payments).toMatchObject([{ providerId: 'pay_true', channel: 'card', amountPaise: 10_000 }]);
  delete there.plink_mine;
  // Things that are not ours are taken and left alone.
  for (const odd of [{ event: 'payment.captured' }, paidEvent('INV-7', 'pay_7', 100), paidEvent(newId(), 'pay_8', 100), { ...back, payload: { refund: { entity: { id: 'r', payment_id: 'pay_unknown', amount: 5 } } } }, { event: 'payment_link.paid', payload: null }, []]) {
    expect((await razorpay(odd)).statusCode, JSON.stringify(odd)).toBe(204);
  }
  expect((await razorpay('null')).statusCode).toBe(204);
  expect((await call('GET', '/v1/payments?method=razorpay')).json().items).toHaveLength(2);
});

it('changes keys within one Razorpay account, not to another while links are open', async () => {
  const { revision } = (await call('GET', '/v1/payment-account')).json().account;
  await call('POST', `/v1/invoices/${await issue()}/payment-link`, { id: newId(), amountPaise: 10_000 });
  linkSays = 400;
  expect(await code(call('PUT', '/v1/payment-account', keys({ keyId: 'rzp_test_another99', expectedRevision: revision })))).toBe('409 links_open');
  linkSays = 200;
  expect((await call('PUT', '/v1/payment-account', keys({ keyId: 'rzp_test_rotated99', expectedRevision: revision }))).json()).toMatchObject({ keyId: 'rzp_test_rotated99', revision: revision + 1 });
});

it('disconnects', async () => {
  const { revision } = (await call('GET', '/v1/payment-account')).json().account;
  const drop = (n: number, as?: string) => call('DELETE', `/v1/payment-account?expectedRevision=${n}`, undefined, as);
  expect(await code(drop(revision, member))).toBe('403 forbidden');
  expect(await code(call('DELETE', '/v1/payment-account'))).toBe('400 invalid_input');
  expect(await code(drop(revision - 1))).toBe('409 stale'); // someone put other keys in since
  expect((await drop(revision)).statusCode).toBe(204);
  expect((await drop(revision)).statusCode).toBe(204);
  expect((await call('GET', '/v1/payment-account')).json().account.closing).toBe(true);
  expect(await code(call('POST', `/v1/invoices/${await issue()}/payment-link`, { id: newId(), amountPaise: 5000 }))).toBe('409 not_connected');
  // Taken up again before the worker is done: another connection, with another secret, and the old links are still cancelled.
  const again = (await call('PUT', '/v1/payment-account', keys({ expectedRevision: revision + 1 }))).json() as PaymentAccount;
  expect(again).toMatchObject({ closing: false });
  expect([again.id === account.id, again.webhookSecret === account.webhookSecret]).toEqual([false, false]);
  expect((await pg.query("select distinct state, key_secret is not null as kept from payment_links where account_id = $1 and state in ('making', 'open', 'cancelling')", [account.id])).rows).toEqual([{ state: 'cancelling', kept: true }]);
  expect((await drop(again.revision)).statusCode).toBe(204);
  // The worker is done: nothing is connected, and the same place takes keys again.
  await pg.query('update payment_accounts set key_secret = null, disconnected_at = now()');
  expect((await call('GET', '/v1/payment-account')).json()).toEqual({ account: null });
  const now = (await call('PUT', '/v1/payment-account', keys({ autoLink: false }))).json() as PaymentAccount;
  expect(now).toMatchObject({ closing: false, refused: false });
  expect(await code(call('PUT', '/v1/payment-account', keys()))).toBe('409 stale');
  // Another connection, another address and secret: what is signed with the old ones says nothing about new links.
  expect([now.id === account.id, now.webhookSecret === account.webhookSecret]).toEqual([false, false]);
  const [invoice, link] = [await issue(), newId()];
  expect((await call('POST', `/v1/invoices/${invoice}/payment-link`, { id: link, amountPaise: 10_000 })).statusCode).toBe(201);
  const refund = refundEvent({ id: 'rfnd_forged', payment_id: 'pay_new', amount: 9000, created_at: 1_796_000_100 });
  for (const forged of [paidEvent(link, 'pay_new', 10_000), { event: 'payment_link.cancelled', payload: { payment_link: { entity: { id: 'plink_1', reference_id: link } } } }, refund]) expect((await razorpay(forged)).statusCode).toBe(204);
  expect((await of(invoice)).link!.state).toBe('making');
  const real = paidEvent(link, 'pay_new', 10_000, 'plink_new');
  expect((await razorpay(real, { id: now.id, secret: now.webhookSecret! })).statusCode).toBe(204);
  expect((await razorpay(refund)).statusCode).toBe(204);
  expect((await call('GET', `/v1/invoices/${invoice}`)).json()).toMatchObject({ status: 'paid', refundedPaise: 0 });
  // Not on what it made itself either: the secret may be known to others. The new one does, or a person writes it down.
  const late = { event: 'refund.processed', payload: { refund: { entity: { id: 'rfnd_late', payment_id: 'pay_1', amount: 500, created_at: 1_796_000_200 } } } };
  const told = async () => (await pg.query("select amount_paise::int as n from payment_refunds where provider_id = 'rfnd_late'")).rows;
  expect((await razorpay(late)).statusCode).toBe(204);
  expect(await told()).toEqual([]);
  // The new one does only once Razorpay says the same: it may be another account.
  const signed = () => razorpay(late, { id: now.id, secret: now.webhookSecret! });
  atRazorpay = {};
  expect((await signed()).statusCode).toBe(204);
  for (const differs of [{ payment_id: 'pay_other', amount: 500, status: 'processed' }, { payment_id: 'pay_1', amount: 500, status: 'pending' }]) {
    atRazorpay = { rfnd_late: differs };
    expect((await signed()).statusCode).toBe(204);
  }
  atRazorpay = {};
  razorpaySays = 503;
  expect((await signed()).statusCode).toBe(502); // so Razorpay calls again
  razorpaySays = 200;
  expect(await told()).toEqual([]);
  atRazorpay = { rfnd_late: { payment_id: 'pay_1', amount: 500, status: 'processed', created_at: 1_796_000_200 } };
  for (let i = 0; i < 2; i++) expect((await signed()).statusCode).toBe(204);
  expect(await told()).toEqual([{ n: 500 }]);
  const all = (await call('GET', '/v1/payments?method=razorpay')).json().items as Payment[];
  const [old, present] = [all.find((p) => p.providerId === 'pay_1')!, all.find((p) => p.providerId === 'pay_new')!];
  expect([old.refundByHand, present.refundByHand]).toEqual([true, false]);
  const back = (over: object = {}) => ({ id: newId(), amountPaise: 300, refundedOn: '2026-12-01', providerId: 'rfnd_byhand1', ...over });
  const write = (body: object) => call('POST', `/v1/payments/${old.id}/refunds`, body);
  expect(await code(call('POST', `/v1/payments/${present.id}/refunds`, back()))).toBe('409 from_razorpay');
  for (const bad of [{ providerId: undefined }, { providerId: 'x' }]) expect(await code(write(back(bad)))).toBe('400 invalid_input');
  // The same Razorpay account: it knows the payment, so what is typed has to be what it has.
  atRazorpay = { pay_1: { id: 'pay_1' } };
  expect(await code(write(back()))).toBe('400 refund_differs');
  for (const differs of [{ payment_id: 'pay_other', amount: 300, status: 'processed' }, { payment_id: 'pay_1', amount: 299, status: 'processed' }, { payment_id: 'pay_1', amount: 300, status: 'pending' }]) {
    atRazorpay = { rfnd_byhand1: differs };
    expect(await code(write(back()))).toBe('400 refund_differs');
  }
  atRazorpay = {};
  razorpaySays = 401;
  expect(await code(write(back()))).toBe('409 keys_refused');
  razorpaySays = 200;
  // Another account knows neither: the person's word, once for each refund.
  const saved = back();
  for (let i = 0; i < 2; i++) expect((await write(saved)).json()).toMatchObject({ refundedPaise: 3300 });
  expect(await code(write({ ...saved, providerId: 'rfnd_byhand2' }))).toBe('409 id_taken');
  expect(await code(write(back()))).toBe('409 refund_known');
  // Told as well afterwards: still one.
  atRazorpay = { rfnd_byhand1: { payment_id: 'pay_1', amount: 300, status: 'processed' } };
  const again1 = { event: 'refund.processed', payload: { refund: { entity: { id: 'rfnd_byhand1', payment_id: 'pay_1', amount: 300 } } } };
  expect((await razorpay(again1, { id: now.id, secret: now.webhookSecret! })).statusCode).toBe(204);
  expect((await pg.query("select 1 from payment_refunds where provider_id = 'rfnd_byhand1'")).rows).toHaveLength(1);
  // Two slips made while nobody could tell. The account that knows the payment is connected, and the true one is told: they go, and it counts once.
  const refunded = async () => ((await call('GET', '/v1/payments?method=razorpay')).json().items as Payment[]).find((p) => p.id === old.id)!.refundedPaise;
  atRazorpay = {};
  for (const slip of ['rfnd_slipped1', 'rfnd_slipped2']) expect((await write(back({ providerId: slip, amountPaise: 1000 }))).statusCode).toBe(200);
  expect(await refunded()).toBe(5300);
  const [meant, sign] = [{ id: 'rfnd_meant11', payment_id: 'pay_1', amount: 1000, status: 'processed' }, { id: now.id, secret: now.webhookSecret! }];
  atRazorpay = { rfnd_meant11: meant, rfnd_slipped2: { payment_id: 'pay_other', amount: 1000, status: 'processed' } };
  expect((await razorpay({ event: 'refund.processed', payload: { refund: { entity: meant } } }, sign)).statusCode).toBe(204);
  expect(await refunded()).toBe(4300);
  // One written down in the very moment of asking: not taken for done, so Razorpay tells it again.
  await pg.query(`create function slip() returns trigger language plpgsql as $$ begin
    insert into payment_refunds (id, workspace_id, payment_id, amount_paise, provider_id, refunded_on) values (gen_random_uuid(), old.workspace_id, old.payment_id, 100, 'rfnd_slipped5', current_date); return null; end $$`);
  await pg.query("create trigger slip after delete on payment_refunds for each row when (old.provider_id = 'rfnd_slipped4') execute function slip()");
  atRazorpay = {};
  expect((await write(back({ providerId: 'rfnd_slipped4', amountPaise: 100 }))).statusCode).toBe(200);
  const next = { id: 'rfnd_meant22', payment_id: 'pay_1', amount: 100, status: 'processed' };
  atRazorpay = { rfnd_meant22: next };
  const tell = () => razorpay({ event: 'refund.processed', payload: { refund: { entity: next } } }, sign);
  expect((await tell()).statusCode).toBe(502);
  await pg.query('drop trigger slip on payment_refunds');
  expect((await tell()).statusCode).toBe(204);
  expect(await refunded()).toBe(4400);
  // Its money is still on the way: it counts, holds up no other, and goes when it fails.
  atRazorpay = {};
  expect((await write(back({ providerId: 'rfnd_slowly11', amountPaise: 200 }))).statusCode).toBe(200);
  const slow = { id: 'rfnd_slowly11', payment_id: 'pay_1', amount: 200, status: 'pending' };
  const quick = { id: 'rfnd_quickly1', payment_id: 'pay_1', amount: 50, status: 'processed' };
  atRazorpay = { rfnd_slowly11: slow, rfnd_quickly1: quick };
  expect((await razorpay({ event: 'refund.processed', payload: { refund: { entity: quick } } }, sign)).statusCode).toBe(204);
  expect(await refunded()).toBe(4650);
  atRazorpay = { rfnd_slowly11: { ...slow, status: 'failed' }, rfnd_quickly1: quick };
  expect((await razorpay({ event: 'refund.failed', payload: { refund: { entity: slow } } }, sign)).statusCode).toBe(204);
  expect(await refunded()).toBe(4450);
  // Another connection is saved while this one is asked, so its "not here" says nothing any more.
  atRazorpay = {};
  meanwhile = () => pg.query('update payment_accounts set id = gen_random_uuid()');
  expect(await code(write(back({ providerId: 'rfnd_toolate1', amountPaise: 10 })))).toBe('409 stale');
  meanwhile = null;
  await pg.query('update payment_accounts set id = $1', [now.id]);
  expect(await refunded()).toBe(4450);
  // A member may write one down too, though not see the keys.
  expect((await call('POST', `/v1/payments/${old.id}/refunds`, back({ providerId: 'rfnd_member11', amountPaise: 10 }), member)).statusCode).toBe(200);
  // The same when the true one is written down.
  atRazorpay = {};
  expect((await write(back({ providerId: 'rfnd_slipped3', amountPaise: 700 }))).statusCode).toBe(200);
  atRazorpay = { rfnd_meant33: { payment_id: 'pay_1', amount: 700, status: 'processed' } };
  expect((await write(back({ providerId: 'rfnd_meant33', amountPaise: 700 }))).statusCode).toBe(200);
  expect(await refunded()).toBe(5150);
  expect((await pg.query("select 1 from payment_refunds where provider_id like 'rfnd_slipped%'")).rows).toEqual([]);
  atRazorpay = null;
  expect(await code(call('DELETE', `/v1/payments/${old.id}?refundedPaise=5150`))).toBe('409 from_razorpay');
  // Voiding rests on refunds Razorpay has confirmed: it is asked first, and what it does not know is no reason to void.
  const inv = old.invoiceId;
  const left = 10_000 - (await refunded());
  const voids = async () => call('PATCH', `/v1/invoices/${inv}`, { status: 'void', expectedRevision: (await call('GET', `/v1/invoices/${inv}`)).json().revision });
  atRazorpay = {};
  // Written down as less than it was, so not all seems to have gone back.
  expect((await write(back({ providerId: 'rfnd_therest1', amountPaise: left - 100 }))).statusCode).toBe(200);
  expect(await code(voids())).toBe('409 refund_unconfirmed');
  const there1: Record<string, object> = Object.fromEntries((await pg.query<{ id: string; amount: number }>('select provider_id as id, amount_paise::int as amount from payment_refunds r where payment_id = $1', [old.id])).rows
    .map((r) => [r.id, { id: r.id, payment_id: 'pay_1', amount: r.amount, status: 'processed' }]));
  atRazorpay = { pay_1: { id: 'pay_1' }, ...there1, rfnd_therest1: { ...there1.rfnd_therest1, amount: left, status: 'pending' } };
  // Its amount was put right, which the page has not shown yet.
  expect(await code(voids())).toBe('409 invoice_changed');
  expect(await code(voids())).toBe('409 refund_unconfirmed');
  atRazorpay = {};
  razorpaySays = 503;
  expect((await voids()).statusCode).toBe(502);
  razorpaySays = 200;
  atRazorpay = { pay_1: { id: 'pay_1' }, ...there1, rfnd_therest1: { ...there1.rfnd_therest1, amount: left } };
  // An API key that may change invoices changes no refund, nor does a request that is refused for another reason.
  const unsure = async () => (await pg.query('select 1 from payment_refunds where payment_id = $1 and not verified', [old.id])).rows.length;
  const { secret } = (await call('POST', '/v1/api-keys', { id: newId(), name: 'Books', scopes: ['invoices:read', 'invoices:write'] })).json();
  const at = (await call('GET', `/v1/invoices/${inv}`)).json().revision as number;
  const before = await unsure();
  expect(before).toBeGreaterThan(0);
  expect(await code(call('PATCH', `/v1/invoices/${inv}`, { status: 'void', expectedRevision: at }, secret))).toBe('409 refund_unconfirmed');
  expect(await code(call('PATCH', `/v1/invoices/${inv}`, { status: 'void', expectedRevision: at - 1 }))).toBe('409 invoice_changed');
  expect(await unsure()).toBe(before);
  expect((await voids()).json()).toMatchObject({ status: 'void', refundedPaise: 10_000 });
  atRazorpay = null;
});

it('gives another Razorpay account another webhook address', async () => {
  const had = (await call('GET', '/v1/payment-account')).json().account as PaymentAccount;
  await pg.query("update payment_links set state = 'closed', key_id = null, key_secret = null where state in ('making', 'open', 'cancelling')");
  // One made with the present connection, which the new keys do not see.
  await pg.query("update payment_links set provider_id = 'plink_seen' where account_id = $1", [had.id]);
  linkSays = 503;
  expect(await code(call('PUT', '/v1/payment-account', keys({ keyId: 'rzp_test_another99', expectedRevision: had.revision })))).toBe('502 razorpay_unreachable');
  linkSays = 400;
  const res = await call('PUT', '/v1/payment-account', keys({ keyId: 'rzp_test_another99', expectedRevision: had.revision }));
  linkSays = 200;
  expect(res.statusCode, res.body).toBe(200);
  const other = res.json() as PaymentAccount;
  expect(other.id).not.toBe(had.id);
});
