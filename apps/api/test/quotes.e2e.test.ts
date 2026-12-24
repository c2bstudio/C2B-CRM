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
  owner = await signUp('Olive', 'olive@quotes.test');
  member = await join(owner, 'mia@quotes.test', 'member');
  viewer = await join(owner, 'vic@quotes.test', 'viewer');
  other = await signUp('Otto', 'otto@elsewhere.test');
});
afterAll(() => app?.close());

const items = [
  { description: 'Website design', qty: 1, unitPaise: 5_000_000, taxRateBp: 1800 },
  { description: 'Hosting (months)', qty: 12, unitPaise: 99_900, taxRateBp: 1800 },
];

describe('quotes', () => {
  let first = '';
  let contact = '';

  it('numbers drafts 1, 2, 3 per workspace and works out the totals', async () => {
    contact = (await call('POST', '/v1/contacts', { name: 'Asha' }, owner)).json().id;
    const res = await call('POST', '/v1/quotes', { title: ' Website build ', contactId: contact, items, validUntil: '2027-01-31' }, member);
    expect(res.statusCode).toBe(201);
    const q = res.json();
    expect(q).toMatchObject({
      number: 1, title: 'Website build', status: 'draft', currency: 'INR', contactId: contact, validUntil: '2027-01-31',
      subtotalPaise: 6_198_800, taxPaise: 1_115_784, totalPaise: 7_314_584,
    });
    first = q.id;
    expect((await call('POST', '/v1/quotes', { title: 'Second' }, owner)).json().number).toBe(2);
    expect((await call('POST', '/v1/quotes', { title: 'Theirs' }, other)).json().number).toBe(1);
  });

  it('a retry with the same id returns the same proposal and number', async () => {
    const id = newId();
    const made = (await call('POST', '/v1/quotes', { id, title: 'Retry' }, owner)).json();
    const again = await call('POST', '/v1/quotes', { id, title: 'Retry' }, owner);
    const other = await call('POST', '/v1/quotes', { id, title: 'Other' }, owner);
    expect([other.statusCode, other.json().error.code]).toEqual([409, 'id_reused']);
    expect([again.statusCode, again.json().number]).toEqual([200, made.number]);
  });

  it('gives different numbers to proposals added at the same time', async () => {
    const made = await Promise.all([1, 2, 3, 4].map((n) => call('POST', '/v1/quotes', { title: `Rush ${n}` }, owner)));
    expect(made.map((r) => r.statusCode)).toEqual([201, 201, 201, 201]);
    const numbers = made.map((r) => r.json().number as number);
    expect(new Set(numbers).size).toBe(4);
  });

  it('rejects bad items and a contact from another workspace', async () => {
    const bad = await call('POST', '/v1/quotes', { title: 'Bad', items: [{ description: 'x', qty: 1.234, unitPaise: 100, taxRateBp: 1800 }] }, owner);
    expect(bad.statusCode).toBe(400);
    const huge = Array.from({ length: 100 }, () => ({ description: 'Big', qty: 1_000_000, unitPaise: 100_000_000_000, taxRateBp: 0 }));
    expect((await call('POST', '/v1/quotes', { title: 'Huge', items: huge }, owner)).statusCode).toBe(400);
    const half = (await call('POST', '/v1/quotes', { title: 'Half paisa', items: [{ description: 'x', qty: 0.29, unitPaise: 50, taxRateBp: 0 }] }, owner)).json();
    expect(half.totalPaise).toBe(15);
    const tiny = await call('POST', '/v1/quotes', { title: 'Tiny', items: [{ description: 'x', qty: 0.000000009, unitPaise: 100_000_000_000, taxRateBp: 0 }] }, owner);
    expect(tiny.statusCode).toBe(400);
    const overflow = await call('POST', '/v1/quotes', { title: 'Overflow', items: [{ description: 'x', qty: 1e307, unitPaise: 1, taxRateBp: 0 }] }, owner);
    expect(overflow.statusCode).toBe(400);
    const theirs = (await call('POST', '/v1/contacts', { name: 'Not yours' }, other)).json().id;
    expect((await call('POST', '/v1/quotes', { title: 'Cross', contactId: theirs }, owner)).json().error.code).toBe('contact_not_found');
  });

  it('lists newest first, filters by status and finds by number', async () => {
    const found = (await call('GET', '/v1/quotes?q=P-0001', undefined, viewer)).json();
    expect(found.items.map((q: { id: string }) => q.id)).toEqual([first]);
    const byTitle = (await call('GET', '/v1/quotes?q=website', undefined, viewer)).json();
    expect(byTitle.items.map((q: { id: string }) => q.id)).toEqual([first]);
    const drafts = (await call('GET', '/v1/quotes?status=draft&limit=2', undefined, viewer)).json();
    expect(drafts.items).toHaveLength(2);
    expect(drafts.nextCursor).toEqual(expect.any(String));
    expect((await call('GET', '/v1/quotes?status=accepted', undefined, viewer)).json().items).toEqual([]);
  });

  it('locks the contents once sent, and records each step', async () => {
    const sent = (await call('PATCH', `/v1/quotes/${first}`, { status: 'sent' }, member)).json();
    expect(sent).toMatchObject({ status: 'sent', sentAt: expect.any(String), acceptedAt: null });
    const repeat = await call('PATCH', `/v1/quotes/${first}`, { status: 'sent' }, member);
    expect([repeat.statusCode, repeat.json().sentAt]).toEqual([200, sent.sentAt]);
    const edit = await call('PATCH', `/v1/quotes/${first}`, { items: [] }, member);
    expect([edit.statusCode, edit.json().error.code]).toEqual([409, 'quote_locked']);
    expect((await call('PATCH', `/v1/quotes/${first}`, { notes: 'Followed up by phone' }, member)).json().notes).toBe('Followed up by phone');

    const accepted = (await call('PATCH', `/v1/quotes/${first}`, { status: 'accepted' }, member)).json();
    expect(accepted).toMatchObject({ status: 'accepted', sentAt: sent.sentAt, acceptedAt: expect.any(String) });

    const reopened = (await call('PATCH', `/v1/quotes/${first}`, { status: 'draft', items: items.slice(0, 1) }, member)).json();
    expect(reopened).toMatchObject({ status: 'draft', acceptedAt: null, totalPaise: 5_900_000, sentAt: sent.sentAt });
  });

  it('lets a viewer read but not write, and hides proposals from other workspaces', async () => {
    expect((await call('POST', '/v1/quotes', { title: 'No' }, viewer)).statusCode).toBe(403);
    expect((await call('PATCH', `/v1/quotes/${first}`, { status: 'sent' }, viewer)).statusCode).toBe(403);
    expect((await call('GET', `/v1/quotes/${first}`, undefined, other)).statusCode).toBe(404);
  });

  it('soft-deletes, and never reuses the number', async () => {
    const q = (await call('POST', '/v1/quotes', { title: 'Short lived' }, owner)).json();
    expect((await call('DELETE', `/v1/quotes/${q.id}`, undefined, member)).statusCode).toBe(204);
    expect((await call('DELETE', `/v1/quotes/${q.id}`, undefined, member)).statusCode).toBe(204);
    expect((await call('GET', `/v1/quotes/${q.id}`, undefined, owner)).statusCode).toBe(404);
    expect((await call('POST', '/v1/quotes', { title: 'After' }, owner)).json().number).toBe(q.number + 1);
    const audit = await pg.query<{ action: string }>(`select action from audit_logs where entity_id = $1 order by created_at`, [first]);
    expect(audit.rows.map((r) => r.action)).toEqual(['quote.created', 'quote.sent', 'quote.updated', 'quote.accepted', 'quote.reopened']);
  });
});
