import { createHmac } from 'node:crypto';
import type { PGlite } from '@electric-sql/pglite';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { newId, runBilling, type Db } from '@c2b/db';
import type { BillingOverview } from '@c2b/schemas';
import { testApp } from './helpers.js';

// An owner choosing, paying for, changing and cancelling a plan, with news from Razorpay late or lost, in any order:
// nobody is charged for two plans, everybody has what they pay for, and every payment gets one invoice.

// Far more calls than one person may make; the limits have tests of their own.
vi.mock('../src/auth/rate-limit.js', async (real) => ({ ...(await real<object>()), limitBilling: async () => {}, limitBillingHook: async () => {} }));

const KEYS = { keyId: 'rzp_test_orders12345', secret: 'oursecret', webhookSecret: 'hooksecret' };
Object.assign(process.env, { BILLING_RAZORPAY_KEY_ID: KEYS.keyId, BILLING_RAZORPAY_KEY_SECRET: KEYS.secret, BILLING_RAZORPAY_WEBHOOK_SECRET: KEYS.webhookSecret });

const EVENTS = ['chooses Starter', 'chooses Growth', 'chooses Pro', 'chooses Growth by the year', 'pays the newest page', 'pays the oldest page', 'pays, news is lost', 'cancels', 'pays as it is dropped', 'period ends', 'payment fails',
  'Razorpay gives up', 'worker looks'] as const;
type Event = (typeof EVENTS)[number];

let app: NestFastifyApplication;
let pg: PGlite;
let db: Db;
let owner = '';
let ip = 0;
const call = (method: 'GET' | 'POST' | 'DELETE', url: string, body?: object, token = owner) =>
  app.inject({ method, url, payload: body, remoteAddress: `10.${57 + Math.floor(++ip / 62_500)}.${Math.floor(ip / 250) % 250}.${(ip % 250) + 1}`, headers: token ? { authorization: `Bearer ${token}` } : {} });

interface Sub { id: string; plan_id: string; status: string; notes: { subscription_id: string }; short_url: string; current_end: number | null; atEnd?: string; fixed: boolean }
const plansThere: { id: string; period: string; item: { amount: number } }[] = [];
let subs: Sub[] = [];
let bills: { subscription_id: string; payment_id: string; amount_paid: number; currency: string; paid_at: number; billing_end: number; status: string }[] = [];
let made = 0;
let asked = false; // the customer drops a page
let unasked = 0; // pages closed that nobody asked for: each could be paid at that very moment
let racing = false; // the customer pays while Razorpay is asked to cancel
let fixed = false; // a UPI or bank mandate, which cannot be changed
const razorpay = (async (input: string, init: RequestInit) => {
  const url = new URL(input);
  const [, , what, id, verb] = url.pathname.split('/');
  const body = (init.body ? JSON.parse(String(init.body)) : {}) as Sub & { period: string; item: { amount: number }; schedule_change_at: string; cancel_at_cycle_end: boolean };
  const say = (status: number, b: unknown) => new Response(JSON.stringify(b), { status });
  const no = (description: string) => say(400, { error: { description } });
  if (what === 'plans' && init.method === 'GET') return say(200, { items: [] });
  if (what === 'plans') { const p = { ...body, id: `plan_o${plansThere.length + 1}` }; plansThere.push(p); return say(200, p); }
  if (what === 'invoices') return say(200, { items: Number(url.searchParams.get('skip')) ? [] : bills.filter((b) => b.subscription_id === url.searchParams.get('subscription_id')) });
  if (what === 'payments') return say(200, { id, amount_refunded: 0 });
  if (init.method === 'POST' && !id) {
    const s: Sub = { ...body, id: `sub_o${++made}`, status: 'created', short_url: `https://rzp.io/i/${made}`, current_end: null, fixed };
    subs.push(s);
    return say(200, s);
  }
  const s = subs.find((x) => x.id === id);
  if (!s) return no('The id provided does not exist');
  if (init.method === 'PATCH') {
    if (s.status !== 'active') return no("Can't update Subscription when Subscription is not in Authenticated or Active state");
    if (s.fixed) return no('subscriptions cannot be updated when payment mode is UPI');
    if (body.schedule_change_at === 'now') s.plan_id = body.plan_id; else s.atEnd = body.plan_id;
  } else if (verb === 'cancel_scheduled_changes') {
    if (!s.atEnd) return no('No Pending update for this subscription.');
    delete s.atEnd;
  } else if (verb === 'cancel') {
    if (['cancelled', 'expired'].includes(s.status)) return no('Subscription is not cancellable in cancelled status.');
    if (s.status === 'created' && !asked && s.notes.subscription_id) unasked++; // not our daily try, which nobody sees
    if (racing && s.status === 'created') charge(s);
    if (body.cancel_at_cycle_end) s.atEnd = 'cancel'; else s.status = 'cancelled';
  }
  return say(200, s);
}) as unknown as typeof fetch;
const tell = async (s: Sub) => {
  const payload = JSON.stringify({ event: 'subscription.updated', payload: { subscription: { entity: { id: s.id, notes: s.notes } } } });
  return (await app.inject({ method: 'POST', url: '/v1/webhooks/billing/razorpay', payload, headers: { 'content-type': 'application/json', 'x-razorpay-signature': createHmac('sha256', KEYS.webhookSecret).update(payload).digest('hex') } })).statusCode;
};
const charge = (s: Sub) => {
  s.status = 'active';
  s.current_end = Math.floor(Date.now() / 1000) + 30 * 86_400;
  bills.push({ subscription_id: s.id, payment_id: `pay_o${++made}`, amount_paid: plansThere.find((p) => p.id === s.plan_id)!.item.amount, currency: 'INR', paid_at: Math.floor(Date.now() / 1000), billing_end: s.current_end, status: 'paid' });
};
const monthly = (x: Sub) => { const p = plansThere.find((y) => y.id === x.plan_id)!; return p.item.amount / (p.period === 'yearly' ? 10 : 1); };
const periodOver = (s: Sub) => { for (const b of bills) if (b.subscription_id === s.id) b.billing_end = Math.floor(Date.now() / 1000) - 1; };
const looks = async () => { await pg.query(`update subscriptions set checked_at = now() - interval '2 days'`); await runBilling(db, KEYS, razorpay); };
/** Ten seconds go by, so what is paid first and last can be told apart. */
const laterOn = async () => {
  for (const b of bills) b.paid_at -= 10;
  await pg.query(`update subscriptions set created_at = created_at - interval '10 seconds', started_at = started_at - interval '10 seconds' where status <> 'ended'`);
};
const overview = async () => (await call('GET', '/v1/billing')).json() as BillingOverview;

beforeAll(async () => {
  ({ app, pg, db } = await testApp());
  const { BillingService } = await import('../src/billing/billing.service.js');
  app.get(BillingService).fetcher = razorpay;
  owner = (await call('POST', '/v1/auth/sign-up', { name: 'Mira', email: 'mira@orders.test', password: 'long enough pass', workspaceName: 'Mira Studio' }, '')).json().token;
  await pg.query('update agencies set trial_plan = null, trial_ends_at = null');
});
afterAll(() => app?.close());

const orders = (n: number): Event[][] => (n === 0 ? [[]] : orders(n - 1).flatMap((o) => (o.length < n - 1 ? [o] : [o, ...EVENTS.map((e) => [...o, e])])));

it('gives what is paid for, once, whatever is chosen and told in whatever order', async () => {
  const wrong: string[] = [];
  let raced = 0;
  const depth = Number(process.env.SCENARIO_DEPTH ?? 2);
  const [part, parts] = (process.env.SCENARIO_PART ?? '0/1').split('/').map(Number) as [number, number]; // to share a deep run
  const onGrowth: Event[] = ['chooses Growth', 'pays the newest page'];
  // Deepest where most can go wrong: on a plan whose mandate cannot be changed, so a second subscription takes its place.
  const from = (start: Event[], cannotChange: boolean, n: number) => orders(n).map((o) => ({ order: [...start, ...o], fixed: cannotChange }));
  // Always there, in every part and at any depth: the case that is easiest to skip without noticing.
  const race = { order: ['chooses Starter', 'pays as it is dropped'] as Event[], fixed: false };
  const all = [...from(onGrowth, true, depth), ...from(onGrowth, false, depth - 1), ...from([], true, depth - 1), ...from([], false, depth - 1)];
  for (const { order, fixed: cannotChange } of [race, ...all.filter((_, at) => at % parts === part)]) {
    [subs, bills, fixed] = [[], [], cannotChange];
    await pg.exec(`update subscriptions set status = 'ended', gateway_id = coalesce(gateway_id, 'gone_' || right(id::text, 8)) where status <> 'ended'; update agencies set plan = 'free'`);
    const say = (when: string, what: string) => wrong.push(`${cannotChange ? 'mandate: ' : ''}${order.join(', ')} [at: ${when}] ${what}`);
    const pages = () => subs.filter((s) => s.status === 'created');
    const live = () => subs.filter((s) => s.status === 'active' || s.status === 'pending');
    for (const e of order) {
      if (e.startsWith('chooses')) {
        const now = (await overview()).subscription;
        const [plan, period] = [e.split(' ')[1]!.toLowerCase(), e.endsWith('year') ? 'yearly' : 'monthly'];
        const seen = now && { id: now.id, plan: now.plan, period: now.period, ends: now.ends, nextPlan: now.nextPlan, nextPeriod: now.nextPeriod };
        const res = await call('POST', '/v1/billing/subscription', { id: newId(), plan, period, seen });
        if (![200, 201, 409].includes(res.statusCode)) say(e, `answers ${res.statusCode} ${res.body}`);
        const page = res.json().payUrl as string | null | undefined;
        if (page && !pages().some((s) => s.short_url === page)) say(e, 'sends to a page that cannot be paid');
      } else if (e === 'pays as it is dropped') {
        const { waiting } = await overview();
        if (waiting) {
          [racing, asked] = [true, true];
          const res = await call('DELETE', `/v1/billing/subscription?id=${waiting.id}&status=made`);
          [racing, asked] = [false, false];
          if (![204, 409].includes(res.statusCode)) say(e, `answers ${res.statusCode} ${res.body}`);
          if (res.statusCode === 204) raced++;
        }
      } else if (e.startsWith('pays')) {
        const s = e === 'pays the oldest page' ? pages()[0] : pages().at(-1);
        if (s) { charge(s); if (e !== 'pays, news is lost' && (await tell(s)) !== 204) say(e, 'the news is refused'); }
      } else if (e === 'cancels') {
        const { subscription, waiting } = await overview();
        const s = subscription ?? waiting;
        if (s) { asked = true; const res = await call('DELETE', `/v1/billing/subscription?id=${s.id}&status=${s.status}`); asked = false; if (![200, 204, 404, 409].includes(res.statusCode)) say(e, `answers ${res.statusCode} ${res.body}`); }
      } else if (e === 'period ends') {
        for (const s of subs) if (s.status === 'cancelled') periodOver(s);
        for (const s of live()) {
          periodOver(s);
          if (s.atEnd === 'cancel') s.status = 'cancelled';
          else { if (s.atEnd) s.plan_id = s.atEnd; charge(s); }
          delete s.atEnd;
        }
      } else if (e === 'payment fails') { for (const s of live()) { periodOver(s); s.status = 'pending'; await tell(s); } }
      else if (e === 'Razorpay gives up') { for (const s of live()) if (s.status === 'pending') s.status = 'halted'; }
      else await looks();
      await laterOn();
    }
    for (let i = 0; i < 3; i++) await looks();
    const run = live();
    if (run.length > 1) say('the end', `pays for ${run.length} plans`);
    const is = await overview();
    // Cancelled while it was paid for: theirs until it ends, also beside another one.
    const ahead = (x: Sub) => bills.some((b) => b.subscription_id === x.id && b.billing_end * 1000 > Date.now());
    const kept = subs.filter((x) => x.status === 'cancelled' && ahead(x));
    // Of those paid for, the last one goes on, unless its owner stopped it.
    const since = (x: Sub) => Math.min(...bills.filter((b) => b.subscription_id === x.id).map((b) => b.paid_at));
    if (run[0] && kept.some((x) => since(x) > since(run[0]!) && monthly(x) >= monthly(run[0]!))) say('the end', 'goes on with a plan that another one replaced');
    if (kept.length) {
      const best = Math.max(...[...kept, ...run].map(monthly));
      const { rows: [now] } = await pg.query<{ monthly: number }>('select p.monthly_paise::int as monthly from agencies a join plans p on p.key = a.plan');
      if (now!.monthly !== best) say('the end', `has a plan of ${now!.monthly}, paid for ${best}`);
      if (!run.length && is.subscription?.ends !== true) say('the end', 'does not show that the plan ends');
      continue;
    }
    const [s] = run;
    const there = s && plansThere.find((p) => p.id === s.plan_id)!;
    const { rows: [has] } = await pg.query<{ plan: string; monthly: number; yearly: number }>('select a.plan, p.monthly_paise::int as monthly, p.yearly_paise::int as yearly from agencies a join plans p on p.key = a.plan');
    const worth = there ? there.item.amount : 0;
    if ((there?.period === 'yearly' ? has!.yearly : has!.monthly) !== worth) say('the end', `has ${has!.plan}, pays for ${worth}`);
    if (!is.subscription !== !s) say('the end', `shows ${is.subscription ? 'a plan' : 'no plan'}, Razorpay has ${s?.status ?? 'none'}`);
    if (s && is.subscription) {
      if (is.subscription.status !== (s.status === 'active' ? 'active' : 'past_due')) say('the end', `shows ${is.subscription.status}, it is ${s.status}`);
      if (is.subscription.ends !== (s.atEnd === 'cancel')) say('the end', `shows ends ${is.subscription.ends}, Razorpay has ${s.atEnd ?? 'nothing'} next`);
      if ((is.subscription.nextPlan !== null) !== (s.atEnd !== undefined && s.atEnd !== 'cancel')) say('the end', `shows ${is.subscription.nextPlan} next, Razorpay has ${s.atEnd ?? 'nothing'}`);
    }
    const { rows: noted } = await pg.query<{ id: string }>('select payment_id as id from billing_charges where payment_id = any ($1) order by 1', [bills.map((b) => b.payment_id)]);
    if (noted.length !== bills.length) say('the end', `${bills.length} payments, ${noted.length} invoices`);
  }
  expect(raced).toBeGreaterThan(0);
  expect(unasked).toBe(0);
  expect(wrong).toEqual([]);
}, 600_000);
