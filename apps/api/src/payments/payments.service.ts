import { BadGatewayException, BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import {
  and, credentialsKey, desc, eq, invoices, isNotNull, isNull, newId, openCredential, paymentAccounts, paymentLinks, paymentRefunds, payments, razorpayCall, razorpaySigned, razorpayWebhookSecret,
  sealCredential, sql, withTenant, withoutTenant, type Db, type SQL, type Tx,
} from '@c2b/db';
import {
  invoiceNumber, type AddPaymentInput, type AddRefundInput, type CreatePaymentLinkInput, type InvoicePayments, type ListPaymentsQuery, type Payment, type PaymentAccount, type PaymentLink,
  type PaymentPage, type SavePaymentAccountInput,
} from '@c2b/schemas';
import { DB } from '../tokens.js';
import { AuthService, pgCode, type AuthContext, type RequestMeta } from '../auth/auth.service.js';
import { bodyHash, decodeCursor, encodeCursor } from '../paging.js';
import { assertCan, can } from '../permissions.js';

const notFound = (what: string) => new NotFoundException({ error: { code: 'not_found', message: `${what} not found` } });
const idTaken = () => new ConflictException({ error: { code: 'id_taken', message: 'This was already saved. Reload to see it.' } });
const refuse = (code: string, message: string) => new ConflictException({ error: { code, message } });
const off = () => refuse('not_set_up', 'Online payments are not set up on this server');

const accountColumns = {
  id: paymentAccounts.id, keyId: paymentAccounts.keyId, autoLink: paymentAccounts.autoLink, refused: paymentAccounts.refused, closing: paymentAccounts.closing, revision: paymentAccounts.revision,
};
const linkColumns = { id: paymentLinks.id, amountPaise: paymentLinks.amountPaise, currency: paymentLinks.currency, state: paymentLinks.state, url: paymentLinks.url, error: paymentLinks.error, createdAt: paymentLinks.createdAt };
const refunded = sql<number>`coalesce((select sum(r.amount_paise) from payment_refunds r where r.workspace_id = "payments"."workspace_id" and r.payment_id = "payments"."id"), 0)`.mapWith(Number);
/** Razorpay tells us of refunds itself, except of what was paid through a connection that another took the place of. */
const refundByHand = sql<boolean>`("payments"."method" <> 'razorpay' or exists (select from payment_links l where l.workspace_id = "payments"."workspace_id" and l.id = "payments"."link_id"
  and not exists (select from payment_accounts a where a.workspace_id = l.workspace_id and a.id = l.account_id)))`;
const columns = {
  id: payments.id, invoiceId: payments.invoiceId, invoiceTitle: invoices.title, fy: invoices.fy, seq: invoices.seq, amountPaise: payments.amountPaise, currency: payments.currency,
  method: payments.method, channel: payments.channel, providerId: payments.providerId, paidOn: payments.paidOn, reference: payments.reference, refundedPaise: refunded, refundByHand,
};
type LinkRow = Omit<PaymentLink, 'createdAt'> & { createdAt: Date };
const toLink = (l: LinkRow): PaymentLink => ({ ...l, createdAt: l.createdAt.toISOString() });
/** The parts of Razorpay's calls that are read. */
interface RazorpayEvent {
  event?: unknown;
  payload?: {
    payment_link?: { entity?: { id?: unknown; reference_id?: unknown } };
    payment?: { entity?: { id?: unknown; amount?: unknown; currency?: unknown; method?: unknown; created_at?: unknown } };
    refund?: { entity?: { id?: unknown; payment_id?: unknown; amount?: unknown; created_at?: unknown } };
  };
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const text = (v: unknown): string | null => (typeof v === 'string' && v.length >= 1 && v.length <= 60 ? v : null);
const noAnswer = () => new BadGatewayException({ error: { code: 'razorpay_unreachable', message: 'Razorpay did not answer. Try again in a minute.' } });
const whole = (v: unknown): number => (typeof v === 'number' && Number.isSafeInteger(v) ? v : 0);
const at = (v: unknown): string => new Date((whole(v) > 946_684_800 && whole(v) < 4_102_444_800 ? whole(v) : Date.now() / 1000) * 1000).toISOString();

/** Razorpay links on invoices, what was paid through them, and payments written down by hand. The worker makes and checks the links. */
@Injectable()
export class PaymentsService {
  /** Read at the start, so a bad key stops the API then. Null while online payments are not set up. */
  private readonly key = credentialsKey();
  /** Tests answer for Razorpay. */
  fetcher: typeof fetch = fetch;
  constructor(@Inject(DB) private readonly db: Db, private readonly auth: AuthService) {}

  get on(): boolean {
    return this.key !== null;
  }

  async account(ctx: AuthContext): Promise<{ account: PaymentAccount | null }> {
    assertCan(ctx.role, 'payments.read');
    return this.inTenant(ctx, async (tx) => ({ account: await this.readAccount(tx, ctx) }));
  }

  /** Saves the keys once Razorpay has accepted them. Leaving the secret out keeps the one there is. */
  async saveAccount(ctx: AuthContext, input: SavePaymentAccountInput, meta: RequestMeta): Promise<PaymentAccount> {
    assertCan(ctx.role, 'payments.manage');
    const key = this.key;
    if (!key) throw off();
    const stale = () => refuse('stale', 'Someone changed this since you opened it. Reload to see the latest.');
    const { had, known } = await this.inTenant(ctx, async (tx) => {
      const account = await this.readAccount(tx, ctx);
      const [link] = account ? await tx.select({ id: paymentLinks.providerId }).from(paymentLinks).where(and(eq(paymentLinks.accountId, account.id), sql`${paymentLinks.providerId} is not null`)).orderBy(desc(paymentLinks.createdAt)).limit(1) : [];
      return { had: account, known: link?.id };
    });
    if ((had?.revision ?? null) !== input.expectedRevision) throw stale();
    if (!input.keySecret && had?.keyId !== input.keyId) throw new BadRequestException({ error: { code: 'invalid_input', message: 'keySecret: Enter the key secret that belongs to this key id' } });
    // Taken up again while it was being disconnected: that is a new connection too, and the old one's secret ends with it.
    let sameAccount = had?.keyId === input.keyId && !had.closing;
    if (input.keySecret) {
      const ask = (path: string) => razorpayCall(input.keyId, input.keySecret!, 'GET', path, undefined, this.fetcher).catch(() => null);
      const said = await ask('payment_links/?count=1');
      if (said?.status === 401) throw new BadRequestException({ error: { code: 'keys_refused', message: 'Razorpay does not accept these keys. Check both and try again.' } });
      if (said?.status !== 200) throw noAnswer();
      // New keys of the same Razorpay account see the links made with the old ones.
      if (!sameAccount && known && !had?.closing) {
        const seen = await ask(`payment_links/${encodeURIComponent(known)}`);
        // No answer is not "another account".
        if (!seen || seen.status === 429 || seen.status >= 500) throw noAnswer();
        sameAccount = seen.status === 200;
      }
    }
    const sealed = input.keySecret ? sealCredential(key, ctx.workspaceId, input.keySecret) : null;
    return this.inTenant(ctx, async (tx) => {
      if (!had) {
        // Named columns only: the role may not write the rest, not even as defaults.
        const made = await tx.execute(sql`insert into payment_accounts (workspace_id, id, key_id, key_secret, auto_link)
          values (${ctx.workspaceId}, ${newId()}, ${input.keyId}, ${sealed}, ${input.autoLink})
          on conflict (workspace_id) do update set id = excluded.id, key_id = ${input.keyId}, key_secret = ${sealed}, auto_link = ${input.autoLink}, refused = false, closing = false, disconnected_at = null, revision = payment_accounts.revision + 1
            where payment_accounts.disconnected_at is not null returning id`) as unknown as { rows: unknown[] };
        if (!made.rows.length) throw stale();
      } else {
        const [saved] = await tx.update(paymentAccounts).set({
          keyId: input.keyId, autoLink: input.autoLink, closing: false, revision: had.revision + 1,
          // Another connection: calls signed for the old one no longer reach what is made from now on. A trigger has the old links cancelled with the old keys.
          ...(!sameAccount && { id: newId() }), ...(sealed && { keySecret: sealed, refused: false }),
        }).where(and(eq(paymentAccounts.workspaceId, ctx.workspaceId), eq(paymentAccounts.revision, had.revision))).returning({ id: paymentAccounts.id });
        if (!saved) throw stale();
        if (!sameAccount && !had.closing) {
          const [active] = await tx.select({ id: paymentLinks.id }).from(paymentLinks).where(and(eq(paymentLinks.accountId, had.id), sql`${paymentLinks.state} = any (array['making', 'open', 'cancelling'])`)).limit(1);
          if (active) throw refuse('links_open', 'Payment links made with the old keys are still open, and only those keys can cancel them. Disconnect Razorpay first, then connect the new account in a few minutes.');
        }
      }
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, had ? 'payment_account.updated' : 'payment_account.connected', meta, { type: 'workspace', id: ctx.workspaceId, diff: { fields: ['keyId', ...(sealed ? ['keySecret'] : []), 'autoLink'] } });
      return (await this.readAccount(tx, ctx))!;
    });
  }

  /** The worker cancels the open links first, then forgets the keys. Only the account that was on the screen: someone may have connected another since. */
  async disconnect(ctx: AuthContext, expectedRevision: number, meta: RequestMeta): Promise<void> {
    assertCan(ctx.role, 'payments.manage');
    await this.inTenant(ctx, async (tx) => {
      const [now] = await tx.select({ revision: paymentAccounts.revision }).from(paymentAccounts).where(and(eq(paymentAccounts.workspaceId, ctx.workspaceId), eq(paymentAccounts.closing, false))).for('update');
      if (!now) return;
      if (now.revision !== expectedRevision) throw refuse('stale', 'Someone changed this since you opened it. Reload to see the latest.');
      await tx.update(paymentAccounts).set({ closing: true, revision: now.revision + 1 }).where(eq(paymentAccounts.workspaceId, ctx.workspaceId));
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'payment_account.disconnected', meta, { type: 'workspace', id: ctx.workspaceId });
    });
  }

  /** Latest day first; the first page also carries the totals of everything that matches. */
  async list(ctx: AuthContext, q: ListPaymentsQuery): Promise<PaymentPage> {
    assertCan(ctx.role, 'payments.read');
    const after = q.cursor ? decodeCursor(q.cursor) : null;
    const match: SQL[] = [isNull(payments.deletedAt)];
    if (q.from) match.push(sql`${payments.paidOn} >= ${q.from}::date`);
    if (q.to) match.push(sql`${payments.paidOn} <= ${q.to}::date`);
    if (q.method) match.push(eq(payments.method, q.method));
    return this.inTenant(ctx, async (tx) => {
      const found = await this.read(tx, and(...match, after ? sql`(${payments.paidOn}, ${payments.id}) < (left(${after[0]}, 10)::date, ${after[1]}::uuid)` : undefined), q.limit + 1);
      const totals = after ? null : await tx.select({ currency: payments.currency, payments: sql<number>`count(*)::int`, amountPaise: sql`sum(${payments.amountPaise})`.mapWith(Number), refundedPaise: sql`sum(${refunded})`.mapWith(Number) })
        .from(payments).where(and(...match)).groupBy(payments.currency).orderBy(payments.currency);
      const items = found.slice(0, q.limit);
      const last = items.at(-1);
      return { items, nextCursor: found.length > q.limit && last ? encodeCursor(`${last.paidOn} 00:00:00.000000+00`, last.id) : null, totals };
    });
  }

  /** What an invoice's page shows: its payments and its latest link. */
  async ofInvoice(ctx: AuthContext, invoiceId: string): Promise<InvoicePayments> {
    assertCan(ctx.role, 'payments.read');
    return this.inTenant(ctx, async (tx) => {
      const [invoice] = await tx.select({ id: invoices.id }).from(invoices).where(and(eq(invoices.id, invoiceId), isNull(invoices.deletedAt)));
      if (!invoice) throw notFound('Invoice');
      const account = await this.readAccount(tx, ctx);
      return { payments: await this.read(tx, and(eq(payments.invoiceId, invoiceId), isNull(payments.deletedAt)), 100), link: await this.latestLink(tx, invoiceId), canLink: Boolean(this.key && account && !account.closing) };
    });
  }

  async add(ctx: AuthContext, input: AddPaymentInput, meta: RequestMeta): Promise<{ payment: Payment; created: boolean }> {
    assertCan(ctx.role, 'payments.write');
    const hash = bodyHash(input);
    return this.inTenant(ctx, async (tx) => {
      const earlier = async () => {
        const [had] = await tx.select({ hash: payments.createHash, deletedAt: payments.deletedAt }).from(payments).where(eq(payments.id, input.id));
        if (had && (had.deletedAt || !had.hash || !hash.equals(had.hash))) throw idTaken();
        return Boolean(had);
      };
      if (await earlier()) return { payment: await this.one(tx, input.id), created: false };
      const i = await this.lockInvoice(tx, input.invoiceId);
      // A retry that waited for the first one finds it here.
      if (await earlier()) return { payment: await this.one(tx, input.id), created: false };
      if (i.status === 'void') throw refuse('invoice_void', 'This invoice is void');
      if (input.amountPaise > i.totalPaise - i.paidPaise) throw refuse('more_than_owed', 'This is more than is still owed on the invoice');
      const made = await tx.execute(sql`insert into payments (id, workspace_id, invoice_id, amount_paise, currency, method, paid_on, reference, create_hash, created_by)
        values (${input.id}, ${ctx.workspaceId}, ${input.invoiceId}, ${input.amountPaise}, ${i.currency}, ${input.method}, ${input.paidOn}, ${input.reference ?? null}, ${hash}, ${ctx.userId})
        on conflict (id) do nothing returning id`) as unknown as { rows: unknown[] };
      if (!made.rows.length) throw idTaken(); // the id belongs to another workspace
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'invoice.payment_added', meta, { type: 'invoice', id: input.invoiceId });
      return { payment: await this.one(tx, input.id), created: true };
    });
  }

  /** Takes back one written down by mistake. What Razorpay reported stays. */
  async remove(ctx: AuthContext, id: string, seenRefunded: number, meta: RequestMeta): Promise<void> {
    assertCan(ctx.role, 'payments.write');
    await this.inTenant(ctx, async (tx) => {
      const [p] = await tx.select({ invoiceId: payments.invoiceId, method: payments.method }).from(payments).where(eq(payments.id, id));
      if (!p) throw notFound('Payment');
      if (p.method === 'razorpay') throw refuse('from_razorpay', 'A payment made through Razorpay cannot be removed. Refund it in Razorpay instead.');
      await this.lockInvoice(tx, p.invoiceId);
      const [now] = await this.read(tx, and(eq(payments.id, id), isNull(payments.deletedAt)), 1);
      if (now && now.refundedPaise !== seenRefunded) throw refuse('stale', 'A refund of this payment was added since you opened this. Look at it again before you remove it.');
      const [gone] = await tx.update(payments).set({ deletedAt: sql`now()` }).where(and(eq(payments.id, id), isNull(payments.deletedAt))).returning({ id: payments.id });
      if (gone) await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'invoice.payment_removed', meta, { type: 'invoice', id: p.invoiceId });
    });
  }

  /** Writes down money given back by hand. Refunds made in Razorpay come in by themselves. */
  async refund(ctx: AuthContext, id: string, input: AddRefundInput, meta: RequestMeta): Promise<Payment> {
    assertCan(ctx.role, 'payments.write');
    const providerId = input.providerId ?? null;
    /** The same request again. */
    const earlier = async (tx: Tx) => {
      const [had] = await tx.select().from(paymentRefunds).where(eq(paymentRefunds.id, input.id));
      if (had && (had.paymentId !== id || had.amountPaise !== input.amountPaise || had.refundedOn !== input.refundedOn || had.providerId !== providerId)) throw idTaken();
      return Boolean(had);
    };
    const read = async (tx: Tx) => {
      const [p] = await tx.select({ invoiceId: payments.invoiceId, method: payments.method, of: payments.providerId, refundByHand }).from(payments).where(and(eq(payments.id, id), isNull(payments.deletedAt)));
      if (!p) throw notFound('Payment');
      return p;
    };
    const first = await this.inTenant(ctx, async (tx) => ({ p: await read(tx), done: (await earlier(tx)) ? await this.one(tx, id) : null, account: await this.readAccount(tx, ctx) }));
    if (first.done) return first.done;
    if ((first.p.method === 'razorpay') !== (providerId !== null)) {
      throw new BadRequestException({ error: { code: 'invalid_input', message: providerId ? 'providerId: Only a payment made in Razorpay has a refund id' : 'providerId: Enter the refund id from Razorpay' } });
    }
    if (providerId && first.p.refundByHand && first.account) {
      // The same Razorpay account may be connected again: then it knows better than what was typed.
      const said = await this.ask(first.account.id, `refunds/${providerId}`);
      const wrong = (message: string) => new BadRequestException({ error: { code: 'refund_differs', message } });
      if (said) {
        if (text(said.payment_id) !== first.p.of) throw wrong('In Razorpay this refund is of another payment. Check the refund id.');
        if (said.status !== 'processed') throw wrong('Razorpay has not given this money back yet. Try again once it has.');
        if (whole(said.amount) !== input.amountPaise) throw wrong('Razorpay says another amount was refunded. Check the amount and the refund id.');
        await this.checkRefunds(first.account.id, first.p.of!, providerId);
      } else if (await this.ask(first.account.id, `payments/${encodeURIComponent(first.p.of!)}`)) throw wrong('Razorpay does not know this refund. Check the refund id.');
    }
    return this.inTenant(ctx, async (tx) => {
      const p = await read(tx);
      if (!p.refundByHand) throw refuse('from_razorpay', 'Refund this payment in Razorpay. It shows here by itself.');
      await this.lockInvoice(tx, p.invoiceId);
      if (await earlier(tx)) return this.one(tx, id);
      if (providerId) {
        // What was asked above was asked of the connection there was then. Another one may know this payment, so it is asked anew.
        const { rows: [a] } = (await tx.execute(sql`select payment_account_now() as id`)) as unknown as { rows: { id: string | null }[] };
        if (a!.id !== (first.account?.id ?? null)) throw refuse('stale', 'The Razorpay connection was changed meanwhile. Try again.');
      }
      // Read again: the lock may have waited for another refund, or for the payment being removed.
      const [now] = await this.read(tx, and(eq(payments.id, id), isNull(payments.deletedAt)), 1);
      if (!now) throw notFound('Payment');
      if (input.amountPaise > now.amountPaise - now.refundedPaise) throw refuse('more_than_paid', 'This is more than is left of the payment');
      const known = () => refuse('refund_known', 'This refund is on the invoice already.');
      if (providerId && (await tx.$count(paymentRefunds, eq(paymentRefunds.providerId, providerId)))) throw known();
      const made = await tx.execute(sql`insert into payment_refunds (id, workspace_id, payment_id, amount_paise, provider_id, refunded_on, created_by)
        values (${input.id}, ${ctx.workspaceId}, ${id}, ${input.amountPaise}, ${providerId}, ${input.refundedOn}, ${ctx.userId}) on conflict do nothing returning id`) as unknown as { rows: unknown[] };
      if (!made.rows.length) throw providerId && (await tx.$count(paymentRefunds, eq(paymentRefunds.providerId, providerId))) ? known() : idTaken();
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'invoice.payment_refunded', meta, { type: 'invoice', id: p.invoiceId });
      return this.one(tx, id);
    });
  }

  /** Asks for a link; the worker makes it within seconds. */
  async createLink(ctx: AuthContext, invoiceId: string, input: CreatePaymentLinkInput, meta: RequestMeta): Promise<{ link: PaymentLink; created: boolean }> {
    assertCan(ctx.role, 'payments.write');
    if (!this.key) throw off();
    return this.inTenant(ctx, async (tx) => {
      const i = await this.lockInvoice(tx, invoiceId);
      const [had] = await tx.select({ ...linkColumns, invoiceId: paymentLinks.invoiceId }).from(paymentLinks).where(eq(paymentLinks.id, input.id));
      if (had) {
        const { invoiceId: of, ...link } = had;
        if (of !== invoiceId || link.amountPaise !== input.amountPaise) throw idTaken();
        return { link: toLink(link), created: false };
      }
      const account = await this.readAccount(tx, ctx);
      if (!account || account.closing) throw refuse('not_connected', 'Connect Razorpay in Settings first');
      if (i.status !== 'sent') throw refuse('not_owed', 'Only an issued invoice that is not paid yet can have a payment link');
      if (input.amountPaise > i.totalPaise - i.paidPaise) throw refuse('more_than_owed', 'This is more than is still owed on the invoice');
      const [live] = await tx.select({ state: paymentLinks.state }).from(paymentLinks).where(and(eq(paymentLinks.invoiceId, invoiceId), sql`${paymentLinks.state} = any (array['making', 'open', 'cancelling', 'stuck'])`))
        .orderBy(sql`array_position(array['making', 'open', 'stuck', 'cancelling'], ${paymentLinks.state})`).limit(1);
      // With two that work a client could pay twice.
      if (live?.state === 'cancelling') throw refuse('link_closing', 'Razorpay is still closing the last payment link. Make a new one once that is done, usually within a minute.');
      if (live?.state === 'stuck') throw refuse('link_stuck', 'Razorpay did not let us cancel the last payment link, so the client may still pay it. Connect the Razorpay account it was made in again first.');
      if (live) throw refuse('link_exists', 'This invoice already has a payment link. Cancel it first.');
      const made = await tx.execute(sql`insert into payment_links (id, workspace_id, invoice_id, amount_paise, currency, created_by)
        values (${input.id}, ${ctx.workspaceId}, ${invoiceId}, ${input.amountPaise}, ${i.currency}, ${ctx.userId}) on conflict (id) do nothing returning id`) as unknown as { rows: unknown[] };
      if (!made.rows.length) throw idTaken();
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'invoice.payment_link_made', meta, { type: 'invoice', id: invoiceId });
      return { link: (await this.latestLink(tx, invoiceId))!, created: true };
    }).catch((err: unknown) => {
      // Disconnected at the same moment.
      throw pgCode(err) === 'C2B02' ? refuse('not_connected', 'Connect Razorpay in Settings first') : err;
    });
  }

  async cancelLink(ctx: AuthContext, invoiceId: string, linkId: string, meta: RequestMeta): Promise<void> {
    assertCan(ctx.role, 'payments.write');
    await this.inTenant(ctx, async (tx) => {
      await this.lockInvoice(tx, invoiceId);
      const mine = and(eq(paymentLinks.id, linkId), eq(paymentLinks.invoiceId, invoiceId));
      const [had] = await tx.select({ id: paymentLinks.id }).from(paymentLinks).where(mine);
      if (!had) throw notFound('Payment link');
      // One a worker may be making right now keeps its turn, so it is not looked for before it exists.
      const [gone] = await tx.update(paymentLinks).set({ state: 'cancelling', tries: 0, nextAt: sql`case when ${paymentLinks.state} = 'open' then now() else ${paymentLinks.nextAt} end` })
        .where(and(mine, sql`${paymentLinks.state} = any (array['making', 'open'])`)).returning({ id: paymentLinks.id });
      if (gone) await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'invoice.payment_link_cancelled', meta, { type: 'invoice', id: invoiceId });
    });
  }

  /** Razorpay's own calls. The signature covers the bytes as sent, and a payment told twice counts once. */
  async webhook(accountId: string, body: Buffer | undefined, signature: unknown): Promise<void> {
    if (!this.key || !body || typeof signature !== 'string' || !razorpaySigned(razorpayWebhookSecret(this.key, accountId), body, signature)) {
      throw new ForbiddenException({ error: { code: 'bad_signature', message: 'Not accepted' } });
    }
    let e: RazorpayEvent | null;
    try { e = JSON.parse(body.toString('utf8')) as RazorpayEvent | null; } catch { return; }
    if (!e) return;
    const link = e.payload?.payment_link?.entity;
    const paid = e.payload?.payment?.entity;
    const back = e.payload?.refund?.entity;
    // The account may have links that were not made here; those carry another reference.
    const linkId = typeof link?.reference_id === 'string' && UUID.test(link.reference_id) ? link.reference_id : null;
    // Whoever may see the settings of the connection knows the secret, so a signed call is only a hint: Razorpay is asked, and its answer counts.
    if ((e.event === 'payment_link.paid' || e.event === 'payment_link.partially_paid') && linkId && text(link?.id)) {
      const plink = text(link?.id)!;
      const said = await this.ask(accountId, `payment_links/${encodeURIComponent(plink)}`);
      const got = said?.reference_id === linkId && Array.isArray(said.payments) ? (said.payments as Record<string, unknown>[]).filter((p) => p?.status === 'captured' && text(p.payment_id)) : [];
      // Razorpay writes this amount as text in some answers.
      for (const p of got) await withoutTenant(this.db, (tx) => tx.execute(sql`select payment_received(${newId()}::uuid, ${accountId}::uuid, ${linkId}::uuid, ${plink}, ${text(p.payment_id)}, ${whole(Number(p.amount))},
        ${text(said!.currency)}, ${text(p.method)}, ${at(p.created_at)}::timestamptz)`));
      if (got.length) return;
    }
    if (typeof e.event === 'string' && e.event.startsWith('payment_link.') && linkId) {
      await withoutTenant(this.db, (tx) => tx.execute(sql`select payment_link_look(${accountId}::uuid, ${linkId}::uuid, ${text(link?.id)})`));
    } else if ((e.event === 'refund.processed' || e.event === 'refund.failed') && text(back?.id)) {
      const id = text(back?.id)!;
      const said = await this.ask(accountId, `refunds/${encodeURIComponent(id)}`);
      const payment = text(said?.payment_id);
      if (!said || !payment) return;
      const known = await this.checkRefunds(accountId, payment, id);
      if (said.status !== 'processed') return;
      const { rows: [r] } = (await withoutTenant(this.db, (tx) => tx.execute(sql`select payment_refunded(${accountId}::uuid, ${payment}, ${id}, ${whole(said.amount)}, ${at(said.created_at)}::timestamptz, ${JSON.stringify(known)}::jsonb) as ok`))) as unknown as { rows: { ok: boolean | null }[] };
      // Another one was written down meanwhile: Razorpay calls again.
      if (r!.ok === null) throw noAnswer();
    }
  }

  /** Has Razorpay confirm the refunds of an invoice that were written down by hand, when the account they were made in is connected. */
  async confirmRefunds(ctx: AuthContext, invoiceId: string): Promise<void> {
    const { account, of } = await this.inTenant(ctx, async (tx) => ({
      account: await this.readAccount(tx, ctx),
      of: await tx.selectDistinct({ id: payments.providerId }).from(payments).innerJoin(paymentRefunds, and(eq(paymentRefunds.workspaceId, payments.workspaceId), eq(paymentRefunds.paymentId, payments.id)))
        .where(and(eq(payments.invoiceId, invoiceId), isNotNull(paymentRefunds.providerId), eq(paymentRefunds.verified, false))),
    }));
    if (!account) return;
    // Another Razorpay account knows neither the payment nor its refund, which says nothing about them.
    for (const p of of) if (await this.ask(account.id, `payments/${encodeURIComponent(p.id!)}`)) await this.checkRefunds(account.id, p.id!, '');
  }

  /**
   * Looks up at Razorpay what was written down by hand for a payment while nobody could be asked. A slip in it goes, or the same
   * money counts twice. Answers the refunds whose money is still on its way: those are looked at again when Razorpay tells of them.
   */
  private async checkRefunds(accountId: string, payment: string, refund: string): Promise<string[]> {
    const { rows: unsure } = (await withoutTenant(this.db, (tx) => tx.execute(sql`select * from payment_refunds_unsure(${accountId}::uuid, ${payment}, ${refund})`))) as unknown as { rows: { id: string; refund: string; of: string }[] };
    if (!unsure.length) return [];
    const checked = await Promise.all(unsure.map(async (u) => {
      const said = await this.ask(accountId, `refunds/${encodeURIComponent(u.refund)}`);
      if (said && (!text(said.payment_id) || !whole(said.amount))) throw noAnswer();
      const there = said && said.payment_id === u.of && said.status !== 'failed';
      return { id: u.id, refund: u.refund, amount: there ? whole(said.amount) : null, sure: said?.status === 'processed' };
    }));
    await withoutTenant(this.db, (tx) => tx.execute(sql`select payment_refunds_checked(${accountId}::uuid, ${JSON.stringify(checked)}::jsonb)`));
    return checked.filter((c) => c.amount && !c.sure).map((c) => c.refund);
  }

  /** What Razorpay has at this address with the keys of now; null when that account does not have it. No answer is not a no: Razorpay calls again. */
  private async ask(accountId: string, path: string): Promise<Record<string, unknown> | null> {
    const { rows: [a] } = (await withoutTenant(this.db, (tx) => tx.execute(sql`select * from payment_account_keys(${accountId}::uuid)`))) as unknown as { rows: { workspace_id: string; key_id: string; key_secret: Uint8Array }[] };
    if (!a || !this.key) return null;
    let secret: string | null = null;
    try { secret = openCredential(this.key, a.workspace_id, a.key_secret); } catch { /* sealed with a server key we no longer have: as good as refused */ }
    const said = secret === null ? { status: 401, body: {} } : await razorpayCall(a.key_id, secret, 'GET', path, undefined, this.fetcher).catch(() => null);
    if (said?.status === 200) return said.body;
    if (said && [400, 404].includes(said.status)) return null;
    if (said?.status === 401) throw refuse('keys_refused', 'Razorpay refuses the keys saved here. Save working ones in Settings first.');
    throw noAnswer();
  }

  private async readAccount(tx: Tx, ctx: AuthContext): Promise<PaymentAccount | null> {
    const [a] = await tx.select(accountColumns).from(paymentAccounts).where(and(eq(paymentAccounts.workspaceId, ctx.workspaceId), isNull(paymentAccounts.disconnectedAt)));
    if (!a) return null;
    return { ...a, mode: a.keyId.startsWith('rzp_live_') ? 'live' : 'test', webhookSecret: this.key && can(ctx.role, 'payments.manage') ? razorpayWebhookSecret(this.key, a.id) : null };
  }

  private async lockInvoice(tx: Tx, id: string) {
    const [i] = await tx.select({ status: invoices.status, currency: invoices.currency, totalPaise: invoices.totalPaise, paidPaise: invoices.paidPaise }).from(invoices)
      .where(and(eq(invoices.id, id), isNull(invoices.deletedAt))).for('update');
    if (!i) throw notFound('Invoice');
    if (i.status === 'draft') throw refuse('invoice_draft', 'Issue the invoice first');
    return i;
  }

  private async read(tx: Tx, where: SQL | undefined, limit: number): Promise<Payment[]> {
    const found = await tx.select(columns).from(payments).innerJoin(invoices, and(eq(invoices.workspaceId, payments.workspaceId), eq(invoices.id, payments.invoiceId)))
      .where(where).orderBy(desc(payments.paidOn), desc(payments.id)).limit(limit);
    return found.map(({ fy, seq, ...p }) => ({ ...p, invoiceNumber: invoiceNumber(fy!, seq!) }));
  }

  private async one(tx: Tx, id: string): Promise<Payment> {
    const [p] = await this.read(tx, eq(payments.id, id), 1);
    if (!p) throw notFound('Payment');
    return p;
  }

  private async latestLink(tx: Tx, invoiceId: string): Promise<PaymentLink | null> {
    const [l] = await tx.select(linkColumns).from(paymentLinks).where(eq(paymentLinks.invoiceId, invoiceId))
      // One that works first, then one Razorpay did not cancel, however old.
      .orderBy(sql`${paymentLinks.state} in ('making', 'open') desc, ${paymentLinks.state} = 'stuck' desc, ${paymentLinks.state} = 'cancelling' desc`, desc(paymentLinks.createdAt), desc(paymentLinks.id)).limit(1);
    return l ? toLink(l) : null;
  }

  private inTenant<T>(ctx: AuthContext, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return withTenant(this.db, { workspaceId: ctx.workspaceId, actorId: ctx.userId }, fn);
  }
}
