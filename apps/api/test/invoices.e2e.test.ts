import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { newId } from '@c2b/db';
import { testApp } from './helpers.js';

let app: NestFastifyApplication;
let ip = 5000;

const call = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, body?: object, token?: string) =>
  app.inject({
    method, url, payload: body, remoteAddress: `10.11.${Math.floor(++ip / 250)}.${ip % 250}`,
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });

const signUp = async (name: string, email: string) =>
  (await call('POST', '/v1/auth/sign-up', { name, email, password: 'long enough pass', workspaceName: `${name} Co` })).json().token as string;

async function join(owner: string, email: string, role: 'member' | 'viewer'): Promise<string> {
  const { inviteUrl } = (await call('POST', '/v1/invitations', { email, role }, owner)).json();
  const res = await call('POST', '/v1/invitations/accept-new', { token: inviteUrl.split('#')[1], name: role, password: 'long enough pass' });
  return res.json().token as string;
}

let owner = '';
let member = '';
let viewer = '';
let other = '';
let contact = '';

/** The financial year now in India (workspaces default to Asia/Kolkata): INV/26-27/ during April 2026 to March 2027. */
function yearPrefix(): string {
  const [y, m] = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit' })
    .format(new Date()).split('-').map(Number) as [number, number];
  const fy = m < 4 ? y - 1 : y;
  return `INV/${String(fy % 100).padStart(2, '0')}-${String((fy + 1) % 100).padStart(2, '0')}/`;
}

beforeAll(async () => {
  ({ app } = await testApp());
  owner = await signUp('Ivy', 'ivy@invoices.test');
  member = await join(owner, 'max@invoices.test', 'member');
  viewer = await join(owner, 'val@invoices.test', 'viewer');
  other = await signUp('Oz', 'oz@elsewhere.test');
  contact = (await call('POST', '/v1/contacts', { name: 'Asha' }, owner)).json().id;
});
afterAll(() => app?.close());

const items = [
  { description: 'Website design', qty: 1, unitPaise: 5_000_000, taxRateBp: 1800 },
  { description: 'Hosting (months)', qty: 12, unitPaise: 99_900, taxRateBp: 1800 },
];
const draft = async (body: object = {}, token = owner) => {
  const res = await call('POST', '/v1/invoices', { title: 'Website build', contactId: contact, items, ...body }, token);
  expect(res.statusCode).toBe(201);
  return res.json();
};
const issue = (id: string, token = owner) => call('PATCH', `/v1/invoices/${id}`, { status: 'sent' }, token);

describe('drafts', () => {
  it('makes a draft with no number and works out the totals', async () => {
    const inv = await draft({ dueOn: '2027-01-31' }, member);
    expect(inv).toMatchObject({
      number: null, status: 'draft', currency: 'INR', contactId: contact, dueOn: '2027-01-31', issuedAt: null,
      subtotalPaise: 6_198_800, taxPaise: 1_115_784, totalPaise: 7_314_584,
    });
    expect((await call('POST', '/v1/invoices', { title: 'Nope' }, viewer)).statusCode).toBe(403);
    expect((await call('GET', `/v1/invoices/${inv.id}`, undefined, other)).statusCode).toBe(404);
    expect((await call('POST', '/v1/invoices', {}, owner)).statusCode).toBe(400);
  });

  it('returns the first invoice on a retry with the same id, and 410 once deleted', async () => {
    const id = newId();
    expect((await call('POST', '/v1/invoices', { id, title: 'Retry' }, owner)).statusCode).toBe(201);
    const again = await call('POST', '/v1/invoices', { id, title: 'Retry' }, owner);
    expect(again.statusCode).toBe(200);
    expect(again.json().id).toBe(id);
    const other = await call('POST', '/v1/invoices', { id, title: 'Other' }, owner);
    expect([other.statusCode, other.json().error.code]).toEqual([409, 'id_reused']);
    expect((await call('DELETE', `/v1/invoices/${id}`, undefined, owner)).statusCode).toBe(204);
    expect((await call('DELETE', `/v1/invoices/${id}`, undefined, owner)).statusCode).toBe(204);
    expect((await call('POST', '/v1/invoices', { id, title: 'Retry' }, owner)).statusCode).toBe(410);
  });
});

describe('issuing', () => {
  it('needs a client and items', async () => {
    const empty = (await call('POST', '/v1/invoices', { title: 'Empty' }, owner)).json();
    const res = await issue(empty.id);
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('invoice_incomplete');
  });

  it('numbers issued invoices in order within the financial year, skipping drafts', async () => {
    const a = await draft();
    await draft(); // stays a draft: takes no number
    const b = await draft();
    const first = (await issue(a.id)).json();
    expect(first).toMatchObject({ status: 'sent', number: `${yearPrefix()}0001` });
    expect(first.issuedAt).toBeTruthy();
    expect((await issue(b.id)).json().number).toBe(`${yearPrefix()}0002`);
    // Issuing again changes nothing.
    const again = await issue(a.id);
    expect(again.statusCode).toBe(200);
    expect(again.json()).toMatchObject({ number: first.number, issuedAt: first.issuedAt });
  });

  it('gives invoices issued at the same moment different numbers', async () => {
    const drafts = await Promise.all([draft(), draft(), draft(), draft()]);
    const numbers = (await Promise.all(drafts.map((d) => issue(d.id)))).map((r) => r.json().number as string);
    expect(new Set(numbers).size).toBe(4);
  });

  it('freezes what an issued invoice says, but not its notes', async () => {
    const inv = (await issue((await draft()).id)).json();
    for (const body of [{ title: 'Changed' }, { items: [items[0]] }, { dueOn: '2027-02-01' }, { contactId: null }]) {
      const res = await call('PATCH', `/v1/invoices/${inv.id}`, body, owner);
      expect(res.statusCode).toBe(409);
      expect(res.json().error.code).toBe('invoice_locked');
    }
    expect((await call('PATCH', `/v1/invoices/${inv.id}`, { notes: 'Chased on the phone' }, owner)).json().notes).toBe('Chased on the phone');
  });

  it('allows paid, unpaid and void, and nothing back to draft', async () => {
    const inv = (await issue((await draft()).id)).json();
    const step = (status: string) => call('PATCH', `/v1/invoices/${inv.id}`, { status }, owner);
    const paid = (await step('paid')).json();
    expect(paid.paidAt).toBeTruthy();
    expect((await step('void')).json().error.code).toBe('invoice_status_step');
    // Unpaid needs the version the page shows, since it clears the payment.
    expect((await step('sent')).json().error.code).toBe('invoice_changed');
    const unpaid = await call('PATCH', `/v1/invoices/${inv.id}`, { status: 'sent', expectedRevision: paid.revision }, owner);
    expect(unpaid.json()).toMatchObject({ status: 'sent', paidAt: null });
    expect((await step('draft')).json().error.code).toBe('invoice_status_step');
    const voided = (await step('void')).json();
    expect(voided).toMatchObject({ status: 'void', number: inv.number });
    expect((await step('sent')).statusCode).toBe(409);
    const fresh = await draft();
    expect((await call('PATCH', `/v1/invoices/${fresh.id}`, { status: 'paid' }, owner)).json().error.code).toBe('invoice_status_step');
  });

  it('applies a change only to the version the user saw, when asked', async () => {
    const d = await draft();
    // Issuing a draft that changed after it was reviewed is refused.
    await call('PATCH', `/v1/invoices/${d.id}`, { title: 'Changed elsewhere' }, member);
    const stale = await call('PATCH', `/v1/invoices/${d.id}`, { status: 'sent', expectedRevision: d.revision }, owner);
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error.code).toBe('invoice_changed');
    // A page cached from before revisions still sends updatedAt; a stale one is refused the same way.
    const legacy = await call('PATCH', `/v1/invoices/${d.id}`, { status: 'sent', expectedUpdatedAt: d.updatedAt }, owner);
    expect([legacy.statusCode, legacy.json().error.code]).toEqual([409, 'invoice_changed']);

    const fresh = (await call('GET', `/v1/invoices/${d.id}`, undefined, owner)).json();
    const sent = await call('PATCH', `/v1/invoices/${d.id}`, { status: 'sent', expectedRevision: fresh.revision }, owner);
    expect(sent.statusCode).toBe(200);
    // The same Issue again (its answer lost) reports it as done...
    const again = await call('PATCH', `/v1/invoices/${d.id}`, { status: 'sent', expectedRevision: fresh.revision }, owner);
    expect(again.json()).toMatchObject({ status: 'sent', number: sent.json().number });
    // ...but once paid, a late Issue no longer reads as "mark unpaid".
    await call('PATCH', `/v1/invoices/${d.id}`, { status: 'paid' }, owner);
    const late = await call('PATCH', `/v1/invoices/${d.id}`, { status: 'sent', expectedRevision: fresh.revision }, owner);
    expect(late.json().error.code).toBe('invoice_changed');
    expect((await call('GET', `/v1/invoices/${d.id}`, undefined, owner)).json().status).toBe('paid');
    expect((await call('PATCH', `/v1/invoices/${d.id}`, { status: 'sent', expectedRevision: -1 }, owner)).statusCode).toBe(400);
  });

  it('never deletes an issued invoice', async () => {
    const inv = (await issue((await draft()).id)).json();
    const res = await call('DELETE', `/v1/invoices/${inv.id}`, undefined, owner);
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('invoice_issued');
    expect((await call('GET', `/v1/invoices/${inv.id}`, undefined, viewer)).statusCode).toBe(200);
  });

  it('finds an invoice by its number or title', async () => {
    const found = (q: string) => call('GET', `/v1/invoices?q=${encodeURIComponent(q)}`, undefined, viewer).then((r) => r.json().items.map((i: { number: string }) => i.number));
    expect(await found(`${yearPrefix()}0002`)).toEqual([`${yearPrefix()}0002`]);
    expect(await found('2')).toContain(`${yearPrefix()}0002`);
    expect((await call('GET', '/v1/invoices?q=Empty', undefined, viewer)).json().items).toHaveLength(1);
    expect((await call('GET', '/v1/invoices?status=draft&limit=2', undefined, viewer)).json().nextCursor).toBeTruthy();
  });
});

describe('from a proposal', () => {
  it('bills an accepted proposal once, until that invoice is voided', async () => {
    const quote = (await call('POST', '/v1/quotes', { title: 'Brand refresh', contactId: contact, items }, owner)).json();
    const res = await call('POST', '/v1/invoices', { quoteId: quote.id }, owner);
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('quote_not_accepted');

    await call('PATCH', `/v1/quotes/${quote.id}`, { status: 'sent' }, owner);
    await call('PATCH', `/v1/quotes/${quote.id}`, { status: 'accepted' }, owner);
    const id = newId();
    const { revision } = (await call('GET', `/v1/quotes/${quote.id}`, undefined, owner)).json();
    expect((await call('POST', '/v1/invoices', { id, quoteId: quote.id, quoteRevision: revision - 1 }, member)).json().error.code).toBe('stale');
    const made = await call('POST', '/v1/invoices', { id, quoteId: quote.id, quoteRevision: revision, dueOn: '2027-03-01' }, member);
    expect(made.statusCode).toBe(201);
    expect(made.json()).toMatchObject({
      title: 'Brand refresh', contactId: contact, quoteId: quote.id, dueOn: '2027-03-01', totalPaise: quote.totalPaise, items: quote.items,
    });
    // Sent again with the version that is on the screen by now, it is still the same invoice.
    expect((await call('POST', '/v1/invoices', { id, quoteId: quote.id, quoteRevision: revision + 1, dueOn: '2027-03-01' }, member)).statusCode).toBe(200);

    const twice = await call('POST', '/v1/invoices', { quoteId: quote.id }, owner);
    expect(twice.statusCode).toBe(409);
    expect(twice.json().error).toMatchObject({ code: 'quote_invoiced', invoiceId: id });

    await issue(id);
    await call('PATCH', `/v1/invoices/${id}`, { status: 'void' }, owner);
    expect((await call('POST', '/v1/invoices', { quoteId: quote.id }, owner)).statusCode).toBe(201);
  });

  it('replays a create even when its proposal or client has gone since', async () => {
    const quote = (await call('POST', '/v1/quotes', { title: 'Logo', contactId: contact, items }, owner)).json();
    await call('PATCH', `/v1/quotes/${quote.id}`, { status: 'sent' }, owner);
    await call('PATCH', `/v1/quotes/${quote.id}`, { status: 'accepted' }, owner);
    const id = newId();
    expect((await call('POST', '/v1/invoices', { id, quoteId: quote.id }, owner)).statusCode).toBe(201);
    await call('DELETE', `/v1/quotes/${quote.id}`, undefined, owner);
    const retry = await call('POST', '/v1/invoices', { id, quoteId: quote.id }, owner);
    expect(retry.statusCode).toBe(200);
    expect(retry.json().id).toBe(id);

    const client = (await call('POST', '/v1/contacts', { name: 'Gone soon' }, owner)).json();
    const id2 = newId();
    expect((await call('POST', '/v1/invoices', { id: id2, title: 'Later', contactId: client.id }, owner)).statusCode).toBe(201);
    await call('DELETE', `/v1/contacts/${client.id}`, undefined, owner);
    expect((await call('POST', '/v1/invoices', { id: id2, title: 'Later', contactId: client.id }, owner)).statusCode).toBe(200);
    // A new id still gets the real answer.
    expect((await call('POST', '/v1/invoices', { title: 'Later', contactId: client.id }, owner)).json().error.code).toBe('contact_not_found');
  });

  it('refuses proposals and links from other workspaces', async () => {
    const theirs = (await call('POST', '/v1/quotes', { title: 'Theirs' }, other)).json();
    expect((await call('POST', '/v1/invoices', { quoteId: theirs.id }, owner)).json().error.code).toBe('quote_not_found');
    const theirContact = (await call('POST', '/v1/contacts', { name: 'Bo' }, other)).json();
    expect((await call('POST', '/v1/invoices', { title: 'X', contactId: theirContact.id }, owner)).json().error.code).toBe('contact_not_found');
    const theirProject = (await call('POST', '/v1/projects', { name: 'P' }, other)).json();
    expect((await call('POST', '/v1/invoices', { title: 'X', projectId: theirProject.id }, owner)).json().error.code).toBe('project_not_found');
  });
});
