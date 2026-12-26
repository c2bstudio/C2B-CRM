import { sql } from 'drizzle-orm';
import { newId } from './ids.js';
import { razorpayCall, type RazorpayAnswer } from './razorpay.js';
import { asJobRunner, type Db, type Tx } from './tenant.js';

/** Our own Razorpay account, which customers pay for the product. Not to be mixed up with the accounts they connect for their invoices. */
export interface BillingKeys { keyId: string; secret: string; webhookSecret: string }
export function billingKeys(env: NodeJS.ProcessEnv = process.env): BillingKeys | null {
  const [keyId, secret, webhookSecret] = ['BILLING_RAZORPAY_KEY_ID', 'BILLING_RAZORPAY_KEY_SECRET', 'BILLING_RAZORPAY_WEBHOOK_SECRET'].map((k) => env[k]?.trim());
  if (!keyId && !secret && !webhookSecret) return null;
  if (!keyId || !secret || !webhookSecret) throw new Error('Invalid environment: set all three of BILLING_RAZORPAY_KEY_ID, BILLING_RAZORPAY_KEY_SECRET and BILLING_RAZORPAY_WEBHOOK_SECRET, or none');
  return { keyId, secret, webhookSecret };
}

/** Who our invoices are from. Kept on each payment, so a later change does not rewrite old invoices. */
export interface BillingSeller { name?: string; gstin?: string; address?: string }
export function billingSeller(env: NodeJS.ProcessEnv = process.env): BillingSeller {
  const [name, gstin, address] = ['BILLING_SELLER_NAME', 'BILLING_SELLER_GSTIN', 'BILLING_SELLER_ADDRESS'].map((k) => env[k]?.trim() || undefined);
  return { name, gstin, address };
}

/** Runs one transaction: withoutTenant in the API, asJobRunner in the worker. */
export type Run = <T>(fn: (tx: Tx) => Promise<T>) => Promise<T>;
type Status = 'made' | 'active' | 'past_due' | 'ended';
/** Razorpay's words for a subscription. One that is halted has used up its retries: it is cancelled, and the customer subscribes again. */
const STATUS: Record<string, Status> = {
  created: 'made', authenticated: 'made', active: 'active', pending: 'past_due', paused: 'past_due', halted: 'ended', cancelled: 'ended', completed: 'ended', expired: 'ended',
};
const first = <T>(res: unknown): T | undefined => (res as { rows: T[] }).rows[0];
const time = (seconds: unknown): string | null => (typeof seconds === 'number' && seconds > 0 ? new Date(seconds * 1000).toISOString() : null);

export const gatewayId = (v: unknown): string | null => (typeof v === 'string' && /^[A-Za-z0-9_]{1,100}$/.test(v) ? v : null);

export class BillingTrouble extends Error {}
/** A call that must be answered with 200. */
async function ask(keys: BillingKeys, go: typeof fetch, method: 'GET' | 'POST', path: string, body?: object): Promise<RazorpayAnswer['body']> {
  const a = await razorpayCall(keys.keyId, keys.secret, method, path, body, go);
  if (a.status !== 200) throw new BillingTrouble(`Razorpay answered ${a.status}`);
  return a.body;
}

interface Invoice { payment_id?: string | null; amount_paid?: number; currency?: string; paid_at?: number | null; billing_end?: number | null; status?: string }
/** Until when a subscription that is over is paid for, or null: it can be paid in the very moment someone drops it. */
async function paidUntil(keys: BillingKeys, go: typeof fetch, paid: Invoice[]): Promise<string | null> {
  const ahead = paid.filter((x) => (x.billing_end ?? 0) * 1000 > Date.now()).sort((x, y) => y.billing_end! - x.billing_end!);
  for (const i of ahead) {
    const p = await ask(keys, go, 'GET', `payments/${encodeURIComponent(i.payment_id!)}`);
    if (Number(p.amount_refunded ?? 0) < i.amount_paid!) return time(i.billing_end);
  }
  return null;
}
/** Reads a subscription and what was paid for it from Razorpay, and stores that. False when it is not one of ours. */
export async function syncSubscription(run: Run, keys: BillingKeys, id: string, gatewayId: string, go: typeof fetch = fetch): Promise<boolean> {
  const path = `subscriptions/${encodeURIComponent(gatewayId)}`;
  const seen = first<{ t: string }>(await run((tx) => tx.execute(sql`select now()::text as t`)))!.t;
  const s = await ask(keys, go, 'GET', path);
  if ((s.notes as { subscription_id?: unknown } | undefined)?.subscription_id !== id) return false;
  const said = STATUS[String(s.status)];
  if (!said) throw new BillingTrouble('Razorpay said something new about a subscription');
  if (s.status === 'halted') {
    const a = await razorpayCall(keys.keyId, keys.secret, 'POST', `${path}/cancel`, { cancel_at_cycle_end: false }, go);
    if (a.status !== 200 && a.status !== 400) throw new BillingTrouble(`Razorpay answered ${a.status}`);
  }
  const all: Invoice[] = [];
  for (let more = said !== 'made'; more;) {
    const items = ((await ask(keys, go, 'GET', `invoices?subscription_id=${encodeURIComponent(gatewayId)}&count=100&skip=${all.length}`)).items as Invoice[] | undefined) ?? [];
    all.push(...items);
    more = items.length === 100;
  }
  // Oldest first, so the numbers follow the days.
  const paid = all.filter((x) => x.status === 'paid' && x.payment_id && x.amount_paid).sort((x, y) => (x.paid_at ?? 0) - (y.paid_at ?? 0));
  // A first payment that failed buys nothing, and takes the place of nothing.
  const status = said === 'ended' || paid.length ? said : 'made';
  const kept = status === 'ended' ? await paidUntil(keys, go, paid) : null;
  const known = await run(async (tx) => {
    const plan = first<{ plan: string; period: string }>(await tx.execute(sql`select * from gateway_plan_is(${keys.keyId}, ${String(s.plan_id)})`));
    const ok = first<{ ok: boolean }>(await tx.execute(sql`select subscription_told(${id}::uuid, ${gatewayId}, ${kept ? 'active' : status}, ${plan?.plan ?? null}, ${plan?.period ?? null}, ${kept ?? time(s.current_end)}::timestamptz, ${typeof s.short_url === 'string' ? s.short_url : null}, ${seen}::timestamptz, ${kept !== null}, ${time(paid[0]?.paid_at)}::timestamptz) as ok`))?.ok;
    if (!ok) return false;
    for (const i of paid) {
      await tx.execute(sql`select billing_paid(${newId()}::uuid, 'plan', ${id}::uuid, ${i.payment_id}, ${i.currency ?? 'INR'}, ${i.amount_paid}, ${time(i.paid_at) ?? new Date().toISOString()}::timestamptz, ${JSON.stringify(billingSeller())}::jsonb)`);
    }
    return true;
  });
  if (!known) return false;
  // Money given back may have been told before the payment was stored here.
  for (const i of paid.filter((x) => (x.paid_at ?? 0) * 1000 > Date.now() - 3 * 86_400_000)) await syncRefund(run, keys, i.payment_id!, go);
  if (!kept && status !== 'active' && status !== 'past_due') return true;
  const others = async () => ((await run((tx) => tx.execute(sql`select * from subscription_replaced(${id}::uuid)`))) as unknown as { rows: { id: string; gateway_id: string; status: Status }[] }).rows;
  // Paid as well, with the news still on its way: then that is the later choice.
  for (const o of await others()) if (o.status === 'made') await syncSubscription(run, keys, o.id, o.gateway_id, go);
  // The customer has moved to this one: nobody goes on paying for two. One nobody paid is left to run out, as it can be paid at the very moment it is cancelled.
  for (const o of await others()) {
    if (o.status === 'made') continue;
    const a = await razorpayCall(keys.keyId, keys.secret, 'POST', `subscriptions/${encodeURIComponent(o.gateway_id)}/cancel`, { cancel_at_cycle_end: false }, go);
    // 400: it is over already, which the read then shows.
    if (a.status !== 200 && a.status !== 400) throw new BillingTrouble(`Razorpay answered ${a.status}`);
    await syncSubscription(run, keys, o.id, o.gateway_id, go);
  }
  return true;
}

interface LinkPayment { payment_id?: string; amount?: number | string; status?: string; created_at?: number }
/** Looks whether a top-up was paid, and fills the wallet if so. */
export async function syncTopUp(run: Run, keys: BillingKeys, id: string, gatewayId: string, go: typeof fetch = fetch): Promise<boolean> {
  const link = await ask(keys, go, 'GET', `payment_links/${encodeURIComponent(gatewayId)}`);
  if (link.reference_id !== id) return false;
  for (const p of (link.payments as LinkPayment[] | null | undefined) ?? []) {
    if (p.status !== 'captured' || !p.payment_id) continue;
    await run((tx) => tx.execute(sql`select billing_paid(${newId()}::uuid, 'top_up', ${id}::uuid, ${p.payment_id}, ${String(link.currency ?? 'INR')}, ${Number(p.amount)}, ${time(p.created_at) ?? new Date().toISOString()}::timestamptz, ${JSON.stringify(billingSeller())}::jsonb)`));
    await syncRefund(run, keys, p.payment_id, go); // told before the payment was stored here, it found nothing to take back from
  }
  if (link.status === 'expired' || link.status === 'cancelled') await run((tx) => tx.execute(sql`select top_up_closed(${id}::uuid)`));
  return true;
}

/** Money given back on a payment to us, as Razorpay has it now. */
export async function syncRefund(run: Run, keys: BillingKeys, paymentId: string, go: typeof fetch = fetch): Promise<void> {
  const p = await ask(keys, go, 'GET', `payments/${encodeURIComponent(paymentId)}`);
  if (Number(p.amount_refunded) > 0) await run((tx) => tx.execute(sql`select billing_refunded('razorpay', ${paymentId}, ${Number(p.amount_refunded)})`));
}

/** Money given back in the last week, whatever it was for: news of it may have been lost. */
export async function runBillingRefunds(db: Db, keys: BillingKeys, go: typeof fetch = fetch): Promise<number> {
  const from = Math.floor(Date.now() / 1000) - 7 * 86_400;
  const all: { payment_id?: string }[] = [];
  for (let more = true; more;) {
    const items = ((await ask(keys, go, 'GET', `refunds?from=${from}&count=100&skip=${all.length}`)).items as typeof all | undefined) ?? [];
    all.push(...items);
    more = items.length === 100;
  }
  const payments = [...new Set(all.map((r) => r.payment_id).filter((p): p is string => typeof p === 'string'))];
  let failed: unknown;
  for (const p of payments) await syncRefund((fn) => asJobRunner(db, fn), keys, p, go).catch((err: unknown) => { failed ??= err; });
  if (failed) throw failed;
  return payments.length;
}

/** Razorpay's id for a plan at this price, made there the first time it is needed; or what it answered instead. */
export async function gatewayPlanId(run: Run, keys: BillingKeys, plan: string, period: 'monthly' | 'yearly', amount: number, go: typeof fetch): Promise<{ id: string } | { status: number }> {
  const had = await run(async (tx) => first<{ id: string | null }>(await tx.execute(sql`select gateway_plan(${keys.keyId}, ${plan}, ${period}, ${amount}) as id`)));
  if (had?.id) return { id: had.id };
  const said = await razorpayCall(keys.keyId, keys.secret, 'POST', 'plans', { period, interval: 1, item: { name: `C2B CRM ${plan[0]!.toUpperCase()}${plan.slice(1)}, ${period}`, amount, currency: 'INR' } }, go);
  const id = gatewayId(said.body.id);
  // A 200 without an id is no answer.
  if (said.status !== 200 || !id) return { status: said.status === 200 ? 502 : said.status };
  return run(async (tx) => first<{ id: string }>(await tx.execute(sql`select gateway_plan_made(${keys.keyId}, ${plan}, ${period}, ${amount}, ${id}) as id`))!);
}

/** What we ask for a new plan or subscription is ours alone, so a refusal is a fault in our setup: nobody can buy a larger plan until it is mended. */
export async function noteSale(run: Run, keyId: string, status: number, began: number): Promise<boolean> {
  const refused = status >= 400 && status < 500 && status !== 429;
  if (status === 200 || refused) await run((tx) => tx.execute(sql`select billing_sells(${keyId}, ${status === 200}, ${`${Date.now() - began} milliseconds`}::interval)`));
  return !refused;
}

/** Opens a subscription as a customer would and cancels it. Nobody sees its page, so nobody is charged. False when Razorpay would not sell. */
async function trySelling(run: Run, keys: BillingKeys, due: { plan: string; amount: string | number }, go: typeof fetch): Promise<boolean> {
  const began = Date.now();
  const plan = await gatewayPlanId(run, keys, due.plan, 'monthly', Number(due.amount), go);
  if (!('id' in plan)) return noteSale(run, keys.keyId, plan.status, began);
  const said = await razorpayCall(keys.keyId, keys.secret, 'POST', 'subscriptions', { plan_id: plan.id, total_count: 12, notes: { purpose: 'Daily check that plans can be bought' }, expire_by: Math.floor(Date.now() / 1000) + 86_400 }, go);
  const id = gatewayId(said.body.id);
  // Should this be lost, it runs out in a day.
  if (id) await razorpayCall(keys.keyId, keys.secret, 'POST', `subscriptions/${id}/cancel`, { cancel_at_cycle_end: false }, go).catch(() => null);
  return noteSale(run, keys.keyId, said.status === 200 && !id ? 502 : said.status, began);
}

/** Looks again at whatever an event may have been lost for. Also what turns the plan limits on, once billing is set up. */
export async function runBilling(db: Db, keys: BillingKeys | null, go: typeof fetch = fetch): Promise<number> {
  const run: Run = (fn) => asJobRunner(db, fn);
  const enforce = (on: boolean) => run((tx) => tx.execute(sql`select billing_enforce(${on})`));
  if (!keys) { await enforce(false); return 0; }
  // Limits hold only while a larger plan can be bought. Keys that are refused end them at once; without an answer the last proof still counts for a day.
  // Before Razorpay is asked: what other keys proved ends now, also when it does not answer.
  const due = await run(async (tx) => first<{ plan: string; amount: string | number }>(await tx.execute(sql`select * from billing_proof_due(${keys.keyId})`)));
  const { status: said } = await razorpayCall(keys.keyId, keys.secret, 'GET', 'plans?count=1', undefined, go);
  if (said === 401) await enforce(false);
  if (said !== 200) throw new BillingTrouble(said === 401 ? 'Razorpay does not accept BILLING_RAZORPAY_KEY_ID and BILLING_RAZORPAY_KEY_SECRET, so plan limits are off' : `Razorpay answered ${said}`);
  const sold = !due || await trySelling(run, keys, due, go).catch(() => true); // no answer: tried again on the next run
  await run((tx) => tx.execute(sql`select trials_end()`));
  const claim = async (q: ReturnType<typeof sql>) => ((await run((tx) => tx.execute(q))) as unknown as { rows: { id: string; gateway_id: string }[] }).rows;
  const subs = await claim(sql`select * from subscription_claim(20)`);
  const tops = await claim(sql`select * from top_up_claim(20)`);
  // One that fails is claimed again later; the others go on.
  const done = await Promise.allSettled([...subs.map((s) => syncSubscription(run, keys, s.id, s.gateway_id, go)), ...tops.map((t) => syncTopUp(run, keys, t.id, t.gateway_id, go))]);
  if (!sold) throw new BillingTrouble('Razorpay will not sell a plan with BILLING_RAZORPAY_KEY_ID, so plan limits are off. It is tried again in a day, or at once with other keys');
  return done.filter((d) => d.status === 'fulfilled').length;
}
