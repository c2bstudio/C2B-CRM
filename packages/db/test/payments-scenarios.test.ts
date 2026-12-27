import { sql } from 'drizzle-orm';
import { beforeAll, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { newId } from '../src/ids.js';
import { credentialsKey, runPaymentLinks, sealCredential } from '../src/razorpay.js';
import { contacts } from '../src/schema.js';
import { withTenant, withoutTenant, type Db } from '../src/tenant.js';
import { seedWorkspaceWithOwner, testDb } from './helpers.js';

// One invoice with its payment link, after anything the client, the team, Razorpay and the worker can do, in any
// order: what the invoice says was paid, its status and the link a client can still pay have to agree with Razorpay.

const EVENTS = ['client pays online', 'Razorpay tells us', 'Razorpay refunds part', 'worker runs', 'worker gets no answer', 'worker is refused', 'worker is refused for good', 'cash for all', 'cash for part', 'cash is taken back',
  'invoice is voided', 'link is given up', 'link is asked for', 'account is disconnected', 'account is connected again',
  'another account is connected', 'refunds are written down'] as const;
type Event = (typeof EVENTS)[number];
const TOTAL = 10_000;
/** Not known to be over at Razorpay. */
const LEFT = ['making', 'open', 'cancelling', 'stuck'];
const [ONE, OTHER] = ['rzp_test_abcdef123', 'rzp_test_another99'];

let db: Db;
let pg: PGlite;
let w: Awaited<ReturnType<typeof seedWorkspaceWithOwner>>;
let seq = 0;
const key = credentialsKey({ NODE_ENV: 'test' })!;
const account = newId();
const client = newId();
const as = <T>(fn: Parameters<typeof withTenant<T>>[2]) => withTenant(db, { workspaceId: w.workspaceId, actorId: w.ownerId }, fn);

/** `of`: the Razorpay account it was made in. */
interface AtRazorpay { of: string; notes: object; id: string; reference_id: string; amount: number; short_url: string; status: string; payments: { payment_id: string; amount: string; method: string; status: string; created_at: number }[] | null }
const links = new Map<string, AtRazorpay>();
let trouble: 'none' | 'lost' | 'keys' = 'none';
const razorpay = (async (input: string, init: RequestInit) => {
  const url = new URL(input);
  const say = (status: number, body: object) => {
    if (trouble === 'lost') throw new TypeError('socket hang up'); // it was done all the same
    return new Response(JSON.stringify(body), { status });
  };
  if (trouble === 'keys') return new Response(JSON.stringify({ error: { description: 'Authentication failed' } }), { status: 401 });
  const [, , , id, verb] = url.pathname.split('/');
  const [of] = Buffer.from(new Headers(init.headers).get('authorization')!.slice(6), 'base64').toString().split(':') as [string];
  if (init.method === 'POST' && !id) {
    const { reference_id, amount, notes } = JSON.parse(String(init.body)) as { reference_id: string; amount: number; notes: object };
    if (links.get(reference_id)?.of === of) return say(400, { error: { description: 'payment link creation with reference ID already attempted' } });
    const made: AtRazorpay = { of, notes, id: `plink_${reference_id}`, reference_id, amount, short_url: `https://rzp.io/i/${reference_id}`, status: 'created', payments: null };
    links.set(reference_id, made);
    return say(200, made);
  }
  if (!id) return say(200, { payment_links: [...links.values()].filter((l) => l.of === of && l.reference_id === url.searchParams.get('reference_id')).map((l) => ({ ...l, payments: [] })) });
  const link = links.get(id.replace('plink_', ''));
  if (link?.of !== of) return say(400, { error: { description: 'The id provided does not exist' } });
  if (verb === 'cancel') {
    if (link.status !== 'created') return say(400, { error: { description: 'cannot cancel or expire an already paid/partially paid link' } });
    link.status = 'cancelled';
  }
  return say(200, link);
}) as unknown as typeof fetch;
const run = async (what: typeof trouble) => {
  trouble = what;
  await pg.query('update payment_links set next_at = now()');
  const n = await runPaymentLinks(db, key, razorpay);
  trouble = 'none';
  return n;
};
/** The connection there is now: a signed call names it. */
const present = async () => (await pg.query<{ id: string; of: string; keys: boolean }>('select id, key_id as of, key_secret is not null as keys from payment_accounts')).rows[0]!;
/** As the API does: a signed call only makes it ask, with the keys of now. */
const told = async (call: ReturnType<typeof sql>) => ((await withoutTenant(db, (tx) => tx.execute(sql`select ${call} as ok`))) as unknown as { rows: { ok: boolean | null }[] }).rows[0]!.ok;

beforeAll(async () => {
  ({ db, pg } = await testDb());
  w = await seedWorkspaceWithOwner(db, 'Payments');
  await as((tx) => tx.insert(contacts).values({ id: client, workspaceId: w.workspaceId, name: 'Asha', email: 'asha@client.test' }));
  await as((tx) => tx.execute(sql`insert into payment_accounts (workspace_id, id, key_id, key_secret, auto_link) values (${w.workspaceId}, ${account}, ${ONE}, ${sealCredential(key, w.workspaceId, 'shhh')}, true)`));
});

const orders = (n: number): Event[][] => (n === 0 ? [[]] : orders(n - 1).flatMap((o) => (o.length < n - 1 ? [o] : [o, ...EVENTS.map((e) => [...o, e])])));

it('agrees with Razorpay on what was paid and what can still be paid, whatever happens in whatever order', async () => {
  const wrong: string[] = [];
  // From a link nobody has made yet, from one the client has in hand, and from one that could not be cancelled.
  const depth = Number(process.env.SCENARIO_DEPTH ?? 2);
  const starts: [Event[], number][] = [[[], depth - 1], [['worker runs'], depth],
    [['worker runs', 'link is given up', 'account is disconnected', 'worker is refused for good'], depth]];
  const [part, parts] = (process.env.SCENARIO_PART ?? '0/1').split('/').map(Number) as [number, number]; // to share a deep run
  // Deeper than the run goes: a refund with a slip in its id, written down through another account, then every way on to the true one.
  const paid: Event[] = ['worker runs', 'client pays online', 'Razorpay tells us', 'account is disconnected', 'another account is connected', 'refunds are written down'];
  const back: Event[] = ['account is disconnected', 'another account is connected'];
  const long: Event[][] = [
    // The keys a link took along are refused for good, while the same account is connected again.
    ['worker runs', 'account is disconnected', 'account is connected again', 'worker is refused for good'],
    [...paid, ...back, 'Razorpay refunds part'],
    [...paid, 'Razorpay refunds part', ...back, 'Razorpay refunds part'],
    [...paid, ...back, 'Razorpay refunds part', 'refunds are written down', 'Razorpay refunds part'],
    [...paid, 'Razorpay refunds part', ...back, 'refunds are written down', 'worker runs', 'Razorpay refunds part'],
  ];
  for (const [at, order] of [...long, ...starts.flatMap(([s, n]) => orders(n).map((o) => [...s, ...o]))].entries()) {
    if (at % parts !== part) continue;
    links.clear();
    await pg.query(`update payment_links set state = 'closed', error = null, key_id = null, key_secret = null where state in ('making', 'open', 'cancelling', 'stuck')`);
    // Taken up again while disconnecting, it is another connection, as in the API.
    const connect = (keyId: string) => pg.query(`update payment_accounts set id = case when closing or key_id <> $2 then gen_random_uuid() else id end, key_id = $2, closing = false, disconnected_at = null, refused = false, key_secret = $1`,
      [sealCredential(key, w.workspaceId, 'shhh'), keyId]);
    await connect(ONE);
    const invoice = newId();
    const items = JSON.stringify([{ description: 'Work', qty: 1, unitPaise: TOTAL, taxRateBp: 0 }]);
    await as(async (tx) => {
      await tx.execute(sql`insert into invoices (id, workspace_id, title, contact_id, items, subtotal_paise, total_paise) values (${invoice}, ${w.workspaceId}, 'Site', ${client}, ${items}::jsonb, ${TOTAL}, ${TOTAL})`);
      await tx.execute(sql`update invoices set status = 'sent', seq = ${++seq}, issued_at = now(), fy = extract(year from (now() at time zone 'Asia/Kolkata') - interval '3 months')::int where id = ${invoice}`);
    });
    const now = async () => ({
      invoice: (await pg.query<{ status: string; paid: number; back: number }>('select status, paid_paise::int as paid, refunded_paise::int as back from invoices where id = $1', [invoice])).rows[0]!,
      links: (await pg.query<{ id: string; state: string; amount: number }>('select id, state, amount_paise::int as amount from payment_links where invoice_id = $1', [invoice])).rows,
      online: (await pg.query<{ id: string }>('select provider_id as id from payments where invoice_id = $1 and provider_id is not null order by 1', [invoice])).rows.map((r) => r.id),
    });
    const cash: { id: string; amount: number }[] = [];
    const known = new Set<string>(); // online payments we must know of by now
    const refunds = new Map<string, string>(); // those we must know of, with their payment
    const given = new Set<string>(); // refunds Razorpay has
    /** As the API does before a refund counts: what was written down by hand is looked up. */
    const lookUp = (by: string, payment: string, refund: string) => withoutTenant(db, async (tx) => {
      const { rows } = (await tx.execute(sql`select * from payment_refunds_unsure(${by}::uuid, ${payment}, ${refund})`)) as unknown as { rows: { id: string; refund: string }[] };
      await tx.execute(sql`select payment_refunds_checked(${by}::uuid, ${JSON.stringify(rows.map((r) => ({ id: r.id, amount: given.has(r.refund) ? 1000 : null, sure: true })))}::jsonb)`);
    });
    /** Razorpay could be asked about this payment: only what it has counts from now on. */
    const slipsGo = (payment: string) => { for (const [r, p] of refunds) if (p === payment && !given.has(r)) refunds.delete(r); };
    let voided = false;
    let closing = false;
    const paidAtRazorpay = () => [...links.values()].flatMap((l) => (l.payments ?? []).map((p) => ({ link: l, id: p.payment_id })));
    const say = (at: string, what: string) => wrong.push(`${order.join(', ')} [at: ${at}] ${what}`);
    const check = async (at: string) => {
      const is = await now();
      for (const id of known) if (!is.online.includes(id)) say(at, `${id} is not noted`);
      const got = cash.reduce((sum, c) => sum + c.amount, 0) + is.online.length * TOTAL;
      if (is.invoice.paid !== got) say(at, `says ${is.invoice.paid} paid, it was ${got}`);
      const back = [...refunds.values()].filter((p) => is.online.includes(p)).length * 1000;
      if (is.invoice.back !== back) say(at, `says ${is.invoice.back} refunded, it was ${back}`);
      const status = voided ? 'void' : got >= TOTAL ? 'paid' : 'sent';
      if (is.invoice.status !== status) say(at, `is ${is.invoice.status}, not ${status}`);
      const live = is.links.filter((l) => l.state === 'making' || l.state === 'open');
      if (live.length > 1) say(at, 'has two links');
      if ([...links.values()].filter((l) => l.status === 'created').length > 1) say(at, 'can be paid twice at Razorpay');
      if (live.some((l) => status !== 'sent' || l.amount > TOTAL - got)) say(at, 'asks for more than is owed');
      return is;
    };
    for (const e of order) {
      const is = await now();
      if (e === 'client pays online') {
        const open = [...links.values()].find((l) => l.status === 'created');
        if (open) Object.assign(open, { status: 'paid', payments: [{ payment_id: `pay_${open.reference_id}`, amount: String(open.amount), method: 'upi', status: 'captured', created_at: Math.floor(Date.now() / 1000) }] });
      } else if (e === 'Razorpay tells us') {
        for (const { link, id } of paidAtRazorpay()) for (let twice = 0; twice < 2; twice++) {
          const by = await present();
          if (!by.keys || by.of !== link.of) continue; // another account has no such link
          await told(sql`payment_received(${newId()}::uuid, ${by.id}::uuid, ${link.reference_id}::uuid, ${link.id}, ${id}, ${link.amount}, 'INR', 'upi', now())`);
          // A link of an earlier connection, whose id at Razorpay we never heard, counts once the worker has looked.
          if ((await pg.query('select from payment_links l where l.id = $1 and (l.account_id = $3 or l.provider_id = $2)', [link.reference_id, link.id, by.id])).rows.length) known.add(id);
        }
      } else if (e === 'Razorpay refunds part') {
        for (const { link, id } of paidAtRazorpay()) for (let twice = 0; twice < 2; twice++) {
          const by = await present();
          given.add(`rfnd_${id}`);
          if (!by.keys || by.of !== link.of) continue;
          const refunded = () => told(sql`payment_refunded(${by.id}::uuid, ${id}, ${`rfnd_${id}`}, 1000, now())`);
          if ((await refunded()) === null) { await lookUp(by.id, id, `rfnd_${id}`); await refunded(); }
          slipsGo(id);
          refunds.set(`rfnd_${id}`, id);
        }
      } else if (e === 'refunds are written down') {
        // Two of the same amount: one that Razorpay may tell as well, and one with a slip in its id. Only for what an earlier connection took.
        for (const id of is.online) for (const r of [`rfnd_${id}`, `rfnd_2_${id}`]) {
          const by = await present();
          if ((await pg.query('select from payments p join payment_links l on l.id = p.link_id where p.provider_id = $1 and l.account_id = $2', [id, by.id])).rows.length) continue;
          // Where the account knows the payment, the API takes only what Razorpay has.
          if (by.keys && links.get(id.replace('pay_', ''))?.of === by.of) { if (!given.has(r)) continue; await lookUp(by.id, id, r); slipsGo(id); }
          await as((tx) => tx.execute(sql`insert into payment_refunds (id, workspace_id, payment_id, amount_paise, provider_id, refunded_on, created_by)
            select ${newId()}, ${w.workspaceId}, p.id, 1000, ${r}, current_date, ${w.ownerId} from payments p where p.provider_id = ${id} on conflict (workspace_id, provider_id) do nothing`));
          refunds.set(r, id);
        }
      } else if (e === 'worker runs') await run('none');
      else if (e === 'worker gets no answer') await run('lost');
      else if (e === 'worker is refused') await run('keys');
      else if (e === 'worker is refused for good') { await pg.query('update payment_links set tries = 8'); await run('keys'); }
      else if (e === 'cash for all' || e === 'cash for part') {
        const amount = e === 'cash for all' ? TOTAL : 2500;
        const id = newId();
        await as((tx) => tx.execute(sql`insert into payments (id, workspace_id, invoice_id, amount_paise, currency, method, paid_on, create_hash, created_by) values (${id}, ${w.workspaceId}, ${invoice}, ${amount}, 'INR', 'cash', current_date, sha256('x'), ${w.ownerId})`));
        cash.push({ id, amount });
      } else if (e === 'cash is taken back') {
        const last = cash.pop();
        if (last) await as((tx) => tx.execute(sql`update payments set deleted_at = now() where id = ${last.id}`));
      } else if (e === 'invoice is voided') {
        if (is.invoice.status === 'sent') {
          const done = await as((tx) => tx.execute(sql`update invoices set status = 'void', voided_at = now() where id = ${invoice}`)).then(() => true, () => false);
          // Never while the client can still pay at Razorpay, or did so without our knowing.
          if (done && [...links.values()].some((l) => l.status === 'created')) say(e, 'is voided with a link that can be paid');
          if (done && paidAtRazorpay().some((p) => !is.online.includes(p.id))) say(e, 'is voided though it was paid');
          if (!done && !is.links.some((l) => LEFT.includes(l.state))) say(e, 'cannot be voided');
          voided ||= done;
        }
      } else if (e === 'link is given up') await as((tx) => tx.execute(sql`update payment_links set state = 'cancelling', tries = 0 where invoice_id = ${invoice} and state in ('making', 'open')`));
      else if (e === 'link is asked for') {
        if (is.invoice.status === 'sent' && !closing)
        {
          const made = await as((tx) => tx.execute(sql`insert into payment_links (id, workspace_id, invoice_id, amount_paise, currency, created_by) values (${newId()}, ${w.workspaceId}, ${invoice}, ${TOTAL - is.invoice.paid}, 'INR', ${w.ownerId})`)).then(() => true, () => false);
          if (made === is.links.some((l) => LEFT.includes(l.state))) say(e, made ? 'has a second link to pay' : 'gets no link');
        }
      } else if (e === 'account is disconnected') { closing = true; await pg.query('update payment_accounts set closing = true'); }
      else if (e === 'account is connected again') { closing = false; await connect((await present()).of); }
      // The API takes other keys only when no link needs the old ones, or after disconnecting.
      else if (closing || !is.links.some((l) => ['making', 'open', 'cancelling'].includes(l.state))) { closing = false; await connect((await present()).of === ONE ? OTHER : ONE); }
      await check(e);
    }
    // Once everything has had its turn, nothing is left that only one side knows.
    for (let i = 0; i < 6; i++) if ((await run('none')) === 0) break;
    // What an account holds that we have no keys for stays unknown, and is not called over.
    const by = await present();
    const reach = (l: AtRazorpay) => by.keys && by.of === l.of;
    for (const { link, id } of paidAtRazorpay()) if (reach(link)) known.add(id);
    const end = await check('the end');
    for (const l of end.links) {
      if (l.state === 'making' || l.state === 'cancelling') say('the end', `a link is still ${l.state}`);
      const at = links.get(l.id);
      if (l.state === 'stuck' && !(at && reach(at))) continue;
      const there = at?.status;
      if ((l.state === 'open') !== (there === 'created')) say('the end', `a link is ${l.state} here and ${there} at Razorpay`);
    }
    if (closing && end.links.some((l) => l.state === 'open')) say('the end', 'can be paid through a disconnected account');
  }
  expect(wrong).toEqual([]);
}, 1_800_000);
