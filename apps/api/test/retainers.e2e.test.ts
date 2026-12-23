import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { newId } from '@c2b/db';
import type { Expense, ExpensePage, InvoicePage, Retainer, RetainerPage } from '@c2b/schemas';
import { testApp } from './helpers.js';

let app: NestFastifyApplication;
let pg: Awaited<ReturnType<typeof testApp>>['pg'];
let ip = 0;
const call = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, body?: object, token?: string) =>
  app.inject({ method, url, payload: body, remoteAddress: `10.39.${Math.floor(++ip / 250)}.${ip % 250}`, headers: token ? { authorization: `Bearer ${token}` } : {} });

const PASSWORD = 'long enough pass';
let owner = '';
let viewer = '';
let other = '';
let client = '';
let project = '';
let otherClient = '';

/** The date in a new workspace's zone, `days` from now. */
let zone = 'UTC';
const day = (days: number) => new Intl.DateTimeFormat('en-CA', { timeZone: zone }).format(Date.now() + days * 86_400_000);
const item = { description: 'Care plan', qty: 1, unitPaise: 1000_00, taxRateBp: 1800 };
const body = (over: object = {}) => ({ id: newId(), title: 'Care plan', contactId: client, items: [item], everyMonths: 1, nextOn: day(0), ...over });
const add = async (over: object = {}): Promise<Retainer> => {
  const res = await call('POST', '/v1/retainers', body(over), owner);
  expect(res.statusCode, res.body).toBe(201);
  return res.json();
};
const patch = (r: Retainer, change: object, token = owner) => call('PATCH', `/v1/retainers/${r.id}`, { expectedRevision: r.revision, ...change }, token);
const bill = async () => { while ((await pg.query<{ id: string | null }>('select bill_next_retainer($1) as id', [newId()])).rows[0]!.id) { /* until none is due */ } };
const invoicesOf = async (r: Retainer) => ((await call('GET', `/v1/invoices?retainerId=${r.id}`, undefined, owner)).json() as InvoicePage).items;

beforeAll(async () => {
  ({ app, pg } = await testApp());
  const signUp = async (name: string) => (await call('POST', '/v1/auth/sign-up', { name, email: `${name}@retainers.test`, password: PASSWORD, workspaceName: `${name} Studio` })).json().token;
  owner = await signUp('ravi');
  other = await signUp('other');
  const { inviteUrl } = (await call('POST', '/v1/invitations', { email: 'viewer@retainers.test', role: 'viewer' }, owner)).json();
  viewer = (await call('POST', '/v1/invitations/accept-new', { token: inviteUrl.split('#')[1], name: 'viewer', password: PASSWORD })).json().token;
  zone = (await pg.query<{ timezone: string }>('select timezone from workspaces limit 1')).rows[0]!.timezone;
  client = (await call('POST', '/v1/contacts', { name: 'Asha' }, owner)).json().id;
  otherClient = (await call('POST', '/v1/contacts', { name: 'Theirs' }, other)).json().id;
  project = (await call('POST', '/v1/projects', { name: 'Website' }, owner)).json().id;
});
afterAll(() => app?.close());

describe('retainers', () => {
  it('is made once however often it is sent, listed, and bills into a draft', async () => {
    const input = body({ dueDays: 10, projectId: project, notes: ' ' });
    const first = await call('POST', '/v1/retainers', input, owner);
    expect(first.statusCode, first.body).toBe(201);
    const made = first.json() as Retainer;
    expect(made).toMatchObject({ contactName: 'Asha', totalPaise: 1180_00, status: 'active', failing: false, nextOn: day(0), notes: null, currency: 'INR', autoIssue: false, revision: 0 });
    expect((await call('POST', '/v1/retainers', input, owner)).statusCode).toBe(200);
    expect((await call('POST', '/v1/retainers', { ...input, title: 'Else' }, owner)).json().error.code).toBe('id_taken');
    expect((await call('POST', '/v1/retainers', { ...input, contactId: otherClient, projectId: null }, other)).json().error.code).toBe('id_taken');

    await bill();
    const [invoice, ...more] = await invoicesOf(made);
    expect(more).toEqual([]);
    expect(invoice).toMatchObject({ status: 'draft', number: null, title: 'Care plan', contactId: client, projectId: project, retainerId: made.id, totalPaise: 1180_00, dueOn: day(10) });
    const after = (await call('GET', `/v1/retainers/${made.id}`, undefined, viewer)).json() as Retainer;
    expect(after.revision).toBe(1);
    expect(after.nextOn > made.nextOn).toBe(true);
    // Its page is out of date now: an edit made on it is refused.
    expect((await patch(made, { title: 'Late' })).json().error.code).toBe('stale');
    expect((await call('DELETE', `/v1/invoices/${invoice!.id}`, undefined, owner)).statusCode).toBe(204);
    await bill();
    expect(await invoicesOf(made)).toEqual([]);
  });

  it('issues by itself when asked to, next to invoices issued by hand', async () => {
    const byHand = (await call('POST', '/v1/invoices', { title: 'By hand', contactId: client, items: [item] }, owner)).json();
    expect((await call('PATCH', `/v1/invoices/${byHand.id}`, { status: 'sent' }, owner)).json().number).toMatch(/\/0001$/);
    const r = await add({ autoIssue: true });
    await bill();
    expect((await invoicesOf(r))[0]).toMatchObject({ status: 'sent', number: expect.stringMatching(/\/0002$/) });
  });

  it('skips one, pauses without catching up, and ends', async () => {
    const r = await add({ nextOn: day(5), endsOn: day(400) });
    const skipped = (await call('POST', `/v1/retainers/${r.id}/skip`, { expectedRevision: 0 }, owner)).json() as Retainer;
    expect(skipped.nextOn > day(30)).toBe(true);
    expect((await call('POST', `/v1/retainers/${r.id}/skip`, { expectedRevision: 0 }, owner)).statusCode).toBe(409);

    const paused = (await patch(skipped, { paused: true })).json() as Retainer;
    expect(paused.status).toBe('paused');
    await pg.query(`update retainers set starts_on = (starts_on - interval '5 months')::date, next_on = (starts_on - interval '5 months' + next_n * interval '1 month')::date where id = $1`, [r.id]);
    await bill();
    expect(await invoicesOf(r)).toEqual([]);
    const resumed = (await patch(paused, { paused: false })).json() as Retainer;
    expect(resumed).toMatchObject({ status: 'active' });
    expect(resumed.nextOn >= day(0) && resumed.nextOn < day(32)).toBe(true);
    await bill();
    const upTo = resumed.nextOn === day(0) ? 1 : 0;
    expect(await invoicesOf(r)).toHaveLength(upTo);

    const last = await add({ endsOn: day(0) });
    await bill();
    const done = (await call('GET', `/v1/retainers/${last.id}`, undefined, owner)).json() as Retainer;
    expect(done.status).toBe('ended');
    expect((await call('POST', `/v1/retainers/${last.id}/skip`, { expectedRevision: done.revision }, owner)).json().error.code).toBe('retainer_ended');
    expect((await patch(done, { title: 'Old plan' })).json()).toMatchObject({ title: 'Old plan', status: 'ended' });
  });

  it('counts afresh from a new day or interval, and refuses days that passed', async () => {
    const r = await add({ nextOn: day(3) });
    const moved = (await patch(r, { nextOn: day(9), everyMonths: 3, items: [{ ...item, unitPaise: 2000_00 }], endsOn: day(200) })).json() as Retainer;
    expect(moved).toMatchObject({ nextOn: day(9), everyMonths: 3, totalPaise: 2360_00, revision: 1 });
    expect((await patch(moved, { nextOn: day(-1) })).json().error.code).toBe('day_passed');
    expect((await patch(moved, { endsOn: day(1) })).json().error.code).toBe('ends_too_soon');
    expect((await patch(moved, { nextOn: day(300) })).json().error.code).toBe('ends_too_soon');
    expect((await patch(moved, { endsOn: null })).json()).toMatchObject({ endsOn: null, nextOn: day(9) });
  });

  it('refuses bad input, viewers, and records of other workspaces', async () => {
    for (const over of [{ title: ' ' }, { items: [] }, { everyMonths: 2 }, { nextOn: '2026-02-30' }, { nextOn: day(-1) }, { endsOn: day(-1) }, { dueDays: 1.5 }, { contactId: null },
      { contactId: otherClient }, { projectId: newId() }, { placeOfSupply: '99' }, { totalPaise: 1 }]) {
      expect((await call('POST', '/v1/retainers', body(over), owner)).statusCode, JSON.stringify(over)).toBe(400);
    }
    const r = await add({ nextOn: day(9) });
    expect((await call('POST', '/v1/retainers', body(), viewer)).statusCode).toBe(403);
    expect((await patch(r, { title: 'No' }, viewer)).statusCode).toBe(403);
    expect((await call('POST', `/v1/retainers/${r.id}/skip`, { expectedRevision: 0 }, viewer)).statusCode).toBe(403);
    expect((await call('DELETE', `/v1/retainers/${r.id}`, undefined, viewer)).statusCode).toBe(403);
    expect((await call('GET', `/v1/retainers/${r.id}`, undefined, other)).statusCode).toBe(404);
    expect((await patch(r, { title: 'No' }, other)).statusCode).toBe(404);
    expect((await call('POST', `/v1/retainers/${r.id}/skip`, { expectedRevision: 0 }, other)).statusCode).toBe(404);
    expect((await call('DELETE', `/v1/retainers/${r.id}`, undefined, other)).statusCode).toBe(404);
    expect((await call('GET', '/v1/retainers', undefined, other)).json().items).toEqual([]);
    expect((await call('PATCH', `/v1/retainers/${r.id}`, { title: 'No version' }, owner)).statusCode).toBe(400);
    expect((await call('DELETE', `/v1/retainers/${r.id}`, undefined, owner)).statusCode).toBe(204);
    expect((await call('GET', `/v1/retainers/${r.id}`, undefined, owner)).statusCode).toBe(404);
  });

  it('pages without gaps, and one of two edits at once wins', async () => {
    const seen: string[] = [];
    let cursor = '';
    do {
      const page = (await call('GET', `/v1/retainers?limit=2${cursor && `&cursor=${cursor}`}`, undefined, owner)).json() as RetainerPage;
      seen.push(...page.items.map((r) => r.id));
      cursor = page.nextCursor ?? '';
    } while (cursor);
    expect(new Set(seen).size).toBe(seen.length);
    expect(seen.length).toBeGreaterThan(4);
    const r = await add({ nextOn: day(9) });
    expect((await Promise.all([patch(r, { title: 'One' }), patch(r, { title: 'Two' })])).map((x) => x.statusCode).sort()).toEqual([200, 409]);
  });
});

describe('expenses', () => {
  const spend = (over: object = {}) => ({ id: newId(), spentOn: '2026-11-10', category: 'software', description: 'Hosting', amountPaise: 118_00, gstPaise: 18_00, ...over });
  const save = async (over: object = {}): Promise<Expense> => {
    const res = await call('POST', '/v1/expenses', spend(over), owner);
    expect(res.statusCode, res.body).toBe(201);
    return res.json();
  };
  const list = async (query = '', token = owner) => (await call('GET', `/v1/expenses?${query}`, undefined, token)).json() as ExpensePage;

  it('is added once, listed latest first with totals for all that match, and paged', async () => {
    const input = spend({ projectId: project, vendor: ' Host Co ' });
    expect((await call('POST', '/v1/expenses', input, owner)).json()).toMatchObject({ vendor: 'Host Co', projectName: 'Website', currency: 'INR', revision: 0 });
    expect((await call('POST', '/v1/expenses', input, owner)).statusCode).toBe(200);
    expect((await call('POST', '/v1/expenses', { ...input, amountPaise: 200_00 }, owner)).json().error.code).toBe('id_taken');
    for (const spentOn of ['2026-11-12', '2026-11-10', '2026-11-10', '2026-10-31']) await save({ spentOn, category: 'travel', gstPaise: 0, amountPaise: 100_00 });
    await save({ currency: 'USD', amountPaise: 20_00, gstPaise: 0, spentOn: '2026-11-11' });

    const first = await list('limit=2&from=2026-11-01&to=2026-11-30');
    expect(first.items.map((e) => e.spentOn)).toEqual(['2026-11-12', '2026-11-11']);
    expect(first.totals).toEqual([{ currency: 'INR', expenses: 4, amountPaise: 418_00, gstPaise: 18_00 }, { currency: 'USD', expenses: 1, amountPaise: 20_00, gstPaise: 0 }]);
    const second = await list(`limit=2&from=2026-11-01&to=2026-11-30&cursor=${first.nextCursor}`);
    const third = await list(`limit=2&from=2026-11-01&to=2026-11-30&cursor=${second.nextCursor}`);
    expect(second.totals).toBeNull();
    expect(new Set([...first.items, ...second.items, ...third.items].map((e) => e.id)).size).toBe(5);
    expect(third.nextCursor).toBeNull();
    expect((await list('category=travel')).items).toHaveLength(4);
    expect((await list(`projectId=${project}`)).items).toHaveLength(1);
    expect(await list('', other)).toEqual({ items: [], nextCursor: null, totals: [] });
  });

  it('is changed only from its latest version, and deleted', async () => {
    const e = await save();
    const change = (over: object, token = owner) => call('PATCH', `/v1/expenses/${e.id}`, { expectedRevision: 0, ...over }, token);
    expect((await change({ amountPaise: 10_00 })).statusCode).toBe(400); // less than its GST
    expect((await change({ amountPaise: 10_00 }, viewer)).statusCode).toBe(403);
    expect((await change({ amountPaise: 10_00 }, other)).statusCode).toBe(404);
    expect((await Promise.all([change({ description: 'A' }), change({ description: 'B' })])).map((r) => r.statusCode).sort()).toEqual([200, 409]);
    expect((await call('DELETE', `/v1/expenses/${e.id}`, undefined, viewer)).statusCode).toBe(403);
    expect((await call('DELETE', `/v1/expenses/${e.id}`, undefined, other)).statusCode).toBe(404);
    expect((await call('DELETE', `/v1/expenses/${e.id}`, undefined, owner)).statusCode).toBe(204);
    expect((await call('DELETE', `/v1/expenses/${e.id}`, undefined, owner)).statusCode).toBe(404);
  });

  it('refuses bad input and viewers', async () => {
    for (const over of [{ amountPaise: 0, gstPaise: 0 }, { amountPaise: 1.5 }, { gstPaise: 119_00 }, { category: 'lunch' }, { description: '' }, { spentOn: '1990-01-01' }, { projectId: newId() }, { createdBy: newId() }]) {
      expect((await call('POST', '/v1/expenses', spend(over), owner)).statusCode, JSON.stringify(over)).toBe(400);
    }
    expect((await call('POST', '/v1/expenses', spend(), viewer)).statusCode).toBe(403);
    expect((await call('GET', '/v1/expenses?from=nope', undefined, owner)).statusCode).toBe(400);
  });
});
