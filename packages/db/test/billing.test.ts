import { sql } from 'drizzle-orm';
import { beforeAll, beforeEach, expect, it } from 'vitest';
import { newId } from '../src/ids.js';
import { asJobRunner, withTenant, withoutTenant, type Db } from '../src/tenant.js';
import { seedWorkspaceWithOwner, testDb } from './helpers.js';

// Migration 0056: what a plan allows, what the payment company says, and the wallet.

let db: Db;
let pg: Awaited<ReturnType<typeof testDb>>['pg'];
let a: Awaited<ReturnType<typeof seedWorkspaceWithOwner>>;
let b: typeof a;
let member = '';
const agencyOf = async (w: string) => (await pg.query<{ agency_id: string }>('select agency_id from workspaces where id = $1', [w])).rows[0]!.agency_id;
let agency = '';
type Row = Record<string, unknown>;
const as = (actorId: string, q: ReturnType<typeof sql>, w = a) => withTenant(db, { workspaceId: w.workspaceId, actorId }, async (tx) => ((await tx.execute(q)) as unknown as { rows: Row[] }).rows);
const job = (q: ReturnType<typeof sql>) => asJobRunner(db, async (tx) => ((await tx.execute(q)) as unknown as { rows: Row[] }).rows);
async function refused(work: Promise<unknown>, pattern: RegExp) {
  const err = await work.then(() => null, (e: unknown) => e as Error & { cause?: Error & { code?: string } });
  expect(`${err?.message} ${err?.cause?.message}`).toMatch(pattern);
  return err?.cause?.code;
}
const contact = (n = 1, w = a) => as(w.ownerId, sql`insert into contacts (id, workspace_id, name) select gen_random_uuid(), ${w.workspaceId}, 'C' || g from generate_series(1, ${n}::int) g`, w);
const planNow = async () => (await pg.query<{ plan: string }>('select plan from agencies where id = $1', [agency])).rows[0]!.plan;
const start = async (plan = 'growth', who = a.ownerId) => { const id = newId(); const [s] = await as(who, sql`select (subscription_start(${id}, ${plan}, 'monthly', 'razorpay')).id`); return s?.id ? id : null; };
const told = (id: string, status: string, over: { plan?: string; gateway?: string } = {}) =>
  job(sql`select subscription_told(${id}::uuid, ${over.gateway ?? `sub_${id.slice(-8)}`}, ${status}, ${over.plan ?? null}, null, now() + interval '1 month', null) as ok`).then((r) => r[0]!.ok);
const paid = (about: string, payment: string, paise: number, at = '2026-12-01T10:00:00Z', kind = 'plan') => job(sql`select billing_paid(${newId()}::uuid, ${kind}, ${about}::uuid, ${payment}, 'INR', ${paise}, ${at}::timestamptz) as ok`).then((r) => r[0]!.ok);
const topUp = async (paise = 50_000) => { const id = newId(); await as(a.ownerId, sql`select top_up_start(${id}, ${paise}, 'razorpay')`); return id; };
const spend = (paise: number, ref: string) => job(sql`select wallet_spend(${a.workspaceId}::uuid, 'sms', 1, ${paise}, ${ref}) as r`).then((r) => r[0]!.r);
const balance = async () => Number((await pg.query<{ n: string }>('select balance_paise as n from wallets where agency_id = $1', [agency])).rows[0]?.n);
const mails = async () => (await pg.query<{ subject: string }>(`select subject from emails where kind = 'billing' order by created_at`)).rows.map((r) => r.subject);

beforeAll(async () => {
  ({ db, pg } = await testDb());
  a = await seedWorkspaceWithOwner(db, 'Alpha');
  b = await seedWorkspaceWithOwner(db, 'Beta');
  agency = await agencyOf(a.workspaceId);
  member = newId();
  await pg.query(`insert into users (id, email, name) values ($1, 'm@alpha.test', 'M')`, [member]);
  await pg.query(`insert into memberships (id, workspace_id, user_id, role) values ($1, $2, $3, 'member')`, [newId(), a.workspaceId, member]);
});
beforeEach(async () => {
  await pg.exec('delete from emails; delete from contacts; delete from credit_ledger; delete from wallets');
  await pg.exec(`update subscriptions set status = 'ended', gateway_id = coalesce(gateway_id, 'gone_' || right(id::text, 8)); update agencies set plan = 'free', trial_plan = null, trial_ends_at = null; update billing_state set enforced_until = now() + interval '1 hour'`);
});

it('counts limits only once billing is on', async () => {
  await job(sql`select billing_enforce(false)`);
  await contact(501);
  await job(sql`select billing_enforce(true)`);
  expect(await refused(contact(1), /The Free plan has room for 500 contacts\. Upgrade to add more\./)).toBe('CP001');
  await contact(1, b);
  // The worker has not proven for a day that a larger plan can be bought.
  await pg.query("update billing_state set enforced_until = enforced_until - interval '1 day'");
  await contact(1);
});

it('fits an import exactly, and refuses all of one that does not', async () => {
  await contact(499);
  await refused(contact(2), /room for 500 contacts/);
  await contact(1);
  const { rows } = await pg.query<{ id: string }>('select id from contacts limit 1');
  await as(a.ownerId, sql`update contacts set deleted_at = now() where id = ${rows[0]!.id}`);
  await contact(1);
  await pg.query('reset role');
  await refused(pg.query('update contacts set deleted_at = null where id = $1', [rows[0]!.id]), /room for 500 contacts/);
});

it('limits people, workspaces and live workflows', async () => {
  const user = newId();
  await pg.query(`insert into users (id, email, name) values ($1, $2, 'N')`, [user, `${user}@alpha.test`]);
  const join = () => pg.query(`insert into memberships (id, workspace_id, user_id, role) values ($1, $2, $3, 'member')`, [newId(), a.workspaceId, user]);
  await refused(join(), /The Free plan has room for 1 person\./);
  await pg.query(`update agencies set plan = 'starter' where id = $1`, [agency]);
  await join();
  await pg.query('delete from memberships where user_id = $1', [user]);
  await refused(pg.query(`insert into workspaces (id, agency_id, name, slug) values ($1, $2, 'Two', 'two-x')`, [newId(), agency]), /The Starter plan has room for 1 workspace\./);

  const flow = async () => {
    const id = newId();
    await pg.query(`insert into workflows (id, workspace_id, name, trigger, steps, create_hash) values ($1, $2, $3, '{"kind":"lead_created"}', '[]', sha256('x'))`, [id, a.workspaceId, `W ${id.slice(-6)}`]);
    await pg.query(`update workflows set last_version = 1, live_version = 1 where id = $1`, [id]);
    return id;
  };
  const made: string[] = [];
  for (let i = 0; i < 5; i++) made.push(await flow());
  await refused(flow(), /room for 5 workflows/);
  // Down to a smaller plan: the newest go off, none is deleted.
  const sub = (await start('growth'))!;
  await told(sub, 'active');
  await flow();
  await told(sub, 'active', { plan: 'starter' });
  const { rows } = await pg.query<{ id: string }>('select id from workflows where live_version is not null order by created_at, id');
  expect(rows.map((r) => r.id).sort()).toEqual([...made].sort());
});

it('gives a trial, and the largest plan to whoever runs the product', async () => {
  await pg.query(`update agencies set trial_plan = 'growth', trial_ends_at = now() + interval '1 day' where id = $1`, [agency]);
  const [now] = await as(member, sql`select plan_now() as p`);
  expect(now!.p).toMatchObject({ plan: 'growth', enforced: true, trialEndsAt: expect.any(String), limits: { contacts: 25000, workflows: null }, used: { people: 2, contacts: 0 } });
  await pg.query(`update agencies set trial_ends_at = now() - interval '1 day' where id = $1`, [agency]);
  expect((await as(member, sql`select plan_now() as p`))[0]!.p).toMatchObject({ plan: 'free', trialEndsAt: null });
  await pg.query('insert into product_operator (workspace_id) values ($1)', [a.workspaceId]);
  expect((await as(member, sql`select plan_now() as p`))[0]!.p).toMatchObject({ plan: 'agency' });
  await pg.query('delete from product_operator');
});

it('lets nobody give themselves a plan or money', async () => {
  await refused(as(a.ownerId, sql`update agencies set plan = 'agency'`), /permission denied/);
  await refused(as(a.ownerId, sql`update agencies set trial_ends_at = now() + interval '9 years'`), /permission denied/);
  await refused(as(a.ownerId, sql`insert into agencies (id, name, plan) values (${newId()}, 'Free lunch', 'agency')`), /row-level security/);
  await as(a.ownerId, sql`update agencies set name = 'Alpha Two'`);
  for (const q of [sql`insert into wallets (agency_id, balance_paise) values (${agency}, 5)`, sql`update billing_state set enforced_until = null`, sql`update plans set contacts = 9`, sql`select billing_enforce(false)`]) {
    await refused(as(a.ownerId, q), /permission denied/);
  }
  expect(await start('growth', member)).toBeNull();
  // What the payment company says is taken from it, not from someone signed in.
  const mine = (await start('agency'))!;
  expect((await as(a.ownerId, sql`select subscription_told(${mine}::uuid, 'sub_made_up', 'active', 'agency', 'monthly', now() + interval '1 year', null) as ok`))[0]!.ok).toBe(false);
  expect((await as(a.ownerId, sql`select billing_paid(${newId()}::uuid, 'plan', ${mine}::uuid, 'pay_made_up', 'INR', 100, now()) as ok`))[0]!.ok).toBe(false);
  expect((await as(a.ownerId, sql`select wallet_spend(${b.workspaceId}::uuid, 'sms', 1, 1, 'x') as r`))[0]!.r).toBe('empty');
  await refused(as(a.ownerId, sql`select wallet_return('sms', 'x')`), /permission denied/);
  expect(await planNow()).toBe('free');
  expect((await as(member, sql`select wallet_limits(5, 5, null, 10000) as ok`))[0]!.ok).toBe('refused');
  const id = (await start())!;
  expect(await as(a.ownerId, sql`select id from subscriptions where id = ${id}`)).toHaveLength(1);
  expect(await as(member, sql`select id from subscriptions`)).toEqual([]);
  expect(await as(b.ownerId, sql`select id from subscriptions`, b)).toEqual([]);
  // The same id from another agency finds nothing.
  expect((await as(b.ownerId, sql`select (subscription_start(${id}, 'growth', 'monthly', 'razorpay')).id`, b))[0]!.id).toBeNull();
});

it('follows a subscription through its life, whatever order the news comes in', async () => {
  const id = (await start())!;
  expect(await told(id, 'made')).toBe(true);
  expect(await planNow()).toBe('free');
  await told(id, 'active');
  await told(id, 'active');
  expect(await planNow()).toBe('growth');
  expect(await told(id, 'ended', { gateway: 'sub_other' })).toBe(false);
  await told(id, 'past_due');
  await told(id, 'past_due');
  expect(await planNow()).toBe('growth');
  expect(await mails()).toEqual(['Your payment did not go through']);
  await told(id, 'active');
  // A second, larger one takes over; ending the first changes nothing.
  const bigger = (await start('pro'))!;
  await told(bigger, 'active');
  expect(await planNow()).toBe('pro');
  expect((await job(sql`select id from subscription_replaced(${bigger}::uuid)`)).map((r) => r.id)).toEqual([id]);
  await told(id, 'ended');
  expect(await planNow()).toBe('pro');
  expect(await mails()).toHaveLength(1);
  await told(bigger, 'ended');
  expect(await planNow()).toBe('free');
  expect((await mails()).at(-1)).toBe('Your plan has ended');
  await told(bigger, 'active');
  expect(await planNow()).toBe('free');
});

it('lets the plan paid last take the place of the others, whichever was begun first', async () => {
  const replaced = async (id: string) => (await job(sql`select id from subscription_replaced(${id}::uuid) where status <> 'made'`)).map((r) => r.id);
  const unpaid = async (id: string) => (await job(sql`select id from subscription_replaced(${id}::uuid) where status = 'made'`)).map((r) => r.id).sort();
  const [first, second, third] = [(await start('pro'))!, (await start('starter'))!, (await start('growth'))!] as const;
  for (const id of [first, second, third]) await told(id, 'made');
  const paidAgo = (id: string, seconds: number) => pg.query(`update subscriptions set status = 'active', started_at = now() - make_interval(secs => $2) where id = $1`, [id, seconds]);
  await pg.query(`update subscriptions set created_at = now() - interval '1 minute' where id = any ($1)`, [[first, second]]);
  // The cheaper one is paid, then the page begun before it: the latter counts. A page opened after that is a new choice.
  await paidAgo(second, 30);
  // Those nobody paid are only looked at: one could be paid while it is being cancelled.
  expect([await replaced(second), await unpaid(second)]).toEqual([[], [first, third].sort()]);
  await paidAgo(first, 20);
  expect([await replaced(second), await replaced(first)]).toEqual([[], [second]]);
  // One that is only kept until it ends takes no larger one with it, and needs no cancelling itself.
  await pg.query('update subscriptions set kept = true, ends = true, started_at = now() - interval \'10 seconds\' where id = $1', [second]);
  expect([await replaced(second), await replaced(first)]).toEqual([[], []]);
  await pg.query('update subscriptions set kept = true, ends = true, started_at = now() - interval \'5 seconds\' where id = $1', [first]);
  await pg.query('update subscriptions set kept = false where id = $1', [second]);
  expect(await replaced(first)).toEqual([second]);
});

it('drops an answer that is older than the one stored', async () => {
  const id = (await start())!;
  const [{ t }] = (await job(sql`select (now() - interval '1 second')::text as t`)) as [{ t: string }];
  await told(id, 'active', { plan: 'growth' });
  expect((await job(sql`select subscription_told(${id}::uuid, ${`sub_${id.slice(-8)}`}, 'active', 'starter', 'monthly', now(), null, ${t}::timestamptz) as ok`))[0]!.ok).toBe(true);
  expect(await planNow()).toBe('growth');
});

it('takes an answer asked for before another look began and failed', async () => {
  const id = (await start())!;
  await told(id, 'active', { plan: 'growth' });
  const [{ t }] = (await job(sql`select now()::text as t`)) as [{ t: string }];
  await pg.query(`update subscriptions set checked_at = now() - interval '2 days' where id = $1`, [id]);
  expect(await job(sql`select id from subscription_claim(9)`)).toHaveLength(1);
  await job(sql`select subscription_told(${id}::uuid, ${`sub_${id.slice(-8)}`}, 'active', 'starter', 'monthly', now(), null, ${t}::timestamptz)`);
  expect(await planNow()).toBe('starter');
});

it('looks again at subscriptions nobody has told us about', async () => {
  const id = (await start())!;
  await told(id, 'active');
  expect(await job(sql`select id from subscription_claim(9)`)).toEqual([]);
  await pg.query(`update subscriptions set checked_at = now() - interval '2 days' where id = $1`, [id]);
  expect((await job(sql`select id from subscription_claim(9)`)).map((r) => r.id)).toEqual([id]);
  expect(await job(sql`select id from subscription_claim(9)`)).toEqual([]);
});

it('numbers what was paid without gaps, once each, by the Indian financial year', async () => {
  const id = (await start())!;
  await told(id, 'active');
  await Promise.all([paid(id, 'pay_a', 124_900), paid(id, 'pay_a', 124_900), paid(id, 'pay_b', 124_900)]);
  await paid(id, 'pay_c', 124_900, '2027-03-31T18:29:00Z');
  await paid(id, 'pay_d', 124_900, '2027-03-31T18:31:00Z');
  const { rows } = await pg.query<{ fy: number; seq: number; about: string; buyer: Row }>('select fy, seq, about, buyer from billing_charges order by fy, seq');
  expect(rows.map((r) => [r.fy, r.seq])).toEqual([[2026, 1], [2026, 2], [2026, 3], [2027, 1]]);
  expect(rows[0]).toMatchObject({ about: 'Growth plan, monthly', buyer: { name: 'Alpha' } });
  expect(await paid(newId(), 'pay_e', 5)).toBe(false);
});

it('fills the wallet once, spends no more than there is, and gives back', async () => {
  const t = await topUp();
  // The same id for a plan, in another agency: a top-up stays a top-up.
  await as(b.ownerId, sql`select subscription_start(${t}, 'growth', 'monthly', 'razorpay')`, b);
  expect(await paid(t, 'pay_w1', 50_000, undefined, 'top_up')).toBe(true);
  await paid(t, 'pay_w1', 50_000, undefined, 'top_up');
  expect((await pg.query("select agency_id, kind from billing_charges where payment_id = 'pay_w1'")).rows).toEqual([{ agency_id: agency, kind: 'top_up' }]);
  await pg.query('delete from subscriptions where id = $1', [t]);
  expect(await balance()).toBe(50_000);
  // Someone who may only look spends nothing.
  await pg.query('update billing_state set enforced_until = null');
  const [viewer] = (await pg.query<{ id: string }>(`insert into users (id, email, name) values ($1, 'look@bill.test', 'Look') returning id`, [newId()])).rows;
  await pg.query(`insert into memberships (id, workspace_id, user_id, role) values ($1, $2, $3, 'viewer')`, [newId(), a.workspaceId, viewer!.id]);
  await pg.query(`update billing_state set enforced_until = now() + interval '1 hour'`);
  expect((await as(viewer!.id, sql`select wallet_spend(${a.workspaceId}::uuid, 'sms', 1, 100, 'look') as r`))[0]!.r).toBe('empty');
  // Two at once for more than half each: one goes through.
  expect((await Promise.all([spend(30_000, 'm1'), spend(30_000, 'm2')])).sort()).toEqual(['empty', 'ok']);
  const first = (await pg.query<{ ref: string }>(`select ref from credit_ledger where reason = 'sms'`)).rows[0]!.ref;
  expect(await spend(30_000, first)).toBe('ok');
  expect(await balance()).toBe(20_000);
  for (let i = 0; i < 2; i++) await job(sql`select wallet_return('sms', ${first})`);
  expect(await balance()).toBe(50_000);
  // A cap for the month, with what was given back not counted.
  await as(a.ownerId, sql`select wallet_limits(1000, 45000, cap_paise, low_paise) from wallets where agency_id = my_agency()`);
  expect(await spend(1001, 'm3')).toBe('capped');
  expect(await spend(1000, 'm4')).toBe('ok');
  expect(await spend(1, 'm5')).toBe('capped');
  expect(await mails()).toEqual([]);
  await as(a.ownerId, sql`select wallet_limits(null, 45000, cap_paise, low_paise) from wallets where agency_id = my_agency()`);
  await spend(9000, 'm6');
  await spend(1000, 'm7');
  expect(await mails()).toEqual(['Your wallet is running low']);
  // Money back takes only what is left, and the ledger always adds up.
  await job(sql`select billing_refunded('razorpay', 'pay_w1', 50000)`);
  await job(sql`select billing_refunded('razorpay', 'pay_w1', 50000)`);
  expect(await balance()).toBe(0);
  expect(await spend(1, 'm8')).toBe('empty');
  const { rows } = await pg.query<{ n: string }>('select sum(delta_paise) as n from credit_ledger');
  expect(Number(rows[0]!.n)).toBe(0);
  await refused(as(a.ownerId, sql`delete from credit_ledger`), /permission denied/);
});
