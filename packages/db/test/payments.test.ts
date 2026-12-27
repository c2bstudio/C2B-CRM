import { sql } from 'drizzle-orm';
import { beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { newId } from '../src/ids.js';
import { credentialsKey, openCredential, razorpaySigned, razorpayWebhookSecret, runPaymentLinks, sealCredential } from '../src/razorpay.js';
import { contacts } from '../src/schema.js';
import { withTenant, withoutTenant, type Db } from '../src/tenant.js';
import { seedWorkspaceWithOwner, testDb } from './helpers.js';

// Migration 0055 and the worker's talk with Razorpay: one link, one count per payment, whatever is lost on the way.

let db: Db;
let pg: Awaited<ReturnType<typeof testDb>>['pg'];
let a: Awaited<ReturnType<typeof seedWorkspaceWithOwner>>;
let b: typeof a;
let viewer = '';
let client = '';
let seq = 0;
const key = credentialsKey({ NODE_ENV: 'test' })!;
const account = newId();
const as = <T>(actorId: string, fn: Parameters<typeof withTenant<T>>[2], w = a) => withTenant(db, { workspaceId: w.workspaceId, actorId }, fn);
async function refused(work: Promise<unknown>, pattern: RegExp) {
  const err = await work.then(() => null, (e: unknown) => e as Error & { cause?: Error });
  expect(`${err?.message} ${err?.cause?.message}`).toMatch(pattern);
}

/** Razorpay: links by reference. */
interface Kept { id: string; reference_id: string; notes?: object; amount: number; short_url: string; status: string; payments: object[] | null }
const kept = new Map<string, Kept>();
let trouble: 'none' | 'down' | 'keys' | 'lost' | 'refuse' = 'none';
let calls: string[] = [];
/** What was last asked for under each reference. */
const asked = new Map<string, { description: string; customer?: object }>();
const go = (async (input: string, init: RequestInit) => {
  const url = new URL(input);
  calls.push(`${init.method} ${url.pathname.replace('/v1/', '')}`);
  expect((init.headers as Record<string, string>).authorization).toBe(`Basic ${Buffer.from('rzp_test_abcdef123:shhh').toString('base64')}`);
  const say = (status: number, body: object) => new Response(JSON.stringify(body), { status });
  if (trouble === 'down') throw new TypeError('fetch failed');
  if (trouble === 'keys') return say(401, { error: { code: 'BAD_REQUEST_ERROR', description: 'Authentication failed' } });
  const [, , , id, verb] = url.pathname.split('/');
  if (init.method === 'POST' && !id) {
    if (trouble === 'refuse') return say(400, { error: { description: 'amount exceeds maximum amount allowed' } });
    const body = JSON.parse(String(init.body)) as { reference_id: string; amount: number; notes: object; description: string; customer?: object };
    asked.set(body.reference_id, body);
    if (kept.has(body.reference_id)) return say(400, { error: { description: 'payment link creation with reference ID already attempted' } });
    const link: Kept = { id: `plink_${kept.size + 1}`, short_url: `https://rzp.io/i/${kept.size + 1}`, status: 'created', payments: null, reference_id: body.reference_id, amount: body.amount, notes: body.notes };
    kept.set(body.reference_id, link);
    if (trouble === 'lost') { trouble = 'none'; throw new TypeError('socket hang up'); }
    return say(200, link);
  }
  if (!id) return say(200, { payment_links: [...kept.values()].filter((l) => l.reference_id === url.searchParams.get('reference_id')).map((l) => ({ ...l, payments: [] })) });
  const link = [...kept.values()].find((l) => l.id === id);
  if (!link) return say(400, { error: { description: 'The id provided does not exist' } });
  if (verb === 'cancel') {
    if (link.status !== 'created') return say(400, { error: { description: 'cannot cancel or expire an already paid/partially paid link' } });
    link.status = 'cancelled';
  }
  return say(200, link);
}) as unknown as typeof fetch;
const run = async () => { await pg.query('update payment_links set next_at = now()'); return runPaymentLinks(db, key, go); };

const issue = async (total = 10_000) => {
  const id = newId();
  const items = JSON.stringify([{ description: 'Work', qty: 1, unitPaise: total, taxRateBp: 0 }]);
  await as(a.ownerId, async (tx) => {
    await tx.execute(sql`insert into invoices (id, workspace_id, title, contact_id, items, subtotal_paise, total_paise) values (${id}, ${a.workspaceId}, 'Site', ${client}, ${items}::jsonb, ${total}, ${total})`);
    await tx.execute(sql`update invoices set status = 'sent', seq = ${++seq}, issued_at = now(), fy = extract(year from (now() at time zone 'Asia/Kolkata') - interval '3 months')::int where id = ${id}`);
  });
  return id;
};
const link = async (invoice: string) => (await pg.query<{ id: string; state: string; url: string | null; error: string | null }>('select id, state, url, error from payment_links where invoice_id = $1 order by created_at desc, id limit 1', [invoice])).rows[0]!;
const invoiceNow = async (id: string) => (await pg.query<{ status: string; paid: number; back: number }>('select status, paid_paise::int as paid, refunded_paise::int as back from invoices where id = $1', [id])).rows[0]!;
const told = (l: string, payment: string, amount: number, of = account, currency = 'INR') => withoutTenant(db, async (tx) =>
  ((await tx.execute(sql`select payment_received(${newId()}::uuid, ${of}::uuid, ${l}::uuid, ${`plink_told_${payment}`}, ${payment}, ${amount}, ${currency}, 'upi', now()) as ok`)) as unknown as { rows: { ok: boolean }[] }).rows[0]!.ok);
const pay = (invoice: string, amount: number, who = a.ownerId, w = a) => { const id = newId(); return as(who, (tx) => tx.execute(sql`insert into payments (id, workspace_id, invoice_id, amount_paise, currency, method, paid_on, create_hash, created_by)
  values (${id}, ${w.workspaceId}, ${invoice}, ${amount}, 'INR', 'cash', current_date, sha256('x'), ${who})`), w).then(() => id); };

beforeAll(async () => {
  ({ db, pg } = await testDb());
  a = await seedWorkspaceWithOwner(db, 'Alpha');
  b = await seedWorkspaceWithOwner(db, 'Beta');
  viewer = newId();
  client = newId();
  await pg.query(`insert into users (id, email, name) values ($1, 'v@alpha.test', 'V')`, [viewer]);
  await pg.query(`insert into memberships (id, workspace_id, user_id, role) values ($1, $2, $3, 'viewer')`, [newId(), a.workspaceId, viewer]);
  await as(a.ownerId, (tx) => tx.insert(contacts).values({ id: client, workspaceId: a.workspaceId, name: 'Asha', email: 'asha@client.test' }));
  await as(a.ownerId, (tx) => tx.execute(sql`insert into payment_accounts (workspace_id, id, key_id, key_secret, auto_link) values (${a.workspaceId}, ${account}, 'rzp_test_abcdef123', ${sealCredential(key, a.workspaceId, 'shhh')}, true)`));
});
beforeEach(async () => { trouble = 'none'; calls = []; await pg.query(`update payment_links set state = 'closed' where state in ('making', 'open', 'cancelling')`); });

it('seals keys so they open only for their own workspace', () => {
  const sealed = sealCredential(key, a.workspaceId, 'shhh');
  expect(sealed.includes('shhh')).toBe(false);
  expect(openCredential(key, a.workspaceId, sealed)).toBe('shhh');
  expect(() => openCredential(key, b.workspaceId, sealed)).toThrow();
  expect(() => openCredential(Buffer.alloc(32, 1), a.workspaceId, sealed)).toThrow();
  expect(credentialsKey({ NODE_ENV: 'production' })).toBeNull();
  expect(() => credentialsKey({ NODE_ENV: 'production', CREDENTIALS_KEY: 'c2hvcnQ=' })).toThrow(/CREDENTIALS_KEY/);
  const secret = razorpayWebhookSecret(key, account);
  expect(razorpaySigned(secret, Buffer.from('{}'), 'ab')).toBe(false);
});

it('keeps the keys and money to those who may', async () => {
  await refused(as(a.ownerId, (tx) => tx.execute(sql`select key_secret from payment_accounts`)), /permission denied/);
  expect((await as(b.ownerId, (tx) => tx.execute(sql`select id from payment_accounts`), b) as unknown as { rows: unknown[] }).rows).toEqual([]);
  const invoice = await issue();
  await refused(pay(invoice, 100, viewer), /row-level security/);
  await refused(pay(invoice, 100, b.ownerId, b), /foreign key|row-level security|currency/);
  await refused(as(a.ownerId, (tx) => tx.execute(sql`update invoices set paid_paise = 5 where id = ${invoice}`)), /worked out from the payments/);
  await refused(as(a.ownerId, (tx) => tx.execute(sql`insert into payments (id, workspace_id, invoice_id, amount_paise, currency, method, paid_on, created_by)
    values (${newId()}, ${a.workspaceId}, ${invoice}, 100, 'INR', 'razorpay', current_date, ${a.ownerId})`)), /row-level security|ck_payments/);
  await refused(as(a.ownerId, (tx) => tx.execute(sql`select * from payment_link_claim(5)`)), /permission denied/);
  await refused(as(a.ownerId, (tx) => tx.execute(sql`update payment_links set state = 'paid' where invoice_id = ${invoice}`)), /row-level security/);
});

it('makes a link when an invoice is issued, once', async () => {
  const invoice = await issue();
  trouble = 'lost'; // made at Razorpay, but the answer never came
  await run();
  expect((await link(invoice)).state).toBe('making');
  await run();
  const made = await link(invoice);
  expect(made).toMatchObject({ state: 'open', url: expect.stringMatching(/^https:\/\/rzp\.io\//) });
  expect([...kept.values()].filter((l) => l.reference_id === made.id)).toHaveLength(1);
  const doc = (await pg.query<{ d: { payUrl: string; paidPaise: number } }>('select document_json($1, $2, null) as d', [a.workspaceId, invoice])).rows[0]!.d;
  expect(doc).toMatchObject({ payUrl: made.url, paidPaise: 0 });
});

it('counts each payment once, whoever tells it first', async () => {
  const invoice = await issue();
  const l = await link(invoice);
  // Told before our own call to make it came back.
  expect(await told(l.id, 'pay_1', 10_000)).toBe(true);
  expect(await told(l.id, 'pay_1', 10_000)).toBe(true);
  expect(await invoiceNow(invoice)).toEqual({ status: 'paid', paid: 10_000, back: 0 });
  expect(await link(invoice)).toMatchObject({ state: 'paid' });
  expect(await told(l.id, 'pay_2', 10_000, newId())).toBe(false);
  expect(await told(l.id, 'pay_3', 10_000, account, 'USD')).toBe(false);

  // Nobody told us: the worker finds it.
  const second = await issue();
  await run();
  const s = await link(second);
  Object.assign(kept.get(s.id)!, { status: 'paid', payments: [{ payment_id: 'pay_9', amount: '10000', method: 'card', status: 'captured', created_at: 1_797_000_000 }] });
  await run();
  expect(await invoiceNow(second)).toMatchObject({ status: 'paid', paid: 10_000 });
});

it('takes refunds from Razorpay and by hand, never more than was paid', async () => {
  const invoice = await issue();
  await told((await link(invoice)).id, 'pay_r', 10_000);
  const back = (refund: string, amount: number) => withoutTenant(db, (tx) => tx.execute(sql`select payment_refunded(${account}::uuid, 'pay_r', ${refund}, ${amount}, now())`));
  await back('rfnd_1', 4000);
  await back('rfnd_1', 4000);
  expect(await invoiceNow(invoice)).toEqual({ status: 'paid', paid: 10_000, back: 4000 });
  await refused(back('rfnd_2', 7000), /More refunded/);
  const other = await issue();
  const p = await pay(other, 3000);
  await refused(as(a.ownerId, (tx) => tx.execute(sql`insert into payment_refunds (id, workspace_id, payment_id, amount_paise, refunded_on, created_by) values (${newId()}, ${a.workspaceId}, ${p}, 3001, current_date, ${a.ownerId})`)), /More refunded/);
});

it('keeps a refund told before its payment', async () => {
  const invoice = await issue();
  const back = (of: string, refund: string) => withoutTenant(db, (tx) => tx.execute(sql`select payment_refunded(${of}::uuid, 'pay_early', ${refund}, 2500, now())`));
  await back(account, 'rfnd_early');
  await back(account, 'rfnd_early');
  await back(newId(), 'rfnd_other'); // no such account
  await told((await link(invoice)).id, 'pay_early', 10_000);
  await back(account, 'rfnd_early');
  expect(await invoiceNow(invoice)).toEqual({ status: 'paid', paid: 10_000, back: 2500 });
  expect((await pg.query('select 1 from payment_refunds_early')).rows).toEqual([]);
});

const giveUp = (invoice: string) => as(a.ownerId, (tx) => tx.execute(sql`update payment_links set state = 'cancelling', tries = 0, next_at = case when state = 'open' then now() else next_at end where invoice_id = ${invoice} and state in ('making', 'open')`));

it('waits for new keys to cancel a link, however long the old ones are refused', async () => {
  const invoice = await issue();
  await run();
  await giveUp(invoice);
  trouble = 'keys';
  for (let i = 0; i < 12; i++) await run();
  expect((await link(invoice)).state).toBe('cancelling');
  trouble = 'none';
  await run();
  expect((await link(invoice)).state).toBe('closed');
  expect(kept.get((await link(invoice)).id)!.status).toBe('cancelled');
});

it('gives up a link that asks too much, and cancels it at Razorpay', async () => {
  const invoice = await issue();
  await run();
  const { id } = await link(invoice);
  const p = await pay(invoice, 2500);
  expect(await invoiceNow(invoice)).toEqual({ status: 'sent', paid: 2500, back: 0 });
  expect((await link(invoice)).state).toBe('cancelling');
  await run();
  expect((await link(invoice)).state).toBe('closed');
  expect(kept.get(id)!.status).toBe('cancelled');
  await pay(invoice, 7500);
  expect((await invoiceNow(invoice)).status).toBe('paid');
  await as(a.ownerId, (tx) => tx.execute(sql`update payments set deleted_at = now() where id = ${p}`));
  expect(await invoiceNow(invoice)).toEqual({ status: 'sent', paid: 7500, back: 0 });

  // Given up while the worker was making it: found by its reference, then cancelled. Until then the client could pay, so the invoice is not voided.
  const second = await issue();
  trouble = 'lost';
  await run();
  const voids = () => as(a.ownerId, (tx) => tx.execute(sql`update invoices set status = 'void', voided_at = now() where id = ${second}`))
    .then(() => 'ok', (e: { cause?: { constraint?: string } }) => e.cause?.constraint);
  expect(await voids()).toBe('invoices_void_link');
  await giveUp(second);
  expect(await voids()).toBe('invoices_void_link');
  await run();
  expect(await voids()).toBe('ok');
  const gone = await link(second);
  expect(gone.state).toBe('closed');
  expect(kept.get(gone.id)!.status).toBe('cancelled');
  // Paid in that moment all the same: the money is noted.
  expect(await told(gone.id, 'pay_late', 10_000)).toBe(true);
  expect(await invoiceNow(second)).toMatchObject({ status: 'void', paid: 10_000 });
});

it('says why when a link cannot be made, and tries again when Razorpay is away', async () => {
  const invoice = await issue();
  trouble = 'keys';
  await run();
  expect((await pg.query('select refused from payment_accounts')).rows).toEqual([{ refused: true }]);
  trouble = 'refuse';
  await run();
  expect(await link(invoice)).toMatchObject({ state: 'failed', error: 'amount exceeds maximum amount allowed' });
  expect((await pg.query('select refused from payment_accounts')).rows).toEqual([{ refused: false }]);
  const second = await issue();
  trouble = 'down';
  for (let i = 0; i < 9; i++) await run();
  // Nobody knows whether one was made, so it is not forgotten: once there is an answer it is closed.
  for (let i = 0; i < 9; i++) await run();
  expect((await link(second)).state).toBe('cancelling');
  trouble = 'none';
  await run();
  expect((await link(second)).state).toBe('closed');
});

it('does not blame new keys for a refusal of the old ones', async () => {
  const invoice = await issue();
  await pg.query('update payment_links set next_at = now()');
  await runPaymentLinks(db, key, (async () => {
    await pg.query('update payment_accounts set key_secret = $1', [sealCredential(key, a.workspaceId, 'shhh')]);
    return new Response('{}', { status: 401 });
  }) as unknown as typeof fetch);
  expect((await pg.query('select refused from payment_accounts')).rows).toEqual([{ refused: false }]);
  expect(await runPaymentLinks(db, key, go)).toBeGreaterThan(0); // asked again at once, with the new keys
  expect((await link(invoice)).state).toBe('open');
});

it('cancels a link that a worker made late, after it was given up', async () => {
  const invoice = await issue();
  const { id } = await link(invoice);
  // Only this one is due: a worker takes ten at a time, and the other tests left some.
  await pg.query("update payment_links set next_at = now() + interval '1 day' where id <> $1", [id]);
  const again = async () => { await pg.query('update payment_links set next_at = now() where id = $1', [id]); await runPaymentLinks(db, key, go); };
  // The worker stands still before it asks for the link; it is given up, and another worker finds nothing to cancel.
  let still = true;
  // Looked at afterwards: a test that fails in here would only look like trouble with Razorpay.
  let meanwhile: { state: string; asked: Record<string, unknown> } | null = null;
  await runPaymentLinks(db, key, (async (input: string, init: RequestInit) => {
    if (still && init.method === 'POST' && (JSON.parse(String(init.body)) as { reference_id: string }).reference_id === id) {
      still = false;
      await giveUp(invoice);
      await again();
      meanwhile = { state: (await link(invoice)).state, asked: { ...asked.get(id)! } };
    }
    return go(input, init);
  }) as unknown as typeof fetch);
  expect(meanwhile).toMatchObject({ state: 'closed', asked: { description: 'Not in use' } });
  expect(meanwhile!.asked).not.toHaveProperty('customer');
  // The slow worker asked last, for the client; what used the reference up named nobody.
  expect(asked.get(id)!.customer).toBeDefined();
  // The second worker used the reference up, so Razorpay refuses the first one.
  expect([(await link(invoice)).state, kept.get(id)!.status]).toEqual(['closed', 'cancelled']);
});

it('keeps a link Razorpay did not confirm as cancelled in the way of voiding, until it does', async () => {
  const invoice = await issue();
  await run();
  const { id } = await link(invoice);
  await pg.query("update payment_links set next_at = now() + interval '1 day' where id <> $1", [id]);
  const again = async () => { await pg.query('update payment_links set next_at = now() where id = $1', [id]); await runPaymentLinks(db, key, go); return (await link(invoice)).state; };
  const voids = () => as(a.ownerId, (tx) => tx.execute(sql`update invoices set status = 'void', voided_at = now() where id = ${invoice}`))
    .then(() => 'ok', (e: { cause?: { constraint?: string } }) => e.cause?.constraint);
  const { rows: [had] } = await pg.query<{ id: string; key_secret: Uint8Array }>('select id, key_secret from payment_accounts');
  const connect = (as_: string) => pg.query('update payment_accounts set id = $1, closing = false, refused = false, disconnected_at = null, key_secret = $2', [as_, had!.key_secret]);
  // Disconnected, and Razorpay refuses the keys for good.
  await pg.query('update payment_accounts set closing = true');
  await pg.query("update payment_links set state = 'cancelling', tries = 8 where id = $1", [id]);
  trouble = 'keys';
  expect(await again()).toBe('stuck');
  trouble = 'none';
  expect((await link(invoice)).error).toContain('Connect the Razorpay account it was made in again');
  expect(await voids()).toBe('invoices_void_link');
  await runPaymentLinks(db, key, go); // forgets the keys

  // Another account does not know the link: that says nothing about whether it can be paid.
  const real = kept.get(id)!;
  kept.delete(id);
  await connect(newId());
  expect([await again(), await voids()]).toEqual(['stuck', 'invoices_void_link']);
  // Nor does it make one there, where only our own reference was known.
  await pg.query("update payment_links set provider_id = null, state = 'cancelling', error = null where id = $1", [id]);
  calls = [];
  expect(await again()).toBe('stuck');
  expect(calls.filter((c) => c.startsWith('POST'))).toEqual([]);

  // Nor does it count when someone used our reference there, paid or not.
  kept.set(id, { ...real, id: 'plink_theirs', notes: { mark: 'x' }, status: 'paid', payments: [{ payment_id: 'pay_theirs', amount: 10_000, method: 'upi', status: 'captured' }] });
  await pg.query("update payment_links set state = 'cancelling', error = null where id = $1", [id]);
  expect([await again(), await invoiceNow(invoice)]).toEqual(['stuck', { status: 'sent', paid: 0, back: 0 }]);
  // One of ours does, though its id never reached us.
  kept.set(id, real);
  await pg.query("update payment_links set state = 'cancelling', error = null where id = $1", [id]);
  const before = real.status;
  // Also after the server got another key to seal with, and the account was connected again.
  const other = Buffer.alloc(32, 7);
  await pg.query('update payment_accounts set key_secret = $1', [sealCredential(other, a.workspaceId, 'shhh')]);
  await pg.query('update payment_links set next_at = now() where id = $1', [id]);
  await runPaymentLinks(db, other, go);
  expect([(await link(invoice)).state, real.status]).toEqual(['closed', 'cancelled']);
  await pg.query('update payment_accounts set key_secret = $1', [had!.key_secret]);
  real.status = before;
  await pg.query("update payment_links set state = 'cancelling' where id = $1", [id]);

  // The same account once more: found, and cancelled.
  await pg.query('update payment_links set provider_id = $2 where id = $1', [id, real.id]);
  kept.set(id, real);
  await pg.query('update payment_accounts set closing = true');
  await runPaymentLinks(db, key, go);
  await connect(had!.id);
  expect([await again(), real.status, await voids()]).toEqual(['closed', 'cancelled', 'ok']);

  // An answer with the keys of before says nothing once others are connected.
  const late = await issue();
  await run();
  const slow = await link(late);
  await pg.query("update payment_links set state = 'cancelling' where id = $1", [slow.id]);
  for (const said of ['lost', 'failed']) {
    await pg.query("select payment_link_done(id, lease, 'rzp_test_another99', '\\x00', $2, null, null, null) from payment_links where id = $1", [slow.id, said]);
    expect((await link(late)).state).toBe('cancelling');
  }
  // Keys it brought along that this server can no longer open give way to those connected now.
  await pg.query("update payment_links set key_id = 'rzp_test_another99', key_secret = decode(repeat('ab', 40), 'hex'), tries = 8, next_at = now() where id = $1", [slow.id]);
  for (let i = 0; i < 2; i++) { await pg.query('update payment_links set next_at = now() where id = $1', [slow.id]); await runPaymentLinks(db, key, go); }
  expect([(await link(late)).state, kept.get(slow.id)!.status]).toEqual(['closed', 'cancelled']);
  kept.get(slow.id)!.status = 'created';
  // One left alone is tried once more a day, while there are keys that work.
  await pg.query("update payment_links set state = 'stuck', error = 'x', next_at = now() + interval '1 hour' where id = $1", [slow.id]);
  await runPaymentLinks(db, key, go);
  expect((await link(late)).state).toBe('stuck');
  await pg.query('update payment_links set next_at = now() where id = $1', [slow.id]);
  for (let i = 0; i < 2; i++) await runPaymentLinks(db, key, go);
  expect([(await link(late)).state, kept.get(slow.id)!.status]).toEqual(['closed', 'cancelled']);

  // Paid at Razorpay while it was stuck: noted, whoever tells us.
  const paid = await issue();
  await run();
  const l = await link(paid);
  await pg.query("update payment_links set state = 'stuck', error = 'x' where id = $1", [l.id]);
  await expect(as(a.ownerId, (tx) => tx.execute(sql`insert into payment_links (id, workspace_id, invoice_id, amount_paise, currency, created_by) values (${newId()}, ${a.workspaceId}, ${paid}, 100, 'INR', ${a.ownerId})`)))
    .rejects.toMatchObject({ cause: { constraint: 'payment_links_last_open' } });
  expect(await told(l.id, 'pay_stuck', 10_000)).toBe(true);
  expect([(await link(paid)).state, await invoiceNow(paid)]).toEqual(['paid', { status: 'paid', paid: 10_000, back: 0 }]);
});

it('gives up a refused link at once only when nobody asked for it before', async () => {
  const invoice = await issue();
  const { id } = await link(invoice);
  await pg.query("update payment_links set next_at = now() + interval '1 day' where id <> $1", [id]);
  const again = async () => { await pg.query('update payment_links set next_at = now() where id = $1', [id]); await runPaymentLinks(db, key, go); return (await link(invoice)).state; };
  // No answer: Razorpay may still be making it.
  trouble = 'down';
  expect(await again()).toBe('making');
  trouble = 'refuse';
  expect(await again()).toBe('cancelling');
  for (let i = 0; i < 8; i++) expect(await again()).toBe('cancelling');
  expect(await again()).toBe('stuck');
  trouble = 'none';
  // The first request comes through after all.
  await pg.query("select payment_link_done($1, 1, 'rzp_test_abcdef123', (select key_secret from payment_accounts), 'made', 'plink_slow', 'https://rzp.io/i/late', null)", [id]);
  expect((await link(invoice)).state).toBe('cancelling');
  kept.set(id, { id: 'plink_slow', short_url: 'https://rzp.io/i/late', status: 'created', payments: null, reference_id: id, amount: 10_000 });
  expect([await again(), kept.get(id)!.status]).toEqual(['closed', 'cancelled']);
});

it('leaves nothing to pay when the keys are forgotten while a worker stands still', async () => {
  for (const refuses of [true, false]) {
    const invoice = await issue();
    const { id } = await link(invoice);
    await pg.query("update payment_links set next_at = now() + interval '1 day' where id <> $1", [id]);
    const sealed = (await pg.query<{ key_secret: Uint8Array }>('select key_secret from payment_accounts')).rows[0]!.key_secret;
    let still = true;
    let forgotten: unknown;
    await runPaymentLinks(db, key, (async (input: string, init: RequestInit) => {
      if (still && init.method === 'POST') {
        still = false;
        await pg.query('update payment_accounts set closing = true');
        for (let i = 0; i < 3; i++) { await pg.query('update payment_links set next_at = now() where id = $1', [id]); await runPaymentLinks(db, key, go); }
        forgotten = (await pg.query('select key_secret from payment_accounts')).rows; // looked at below: the worker takes what is thrown in here for a call that failed
        if (!refuses) kept.delete(id); // even if Razorpay took the same reference again
      }
      return go(input, init);
    }) as unknown as typeof fetch);
    expect(forgotten).toEqual([{ key_secret: null }]);
    if (!refuses) {
      // Cancelled with the keys it was made with, however often Razorpay does not answer.
      const again = async () => { await pg.query('update payment_links set next_at = now() where id = $1', [id]); await runPaymentLinks(db, key, go); };
      const keys = async () => (await pg.query<{ kept: boolean }>('select key_secret is not null as kept from payment_links where id = $1', [id])).rows[0]!.kept;
      trouble = 'down';
      await again();
      await again();
      expect([(await link(invoice)).state, kept.get(id)!.status, await keys()]).toEqual(['cancelling', 'created', true]);
      trouble = 'none';
      await again();
      expect(await keys()).toBe(false);
    }
    expect([(await link(invoice)).state, kept.get(id)!.status]).toEqual(['closed', 'cancelled']);
    await pg.query('update payment_accounts set key_secret = $1, closing = false, disconnected_at = null', [sealed]);
  }
});

it('cancels the links of a connection that was replaced, and takes no word on them but Razorpay’s own', async () => {
  const [unpaid, paid] = [await issue(), await issue()];
  await run();
  const [l1, l2] = [await link(unpaid), await link(paid)];
  await pg.query('update payment_accounts set closing = true');
  const next = newId();
  await pg.query('update payment_accounts set id = $1, closing = false', [next]);
  const keys = async () => (await pg.query<{ n: number }>("select count(*)::int as n from payment_links where key_secret is not null and state = 'cancelling'")).rows[0]!.n;
  expect(await keys()).toBe(2);
  // Whoever knew the old secret cannot stop the cancelling.
  await withoutTenant(db, (tx) => tx.execute(sql`select payment_link_look(${account}::uuid, ${l1.id}::uuid, ${kept.get(l1.id)!.id})`));
  expect([await invoiceNow(unpaid), (await link(unpaid)).state]).toEqual([{ status: 'sent', paid: 0, back: 0 }, 'cancelling']);
  Object.assign(kept.get(l2.id)!, { status: 'paid', payments: [{ payment_id: 'pay_true', amount: '10000', method: 'upi', status: 'captured', created_at: 1_797_000_000 }] });
  await run();
  expect([(await link(unpaid)).state, kept.get(l1.id)!.status, (await invoiceNow(paid)).status, await keys()]).toEqual(['closed', 'cancelled', 'paid', 0]);

  // Nor does an old connection speak of money given back. The one there is now does, as it is the same Razorpay account.
  const said = async (of: string, refund: string, amount: number, onItsWay: string[] = []) =>
    ((await withoutTenant(db, (tx) => tx.execute(sql`select payment_refunded(${of}::uuid, 'pay_true', ${refund}, ${amount}, now(), ${JSON.stringify(onItsWay)}::jsonb) as ok`))) as unknown as { rows: { ok: boolean | null }[] }).rows[0]!.ok;
  const back = (of: string, refund: string, amount: number) => said(of, refund, amount);
  await back(account, 'rfnd_forged', 10_000);
  await back(account, 'rfnd_forged_early', 10_000);
  expect([(await invoiceNow(paid)).back, (await pg.query('select 1 from payment_refunds_early')).rows.length]).toEqual([0, 0]);
  await back(next, 'rfnd_true', 1000);
  expect((await invoiceNow(paid)).back).toBe(1000);
  // Written down by hand with its id, before or after it is told: one refund. Another of the same amount is another.
  const payment = (await pg.query<{ id: string }>("select id from payments where provider_id = 'pay_true'")).rows[0]!.id;
  const byHand = (refund: string | null) => as(a.ownerId, (tx) => tx.execute(sql`insert into payment_refunds (id, workspace_id, payment_id, amount_paise, provider_id, refunded_on, created_by)
    values (${newId()}, ${a.workspaceId}, ${payment}, 2000, ${refund}, current_date, ${a.ownerId})`)).then(() => 'ok', (e: { cause?: { code?: string } }) => e.cause?.code);
  expect(await byHand('rfnd_by_hand')).toBe('ok');
  // Before Razorpay's word counts, what was written down is looked up there.
  const unsure = async (of: string, refund: string) => ((await withoutTenant(db, (tx) => tx.execute(sql`select * from payment_refunds_unsure(${of}::uuid, 'pay_true', ${refund})`))) as unknown as { rows: { refund: string; of: string }[] }).rows;
  const idOf = async (refund: string) => (await pg.query<{ id: string }>('select id from payment_refunds where provider_id = $1', [refund])).rows[0]?.id ?? newId();
  const checkedAll = (of: string, rows: { id: string; amount: number | null; sure: boolean }[]) => withoutTenant(db, (tx) => tx.execute(sql`select payment_refunds_checked(${of}::uuid, ${JSON.stringify(rows)}::jsonb)`));
  const checked = async (of: string, refund: string, amount: number | null, sure = true) => checkedAll(of, [{ id: await idOf(refund), amount, sure }]);
  expect(await said(next, 'rfnd_by_hand', 2000)).toBeNull();
  expect([await unsure(next, 'rfnd_by_hand'), await unsure(account, 'rfnd_by_hand')]).toEqual([[{ id: await idOf('rfnd_by_hand'), refund: 'rfnd_by_hand', of: 'pay_true' }], []]);
  await checked(account, 'rfnd_by_hand', null); // an earlier connection
  await checked(next, 'rfnd_by_hand', 2000);
  for (let i = 0; i < 2; i++) expect(await said(next, 'rfnd_by_hand', 2000)).toBe(true);
  expect((await invoiceNow(paid)).back).toBe(3000);
  await checked(next, 'rfnd_by_hand', null); // confirmed once, it stays
  // A slip in the id: the true one takes its place, or the same money would count twice.
  expect(await byHand('rfnd_slip')).toBe('ok');
  expect(await said(next, 'rfnd_meant', 2000)).toBeNull();
  await checked(next, 'rfnd_slip', null);
  expect((await invoiceNow(paid)).back).toBe(3000);
  await back(next, 'rfnd_meant', 500);
  // A slip in the amount.
  expect(await byHand('rfnd_less')).toBe('ok');
  await checked(next, 'rfnd_less', 1500);
  expect((await invoiceNow(paid)).back).toBe(5000);
  // Money still on its way: it counts, does not hold up the others, and is looked at again.
  expect(await byHand('rfnd_slow')).toBe('ok');
  await checked(next, 'rfnd_slow', 2000, false);
  expect((await unsure(next, '')).map((r) => r.refund)).toEqual(['rfnd_slow']);
  expect([await said(next, 'rfnd_quick', 100), await said(next, 'rfnd_quick', 100, ['rfnd_slow'])]).toEqual([null, true]);
  await checked(next, 'rfnd_slow', null); // it failed in the end
  expect((await invoiceNow(paid)).back).toBe(5100);
  // Two whose amounts were mixed up: either alone would be more than was paid.
  await pg.query("delete from payment_refunds where provider_id <> 'rfnd_by_hand'");
  await pg.query("update payment_refunds set amount_paise = 1000, verified = false where provider_id = 'rfnd_by_hand'");
  await pg.query(`insert into payment_refunds (id, workspace_id, payment_id, amount_paise, provider_id, refunded_on) values ($1, $2, $3, 9000, 'rfnd_mixed', current_date)`, [newId(), a.workspaceId, payment]);
  const mixed = [{ id: await idOf('rfnd_by_hand'), amount: 9000, sure: true }, { id: await idOf('rfnd_mixed'), amount: 1000, sure: true }];
  await checkedAll(next, mixed);
  expect([(await invoiceNow(paid)).back, (await pg.query("select amount_paise::int as n from payment_refunds where provider_id = 'rfnd_by_hand'")).rows]).toEqual([10_000, [{ n: 9000 }]]);
  // Written down anew after it was removed: an answer to the first one says nothing about it.
  await pg.query('delete from payment_refunds');
  expect(await byHand('rfnd_again')).toBe('ok');
  const removed = await idOf('rfnd_again');
  for (const amount of [null, null, 700]) {
    await checkedAll(next, [{ id: removed, amount, sure: true }]);
    if (!(await pg.query("select 1 from payment_refunds where provider_id = 'rfnd_again'")).rows.length) expect(await byHand('rfnd_again')).toBe('ok');
  }
  expect((await invoiceNow(paid)).back).toBe(2000);
  await pg.query('delete from payment_refunds');
  await back(next, 'rfnd_alike', 2000);
  expect((await invoiceNow(paid)).back).toBe(2000);
  expect([await byHand('rfnd_alike'), await byHand(null)]).toEqual(['23505', '42501']);
  await pg.query('update payment_accounts set id = $1', [account]);
  expect(await as(a.ownerId, (tx) => tx.execute(sql`insert into payment_refunds (id, workspace_id, payment_id, amount_paise, refunded_on, created_by) values (${newId()}, ${a.workspaceId}, ${payment}, 1, current_date, ${a.ownerId})`)).then(() => 'ok', (e: { cause?: { code?: string } }) => e.cause?.code)).toBe('42501');
});

it('voids nothing for a refund Razorpay may still deny, and puts one right on an invoice that was voided before', async () => {
  const invoice = await issue();
  await run();
  const { id } = await link(invoice);
  const voids = () => as(a.ownerId, (tx) => tx.execute(sql`update invoices set status = 'void', voided_at = now(), paid_at = null where id = ${invoice}`))
    .then(() => 'ok', (e: { cause?: { constraint?: string } }) => e.cause?.constraint);
  expect(await told(id, 'pay_voided', 10_000)).toBe(true);
  const next = newId();
  await pg.query('update payment_accounts set id = $1', [next]);
  await as(a.ownerId, (tx) => tx.execute(sql`insert into payment_refunds (id, workspace_id, payment_id, amount_paise, provider_id, refunded_on, created_by)
    select ${newId()}, ${a.workspaceId}, p.id, 10000, 'rfnd_wrong', current_date, ${a.ownerId} from payments p where p.provider_id = 'pay_voided'`));
  expect(await voids()).toBe('invoices_void_unconfirmed');
  await pg.query("update payment_refunds set verified = true where provider_id = 'rfnd_wrong'");
  expect(await voids()).toBe('ok');
  // As when it was written down only after the invoice was voided.
  await pg.query("update payment_refunds set verified = false where provider_id = 'rfnd_wrong'");
  await withoutTenant(db, (tx) => tx.execute(sql`select payment_refunds_checked(${next}::uuid, (select jsonb_agg(jsonb_build_object('id', x.id)) from payment_refunds_unsure(${next}::uuid, 'pay_voided', '') x))`));
  expect(await invoiceNow(invoice)).toEqual({ status: 'void', paid: 10_000, back: 0 });
  expect((await pg.query("select 1 from audit_logs where action = 'invoice.refund_corrected' and entity_id = $1", [invoice])).rows).toHaveLength(1);
  await pg.query('update payment_accounts set id = $1', [account]);
});

it('closes a link only when Razorpay itself says it is closed', async () => {
  const invoice = await issue();
  await run();
  const { id } = await link(invoice);
  const there = kept.get(id)!;
  const look = (provider: string) => withoutTenant(db, (tx) => tx.execute(sql`select payment_link_look(${account}::uuid, ${id}::uuid, ${provider})`));
  const due = async () => (await pg.query<{ due: boolean }>('select next_at <= now() as due from payment_links where id = $1', [id])).rows[0]!.due;
  await look('plink_another');
  expect(await due()).toBe(false);
  // Given up, and someone who knows the secret says it is cancelled: the worker still cancels it.
  await as(a.ownerId, (tx) => tx.execute(sql`update payment_links set state = 'cancelling' where id = ${id}`));
  await pg.query("update payment_links set next_at = now() + interval '1 hour' where id = $1", [id]);
  await look(there.id);
  expect([await due(), (await link(invoice)).state, there.status]).toEqual([true, 'cancelling', 'created']);
  await runPaymentLinks(db, key, go);
  expect([(await link(invoice)).state, there.status]).toEqual(['closed', 'cancelled']);
});

it('looks for a link to be cancelled a day longer when Razorpay refuses to make it', async () => {
  const invoice = await issue();
  const { id } = await link(invoice);
  await pg.query("update payment_links set next_at = now() + interval '1 day' where id <> $1", [id]);
  // Asked for once, with no answer yet; then it is given up.
  await pg.query("update payment_links set lease = 1, state = 'cancelling' where id = $1", [id]);
  trouble = 'refuse';
  await run();
  expect((await link(invoice)).state).toBe('cancelling');
  // The first request arrives after all.
  kept.set(id, { ...kept.values().next().value!, id: 'plink_late', reference_id: id, status: 'created', payments: null });
  trouble = 'none';
  for (let i = 0; i < 2; i++) await run();
  expect([(await link(invoice)).state, kept.get(id)!.status]).toEqual(['closed', 'cancelled']);
  // Not for ever. Nobody said that the first request made nothing, so it is not called closed.
  const never = await issue();
  const l = await link(never);
  await pg.query("update payment_links set lease = 1, state = 'cancelling', tries = 8 where id = $1", [l.id]);
  trouble = 'refuse';
  await run();
  trouble = 'none';
  expect((await link(never)).state).toBe('stuck');
});

it('asks for no link once its turn is over', async () => {
  const invoice = await issue();
  const { id } = await link(invoice);
  await pg.query("update payment_links set next_at = now() + interval '1 day' where id <> $1", [id]);
  // It stands still between taking the link in hand and asking for it.
  const clock = vi.spyOn(Date, 'now');
  const start = Date.now();
  let n = 0;
  clock.mockImplementation(() => start + n++ * 90_000);
  try { await runPaymentLinks(db, key, go); } finally { clock.mockRestore(); }
  expect([kept.has(id), (await link(invoice)).state]).toEqual([false, 'making']);
  await run();
  expect([kept.has(id), (await link(invoice)).state]).toEqual([true, 'open']);
});

it('takes no word of an old connection on a link that nobody could cancel, only of the present one', async () => {
  const invoice = await issue();
  await run();
  const l = await link(invoice);
  const at = kept.get(l.id)!.id;
  await pg.query("update payment_links set state = 'failed', error = 'Razorpay refused the keys' where id = $1", [l.id]);
  const next = newId();
  await pg.query('update payment_accounts set id = $1', [next]);
  const say = (of: string, provider: string) => withoutTenant(db, (tx) => tx.execute(sql`select payment_received(${newId()}::uuid, ${of}::uuid, ${l.id}::uuid, ${provider}, 'pay_failed', 10000, 'INR', 'upi', now())`));
  await say(newId(), at);
  await say(next, 'plink_of_another_account');
  expect(await invoiceNow(invoice)).toEqual({ status: 'sent', paid: 0, back: 0 });
  await say(next, at);
  expect(await invoiceNow(invoice)).toEqual({ status: 'paid', paid: 10_000, back: 0 });
  await pg.query('update payment_accounts set id = $1', [account]);
});

it('keeps the present keys until a late link is cancelled whose own keys were revoked', async () => {
  const invoice = await issue();
  await run();
  const { id } = await link(invoice);
  await pg.query("update payment_links set state = 'cancelling', key_id = 'rzp_test_revoked99', key_secret = $2 where id = $1", [id, sealCredential(key, a.workspaceId, 'revoked')]);
  await pg.query('update payment_accounts set closing = true');
  const withOld = (async (input: string, init: RequestInit) => ((init.headers as Record<string, string>).authorization === `Basic ${Buffer.from('rzp_test_revoked99:revoked').toString('base64')}`
    ? new Response('{}', { status: 401 }) : go(input, init))) as unknown as typeof fetch;
  for (let i = 0; i < 3; i++) { await pg.query('update payment_links set next_at = now() where id = $1', [id]); await runPaymentLinks(db, key, withOld); }
  expect([(await link(invoice)).state, kept.get(id)!.status]).toEqual(['closed', 'cancelled']);
  expect((await pg.query('select key_secret from payment_accounts')).rows).toEqual([{ key_secret: null }]);
  await pg.query('update payment_accounts set key_secret = $1, closing = false, disconnected_at = null', [sealCredential(key, a.workspaceId, 'shhh')]);
});

it('holds amounts and states to what they can be', async () => {
  const invoice = await issue();
  const add = (set: Record<string, unknown>, rule: RegExp) => {
    const row: Record<string, unknown> = { id: newId(), workspace_id: a.workspaceId, invoice_id: invoice, amount_paise: 100, currency: 'INR', method: 'cash', paid_on: '2026-12-01', create_hash: Buffer.alloc(32), created_by: a.ownerId, ...set };
    return refused(pg.query(`insert into payments (${Object.keys(row).join(', ')}) values (${Object.keys(row).map((_, i) => `$${i + 1}`).join(', ')})`, Object.values(row)), rule);
  };
  await add({ amount_paise: 0 }, /payments_amount_paise_check/);
  await add({ method: 'shells' }, /payments_method_check/);
  await add({ method: 'razorpay' }, /ck_payments_/);
  await add({ create_hash: null }, /ck_payments_manual/);
  const { id } = await link(invoice);
  for (const [bad, rule] of [["state = 'open', url = null", /ck_payment_links_open/], ["state = 'lost'", /payment_links_state_check/], ['amount_paise = 0', /payment_links_amount_paise_check/], ["url = 'http://x.test'", /payment_links_url_check/]] as const) {
    await refused(pg.query(`update payment_links set ${bad} where id = $1`, [id]), rule);
  }
  await refused(pg.query('update payment_accounts set key_secret = null'), /ck_payment_accounts_disconnected/);
});

it('counts a payment on a link whose making was never answered', async () => {
  const invoice = await issue();
  trouble = 'lost';
  await run();
  Object.assign(kept.get((await link(invoice)).id)!, { status: 'paid', payments: [{ payment_id: 'pay_lost', amount: '10000', method: 'upi', status: 'captured', created_at: 1_797_000_000 }] });
  await run();
  expect(await invoiceNow(invoice)).toMatchObject({ status: 'paid', paid: 10_000 });
});

it('takes no word on payments from a person signed in', async () => {
  const invoice = await issue();
  const { id } = await link(invoice);
  await as(a.ownerId, (tx) => tx.execute(sql`select payment_received(${newId()}::uuid, ${account}::uuid, ${id}::uuid, 'plink_x', 'pay_x', 10000, 'INR', 'upi', now()), payment_link_look(${account}::uuid, ${id}::uuid, 'plink_x'), payment_refunds_checked(${account}::uuid, '[]')`));
  expect([await invoiceNow(invoice), (await link(invoice)).state]).toEqual([{ status: 'sent', paid: 0, back: 0 }, 'making']);
});

it('makes no link for an account being disconnected, and cancels those of a deleted workspace', async () => {
  const invoice = await issue();
  await run();
  const closing = (on: boolean) => pg.query('update payment_accounts set closing = $1', [on]);
  await closing(true);
  await refused(as(a.ownerId, (tx) => tx.execute(sql`insert into payment_links (id, workspace_id, invoice_id, amount_paise, currency, created_by)
    values (${newId()}, ${a.workspaceId}, ${invoice}, 100, 'INR', ${a.ownerId})`)), /not connected/);
  expect(await link(await issue())).toBeUndefined(); // issued all the same
  await closing(false);
  await pg.query('update workspaces set deleted_at = now() where id = $1', [a.workspaceId]);
  await run();
  expect((await link(invoice)).state).toBe('closed');
  expect((await pg.query('select closing from payment_accounts')).rows).toEqual([{ closing: true }]);
  await pg.query('update workspaces set deleted_at = null where id = $1', [a.workspaceId]);
  await closing(false);
});

it('forgets the keys only after the open links are cancelled', async () => {
  const invoice = await issue();
  await run();
  await as(a.ownerId, (tx) => tx.execute(sql`update payment_accounts set closing = true`));
  trouble = 'down';
  for (let i = 0; i < 10; i++) await run();
  expect((await pg.query('select 1 from payment_accounts')).rows).toHaveLength(1);
  trouble = 'none';
  await run();
  await run();
  expect((await link(invoice)).state).toBe('closed');
  expect((await pg.query('select key_secret, closing, disconnected_at is not null as gone from payment_accounts')).rows).toEqual([{ key_secret: null, closing: true, gone: true }]);
  // Paid or refunded all the same: it still finds its invoice.
  expect(await told((await link(invoice)).id, 'pay_after', 10_000)).toBe(true);
  await withoutTenant(db, (tx) => tx.execute(sql`select payment_refunded(${account}::uuid, 'pay_after', 'rfnd_after', 1000, now())`));
  expect(await invoiceNow(invoice)).toEqual({ status: 'paid', paid: 10_000, back: 1000 });
});
