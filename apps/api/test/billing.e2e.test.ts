import { createHmac } from 'node:crypto';
import type { PGlite } from '@electric-sql/pglite';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { newId, runBilling, runBillingRefunds, type Db } from '@c2b/db';
import type { BillingChargePage, BillingOverview, LedgerPage, Plan, PlanStatus, PrintDocument } from '@c2b/schemas';
import { testApp } from './helpers.js';

// More calls than one person may make; the limits have tests of their own.
vi.mock('../src/auth/rate-limit.js', async (real) => ({ ...(await real<object>()), limitBilling: async () => {}, limitBillingHook: async () => {} }));

const KEYS = { keyId: 'rzp_test_ourown123', secret: 'oursecret', webhookSecret: 'hooksecret' };
Object.assign(process.env, { BILLING_RAZORPAY_KEY_ID: KEYS.keyId, BILLING_RAZORPAY_KEY_SECRET: KEYS.secret, BILLING_RAZORPAY_WEBHOOK_SECRET: KEYS.webhookSecret, BILLING_SELLER_NAME: 'C2B Studio', BILLING_SELLER_GSTIN: '33ABCDE1234F1Z5' });

let app: NestFastifyApplication;
let pg: PGlite;
let db: Db;
let ip = 0;
let [owner, member, other] = ['', '', ''];
const PASSWORD = 'long enough pass';
const call = (method: 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH', url: string, body?: object, token = owner) =>
  app.inject({ method, url, payload: body, remoteAddress: `10.56.${Math.floor(++ip / 250)}.${(ip % 250) + 1}`, headers: token ? { authorization: `Bearer ${token}` } : {} });
const code = async (res: PromiseLike<Awaited<ReturnType<typeof call>>>) => { const r = await res; return `${r.statusCode} ${r.json().error?.code}`; };

// Razorpay, as its documentation has it.
interface Sub { id: string; plan_id: string; status: string; notes: Record<string, string>; short_url: string; current_end: number | null; upi?: boolean; atEnd?: string }
interface Asked { period: string; item: { amount: number }; reference_id: string; amount: number; currency: string; plan_id: string; notes: Record<string, string>; schedule_change_at: string; cancel_at_cycle_end: boolean }
const plansThere: { id: string; period: string; item: { amount: number } }[] = [];
const subs: Sub[] = [];
const bills: { subscription_id: string; payment_id: string; amount_paid: number; currency: string; paid_at: number; billing_end?: number; status: string }[] = [];
const links: { id: string; reference_id: string; amount: number; currency: string; short_url: string; payments: object[] | null }[] = [];
const refundsThere = new Map<string, number>();
let down = false;
/** The customer pays in the moment that Razorpay is asked to cancel. */
let answersKeys = 200;
let sells = 200;
const tried: string[] = [];
let busy = false;
const razorpay = (async (input: string, init: RequestInit) => {
  if (down) throw new TypeError('fetch failed');
  const url = new URL(input);
  const [, , what, id, verb] = url.pathname.split('/');
  const body = init.body ? JSON.parse(String(init.body)) as Asked : {} as Asked;
  const say = (status: number, b: unknown) => new Response(JSON.stringify(b), { status });
  const no = (description: string) => say(400, { error: { description } });
  if (what === 'plans' && init.method === 'GET') return say(answersKeys, { items: [] });
  if (what === 'plans') { const p = { id: `plan_${plansThere.length + 1}`, ...body }; plansThere.push(p); return say(200, p); }
  if (what === 'subscriptions' && init.method === 'POST' && !id && sells !== 200) return say(sells, {});
  if (what === 'invoices') {
    const [n, skip] = [Number(url.searchParams.get('count') ?? 10), Number(url.searchParams.get('skip') ?? 0)];
    return say(200, { items: bills.filter((b) => b.subscription_id === url.searchParams.get('subscription_id')).slice(skip, skip + n) });
  }
  if (what === 'refunds') return say(200, { items: [...refundsThere.keys()].map((payment_id) => ({ payment_id })) });
  if (what === 'payments') return say(200, { id, amount_refunded: refundsThere.get(id!) ?? 0 });
  if (what === 'payment_links') {
    if (init.method === 'POST') {
      if (links.some((l) => l.reference_id === body.reference_id)) return no('payment link creation with reference ID already attempted');
      const l = { id: `plink_${links.length + 1}`, short_url: `https://rzp.io/l/${links.length + 1}`, payments: null, ...body };
      links.push(l);
      return say(200, l);
    }
    return id ? say(200, links.find((l) => l.id === id)) : say(200, { payment_links: links.filter((l) => l.reference_id === url.searchParams.get('reference_id')) });
  }
  // The worker's own try, which it cancels again.
  if (init.method === 'POST' && !id && body.notes.purpose) { tried.push('made'); return say(200, { id: 'sub_try' }); }
  if (id === 'sub_try') { tried.push(verb!); return say(200, {}); }
  if (init.method === 'POST' && !id) {
    const s: Sub = { id: `sub_${subs.length + 1}`, status: 'created', short_url: `https://rzp.io/i/${subs.length + 1}`, current_end: null, ...body };
    subs.push(s);
    return say(200, s);
  }
  const s = subs.find((x) => x.id === id);
  if (!s) return no('The id provided does not exist');
  if (init.method === 'PATCH') {
    if (s.status !== 'active') return no("Can't update Subscription when Subscription is not in Authenticated or Active state");
    if (busy) return no('Request failed because another subscription operation is in progress.');
    if (s.upi) return no('subscriptions cannot be updated when payment mode is UPI');
    if (body.schedule_change_at === 'now') s.plan_id = body.plan_id; else s.atEnd = body.plan_id;
  }
  if (verb === 'cancel_scheduled_changes') {
    if (!s.atEnd) return no('No Pending update for this subscription.');
    delete s.atEnd;
  }
  if (verb === 'cancel') {
    if (['cancelled', 'expired'].includes(s.status)) return no('Subscription is not cancellable in cancelled status.');
    if (body.cancel_at_cycle_end) s.atEnd = 'cancel'; else s.status = 'cancelled';
  }
  return say(200, s);
}) as unknown as typeof fetch;

const tell = (body: object, secret = KEYS.webhookSecret) => {
  const payload = JSON.stringify(body);
  return app.inject({ method: 'POST', url: '/v1/webhooks/billing/razorpay', payload, headers: { 'content-type': 'application/json', 'x-razorpay-signature': createHmac('sha256', secret).update(payload).digest('hex') } });
};
const about = (s: Sub, event = 'subscription.updated') => ({ event, payload: { subscription: { entity: { id: s.id, notes: s.notes } } } });
const charged = (s: Sub) => {
  s.status = 'active';
  s.current_end = Math.floor(Date.now() / 1000) + 30 * 86_400;
  bills.push({ subscription_id: s.id, payment_id: `pay_s${bills.length + 1}`, amount_paid: plansThere.find((p) => p.id === s.plan_id)!.item.amount, currency: 'INR', paid_at: Math.floor(Date.now() / 1000), billing_end: s.current_end, status: 'paid' });
};
const periodOver = (s: Sub) => { for (const b of bills) if (b.subscription_id === s.id) b.billing_end = Math.floor(Date.now() / 1000) - 1; };
/** The customer pays on Razorpay's page. */
const paysFor = async (s: Sub, told = true) => {
  charged(s);
  if (told) expect((await tell(about(s, 'subscription.charged'))).statusCode).toBe(204);
};
/** Cancelled in Razorpay's own screens, right after it was paid. */
const endedPaid = async (s: Sub) => { charged(s); s.status = 'cancelled'; await tell(about(s, 'subscription.cancelled')); };
const running = async (token = owner) => {
  const s = ((await call('GET', '/v1/billing', undefined, token)).json() as BillingOverview).subscription;
  return s && { id: s.id, plan: s.plan, period: s.period, ends: s.ends, nextPlan: s.nextPlan, nextPeriod: s.nextPeriod };
};
const pick = async (plan: string, period = 'monthly', id = newId(), seen?: Awaited<ReturnType<typeof running>>) => call('POST', '/v1/billing/subscription', { id, plan, period, seen: seen === undefined ? await running() : seen });
const planNow = async (token = owner) => ((await call('GET', '/v1/billing/plan', undefined, token)).json() as PlanStatus).plan;
const cancel = (s: { id: string; status: string } | null) => call('DELETE', `/v1/billing/subscription?id=${s!.id}&status=${s!.status}`);
const overview = async () => (await call('GET', '/v1/billing')).json() as BillingOverview;

beforeAll(async () => {
  ({ app, pg, db } = await testApp());
  const { BillingService } = await import('../src/billing/billing.service.js');
  app.get(BillingService).fetcher = razorpay;
  const signUp = async (name: string) => (await call('POST', '/v1/auth/sign-up', { name, email: `${name}@bill.test`, password: PASSWORD, workspaceName: `${name} Studio` }, '')).json().token;
  owner = await signUp('mira');
  other = await signUp('other');
  // These are about plans; trials have their own tests.
  await pg.query('update agencies set trial_plan = null, trial_ends_at = null');
  const { inviteUrl } = (await call('POST', '/v1/invitations', { email: 'admin@bill.test', role: 'admin' })).json();
  member = (await call('POST', '/v1/invitations/accept-new', { token: inviteUrl.split('#')[1], name: 'Admin', password: PASSWORD }, '')).json().token;
});
beforeEach(() => { down = false; busy = false; answersKeys = 200; sells = 200; });
afterAll(() => app?.close());

it('shows the plans to anyone, and money only to owners of the account', async () => {
  const found = (await call('GET', '/v1/plans', undefined, '')).json() as Plan[];
  expect(found.map((p) => [p.key, p.monthlyPaise])).toEqual([['free', 0], ['starter', 49_900], ['growth', 124_900], ['pro', 249_900], ['agency', 499_900]]);
  expect((await call('GET', '/v1/features', undefined, '')).json().billing).toBe(true);
  expect(await planNow(member)).toBe('free');
  for (const [m, u, b] of [['GET', ''], ['GET', '/ledger'], ['GET', '/charges'], ['POST', '/refresh', {}], ['DELETE', `/subscription?id=${newId()}&status=active`], ['POST', '/top-ups', { id: newId(), amountPaise: 10_000 }], ['PUT', '/wallet', { capPaise: null, lowPaise: 0, was: { capPaise: null, lowPaise: 0 } }], ['POST', '/subscription', { id: newId(), plan: 'pro', period: 'monthly', seen: null }]] as ['GET' | 'POST' | 'PUT' | 'DELETE', string, object?][]) {
    expect(await code(call(m, `/v1/billing${u}`, b, member)), `${m} ${u}`).toBe('403 forbidden');
    expect(await code(call(m, `/v1/billing${u}`, b, '')), `${m} ${u}`).toBe('401 unauthorized');
  }
  for (const bad of [{ plan: 'free' }, { period: 'daily' }, { id: 'x' }, { price: 1 }, { seen: undefined }, { seen: {} }]) expect((await call('POST', '/v1/billing/subscription', { id: newId(), plan: 'pro', period: 'monthly', seen: null, ...bad })).statusCode).toBe(400);
});

it('says what a plan has room for, once the worker has turned limits on', async () => {
  await runBilling(db, KEYS, razorpay);
  expect(((await call('GET', '/v1/billing/plan')).json() as PlanStatus).enforced).toBe(true);
  await pg.query(`update plans set contacts = 1 where key = 'free'`);
  expect((await call('POST', '/v1/contacts', { id: newId(), name: 'One' })).statusCode).toBe(201);
  const res = await call('POST', '/v1/contacts', { id: newId(), name: 'Two' });
  expect([res.statusCode, res.json().error]).toEqual([403, { code: 'plan_limit', message: 'The Free plan has room for 1 contact. Upgrade to add more.' }]);
  await pg.query(`update plans set contacts = 500 where key = 'free'`);
});

it('subscribes, changes plan and cancels', async () => {
  down = true;
  expect(await code(pick('growth'))).toBe('502 razorpay_unreachable');
  down = false;
  const id = newId();
  const first = await pick('growth', 'monthly', id);
  expect(first.json()).toEqual({ payUrl: 'https://rzp.io/i/1' });
  expect((await pick('growth', 'monthly', id)).json()).toEqual(first.json());
  expect(subs).toHaveLength(1);
  expect(await code(pick('pro', 'monthly', id))).toBe('409 id_taken');
  expect(await planNow()).toBe('free');
  expect((await overview()).waiting).toMatchObject({ id, plan: 'growth' });
  await paysFor(subs[0]!);
  expect(await overview()).toMatchObject({ subscription: { id, plan: 'growth', status: 'active', ends: false }, waiting: null, testMode: true });
  expect(await planNow(member)).toBe('growth');
  expect(await code(pick('growth'))).toBe('409 same_plan');

  // Chosen on a page that shows another plan than the one that runs: nothing is charged.
  const before = await running();
  for (const old of [null, { ...before!, plan: 'starter' as const }]) expect(await code(pick('pro', 'monthly', newId(), old))).toBe('409 stale');
  expect(await planNow()).toBe('growth');

  // Up right away, down at the end of the period.
  expect((await pick('pro')).json()).toEqual({ payUrl: null });
  expect(await planNow()).toBe('pro');
  expect((await pick('starter')).json()).toEqual({ payUrl: null });
  expect(await planNow()).toBe('pro');
  expect((await overview()).subscription).toMatchObject({ plan: 'pro', nextPlan: 'starter', nextPeriod: 'monthly' });
  // Staying after all: the smaller plan does not come at the end either.
  expect((await pick('pro')).json()).toEqual({ payUrl: null });
  expect(subs[0]!.atEnd).toBeUndefined();
  expect((await overview()).subscription).toMatchObject({ plan: 'pro', nextPlan: null });
  // Another change is still under way there: no second subscription to pay for.
  busy = true;
  expect(await code(pick('agency'))).toBe('409 refused');
  expect(subs).toHaveLength(1);
  busy = false;
  await pick('starter');
  subs[0]!.plan_id = subs[0]!.atEnd!;
  await tell(about(subs[0]!));
  expect((await overview()).subscription).toMatchObject({ plan: 'starter', nextPlan: null });

  // UPI cannot be changed: a new one takes over once it is paid, and the old one is cancelled.
  subs[0]!.upi = true;
  const swap = (await pick('growth', 'yearly')).json();
  expect(swap.payUrl).toMatch(/^https:/);
  expect(await planNow()).toBe('starter');
  await paysFor(subs.at(-1)!);
  expect(subs.map((s) => s.status)).toEqual(['cancelled', 'active']);
  expect(await planNow()).toBe('growth');
  subs[1]!.upi = true;
  expect(await code(pick('starter'))).toBe('409 cannot_change');

  // A payment fails, then goes through.
  subs[1]!.status = 'pending';
  await tell(about(subs[1]!, 'subscription.pending'));
  expect(await planNow()).toBe('growth');
  expect(await code(pick('pro'))).toBe('409 past_due');
  subs[1]!.status = 'active';
  await tell(about(subs[1]!, 'subscription.charged'));

  const seen = (await overview()).subscription;
  for (const bad of ['', `?id=${seen!.id}`, `?id=${seen!.id}&status=ended`]) expect((await call('DELETE', `/v1/billing/subscription${bad}`)).statusCode).toBe(400);
  expect((await call('DELETE', `/v1/billing/subscription?id=${seen!.id}&status=active`, undefined, other)).statusCode).toBe(404);
  for (let i = 0; i < 2; i++) expect((await cancel(seen)).statusCode).toBe(204);
  expect((await overview()).subscription).toMatchObject({ plan: 'growth', ends: true });
  // What is paid for is not cut short for a smaller plan.
  expect(await code(pick('starter'))).toBe('409 ends_first');
  subs[1]!.status = 'cancelled';
  periodOver(subs[1]!);
  // Nobody told us: looking is enough.
  await call('POST', '/v1/billing/refresh', {});
  expect(await code(cancel(seen))).toBe('404 not_found');
  // The smaller one it had taken the place of was paid for longer, so that is theirs until then.
  expect((await overview()).subscription).toMatchObject({ id, plan: 'starter', ends: true });
  expect(await planNow()).toBe('starter');
  periodOver(subs[0]!);
  await call('POST', '/v1/billing/refresh', {});
  expect(await planNow()).toBe('free');
  expect(await planNow(other)).toBe('free');
});

it('leaves a page nobody paid to run out, and takes the one paid last though its news is lost', async () => {
  await pick('starter');
  const first = subs.at(-1)!;
  const { waiting } = await overview();
  expect((await cancel(waiting)).statusCode).toBe(400);
  // Dropping it could cancel what is being paid right now.
  expect(await code(cancel({ id: waiting!.id, status: 'active' }))).toBe('409 stale');
  expect(first.status).toBe('created');
  await pick('growth');
  const second = subs.at(-1)!;
  await paysFor(first);
  expect([second.status, await planNow()]).toEqual(['created', 'starter']);
  // The later one is paid as well, and only the first one is told of again.
  bills.at(-1)!.paid_at -= 10;
  await pg.query("update subscriptions set started_at = started_at - interval '10 seconds' where id = $1", [waiting!.id]);
  await paysFor(second, false);
  await tell(about(first, 'subscription.charged'));
  expect([first.status, second.status, await planNow()]).toEqual(['cancelled', 'active', 'growth']);
  for (const s of [first, second]) { s.status = 'cancelled'; periodOver(s); await tell(about(s, 'subscription.cancelled')); }
  expect(await planNow()).toBe('free');
});

it('lets a plan whose first payment failed take the place of nothing', async () => {
  await pick('starter');
  const first = subs.at(-1)!;
  await pick('growth');
  const second = subs.at(-1)!;
  await paysFor(first);
  second.status = 'pending';
  expect((await tell(about(second, 'subscription.pending'))).statusCode).toBe(204);
  expect((await tell(about(first, 'subscription.charged'))).statusCode).toBe(204);
  expect([first.status, await planNow()]).toEqual(['active', 'starter']);
  // It goes through on the next try.
  await paysFor(second);
  expect([first.status, await planNow()]).toEqual(['cancelled', 'growth']);
  for (const s of [first, second]) { s.status = 'cancelled'; periodOver(s); await tell(about(s, 'subscription.cancelled')); }
  expect(await planNow()).toBe('free');
});

it('keeps what was paid when Razorpay ended the plan, until it ends or is refunded', async () => {
  await pick('starter');
  const { waiting } = await overview();
  const s = subs.at(-1)!;
  await endedPaid(s);
  expect(s.status).toBe('cancelled');
  expect((await overview()).subscription).toMatchObject({ id: waiting!.id, plan: 'starter', status: 'active', ends: true, currentEnd: new Date(s.current_end! * 1000).toISOString() });
  expect(await planNow()).toBe('starter');
  refundsThere.set(bills.at(-1)!.payment_id, bills.at(-1)!.amount_paid);
  await tell(about(s, 'subscription.cancelled'));
  expect(await planNow()).toBe('free');
  expect((await overview()).subscription).toBeNull();

  // Once its time is over it ends without a refund too. One that is paid after it goes first, and does not cut it short.
  await pick('starter');
  const kept = subs.at(-1)!;
  await endedPaid(kept);
  expect(await planNow()).toBe('starter');
  await pick('growth');
  await paysFor(subs.at(-1)!);
  await tell(about(kept, 'subscription.cancelled'));
  expect((await overview()).subscription).toMatchObject({ plan: 'growth', ends: false });
  const { rows } = await pg.query('select status, kept from subscriptions where id = $1', [kept.notes.subscription_id]);
  expect(rows).toEqual([{ status: 'active', kept: true }]);
  const now = subs.at(-1)!;
  now.status = 'cancelled';
  await tell(about(now, 'subscription.cancelled'));
  expect((await overview()).subscription).toMatchObject({ plan: 'growth', ends: true });
  periodOver(now);
  await tell(about(now, 'subscription.cancelled'));
  expect(await planNow()).toBe('starter');
  periodOver(kept);
  await tell(about(kept, 'subscription.cancelled'));
  expect(await planNow()).toBe('free');
});

it('limits nobody by keys that do not work, and changes nothing while Razorpay is away', async () => {
  const enforced = async () => ((await call('GET', '/v1/billing/plan')).json() as PlanStatus).enforced;
  await runBilling(db, KEYS, razorpay);
  expect(await enforced()).toBe(true);
  answersKeys = 503;
  await expect(runBilling(db, KEYS, razorpay)).rejects.toThrow('503');
  expect(await enforced()).toBe(true);
  // A day without an answer, or without a worker: nobody can buy a larger plan, so nobody is held to theirs.
  await pg.query("update billing_state set enforced_until = enforced_until - interval '1 day'");
  expect(await enforced()).toBe(false);
  answersKeys = 401;
  await expect(runBilling(db, KEYS, razorpay)).rejects.toThrow('BILLING_RAZORPAY_KEY_ID');
  expect(await enforced()).toBe(false);
  answersKeys = 200;
  await runBilling(db, KEYS, razorpay);
  expect(await enforced()).toBe(true);
});

it('limits nobody by keys that read plans but sell none, and tries once a day', async () => {
  const enforced = async () => ((await call('GET', '/v1/billing/plan')).json() as PlanStatus).enforced;
  await pg.query('update billing_state set enforced_until = null, refused_at = null');
  tried.length = 0;
  sells = 403;
  await expect(runBilling(db, KEYS, razorpay)).rejects.toThrow('will not sell');
  await runBilling(db, KEYS, razorpay); // the keys read, and that proves nothing
  expect(await enforced()).toBe(false);
  // No answer to the try says nothing either way.
  await pg.query('update billing_state set refused_at = null');
  sells = 503;
  await runBilling(db, KEYS, razorpay);
  expect(await enforced()).toBe(false);
  sells = 200;
  for (let i = 0; i < 3; i++) await runBilling(db, KEYS, razorpay);
  expect([await enforced(), tried]).toEqual([true, ['made', 'cancel']]);
  // The proof is renewed before it runs out, and ends when the shop has closed meanwhile.
  await pg.query("update billing_state set enforced_until = now() + interval '1 hour'");
  sells = 403;
  await expect(runBilling(db, KEYS, razorpay)).rejects.toThrow('will not sell');
  expect(await enforced()).toBe(false);
  // Other keys: what the old ones proved is gone at once, also while Razorpay does not answer. A late sale through the old ones says nothing.
  sells = 200;
  await pg.query('update billing_state set refused_at = null');
  await runBilling(db, KEYS, razorpay);
  expect(await enforced()).toBe(true);
  answersKeys = 503;
  await expect(runBilling(db, { ...KEYS, keyId: 'rzp_test_other1234' }, razorpay)).rejects.toThrow('503');
  answersKeys = 200;
  expect(await enforced()).toBe(false);
  expect((await pick('starter')).statusCode).toBe(200);
  expect(await enforced()).toBe(false);
  sells = 200;
  await runBilling(db, { ...KEYS, keyId: 'rzp_test_other1234' }, razorpay);
  expect(await enforced()).toBe(true);
  sells = 403;
  await expect(runBilling(db, KEYS, razorpay)).rejects.toThrow('will not sell');
  expect(await enforced()).toBe(false);
  sells = 200;
  await pg.query('update billing_state set refused_at = null');
  await runBilling(db, KEYS, razorpay);
});

it('limits nobody while Razorpay will not sell a plan', async () => {
  const enforced = async () => ((await call('GET', '/v1/billing/plan')).json() as PlanStatus).enforced;
  const buy = () => pick('starter');
  await runBilling(db, KEYS, razorpay);
  // Away or busy says nothing about our setup.
  sells = 503;
  expect((await buy()).statusCode).toBe(502);
  expect(await enforced()).toBe(true);
  // The keys read plans, but may not sell one.
  sells = 401;
  expect((await buy()).statusCode).toBe(502);
  expect(await enforced()).toBe(false);
  await runBilling(db, KEYS, razorpay);
  expect(await enforced()).toBe(false);
  sells = 200;
  expect((await buy()).statusCode).toBe(200);
  await runBilling(db, KEYS, razorpay);
  expect(await enforced()).toBe(true);
  // Nobody tried again: after a day it is given another chance.
  // An answer from before the refusal, stored after it, does not undo it.
  await pg.query("update billing_state set refused_at = now() - interval '5 seconds', enforced_until = null");
  const key = (await pg.query<{ key_id: string }>('select key_id from billing_state')).rows[0]!.key_id;
  const late = (took: number) => pg.query('select billing_sells($1, true, make_interval(secs => $2))', [key, took]);
  await late(9);
  expect(await enforced()).toBe(false);
  await late(2);
  expect(await enforced()).toBe(true);
  await pg.query("update billing_state set refused_at = now() - interval '25 hours', enforced_until = null");
  await runBilling(db, KEYS, razorpay);
  expect(await enforced()).toBe(true);
});

it('ends a subscription whose payments were given up on', async () => {
  await pick('starter');
  const s = subs.at(-1)!;
  await paysFor(s);
  s.status = 'halted';
  periodOver(s);
  await tell(about(s, 'subscription.halted'));
  expect(s.status).toBe('cancelled');
  expect(await planNow()).toBe('free');
});

it('believes only signed news, and only about its own subscriptions', async () => {
  await pick('pro');
  const s = subs.at(-1)!;
  s.status = 'active';
  expect((await tell(about(s), 'guess')).statusCode).toBe(403);
  expect(await planNow()).toBe('free');
  // Signed, but Razorpay's own answer names another subscription of ours.
  expect((await tell({ event: 'subscription.activated', payload: { subscription: { entity: { id: s.id, notes: { subscription_id: newId() } } } } })).statusCode).toBe(204);
  expect(await planNow()).toBe('free');
  for (const odd of [{}, [], { event: 'subscription.charged', payload: null }, { event: 5 }, { event: 'payment_link.paid', payload: { payment_link: { entity: { reference_id: 'INV-1' } } } }]) expect((await tell(odd)).statusCode).toBe(204);
  // When Razorpay cannot be asked, it is told to tell us again.
  down = true;
  expect((await tell(about(s))).statusCode).toBe(502);
  s.status = 'cancelled';
});

it('fills the wallet, shows what it was spent on, and bills with GST taken out of the price', async () => {
  const id = newId();
  expect((await call('POST', '/v1/billing/top-ups', { id, amountPaise: 9_999 })).statusCode).toBe(400);
  const made = (await call('POST', '/v1/billing/top-ups', { id, amountPaise: 50_000 })).json();
  // The answer to the first try was lost before we wrote it down.
  await pg.query('update wallet_top_ups set gateway_id = null, pay_url = null');
  expect((await call('POST', '/v1/billing/top-ups', { id, amountPaise: 50_000 })).json()).toEqual(made);
  expect(await code(call('POST', '/v1/billing/top-ups', { id, amountPaise: 60_000 }))).toBe('409 id_taken');
  expect(await code(call('POST', '/v1/billing/top-ups', { id, amountPaise: 50_000 }, other))).toBe('409 id_taken');
  const link = links[0]!;
  link.payments = [{ payment_id: 'pay_top', amount: '50000', status: 'captured', created_at: 1_796_000_000 }];
  for (let i = 0; i < 2; i++) expect((await tell({ event: 'payment_link.paid', payload: { payment_link: { entity: { id: link.id, reference_id: id } } } })).statusCode).toBe(204);
  const workspace = (await pg.query<{ id: string }>(`select id from workspaces where name = 'mira Studio'`)).rows[0]!.id;
  await pg.query(`select wallet_spend($1, 'sms', 3, 90, 'sms:1')`, [workspace]);
  expect((await call('PUT', '/v1/billing/wallet', { capPaise: 100_000, lowPaise: 5000, was: { capPaise: null, lowPaise: 10_000 } })).json().wallet).toEqual({ balancePaise: 49_910, capPaise: 100_000, lowPaise: 5000, spentPaise: 90 });
  // A page from before that change does not undo it; the same save again is fine.
  expect(await code(call('PUT', '/v1/billing/wallet', { capPaise: null, lowPaise: 0, was: { capPaise: null, lowPaise: 10_000 } }))).toBe('409 stale');
  expect((await call('PUT', '/v1/billing/wallet', { capPaise: 100_000, lowPaise: 5000, was: { capPaise: null, lowPaise: 10_000 } })).statusCode).toBe(200);
  const ledger = (await call('GET', '/v1/billing/ledger')).json() as LedgerPage;
  expect(ledger.items).toMatchObject([{ reason: 'sms', quantity: 3, deltaPaise: -90, workspace: 'mira Studio' }, { reason: 'top_up', deltaPaise: 50_000, workspace: null }]);

  const { items } = (await call('GET', '/v1/billing/charges')).json() as BillingChargePage;
  const top = items.find((c) => c.about === 'Wallet top-up')!;
  expect(top).toMatchObject({ number: expect.stringMatching(/^C2B\//), amountPaise: 50_000, refundedPaise: 0 });
  const doc = (await call('GET', `/v1/billing/charges/${top.id}/document`)).json() as PrintDocument;
  expect(doc).toMatchObject({ seller: { name: 'C2B Studio' }, buyer: { name: 'mira Studio' }, subtotalPaise: 42_373, taxPaise: 7627, totalPaise: 50_000, placeOfSupply: '33' });
  // What we change about ourselves later does not rewrite it.
  const gstin = process.env.BILLING_SELLER_GSTIN;
  Object.assign(process.env, { BILLING_SELLER_NAME: 'Renamed', BILLING_SELLER_GSTIN: '' });
  expect((await call('GET', `/v1/billing/charges/${top.id}/document`)).json()).toEqual(doc);
  Object.assign(process.env, { BILLING_SELLER_NAME: 'C2B Studio', BILLING_SELLER_GSTIN: gstin });
  expect(await code(call('GET', `/v1/billing/charges/${top.id}/document`, undefined, other))).toBe('404 not_found');
  expect((await call('GET', '/v1/billing/charges', undefined, other)).json().items).toEqual([]);

  refundsThere.set('pay_top', 20_000);
  for (let i = 0; i < 2; i++) await tell({ event: 'refund.processed', payload: { refund: { entity: { id: 'rfnd_1', payment_id: 'pay_top' } } } });
  expect((await overview()).wallet.balancePaise).toBe(29_910);
  // News of the next one is lost: the hourly look finds it.
  refundsThere.set('pay_top', 25_000);
  await runBillingRefunds(db, KEYS, razorpay);
  expect((await overview()).wallet.balancePaise).toBe(24_910);
});

it('gives one page to pay on when the same choice is sent twice at once', async () => {
  const id = newId();
  const send = () => call('POST', '/v1/billing/subscription', { id, plan: 'starter', period: 'monthly', seen: null }, other);
  const [a, b] = await Promise.all([send(), send()]);
  expect([a.statusCode, b.statusCode]).toEqual([a.statusCode, a.statusCode]);
  expect(a.json().payUrl).toMatch(/^https:/);
  expect(b.json()).toEqual(a.json());
});

it('brings in every invoice of a subscription, not just the first page', async () => {
  const s = subs.find((x) => x.short_url && x.status === 'created' && x.notes.subscription_id && !bills.some((b) => b.subscription_id === x.id))!;
  const { rows: [kept] } = await pg.query<{ gateway_id: string }>(`select gateway_id from subscriptions where id = $1`, [s.notes.subscription_id]);
  const own = subs.find((x) => x.id === kept!.gateway_id)!;
  const at = Math.floor(Date.now() / 1000) - 200 * 86_400;
  for (let i = 0; i < 105; i++) bills.push({ subscription_id: own.id, payment_id: `pay_many${i}`, amount_paid: 49_900, currency: 'INR', paid_at: at + i, status: 'paid' });
  await paysFor(own);
  const { rows: [n] } = await pg.query<{ n: number }>(`select count(*)::int as n from billing_charges where payment_id like 'pay_many%'`);
  expect(n!.n).toBe(105);
});

it('takes money back that was refunded before the payment was known here', async () => {
  const id = newId();
  await call('POST', '/v1/billing/top-ups', { id, amountPaise: 20_000 }, other);
  const l = links.find((x) => x.reference_id === id)!;
  l.payments = [{ payment_id: 'pay_early', amount: 20_000, status: 'captured', created_at: Math.floor(Date.now() / 1000) }];
  refundsThere.set('pay_early', 20_000);
  expect((await tell({ event: 'refund.processed', payload: { refund: { entity: { payment_id: 'pay_early' } } } })).statusCode).toBe(204);
  await tell({ event: 'payment_link.paid', payload: { payment_link: { entity: { id: l.id, reference_id: id } } } });
  expect(((await call('GET', '/v1/billing', undefined, other)).json() as BillingOverview).wallet.balancePaise).toBe(0);
  const { rows } = await pg.query<{ refunded_paise: string }>(`select refunded_paise from billing_charges where payment_id = 'pay_early'`);
  expect(Number(rows[0]?.refunded_paise)).toBe(20_000);
});

it('finds the payment of a top-up however late, and stops looking once its link ran out', async () => {
  const looks = async () => { await pg.query("update wallet_top_ups set created_at = created_at - interval '10 days', checked_at = now() - interval '2 days'"); await runBilling(db, KEYS, razorpay); };
  const start = async () => { const id = newId(); expect((await call('POST', '/v1/billing/top-ups', { id, amountPaise: 20_000 }, other)).statusCode).toBe(200); return links.find((l) => l.reference_id === id)!; };
  const said = async (topUpId?: string, as = other) => ((await call('POST', '/v1/billing/refresh', { topUpId }, as)).json() as BillingOverview).topUp;
  const late = await start();
  expect(await said(late.reference_id)).toEqual({ id: late.reference_id, paid: false });
  // Asked about by name, however many were begun since; never one of another account.
  for (let i = 0; i < 6; i++) await start();
  await looks();
  late.payments = [{ payment_id: 'pay_slow', amount: 20_000, status: 'captured', created_at: Math.floor(Date.now() / 1000) }];
  expect(await said(late.reference_id)).toEqual({ id: late.reference_id, paid: true });
  expect([await said(), await said(late.reference_id, owner)]).toEqual([null, null]);
  expect((await call('POST', '/v1/billing/refresh', { topUpId: 'x' }, other)).statusCode).toBe(400);
  const never = await start();
  Object.assign(never, { status: 'expired' });
  await looks();
  const { rows } = await pg.query('select paid_at, closed_at is not null as closed from wallet_top_ups where id = $1', [never.reference_id]);
  expect(rows).toEqual([{ paid_at: null, closed: true }]);
});
