import { beforeAll, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { newId } from '../src/ids.js';
import { asJobRunner, withTenant, type Db } from '../src/tenant.js';
import { seedWorkspaceWithOwner, testDb } from './helpers.js';

// Rules from migration 0065: a client's usage goes on its next bill once, at the markup it was used under.

let db: Db;
let pg: Awaited<ReturnType<typeof testDb>>['pg'];
let home: Awaited<ReturnType<typeof seedWorkspaceWithOwner>>;
let other: typeof home;
let agency = '';
let client = '';
const retainer = newId();
const all = async <T = Record<string, unknown>>(q: string, args: unknown[] = []) => (await pg.query<T>(q, args)).rows;
const as = <T>(w: typeof home, q: ReturnType<typeof sql>) => withTenant(db, { workspaceId: w.workspaceId, actorId: w.ownerId }, async (tx) => (await tx.execute(q) as unknown as { rows: T[] }).rows);
const start = async (r: string, account: string, w = home, markup = 2500) => (await as<{ said: string }>(w, sql`select rebill_start(${r}::uuid, ${account}::uuid, ${markup}::int) as said`))[0]!.said;
const spend = async (reason: string, n: number, paise: number, ref = newId()) => {
  expect((await all<{ s: string }>('select wallet_spend($1, $2, $3, $4, $5) as s', [client, reason, n, paise, ref]))[0]!.s).toBe('ok');
  return ref;
};
/** An hour goes by. */
const age = async () => { await all("update credit_ledger set created_at = created_at - interval '1 hour'"); await all("update rebillings set usage_from = usage_from - interval '1 hour'"); };
/** Makes its next day come round again, then bills it. */
const bill = async (id = retainer) => {
  // One invoice a day: shift all earlier ones back 10 days so month-end clamping (up to 3 days) never collides.
  await all('update invoices set retainer_day = retainer_day - 10 where retainer_id = $1 and retainer_day is not null', [id]);
  await all("update retainers set starts_on = (now() at time zone 'UTC')::date - (next_n || ' months')::interval, next_on = ((((now() at time zone 'UTC')::date - (next_n || ' months')::interval)::date) + (next_n || ' months')::interval)::date where id = $1", [id]);
  const invoice = newId();
  await asJobRunner(db, (tx) => tx.execute(sql`select bill_next_retainer(${invoice})`));
  return (await all<{ items: { description: string; unitPaise: number; hsn?: string }[]; subtotal_paise: number; tax_paise: number; total_paise: number }>('select items, subtotal_paise, tax_paise, total_paise from invoices where id = $1', [invoice]))[0];
};
const addRetainer = async (id: string, paise: number) => {
  const contact = newId();
  await all('insert into contacts (id, workspace_id, name) values ($1, $2, $3)', [contact, home.workspaceId, 'Client']);
  const tax = paise * 18 / 100;
  await all(`insert into retainers (id, workspace_id, title, contact_id, items, subtotal_paise, tax_paise, total_paise, every_months, starts_on, next_on, create_hash)
    values ($1, $2, 'CRM', $3, $4, $5, $6, $7, 1, current_date, current_date, decode(repeat('00', 32), 'hex'))`,
  [id, home.workspaceId, contact, JSON.stringify([{ description: 'CRM', qty: 1, unitPaise: paise, taxRateBp: 1800, hsn: '998314' }]), paise, tax, paise + tax]);
};

beforeAll(async () => {
  ({ db, pg } = await testDb());
  home = await seedWorkspaceWithOwner(db, 'Agency');
  other = await seedWorkspaceWithOwner(db, 'Other');
  agency = (await all<{ agency_id: string }>('select agency_id from workspaces where id = $1', [home.workspaceId]))[0]!.agency_id;
  await all("update agencies set plan = 'agency' where id = $1", [agency]);
  client = newId();
  await all('insert into workspaces (id, agency_id, name, slug) values ($1, $2, $3, $4)', [client, agency, 'Client', 'client-x']);
  await all('insert into wallets (agency_id, balance_paise) values ($1, 1000000)', [agency]);
  await addRetainer(retainer, 100_000);
});

it('ties a retainer to a workspace of the same agency only, and one bill to a client', async () => {
  expect(await start(retainer, home.workspaceId)).toBe('itself');
  expect(await start(retainer, other.workspaceId)).toBe('not_found');
  expect(await start(newId(), client)).toBe('not_found');
  expect(await start(retainer, client, other)).toBe('not_found');
  expect(await start(retainer, client)).toBe('done');
  expect(await start(retainer, client)).toBe('again');
  const second = newId();
  await addRetainer(second, 5_000);
  expect(await start(second, client)).toBe('taken');
  await all('update retainers set paused_at = now() where id = $1', [second]);
  expect(await as(other, sql`select 1 as x from rebillings`)).toHaveLength(0);
  expect(await as(home, sql`select 1 as x from rebillings`)).toHaveLength(1);
});

it('bills usage once, with the markup of the time, and gives returned usage back', async () => {
  await all("update rebillings set usage_from = now() - interval '1 day'");
  await spend('whatsapp', 3, 333);
  const back = await spend('sms', 2, 60);
  await all('select wallet_return($1, $2)', ['sms', back]);
  await age();
  await spend('ai', 1, 500); // just now: waits for the next bill
  const first = await bill();
  // 333 paise and a quarter: 416.25, so 416. GST 18% of it: 74.88, so 75.
  expect(first).toMatchObject({ subtotal_paise: 100_416, tax_paise: 18_075, total_paise: 118_491 });
  expect(first!.items[1]).toMatchObject({ unitPaise: 416, hsn: '998314', description: expect.stringMatching(/^Usage, .*: 3 WhatsApp$/) });

  await as(home, sql`update rebillings set next_markup_bp = 10000`);
  await age();
  expect((await bill())!.items[1]).toMatchObject({ unitPaise: 625, description: expect.stringMatching(/: 1 assistant$/) }); // still a quarter
  await spend('email', 10, 100);
  await age();
  expect((await bill())!.items[1]).toMatchObject({ unitPaise: 200 }); // double from here
  expect((await bill())!.items).toHaveLength(1);
  expect(await all('select cost_paise, price_paise from rebill_charges order by created_at')).toEqual([
    { cost_paise: 333, price_paise: 416 }, { cost_paise: 500, price_paise: 625 },
    { cost_paise: 100, price_paise: 200 }, { cost_paise: 0, price_paise: 0 },
  ]);
});

it('charges each use at the markup of its moment, on whichever bill it ends up, and gives it back at that', async () => {
  const markup = (bp: number) => as(home, sql`update rebillings set next_markup_bp = ${bp}`);
  const lines = async () => (await bill())!.items.slice(1).map((i) => i.unitPaise);
  // Now at 10000. Used before a new markup is asked for, and after, but too late for this bill: both at the old one.
  await spend('sms', 1, 100);
  await markup(0);
  const late = await spend('email', 1, 1000);
  expect(await lines()).toEqual([]);
  await spend('sms', 1, 10); // the first at the new one
  await age();
  expect(await lines()).toEqual([200 + 2000 + 10]);
  // Given back after two bills: at what it was charged.
  await markup(5000);
  await all('select wallet_return($1, $2)', ['email', late]);
  await spend('ai', 1, 1500); // still at no markup
  await age();
  // 500 more was used than given back, but it is worth less than what was given back: that waits.
  expect(await lines()).toEqual([]);
  await spend('ai', 1, 4000); // half on top
  await age();
  expect(await lines()).toEqual([1500 - 2000 + 6000]);
  expect(await all('select cost_paise, price_paise from rebill_charges order by created_at desc limit 1')).toEqual([{ cost_paise: 4500, price_paise: 5500 }]);
});

it('bills what is left to charge after something is given back, also below or without cost', async () => {
  const markup = async (bp: number) => { await as(home, sql`update rebillings set next_markup_bp = ${bp}`); await bill(); };
  const next = async () => {
    await age();
    const line = (await bill())!.items[1]?.unitPaise ?? null;
    const [charge] = await all('select cost_paise as cost, price_paise as price from rebill_charges order by created_at desc limit 1');
    const [left] = await as<{ price: string }>(home, sql`select price from rebill_so_far()`);
    return { line, ...charge, left: Number(left!.price) };
  };
  await markup(0);
  const plain = await spend('sms', 1, 100);
  expect(await next()).toEqual({ line: 100, cost: 100, price: 100, left: 0 });
  await markup(10_000);
  await all('select wallet_return($1, $2)', ['sms', plain]);
  const double = await spend('ai', 1, 100);
  expect(await next()).toEqual({ line: 100, cost: 0, price: 100, left: 0 });
  await markup(0);
  await all('select wallet_return($1, $2)', ['ai', double]);
  await spend('ai', 1, 200);
  expect(await next()).toEqual({ line: null, cost: 0, price: 0, left: 0 }); // worth nothing together: both wait
  await spend('ai', 1, 1000);
  expect(await next()).toEqual({ line: 1000, cost: 1100, price: 1000, left: 0 });
});

it('rounds once for the whole bill, so small uses keep their markup and what comes back is never more than was charged', async () => {
  await as(home, sql`update rebillings set next_markup_bp = 2500`);
  await bill();
  const a = await spend('sms', 1, 1);
  await spend('sms', 1, 1);
  await age();
  expect((await bill())!.items[1]?.unitPaise).toBe(3); // 2.5
  await all('select wallet_return($1, $2)', ['sms', a]);
  await age();
  const [left] = await as<{ price: string }>(home, sql`select price from rebill_so_far()`);
  expect(Number(left!.price)).toBe(-1);
  for (const [bp, want] of [[100, 303], [500, 315], [2500, 375]] as const) {
    await as(home, sql`update rebillings set next_markup_bp = ${bp}`);
    await age();
    await bill();
    const before = await as<{ price: string }>(home, sql`select price from rebill_so_far()`);
    for (let i = 0; i < 10; i++) await spend('sms', 1, 30);
    await new Promise((r) => setTimeout(r, 5)); // usage counts up to now, and this database counts whole milliseconds
    const [after] = await as<{ price: string }>(home, sql`select price from rebill_so_far()`);
    expect(Math.abs(Number(after!.price) - Number(before[0]!.price) - want), `${bp}`).toBeLessThanOrEqual(1);
  }
});

it('compares retries against the original markup even after a promotion', async () => {
  await as(home, sql`update rebillings set next_markup_bp = 5000 where retainer_id = ${retainer}`);
  await bill();
  const [after] = await all<{ start_markup_bp: number; markup_bp: number }>('select start_markup_bp, markup_bp from rebillings where retainer_id = $1', [retainer]);
  expect(after!.markup_bp).not.toBe(after!.start_markup_bp);
  expect(await start(retainer, client, home, after!.start_markup_bp)).toBe('again');
  expect(await start(retainer, client, home, after!.markup_bp)).toBe('other');
});

it('keeps at most 99 items on a rebilled retainer to leave room for usage', async () => {
  const hundred = Array.from({ length: 100 }, (_, i) => ({ description: `Item ${i + 1}`, qty: 1, unitPaise: 100, taxRateBp: 0 }));
  const err = await as(home, sql`update retainers set items = ${JSON.stringify(hundred)}::jsonb where id = ${retainer}`).then(() => null, (e: { cause?: { code?: string } }) => e.cause?.code);
  expect(err).toBe('C2B03');
  const full = newId();
  await all(`insert into retainers (id, workspace_id, title, contact_id, currency, items, subtotal_paise, tax_paise, total_paise, every_months, starts_on, next_on, due_days, create_hash)
    values ($1, $2, 'Full', (select contact_id from retainers where id = $3), 'INR', $4::jsonb, 10000, 0, 10000, 1, current_date, current_date, 7, decode(repeat('00', 32), 'hex'))`,
  [full, home.workspaceId, retainer, JSON.stringify(hundred)]);
  expect(await start(full, client, home, 0)).toBe('too_many_items');
  await all('update retainers set deleted_at = now() where id = $1', [full]);
});

it('keeps the bill in rupees', async () => {
  const err = await as(home, sql`update retainers set currency = 'USD' where id = ${retainer}`).then(() => null, (e: { cause?: { code?: string } }) => e.cause?.code);
  expect(err).toBe('C2B02');
  const [made] = await all<{ id: string }>("select i.id from invoices i join rebill_charges c on c.invoice_id = i.id where i.status = 'draft' limit 1");
  const turn = (id: string) => as(home, sql`update invoices set currency = 'USD' where id = ${id}`).then(() => null, (e: { cause?: { constraint?: string } }) => e.cause?.constraint);
  expect(await turn(made!.id)).toBe('invoices_rebilled_in_rupees');
  const plain = newId();
  await all(`insert into invoices (id, workspace_id, title) values ($1, $2, 'Plain')`, [plain, home.workspaceId]);
  expect(await turn(plain)).toBeNull();
});

it('is written by the agency’s people only, within its limits', async () => {
  const viewer = newId();
  await all('insert into users (id, email, name) values ($1, $2, $3)', [viewer, 'viewer@rebilling.test', 'Viewer']);
  await all("insert into memberships (id, workspace_id, user_id, role) values ($1, $2, $3, 'viewer')", [newId(), home.workspaceId, viewer]);
  const see = { workspaceId: home.workspaceId, ownerId: viewer } as typeof home;
  expect(await as(see, sql`update rebillings set next_markup_bp = 1 returning 1 as x`)).toEqual([]);
  expect(await as(other, sql`update rebillings set next_markup_bp = 1 returning 1 as x`)).toEqual([]);
  expect(await start(newId(), client, see)).toBe('forbidden');
  const code = (q: string, args: unknown[] = []) => all(q, args).then(() => null, (e: { code?: string }) => e.code);
  for (const bp of [-1, 100_001]) {
    expect(await code('update rebillings set markup_bp = $1', [bp])).toBe('23514');
    expect(await code('update rebillings set next_markup_bp = $1', [bp])).toBe('23514');
    expect(await code('update credit_ledger set markup_bp = $1', [bp])).toBe('23514');
  }
  expect(await code('update rebill_charges set cost_paise = 1, price_paise = 0')).toBe('23514');
  expect(await code('update rebill_charges set price_paise = -1')).toBe('23514');
  expect(await code('update rebillings set account_id = workspace_id')).toBe('23514');
  // A retainer or invoice of another workspace is none of this one's.
  const [charge] = await all<{ invoice_id: string }>('select invoice_id from rebill_charges limit 1');
  expect(await code('insert into rebillings (workspace_id, retainer_id, account_id, start_markup_bp, markup_bp, ended_at) values ($1, $2, $3, 0, 0, now())', [other.workspaceId, retainer, client])).toBe('23503');
  expect(await code('insert into rebill_charges (workspace_id, invoice_id, retainer_id, account_id, day, cost_paise, price_paise) values ($1, $2, $3, $4, current_date, 0, 0)', [other.workspaceId, charge!.invoice_id, retainer, client])).toBe('23503');
  for (const q of [sql`insert into rebill_charges select * from rebill_charges`, sql`update rebill_charges set price_paise = 1`, sql`update rebillings set markup_bp = 1`, sql`delete from rebillings`]) {
    expect(await as(home, q).then(() => null, (e: { cause?: { code?: string } }) => e.cause?.code)).toBe('42501');
  }
});

it('stops billing and spending while the agency is suspended', async () => {
  await all("update agencies set status = 'suspended' where id = $1", [agency]);
  expect(await bill()).toBeUndefined();
  expect(await all("select wallet_spend($1, 'sms', 1, 30, 'x') as s", [client])).toEqual([{ s: 'empty' }]);
  await all("update agencies set status = 'active' where id = $1", [agency]);
  expect(await bill()).toBeDefined();
});

it('tells the agency once about a client who is late', async () => {
  const [late] = await all<{ id: string }>("update invoices set status = 'sent', fy = 2026, seq = 1, issued_at = now(), due_on = current_date - 3 where id = (select invoice_id from rebill_charges order by created_at limit 1) returning id");
  expect(late).toBeDefined();
  const unpaid = async () => (await asJobRunner(db, (tx) => tx.execute(sql`select rebill_unpaid() as n`)) as unknown as { rows: { n: number }[] }).rows[0]!.n;
  expect([await unpaid(), await unpaid()]).toEqual([1, 0]);
  expect(await all("select user_id from notifications where kind = 'client_unpaid'")).toEqual([{ user_id: home.ownerId }]);
});

it('bills nothing for a client who left, or by a deleted retainer', async () => {
  await all('update workspaces set agency_id = (select agency_id from workspaces where id = $2) where id = $1', [client, other.workspaceId]);
  expect(await all('select ended_at is not null as ended from rebillings')).toEqual([{ ended: true }]);
  expect(await bill()).toBeUndefined();
  expect(await all('select paused_at is not null as paused from retainers where id = $1', [retainer])).toEqual([{ paused: true }]);

  await all('update workspaces set agency_id = $2 where id = $1', [client, agency]);
  const again = newId();
  await addRetainer(again, 0);
  expect(await start(again, client)).toBe('done');
  expect(await bill(again)).toBeUndefined(); // by usage only, and nothing used
  expect(await all('select next_n from retainers where id = $1', [again])).toEqual([{ next_n: 1 }]);
  await as(home, sql`update retainers set deleted_at = now() where id = ${again}`);
  expect(await all('select 1 as x from rebillings where ended_at is null')).toHaveLength(0);
});
