import { BadGatewayException, ConflictException, ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import {
  and, billingCharges, billingKeys, creditLedger, desc, eq, inArray, newId, ne, plans, razorpayCall, razorpaySays, razorpaySigned, sql, subscriptions, syncRefund, syncSubscription, syncTopUp,
  wallets, walletTopUps, withTenant, withoutTenant, workspaces, type Db, type Run, type SQL, type Tx,
} from '@c2b/db';
import {
  invoiceNumber, quoteTotals, type BillingChargePage, type BillingListQuery, type BillingOverview, type BillingPeriod, type CancelSubscriptionQuery, type LedgerPage, type Plan, type PlanStatus, type PrintDocument,
  type RefreshBillingInput, type SubscribeInput, type Subscription, type TopUpInput, type SaveWalletLimitsInput,
} from '@c2b/schemas';
import { DB } from '../tokens.js';
import { AuthService, type AuthContext, type RequestMeta } from '../auth/auth.service.js';
import { decodeCursor, encodeCursor } from '../paging.js';

const PAGE = 30;
const refuse = (code: string, message: string) => new ConflictException({ error: { code, message } });
const notYours = () => new ForbiddenException({ error: { code: 'forbidden', message: 'Only an owner of the account can do this' } });
const noAnswer = () => new BadGatewayException({ error: { code: 'razorpay_unreachable', message: 'Razorpay did not answer. Try again in a minute.' } });
const refused = () => refuse('refused', 'Razorpay did not accept this. Try again, and write to support if it happens again.');
const idTaken = () => refuse('id_taken', 'This was already started. Reload to see it.');
const rowsOf = <T>(res: unknown): T[] => (res as { rows: T[] }).rows;
/** Ten years of periods: long enough not to end by itself. */
const COUNT: Record<BillingPeriod, number> = { monthly: 120, yearly: 10 };
/** For Razorpay, which counts in seconds: when a page to pay on runs out. */
const inDays = (n: number) => Math.floor(Date.now() / 1000) + n * 86_400;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const gatewayId = (v: unknown): string | null => (typeof v === 'string' && /^[A-Za-z0-9_]{1,100}$/.test(v) ? v : null);

const subColumns = {
  id: subscriptions.id, plan: subscriptions.plan, period: subscriptions.period, status: subscriptions.status, payUrl: subscriptions.payUrl, currentEnd: subscriptions.currentEnd,
  ends: subscriptions.ends, nextPlan: subscriptions.nextPlan, nextPeriod: subscriptions.nextPeriod, gatewayId: subscriptions.gatewayId,
};
type SubRow = Omit<Subscription, 'currentEnd'> & { currentEnd: Date | null; gatewayId: string | null };
const toSub = ({ gatewayId: _, ...s }: SubRow): Subscription => ({ ...s, currentEnd: s.currentEnd?.toISOString() ?? null });
interface BillingEvent { event?: unknown; payload?: Record<string, { entity?: Record<string, unknown> } | undefined> }

/** What customers pay us: plans through Razorpay subscriptions, and the usage wallet. Whatever Razorpay tells us is read back from it. */
@Injectable()
export class BillingService {
  /** Read at the start, so half-set keys stop the API then. Null while billing is not set up. */
  private readonly keys = billingKeys();
  /** Tests answer for Razorpay. */
  fetcher: typeof fetch = (...args) => fetch(...args);
  private readonly run: Run = (fn) => withoutTenant(this.db, fn);
  constructor(@Inject(DB) private readonly db: Db, private readonly auth: AuthService) {}

  get on(): boolean {
    return this.keys !== null;
  }

  async plans(): Promise<Plan[]> {
    const found = await withoutTenant(this.db, (tx) => tx.select().from(plans).orderBy(plans.position));
    return found.map((p) => ({
      key: p.key, monthlyPaise: p.monthlyPaise, yearlyPaise: p.yearlyPaise,
      limits: { people: p.seats, contacts: p.contacts, workflows: p.workflows, clientLogins: p.portalClients, workspaces: p.workspaces },
    }));
  }

  async status(ctx: AuthContext): Promise<PlanStatus> {
    return this.inTenant(ctx, async (tx) => rowsOf<{ p: PlanStatus }>(await tx.execute(sql`select plan_now() as p`))[0]!.p);
  }

  /** topUpId: the one whose payment the person is waiting for. */
  async overview(ctx: AuthContext, topUpId?: string): Promise<BillingOverview> {
    return this.asOwner(ctx, async (tx, agencyId) => {
      const live = await this.live(tx, agencyId);
      const [w] = await tx.select({ balancePaise: wallets.balancePaise, capPaise: wallets.capPaise, lowPaise: wallets.lowPaise }).from(wallets).where(eq(wallets.agencyId, agencyId));
      const [spent] = rowsOf<{ n: string }>(await tx.execute(sql`select -coalesce(sum(delta_paise), 0) as n from credit_ledger where agency_id = ${agencyId} and reason <> all (array['top_up', 'refund'])
        and created_at >= date_trunc('month', now() at time zone 'Asia/Kolkata') at time zone 'Asia/Kolkata'`));
      const [top] = topUpId ? await tx.select({ id: walletTopUps.id, paidAt: walletTopUps.paidAt }).from(walletTopUps).where(and(eq(walletTopUps.agencyId, agencyId), eq(walletTopUps.id, topUpId))) : [];
      const counts = live.find((s) => s.status !== 'made');
      const waiting = live.find((s) => s.status === 'made' && s.payUrl);
      return {
        subscription: counts ? toSub(counts) : null, waiting: waiting ? toSub(waiting) : null,
        wallet: { ...(w ?? { balancePaise: 0, capPaise: null, lowPaise: 10_000 }), spentPaise: Math.max(0, Number(spent!.n)) },
        topUp: top ? { id: top.id, paid: top.paidAt !== null } : null,
        testMode: this.keys?.keyId.startsWith('rzp_test_') ?? false,
      };
    });
  }

  /**
   * Chooses a plan. Without one, or where Razorpay cannot change the running one,
   * the answer has a page to pay on; the older subscription is cancelled once the
   * new one is paid. Up is right away, down at the end of the period.
   */
  async subscribe(ctx: AuthContext, input: SubscribeInput, meta: RequestMeta): Promise<{ payUrl: string | null }> {
    const keys = this.need();
    const { now, all } = await this.asOwner(ctx, async (tx, agencyId) => ({ now: (await this.live(tx, agencyId)).find((s) => s.status !== 'made'), all: await tx.select().from(plans) }));
    const [to, from] = [input.plan, now?.plan].map((k) => all.find((p) => p.key === k));
    const price = (p: typeof to, period: BillingPeriod) => (period === 'yearly' ? p!.yearlyPaise : p!.monthlyPaise);
    if (now && now.plan === input.plan && now.period === input.period && !now.ends && !now.nextPlan) throw refuse('same_plan', 'You are on this plan already');
    if (now?.status === 'past_due') throw refuse('past_due', 'Your last payment did not go through. Settle it first, then change the plan.');
    if (now ? (['id', 'plan', 'period', 'ends', 'nextPlan', 'nextPeriod'] as const).some((k) => now[k] !== input.seen?.[k]) : input.seen) throw refuse('stale', 'Your plan was changed since you opened this. Look at it, then choose again.');
    const up = !now || to!.position > from!.position || (to!.position === from!.position && now.period === 'monthly' && input.period === 'yearly');
    // A new subscription is charged at once, so it may only cut a paid period short for a larger plan.
    if (now?.ends && !up && now.currentEnd && now.currentEnd > new Date()) throw refuse('ends_first', 'You have paid for your present plan until it ends. Choose this one after that, or a larger one now.');
    const planId = await this.planId(keys, input.plan, input.period, price(to, input.period));

    // One that was told to stop cannot be changed any more; a new one takes its place.
    if (now?.gatewayId && !now.ends) {
      if (now.nextPlan) {
        // The smaller plan that was to come would still come after this choice.
        const said = await this.call('POST', `subscriptions/${now.gatewayId}/cancel_scheduled_changes`);
        if (said.status !== 200 && !(said.status === 400 && /no pending update/i.test(razorpaySays(said)))) throw said.status === 400 ? refused() : noAnswer();
        await this.asOwner(ctx, (tx) => tx.execute(sql`select subscription_later(${now.id}::uuid, false, null, null)`));
        if (now.plan === input.plan && now.period === input.period) {
          await this.note(ctx, 'billing.plan_kept', now.id, meta);
          return { payUrl: null };
        }
      }
      const said = await this.call('PATCH', `subscriptions/${now.gatewayId}`, {
        plan_id: planId, schedule_change_at: up ? 'now' : 'cycle_end', ...(now.period !== input.period && { remaining_count: COUNT[input.period] }),
      });
      if (said.status === 200) {
        if (!up) await this.asOwner(ctx, (tx) => tx.execute(sql`select subscription_later(${now.id}::uuid, false, ${input.plan}, ${input.period})`));
        await this.note(ctx, up ? 'billing.plan_changed' : 'billing.plan_change_planned', now.id, meta);
        await this.sync(now.id, now.gatewayId);
        return { payUrl: null };
      }
      if (said.status !== 400) throw noAnswer();
      // UPI and bank mandates cannot be changed. Any other refusal (a change still under way) must not lead to a second subscription.
      if (!/payment mode is/i.test(razorpaySays(said))) throw refused();
      if (!up) throw refuse('cannot_change', `Razorpay cannot move this subscription to a smaller plan. Cancel it, and choose ${input.plan} when it has ended.`);
    }
    return this.start(ctx, input, planId, meta);
  }

  private async start(ctx: AuthContext, input: SubscribeInput, planId: string, meta: RequestMeta): Promise<{ payUrl: string | null }> {
    const begun = () => this.asOwner(ctx, async (tx) => rowsOf<{ id: string | null; pay_url: string | null; gateway_id: string | null }>(
      await tx.execute(sql`select * from subscription_start(${input.id}::uuid, ${input.plan}, ${input.period}, 'razorpay')`))[0]);
    const row = await begun();
    if (!row?.id) throw idTaken();
    if (row.gateway_id) return { payUrl: row.pay_url };
    // Should the answer be lost, the next try makes another one. The lost one is never paid, so it costs nobody anything.
    const said = await this.call('POST', 'subscriptions', { plan_id: planId, total_count: COUNT[input.period], notes: { subscription_id: input.id }, expire_by: inDays(30) });
    const [id, url] = [gatewayId(said.body.id), said.body.short_url];
    await this.sells(said.status);
    if (said.status !== 200 || !id || typeof url !== 'string' || !url.startsWith('https://')) throw said.status === 400 ? refused() : noAnswer();
    const [kept] = await this.run(async (tx) => rowsOf<{ ok: boolean }>(await tx.execute(sql`select subscription_told(${input.id}::uuid, ${id}, 'made', null, null, null, ${url}) as ok`)));
    // Asked twice at the same moment: both get the page of the one that was stored, so nobody can pay for two.
    if (!kept?.ok) return { payUrl: (await begun())?.pay_url ?? null };
    await this.note(ctx, 'billing.subscription_started', input.id, meta);
    return { payUrl: url };
  }

  /** Stops at the end of what is paid for; one that was never paid stops now. */
  async cancel(ctx: AuthContext, { id, status }: CancelSubscriptionQuery, meta: RequestMeta): Promise<void> {
    this.need();
    const find = async () => {
      const s = (await this.asOwner(ctx, (tx, agencyId) => this.live(tx, agencyId))).find((x) => x.id === id);
      if (!s?.gatewayId) throw new NotFoundException({ error: { code: 'not_found', message: 'There is no subscription to cancel' } });
      return { ...s, gatewayId: s.gatewayId };
    };
    let s = await find();
    // It may have been paid a moment ago, with the news still on its way.
    if (s.status === 'made') { await this.sync(s.id, s.gatewayId); s = await find(); }
    if (s.status !== status) throw refuse('stale', 'This plan was paid or changed meanwhile. Look at it again before you cancel it.');
    if (s.ends) return;
    const later = s.status === 'active';
    const said = await this.call('POST', `subscriptions/${s.gatewayId}/cancel`, { cancel_at_cycle_end: later });
    if (said.status !== 200) throw said.status === 400 ? refused() : noAnswer();
    if (later) await this.asOwner(ctx, (tx) => tx.execute(sql`select subscription_later(${s.id}::uuid, true, null, null)`));
    await this.note(ctx, 'billing.subscription_cancelled', s.id, meta);
    await this.sync(s.id, s.gatewayId);
  }

  /** Coming back from Razorpay's page: looks right away instead of waiting to be told. */
  async refresh(ctx: AuthContext, { topUpId }: RefreshBillingInput): Promise<BillingOverview> {
    if (this.keys) {
      const { live, tops } = await this.asOwner(ctx, async (tx, agencyId) => ({
        live: await this.live(tx, agencyId),
        tops: rowsOf<{ id: string; gateway_id: string }>(await tx.execute(sql`select id, gateway_id from wallet_top_ups where agency_id = ${agencyId} and paid_at is null and closed_at is null and gateway_id is not null order by (id = ${topUpId ?? null}::uuid) desc nulls last, created_at desc limit 5`)),
      }));
      const keys = this.keys;
      await Promise.all([
        ...live.filter((s) => s.gatewayId).slice(0, 3).map((s) => this.sync(s.id, s.gatewayId!)),
        ...tops.map((t) => syncTopUp(this.run, keys, t.id, t.gateway_id, this.fetcher)),
      ]).catch(() => { throw noAnswer(); });
    }
    return this.overview(ctx, topUpId);
  }

  async topUp(ctx: AuthContext, input: TopUpInput, meta: RequestMeta): Promise<{ payUrl: string }> {
    this.need();
    const row = await this.asOwner(ctx, async (tx) => rowsOf<{ id: string | null; pay_url: string | null }>(await tx.execute(sql`select * from top_up_start(${input.id}::uuid, ${input.amountPaise}, 'razorpay')`))[0]);
    if (!row?.id) throw idTaken();
    if (row.pay_url) return { payUrl: row.pay_url };
    const made = await this.call('POST', 'payment_links/', {
      amount: input.amountPaise, currency: 'INR', reference_id: input.id, accept_partial: false, description: 'Usage wallet top-up', expire_by: inDays(7),
      notify: { sms: false, email: false }, reminder_enable: false,
    });
    let link = made.status === 200 ? made.body : null;
    if (made.status === 400 && /reference/i.test(razorpaySays(made))) {
      // Made by an earlier try whose answer was lost.
      const found = await this.call('GET', `payment_links/?reference_id=${input.id}`);
      link = (found.body.payment_links as Record<string, unknown>[] | undefined)?.find((l) => l.reference_id === input.id) ?? null;
    }
    const [id, url] = [gatewayId(link?.id), link?.short_url];
    if (!id || typeof url !== 'string' || !url.startsWith('https://')) throw made.status === 400 && !/reference/i.test(razorpaySays(made)) ? refused() : noAnswer();
    await this.asOwner(ctx, (tx) => tx.execute(sql`select top_up_made(${input.id}::uuid, ${id}, ${url})`));
    await this.note(ctx, 'billing.top_up_started', input.id, meta, 'wallet_top_up');
    return { payUrl: url };
  }

  async walletLimits(ctx: AuthContext, { was, ...input }: SaveWalletLimitsInput, meta: RequestMeta): Promise<BillingOverview> {
    await this.asOwner(ctx, async (tx, agencyId) => {
      const [r] = rowsOf<{ said: string }>(await tx.execute(sql`select wallet_limits(${input.capPaise}, ${input.lowPaise}, ${was.capPaise}, ${was.lowPaise}) as said`));
      if (r!.said === 'refused') throw notYours();
      if (r!.said === 'stale') throw new ConflictException({ error: { code: 'stale', message: 'Someone changed this since you opened it. Reload to see the latest.' } });
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'billing.wallet_limits_changed', meta, { type: 'agency', id: agencyId, diff: { fields: Object.keys(input) } });
    });
    return this.overview(ctx);
  }

  async ledger(ctx: AuthContext, query: BillingListQuery): Promise<LedgerPage> {
    return this.asOwner(ctx, async (tx, agencyId) => {
      const at = sql<string>`to_char(${creditLedger.createdAt} at time zone 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') || '+00'`;
      const found = await tx.select({
        id: creditLedger.id, reason: creditLedger.reason, quantity: creditLedger.quantity, deltaPaise: creditLedger.deltaPaise, balanceAfterPaise: creditLedger.balanceAfterPaise,
        // Of the workspaces the agency has now; row-level security shows only the open one, so names come through agency_accounts().
        workspaceId: creditLedger.workspaceId, createdAt: creditLedger.createdAt, at,
      }).from(creditLedger).where(and(eq(creditLedger.agencyId, agencyId), before(query.cursor, creditLedger.createdAt, creditLedger.id)))
        .orderBy(desc(creditLedger.createdAt), desc(creditLedger.id)).limit(PAGE + 1);
      const names = new Map(rowsOf<{ id: string; name: string }>(await tx.execute(sql`select id, name from agency_accounts()`)).map((w) => [w.id, w.name]));
      const { items, nextCursor } = page(found);
      return { items: items.map(({ at: _, workspaceId, createdAt, ...l }) => ({ ...l, workspace: workspaceId && (names.get(workspaceId) ?? null), createdAt: createdAt.toISOString() })), nextCursor };
    });
  }

  async charges(ctx: AuthContext, query: BillingListQuery): Promise<BillingChargePage> {
    return this.asOwner(ctx, async (tx, agencyId) => {
      const at = sql<string>`to_char(${billingCharges.paidAt} at time zone 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') || '+00'`;
      const found = await tx.select({
        id: billingCharges.id, fy: billingCharges.fy, seq: billingCharges.seq, about: billingCharges.about, currency: billingCharges.currency, amountPaise: billingCharges.amountPaise,
        refundedPaise: billingCharges.refundedPaise, paidAt: billingCharges.paidAt, at,
      }).from(billingCharges).where(and(eq(billingCharges.agencyId, agencyId), before(query.cursor, billingCharges.paidAt, billingCharges.id)))
        .orderBy(desc(billingCharges.paidAt), desc(billingCharges.id)).limit(PAGE + 1);
      const { items, nextCursor } = page(found);
      return { items: items.map(({ at: _, fy, seq, paidAt, ...c }) => ({ ...c, number: chargeNumber(fy, seq), paidAt: paidAt.toISOString() })), nextCursor };
    });
  }

  /** Our invoice for one payment. Prices include GST, so with a GSTIN it is worked out of the amount. */
  async chargeDocument(ctx: AuthContext, id: string): Promise<PrintDocument> {
    const c = await this.asOwner(ctx, async (tx, agencyId) => (await tx.select().from(billingCharges).where(and(eq(billingCharges.id, id), eq(billingCharges.agencyId, agencyId))))[0]);
    if (!c) throw new NotFoundException({ error: { code: 'not_found', message: 'Invoice not found' } });
    const gstin = c.seller.gstin ?? null;
    const taxRateBp = gstin && c.currency === 'INR' ? 1800 : 0;
    const items = [{ description: c.about, qty: 1, unitPaise: Math.round((c.amountPaise * 10_000) / (10_000 + taxRateBp)), taxRateBp, ...(taxRateBp && { hsn: '997331' }) }];
    const totals = quoteTotals(items);
    const address = c.seller.address;
    const state = c.buyer.gstin?.slice(0, 2) ?? null;
    return {
      kind: 'invoice', number: chargeNumber(c.fy, c.seq), title: c.about, status: 'paid', currency: c.currency, items,
      // Rounding can leave a paisa; the tax takes it, so the total is what was paid.
      subtotalPaise: totals.subtotalPaise, taxPaise: c.amountPaise - totals.subtotalPaise, totalPaise: c.amountPaise,
      date: new Date(c.paidAt.getTime() + 5.5 * 3_600_000).toISOString().slice(0, 10), until: null,
      seller: { name: c.seller.name ?? 'C2B CRM', contact: null, gstin, address: address ? { line1: address } : {}, email: null, phone: null, state: gstin?.slice(0, 2) ?? null },
      buyer: { name: c.buyer.name, contact: null, gstin: c.buyer.gstin, address: c.buyer.address, email: c.buyer.email, phone: null, state },
      // Without the buyer's state the place of supply is the seller's.
      placeOfSupply: state ?? gstin?.slice(0, 2) ?? null,
      template: 'classic', color: '#1c1917', logo: null, paidPaise: c.amountPaise, payUrl: null,
    };
  }

  /** Razorpay tells us something happened; what it was is read back from Razorpay. An error makes it tell us again. */
  async webhook(body: Buffer | undefined, signature: unknown): Promise<void> {
    const keys = this.keys;
    if (!keys || !body || typeof signature !== 'string' || !razorpaySigned(keys.webhookSecret, body, signature)) {
      throw new ForbiddenException({ error: { code: 'bad_signature', message: 'Not accepted' } });
    }
    let e: BillingEvent | null;
    try { e = JSON.parse(body.toString('utf8')) as BillingEvent | null; } catch { return; }
    const of = (k: string) => e?.payload?.[k]?.entity;
    const event = typeof e?.event === 'string' ? e.event : '';
    const ours = (v: unknown) => (typeof v === 'string' && UUID.test(v) ? v : null);
    try {
      if (event.startsWith('subscription.')) {
        const s = of('subscription');
        const [id, gid] = [ours((s?.notes as { subscription_id?: unknown } | undefined)?.subscription_id), gatewayId(s?.id)];
        if (id && gid) await this.sync(id, gid);
      } else if (event === 'payment_link.paid') {
        const [id, gid] = [ours(of('payment_link')?.reference_id), gatewayId(of('payment_link')?.id)];
        if (id && gid) await syncTopUp(this.run, keys, id, gid, this.fetcher);
      } else if (event.startsWith('refund.')) {
        const pid = gatewayId(of('refund')?.payment_id);
        if (pid) await syncRefund(this.run, keys, pid, this.fetcher);
      }
    } catch { throw noAnswer(); }
  }

  private sync(id: string, gid: string) {
    return syncSubscription(this.run, this.need(), id, gid, this.fetcher).catch(() => { throw noAnswer(); });
  }

  private need() {
    if (!this.keys) throw refuse('not_set_up', 'Paid plans are not set up on this server');
    return this.keys;
  }

  private async call(method: 'GET' | 'POST' | 'PATCH', path: string, body?: object) {
    const keys = this.need();
    return razorpayCall(keys.keyId, keys.secret, method, path, body, this.fetcher).catch(() => { throw noAnswer(); });
  }

  /** What we ask for a new plan or subscription is ours alone, so a refusal is a fault in our setup: nobody can buy a larger plan until it is mended. */
  private async sells(status: number): Promise<void> {
    if (status === 200 || (status >= 400 && status < 500 && status !== 429)) await this.run((tx) => tx.execute(sql`select billing_sells(${status === 200})`));
  }

  /** Razorpay's id for a plan at this price; made there the first time it is needed. */
  private async planId(keys: { keyId: string }, plan: string, period: BillingPeriod, amount: number): Promise<string> {
    const [had] = await this.run(async (tx) => rowsOf<{ id: string | null }>(await tx.execute(sql`select gateway_plan(${keys.keyId}, ${plan}, ${period}, ${amount}) as id`)));
    if (had?.id) return had.id;
    const said = await this.call('POST', 'plans', { period, interval: 1, item: { name: `C2B CRM ${plan[0]!.toUpperCase()}${plan.slice(1)}, ${period}`, amount, currency: 'INR' } });
    const id = gatewayId(said.body.id);
    if (said.status !== 200) await this.sells(said.status);
    if (said.status !== 200 || !id) throw said.status === 400 ? refused() : noAnswer();
    return this.run(async (tx) => rowsOf<{ id: string }>(await tx.execute(sql`select gateway_plan_made(${keys.keyId}, ${plan}, ${period}, ${amount}, ${id}) as id`))[0]!.id);
  }

  /** Without those that are over: the running one first, then one only kept until it ends, then pages never paid on, newest first. */
  private live(tx: Tx, agencyId: string): Promise<SubRow[]> {
    return tx.select(subColumns).from(subscriptions).where(and(eq(subscriptions.agencyId, agencyId), ne(subscriptions.status, 'ended'), inArray(subscriptions.gateway, ['razorpay'])))
      .orderBy(sql`(${subscriptions.status} = 'made')`, subscriptions.kept, sql`${subscriptions.startedAt} desc nulls last`, desc(subscriptions.createdAt), desc(subscriptions.id)).limit(20);
  }

  private note(ctx: AuthContext, what: string, id: string, meta: RequestMeta, type = 'subscription') {
    return this.inTenant(ctx, (tx) => this.auth.audit(tx, ctx.workspaceId, ctx.userId, what, meta, { type, id }));
  }

  /** The agency's owners only; everyone else gets a 403, whatever their role in the workspace. */
  private asOwner<T>(ctx: AuthContext, fn: (tx: Tx, agencyId: string) => Promise<T>): Promise<T> {
    return this.inTenant(ctx, async (tx) => {
      const [w] = await tx.select({ agencyId: workspaces.agencyId, pays: sql<boolean>`pays_for("workspaces"."agency_id")` }).from(workspaces).where(eq(workspaces.id, ctx.workspaceId));
      if (!w?.pays) throw notYours();
      return fn(tx, w.agencyId);
    });
  }

  private inTenant<T>(ctx: AuthContext, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return withTenant(this.db, { workspaceId: ctx.workspaceId, actorId: ctx.userId }, fn);
  }
}

const chargeNumber = (fy: number, seq: number) => invoiceNumber(fy, seq).replace(/^INV/, 'C2B');
function before(cursor: string | undefined, at: typeof creditLedger.createdAt | typeof billingCharges.paidAt, id: typeof creditLedger.id | typeof billingCharges.id): SQL | undefined {
  if (!cursor) return undefined;
  const [t, i] = decodeCursor(cursor);
  return sql`(${at}, ${id}) < (${t}::timestamptz, ${i}::uuid)`;
}
function page<T extends { at: string; id: string }>(found: T[]): { items: T[]; nextCursor: string | null } {
  const items = found.slice(0, PAGE);
  const last = items.at(-1);
  return { items, nextCursor: found.length > PAGE && last ? encodeCursor(last.at, last.id) : null };
}
