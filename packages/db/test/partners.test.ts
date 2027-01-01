import { beforeAll, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { newId } from '../src/ids.js';
import { asJobRunner, withTenant, type Db } from '../src/tenant.js';
import { seedWorkspaceWithOwner, testDb } from './helpers.js';

// Rules from migration 0074: a commission for each plan payment of a referred account, taken back with a refund.

type W = Awaited<ReturnType<typeof seedWorkspaceWithOwner>> & { agency: string; email: string };
let db: Db;
let pg: Awaited<ReturnType<typeof testDb>>['pg'];
let us: W;
let partner: W;
let shop: W;
const CODE = 'partner1';
const all = async <T = Record<string, unknown>>(q: string, args: unknown[] = []) => (await pg.query<T>(q, args)).rows;
const as = async <T>(w: W, q: ReturnType<typeof sql>, actor = w.ownerId) => withTenant(db, { workspaceId: w.workspaceId, actorId: actor }, async (tx) => (await tx.execute(q) as unknown as { rows: T[] }).rows);
const job = (q: ReturnType<typeof sql>) => asJobRunner(db, (tx) => tx.execute(q));
const said = async (w: W, q: ReturnType<typeof sql>) => (await as<{ s: string }>(w, sql`select ${q} as s`))[0]!.s;
const seed = async (name: string, email = `${name.toLowerCase()}@${name.toLowerCase()}.test`): Promise<W> => {
  const w = await seedWorkspaceWithOwner(db, name);
  await all('update users set email = $2 where id = $1', [w.ownerId, email]);
  return { ...w, email, agency: (await all<{ a: string }>('select agency_id as a from workspaces where id = $1', [w.workspaceId]))[0]!.a };
};
const subscribe = async (w: W) => {
  const id = newId();
  await as(w, sql`select subscription_start(${id}, 'growth', 'monthly', 'razorpay')`);
  await job(sql`select subscription_told(${id}::uuid, ${`sub_${id.slice(-8)}`}, 'active', null, null, now() + interval '1 month', null)`);
  return id;
};
const pay = (sub: string, payment: string, paise = 124_900, days = 0) =>
  job(sql`select billing_paid(${newId()}::uuid, 'plan', ${sub}::uuid, ${payment}, 'INR', ${paise}, now() - ${`${days} days`}::interval)`);
const refund = (payment: string, paise: number) => job(sql`select billing_refunded('razorpay', ${payment}, ${paise})`);
const entries = async (w: W) => (await all<{ n: number }>('select amount_paise::int as n from partner_entries where agency_id = $1 order by created_at, amount_paise desc', [w.agency])).map((e) => e.n);
const refused = (work: Promise<unknown>, pattern: RegExp) => expect(work.then(() => '', (e: Error & { cause?: Error }) => `${e.message} ${e.cause?.message}`)).resolves.toMatch(pattern);

beforeAll(async () => {
  ({ db, pg } = await testDb());
  us = await seed('Us');
  partner = await seed('Partner');
  shop = await seed('Shop');
  await all('insert into product_operator (workspace_id) values ($1)', [us.workspaceId]);
});

it('only an owner of the agency joins, once', async () => {
  const member = newId();
  await all(`insert into users (id, email, name) values ($1, 'm@partner.test', 'M')`, [member]);
  await all(`insert into memberships (id, workspace_id, user_id, role) values ($1, $2, $3, 'admin')`, [newId(), partner.workspaceId, member]);
  expect((await as<{ ok: boolean }>(partner, sql`select partner_join('member11') as ok`, member))[0]!.ok).toBe(false);
  await said(partner, sql`partner_join(${CODE})`);
  await said(partner, sql`partner_join('another1')`);
  expect(await as(partner, sql`select code from partners`)).toEqual([{ code: CODE }]);
  expect(await as(partner, sql`select code from partners`, member)).toEqual([]);
  expect(await as(shop, sql`select code from partners`)).toEqual([]);
});

it('a link counts at sign-up only, and never for the partner itself', async () => {
  // An account that is there already cannot credit itself to a friend.
  expect((await as<{ ok: boolean }>(shop, sql`select partner_came_by(${CODE}) as ok`))[0]!.ok).toBe(false);
  const signUp = async (w: W) => {
    await all('update agencies set created_at = now() + interval \'1 hour\' where id = $1', [w.agency]);
    return withTenant(db, { workspaceId: w.workspaceId, actorId: w.ownerId }, async (tx) => {
      // As if this transaction had made the agency.
      await tx.execute(sql`reset role`);
      await tx.execute(sql`update agencies set created_at = now() where id = ${w.agency}`);
      await tx.execute(sql`set local role app_user`);
      return ((await tx.execute(sql`select partner_came_by(${CODE}) as ok`)) as unknown as { rows: { ok: boolean }[] }).rows[0]!.ok;
    });
  };
  expect(await signUp(shop)).toBe(true);
  expect(await signUp(shop)).toBe(false);
  await all("update users set email = 'anu.rao@gmail.com' where id = $1", [partner.ownerId]);
  expect(await signUp(await seed('Again', 'anurao+two@googlemail.com'))).toBe(false);
  expect(await all('select source from partner_referrals')).toEqual([{ source: 'link' }]);
});

it('each plan payment earns a share without GST, top-ups nothing, and refunds take it back in parts', async () => {
  const sub = await subscribe(shop);
  await pay(sub, 'pay_1');
  await pay(sub, 'pay_1');
  // 1,249.00 less 18% GST is 1,058.47; a tenth of that.
  expect(await entries(shop)).toEqual([10_585]);
  const top = newId();
  await as(shop, sql`select top_up_start(${top}, 50000, 'razorpay')`);
  await pay(top, 'pay_top', 50_000);
  expect(await entries(shop)).toHaveLength(1);

  await refund('pay_1', 41_633);
  await refund('pay_1', 41_633);
  await refund('pay_1', 124_900);
  const after = await entries(shop);
  expect(after).toHaveLength(3);
  expect(after.reduce((a, b) => a + b, 0)).toBe(0);
  await refused(all(`insert into partner_entries (id, partner_id, agency_id, charge_id, kind, base_paise, rate_bp, amount_paise, payable_at)
    select gen_random_uuid(), partner_id, agency_id, charge_id, kind, base_paise, rate_bp, amount_paise, payable_at from partner_entries where kind = 'commission' limit 1`), /uq_partner_entries_commission/);
});

it('a lost link is put right by hand, with the payments so far, for twelve months from the first', async () => {
  const cafe = await seed('Cafe');
  const sub = await subscribe(cafe);
  await pay(sub, 'cafe_0', 124_900, 420);
  await pay(sub, 'cafe_1', 124_900, 40);
  await pay(sub, 'cafe_2', 124_900, 20);
  await all("update billing_charges set paid_at = paid_at - interval '1 day' where payment_id = 'cafe_0'");
  const add = (w: W, email: string, code = CODE) => said(w, sql`partner_attribute(${code}, ${email})`);
  expect(await add(partner, cafe.email)).toBe('refused');
  expect(await add(us, cafe.email, 'nobody11')).toBe('no_partner');
  expect(await add(us, 'nobody@cafe.test')).toBe('no_account');
  expect(await add(us, 'anu.rao@gmail.com')).toBe('self');
  expect(await add(us, cafe.email)).toBe('done');
  expect(await add(us, cafe.email)).toBe('done');
  // The first is in the twelve months, the others came after them.
  expect(await entries(cafe)).toEqual([10_585]);

  expect(await said(us, sql`partner_detach(${cafe.email})`)).toBe('done');
  expect(await said(us, sql`partner_detach(${cafe.email})`)).toBe('none');
  expect(await entries(cafe)).toEqual([]);
  await all("delete from billing_charges where payment_id = 'cafe_0'");
  expect(await add(us, cafe.email.toUpperCase())).toBe('done');
  expect(await entries(cafe)).toEqual([10_585, 10_585]);
  await said(shop, sql`partner_join('shopcode')`);
  expect(await add(us, cafe.email, 'shopcode')).toBe('taken');

  // An owner of two accounts: which one is meant is not guessed.
  const second = await seed('Second');
  await all("insert into agency_members (id, agency_id, user_id, role) values ($1, $2, $3, 'owner')", [newId(), second.agency, cafe.ownerId]);
  expect(await add(us, cafe.email)).toBe('several');
  expect(await add(us, second.email)).toBe('done');
  expect(await said(us, sql`partner_detach(${cafe.email})`)).toBe('several');
  expect(await said(us, sql`partner_detach(${second.email})`)).toBe('done');
  await all('delete from agency_members where agency_id = $1 and user_id = $2', [second.agency, cafe.ownerId]);
});

it('one GSTIN is one business', async () => {
  const twin = await seed('Twin');
  await all("update workspaces set gstin = '29ABCDE1234F1Z5' where id = any ($1)", [[twin.workspaceId, partner.workspaceId]]);
  expect(await said(us, sql`partner_attribute(${CODE}, ${twin.email})`)).toBe('self');
});

it('pays out what is thirty days old, once, and takes a late refund off the next payout', async () => {
  const cafe = (await all<{ id: string }>("select agency_id as id from billing_charges where payment_id = 'cafe_1'"))[0]!.id;
  const due = async () => Number((await as<{ due_paise: string }>(us, sql`select due_paise from partner_list() where code = ${CODE}`))[0]!.due_paise);
  // shop's cancel out but wait; of cafe's only the older one is due.
  expect(await due()).toBe(10_585);
  const id = newId();
  const transfer = (amount: number, over: { id?: string; w?: W; reference?: string; asOf?: string; through?: number } = {}) => said(over.w ?? us, sql`partner_pay(${over.id ?? id}::uuid, ${partner.agency}::uuid, ${amount}::bigint, ${over.reference ?? 'UTR1'}, ${over.asOf ?? new Date().toISOString()}::timestamptz, ${over.through ?? null}::bigint)`);
  expect(await transfer(10_585, { w: partner })).toBe('refused');
  expect(await transfer(999)).toBe('changed');
  // Money given back after they read the amount and paid it: the payout is noted, and the rest comes off the next.
  const [{ as_of: asOf, through }] = (await as<{ as_of: Date; through: string }>(us, sql`select as_of, through from partner_list() where code = ${CODE}`)) as [{ as_of: Date; through: string }];
  await new Promise((r) => setTimeout(r, 5));
  await refund('cafe_1', 62_450);
  // It was being saved while the list was read, so its own time is the earlier one: only its number tells.
  await all("update partner_entries set created_at = $2::timestamptz - interval '1 minute' where agency_id = $1 and kind = 'reversal'", [cafe, asOf]);
  expect(await due()).toBeLessThan(10_585);
  expect(await transfer(10_585)).toBe('changed');
  expect(await transfer(10_585, { asOf: new Date(asOf).toISOString() })).toBe('changed');
  expect(await transfer(10_585, { asOf: new Date(asOf).toISOString(), through: Number(through) })).toBe('done');
  expect(await transfer(10_585)).toBe('again');
  expect(await transfer(10_585, { reference: 'UTR2' })).toBe('id_taken');
  expect(await transfer(10_585, { id: newId() })).toBe('none');
  expect(await said(us, sql`partner_detach('cafe@cafe.test')`)).toBe('paid');

  await refund('cafe_1', 124_900);
  expect(await due()).toBe(-10_585);
  expect(await all("select sum(base_paise)::int as base from partner_entries where agency_id = $1 and kind = 'reversal'", [cafe])).toEqual([{ base: 105_847 }]);
  expect(await transfer(-10_585, { id: newId() })).toBe('none');
  await all("update partner_entries set payable_at = now() where agency_id = $1", [cafe]);
  expect(await due()).toBe(0);
  const report = await as<{ partner: string; amount_paise: string; entries: number }>(us, sql`select partner, amount_paise, entries from partner_payout_report(now() - interval '1 day', now() + interval '1 day')`);
  expect(report).toMatchObject([{ partner: 'Partner', entries: 1 }]);
  expect(await as(partner, sql`select * from partner_payout_report('-infinity', 'infinity')`)).toEqual([]);
  expect(await as(partner, sql`select * from partner_list()`)).toEqual([]);
});

it('moves up a tier with accounts that pay, and stops when we say so', async () => {
  const mine = [];
  for (let i = 0; i < 6; i++) {
    const w = await seed(`T${i}`);
    mine.push({ w, sub: await subscribe(w) });
    expect(await said(us, sql`partner_attribute(${CODE}, ${w.email})`)).toBe('done');
  }
  const tier = () => as(partner, sql`select key, rate_bp, paying from partner_tier_mine()`);
  // On a plan, but nothing paid yet; the shop got all its money back.
  expect(await tier()).toEqual([{ key: 'registered', rate_bp: 1000, paying: 1 }]);
  for (const i of [2, 3, 4, 5]) await pay(mine[i]!.sub, `early_${i}`);
  expect(await tier()).toEqual([{ key: 'silver', rate_bp: 1500, paying: 5 }]);
  await pay(mine[0]!.sub, 't_1', 118_000);
  expect(await entries(mine[0]!.w)).toEqual([15_000]);
  expect((await as<{ ok: boolean }>(partner, sql`select partner_stop(${partner.agency}::uuid, true) as ok`))[0]!.ok).toBe(false);
  await said(us, sql`partner_stop(${partner.agency}::uuid, true)`);
  await pay(mine[1]!.sub, 't_2', 118_000);
  expect(await entries(mine[1]!.w)).toEqual([]);
  // Money given back still comes off.
  await refund('t_1', 118_000);
  expect(await entries(mine[0]!.w)).toEqual([15_000, -15_000]);
  // Back in the programme, but not for what was paid while stopped: a refund of a part makes no commission for the rest.
  await said(us, sql`partner_stop(${partner.agency}::uuid, false)`);
  await refund('t_2', 1_000);
  expect(await entries(mine[1]!.w)).toEqual([]);
});

it('nobody writes past the functions, and others see nothing', async () => {
  for (const q of [sql`update partners set code = 'mineonly'`, sql`delete from partner_entries`, sql`insert into partner_payouts (id, partner_id, amount_paise, reference, created_by) values (${newId()}, ${partner.agency}, 1, 'x', ${partner.ownerId})`,
    sql`select partner_settle(${newId()})`, sql`update partner_tiers set rate_bp = 5000`]) await refused(as(partner, q), /permission denied/);
  expect((await as(partner, sql`select id from partner_entries`)).length).toBeGreaterThan(3);
  expect(await as(us, sql`select id from partner_entries`)).toEqual([]);
  expect(await as(us, sql`select id from partner_payouts`)).toEqual([]);
  expect(await as(us, sql`select agency_id from partner_referrals`)).toEqual([]);
  expect(await as(partner, sql`select name from partner_accounts() where name = 'Shop'`)).toHaveLength(1);
  expect(await as(us, sql`select * from partner_accounts()`)).toEqual([]);

  // Check constraints and composite foreign key refuse invalid rows.
  const otherPartner = await seed('OtherP');
  await all(`insert into partners (agency_id, code, created_by) values ($1, 'otherp01', $2)`, [otherPartner.agency, otherPartner.ownerId]);
  await refused(all(`update partners set certified_name = 'Only name' where agency_id = $1`, [partner.agency]), /ck_partners_certified/);
  await refused(all(`insert into partner_referrals (agency_id, partner_id, source) values ($1, $2, 'manual')`, [newId(), partner.agency]), /ck_partner_referrals_by|23503|23514/);
  await refused(all(`insert into partner_payouts (id, partner_id, amount_paise, reference, created_by) values ($1, $2, 0, 'x', $3)`, [newId(), partner.agency, us.ownerId]), /partner_payouts_amount_paise_check/);
  await refused(all(`insert into partner_entries (id, partner_id, agency_id, charge_id, kind, base_paise, rate_bp, amount_paise, payable_at) values ($1, $2, $3, $4, 'commission', 100, 1000, -1, now())`, [newId(), partner.agency, us.agency, newId()]), /ck_partner_entries_way/);
  await refused(all(`insert into partner_entries (id, partner_id, agency_id, charge_id, kind, base_paise, rate_bp, amount_paise, payable_at) values ($1, $2, $3, $4, 'reversal', 0, 1000, 0, now())`, [newId(), partner.agency, us.agency, newId()]), /ck_partner_entries_way/);
  const otherPayout = newId();
  const [someCharge] = await all<{ charge_id: string }>('select charge_id from partner_entries limit 1');
  await all(`insert into partner_payouts (id, partner_id, amount_paise, reference, created_by) values ($1, $2, 100, 'ref-other', $3)`, [otherPayout, otherPartner.agency, us.ownerId]);
  await refused(all(`insert into partner_entries (id, partner_id, agency_id, charge_id, kind, base_paise, rate_bp, amount_paise, payable_at, payout_id) values ($1, $2, $3, $4, 'reversal', 100, 1000, -10, now(), $5)`, [newId(), partner.agency, us.agency, someCharge!.charge_id, otherPayout]), /fk_partner_entries_payout/);

  // Viewer cannot call partner write functions.
  const viewer = newId();
  await all('insert into users (id, email, name) values ($1, $2, $3)', [viewer, 'viewer@partners-db.test', 'Viewer']);
  await all("insert into memberships (id, workspace_id, user_id, role) values ($1, $2, $3, 'viewer')", [newId(), partner.workspaceId, viewer]);
  const see = { ...partner, ownerId: viewer };
  expect((await as<{ ok: boolean }>(see, sql`select partner_join('viewer01') as ok`))[0]!.ok).toBe(false);
  expect((await as<{ ok: boolean }>(see, sql`select partner_stop(${partner.agency}::uuid, true) as ok`))[0]!.ok).toBe(false);
});
