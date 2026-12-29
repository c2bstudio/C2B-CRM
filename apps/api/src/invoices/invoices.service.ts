import { BadRequestException, ConflictException, ForbiddenException, GoneException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, desc, eq, ilike, inArray, invoices, isNotNull, isNull, newId, or, paymentLinks, paymentRefunds, payments, quotes, sql, withTenant, workspaces, type Db, type SQL, type Tx } from '@c2b/db';
import {
  invoiceNumber, quoteTotals,
  type CreateInvoiceInput, type Invoice, type InvoiceItem, type InvoicePage, type InvoiceStatus, type ListInvoicesQuery, type UpdateInvoiceInput,
} from '@c2b/schemas';
import { DB } from '../tokens.js';
import { AuthService, pgCode, pgConstraint, type AuthContext, type RequestMeta } from '../auth/auth.service.js';
import { PaymentsService } from '../payments/payments.service.js';
import { assertCan, can } from '../permissions.js';
import { contactNotFound, decodeCursor, idReused, encodeCursor, likeLiteral, lockContact, lockLiveProject, projectNotFound, assertSameCreate, bodyHash } from '../paging.js';

const notFound = () => new NotFoundException({ error: { code: 'not_found', message: 'Invoice not found' } });
class RefundUnconfirmed extends ConflictException {
  constructor() { super({ error: { code: 'refund_unconfirmed', message: 'Razorpay has not confirmed a refund that was written down here. Connect the Razorpay account it was made in, and void the invoice once the money has gone back.' } }); }
}
const locked = () => new ConflictException({ error: { code: 'invoice_locked', message: 'An issued invoice cannot be changed. Void it and make a new one.' } });
const quoteNotFound = () => new BadRequestException({ error: { code: 'quote_not_found', message: 'That proposal is not in this workspace' } });

const columns = {
  id: invoices.id, fy: invoices.fy, seq: invoices.seq, title: invoices.title, contactId: invoices.contactId,
  quoteId: invoices.quoteId, projectId: invoices.projectId, retainerId: invoices.retainerId, status: invoices.status, currency: invoices.currency,
  items: invoices.items, subtotalPaise: invoices.subtotalPaise, taxPaise: invoices.taxPaise, totalPaise: invoices.totalPaise,
  notes: invoices.notes, dueOn: invoices.dueOn, placeOfSupply: invoices.placeOfSupply, template: invoices.template, paidPaise: invoices.paidPaise, refundedPaise: invoices.refundedPaise, issuedAt: invoices.issuedAt, paidAt: invoices.paidAt, voidedAt: invoices.voidedAt,
  createdAt: invoices.createdAt, updatedAt: invoices.updatedAt, revision: invoices.revision,
};
type Row = Pick<typeof invoices.$inferSelect, keyof typeof columns>;
const iso = (d: Date | null) => d?.toISOString() ?? null;

const toInvoice = ({ fy, seq, ...r }: Row): Invoice => ({
  ...r,
  number: fy !== null && seq !== null ? invoiceNumber(fy, seq) : null,
  status: r.status as InvoiceStatus,
  items: r.items as InvoiceItem[],
  issuedAt: iso(r.issuedAt), paidAt: iso(r.paidAt), voidedAt: iso(r.voidedAt),
  createdAt: r.createdAt.toISOString(), updatedAt: r.updatedAt.toISOString(),
});

/** What the invoice says; it changes only while a draft (migration 0018 holds this too). */
const CONTENT = ['title', 'contactId', 'currency', 'items', 'dueOn', 'placeOfSupply'] as const;

/** The steps an invoice may take, as in the database trigger. */
const STEPS: Record<InvoiceStatus, readonly InvoiceStatus[]> = {
  draft: ['sent'], sent: ['paid', 'void'], paid: ['sent', 'void'], void: [],
};
const STATUS_WORD: Record<InvoiceStatus, string> = { draft: 'a draft', sent: 'issued', paid: 'paid', void: 'void' };
const AUDIT: Record<InvoiceStatus, string> = { draft: 'invoice.updated', sent: 'invoice.issued', paid: 'invoice.paid', void: 'invoice.voided' };

/** INV/26-27/99999 is the longest number GST's 16 characters allow (migration 0019 holds it too). */
const MAX_INVOICES_A_YEAR = 99_999;

/** "INV/26-27/0012", "inv 12", "0012" or "12" finds invoice 12 (of that year, when given). */
const NUMBER_SEARCH = /^(?:inv[/\s-]*)?(?:(\d{2})-\d{2}[/\s-]*)?0*(\d{1,9})$/i;

/** Invoices use the contact permissions, as proposals do. */
@Injectable()
export class InvoicesService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly auth: AuthService,
    private readonly payments: PaymentsService,
  ) {}

  async list(ctx: AuthContext, query: ListInvoicesQuery): Promise<InvoicePage> {
    assertCan(ctx.role, 'contacts.read');
    const where: SQL[] = [isNull(invoices.deletedAt)];
    if (query.status) where.push(eq(invoices.status, query.status));
    if (query.contactId) where.push(eq(invoices.contactId, query.contactId));
    if (query.projectId) where.push(eq(invoices.projectId, query.projectId));
    if (query.retainerId) where.push(eq(invoices.retainerId, query.retainerId));
    if (query.q) {
      const match: SQL[] = [ilike(invoices.title, `%${likeLiteral(query.q)}%`)];
      const n = NUMBER_SEARCH.exec(query.q.trim());
      if (n) {
        const bySeq = eq(invoices.seq, Number(n[2]));
        match.push(n[1] ? and(bySeq, sql`${invoices.fy} % 100 = ${Number(n[1])}`)! : bySeq);
      }
      where.push(or(...match)!);
    }
    if (query.cursor) {
      const [at, id] = decodeCursor(query.cursor);
      where.push(sql`(${invoices.createdAt}, ${invoices.id}) < (${at}::timestamptz, ${id}::uuid)`);
    }
    const found = await this.inTenant(ctx, (tx) =>
      tx.select({ ...columns, at: sql<string>`to_char(${invoices.createdAt} at time zone 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') || '+00'` })
        .from(invoices)
        .where(and(...where))
        .orderBy(desc(invoices.createdAt), desc(invoices.id))
        .limit(query.limit + 1));
    const page = found.slice(0, query.limit);
    const last = page.at(-1);
    return {
      items: page.map(({ at: _at, ...r }) => toInvoice(r)),
      nextCursor: found.length > query.limit && last ? encodeCursor(last.at, last.id) : null,
    };
  }

  async get(ctx: AuthContext, id: string): Promise<Invoice> {
    assertCan(ctx.role, 'contacts.read');
    const [row] = await this.inTenant(ctx, (tx) =>
      tx.select(columns).from(invoices).where(and(eq(invoices.id, id), isNull(invoices.deletedAt))));
    if (!row) throw notFound();
    return toInvoice(row);
  }

  /**
   * Makes a draft. With quoteId it bills that accepted proposal, copying
   * whatever the input leaves out; a proposal has one live invoice at a time.
   * A client-made id makes a retry return the first one.
   */
  async create(ctx: AuthContext, input: CreateInvoiceInput, meta: RequestMeta): Promise<{ invoice: Invoice; created: boolean }> {
    assertCan(ctx.role, 'contacts.write');
    // What is left out comes from the proposal, and the answer shows it.
    if (input.quoteId && ctx.scopes && !ctx.scopes.includes('proposals:read')) {
      throw new ForbiddenException({ error: { code: 'missing_scope', message: 'This key may not read proposals, so it cannot bill one' } });
    }
    const id = input.id ?? newId();
    // Which version of the proposal was on the screen is a check, not part of what to make.
    const hash = bodyHash({ ...input, quoteRevision: undefined });
    return this.inTenant(ctx, async (tx) => {
      if (input.id) {
        const earlier = await this.replay(tx, id, hash);
        if (earlier) return { invoice: earlier, created: false };
      }
      let draft: Awaited<ReturnType<InvoicesService['prepare']>>;
      try {
        draft = await this.prepare(tx, ctx, input);
      } catch (err) {
        // A concurrent create with this id may have committed since the first
        // look, and the proposal, client or project changed after it: then
        // this is a replay, not a bad reference. Look again before refusing.
        if (input.id && (err instanceof BadRequestException || err instanceof ConflictException)) {
          const earlier = await this.replay(tx, id, hash);
          if (earlier) return { invoice: earlier, created: false };
        }
        throw err;
      }
      const { title, contactId, currency, items } = draft;
      const { subtotalPaise, taxPaise, totalPaise } = quoteTotals(items);
      const [row] = await this.mapErrors(() => tx.insert(invoices).values({
        id, workspaceId: ctx.workspaceId, createHash: hash, title, contactId, quoteId: input.quoteId ?? null,
        projectId: input.projectId ?? null, currency, items, subtotalPaise, taxPaise, totalPaise,
        notes: input.notes ?? null, dueOn: input.dueOn ?? null, placeOfSupply: input.placeOfSupply ?? null,
      }).onConflictDoNothing({ target: invoices.id }).returning(columns));
      if (!row) {
        // A concurrent retry with this id committed first.
        const earlier = await this.replay(tx, id, hash);
        if (earlier) return { invoice: earlier, created: false };
        throw new ConflictException({ error: { code: 'id_taken', message: 'Use a new id for this invoice' } });
      }
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'invoice.created', meta, { type: 'invoice', id, diff: input.quoteId ? { quoteId: input.quoteId } : undefined });
      return { invoice: toInvoice(row), created: true };
    });
  }

  /**
   * Checks the proposal, client and project, holding locks on them until the
   * transaction ends, and works out what the draft says. A proposal is locked
   * for update: billing it runs one request at a time.
   */
  private async prepare(tx: Tx, ctx: AuthContext, input: CreateInvoiceInput) {
    let fromQuote: Pick<typeof quotes.$inferSelect, 'title' | 'contactId' | 'currency' | 'items'> | undefined;
    if (input.quoteId) {
      const [q] = await tx.select({ title: quotes.title, contactId: quotes.contactId, currency: quotes.currency, items: quotes.items, status: quotes.status, revision: quotes.revision })
        .from(quotes).where(and(eq(quotes.id, input.quoteId), isNull(quotes.deletedAt))).for('update');
      if (!q) throw quoteNotFound();
      if (input.id) {
        // With the proposal locked, a retry that waited here may find its own
        // first create committed: refuse, and the caller replays it.
        const [mine] = await tx.select({ id: invoices.id }).from(invoices).where(eq(invoices.id, input.id));
        if (mine) throw quoteInvoiced(mine.id);
      }
      if (input.quoteRevision !== undefined && input.quoteRevision !== q.revision) {
        throw new ConflictException({ error: { code: 'stale', message: 'This proposal changed since you opened it. Look at the latest first.' } });
      }
      if (q.status !== 'accepted') {
        throw new ConflictException({ error: { code: 'quote_not_accepted', message: 'Only an accepted proposal can be invoiced' } });
      }
      const [live] = await tx.select({ id: invoices.id }).from(invoices)
        .where(and(eq(invoices.quoteId, input.quoteId), isNull(invoices.deletedAt), sql`${invoices.status} <> 'void'`));
      if (live) throw quoteInvoiced(live.id);
      fromQuote = q;
    }
    const contactId = input.contactId !== undefined ? input.contactId : fromQuote?.contactId ?? null;
    if (contactId) await lockContact(tx, contactId);
    if (input.projectId) await lockLiveProject(tx, input.projectId);
    const currency = input.currency ?? fromQuote?.currency
      ?? (await tx.select({ c: workspaces.currency }).from(workspaces).where(eq(workspaces.id, ctx.workspaceId)))[0]?.c ?? 'INR';
    const items = input.items ?? (fromQuote?.items as InvoiceItem[] | undefined) ?? [];
    return { title: input.title ?? fromQuote!.title, contactId, currency, items };
  }

  /**
   * Content changes only in draft, or in the request that issues it. Issuing
   * takes the next number in the financial year (April to March, in the
   * workspace's time zone) under a per-workspace, per-year lock, so numbers
   * run without gaps. A step to the status it already has changes nothing.
   */
  async update(ctx: AuthContext, id: string, input: UpdateInvoiceInput, meta: RequestMeta): Promise<Invoice> {
    assertCan(ctx.role, 'contacts.write');
    const changes = Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined)) as UpdateInvoiceInput;
    if (!Object.keys(changes).length) return this.get(ctx, id);
    const change = () => this.inTenant(ctx, async (tx) => {
      const [current] = await tx.select(columns).from(invoices)
        .where(and(eq(invoices.id, id), isNull(invoices.deletedAt))).for('update');
      if (!current) throw notFound();
      const from = current.status as InvoiceStatus;
      const to = changes.status ?? from;
      const { expectedRevision, expectedUpdatedAt, ...edits } = changes;
      const stale = expectedRevision !== undefined ? expectedRevision !== current.revision
        : expectedUpdatedAt !== undefined && expectedUpdatedAt !== current.updatedAt.toISOString();
      if (stale) {
        // Already where this request would take it (a retry after a lost answer): report it as done.
        const onlyStatus = Object.keys(edits).every((k) => k === 'status');
        if (onlyStatus && edits.status === from) return toInvoice(current);
        throw new ConflictException({ error: { code: 'invoice_changed', message: 'This invoice changed since you opened it. Reload to see the latest.' } });
      }
      // A paid one can be voided only when payments were recorded and all of it went back, which the check below makes sure of.
      if (to !== from && (!STEPS[from].includes(to) || (from === 'paid' && to === 'void' && !current.paidPaise))) {
        throw new ConflictException({ error: { code: 'invoice_status_step', message: `An invoice that is ${STATUS_WORD[from]} cannot become ${STATUS_WORD[to]}` } });
      }
      // Marking a paid invoice unpaid clears its payment: only from a page that shows the current version. Voiding it is as final.
      if (from === 'paid' && to !== 'paid' && expectedRevision === undefined && expectedUpdatedAt === undefined) {
        throw new ConflictException({ error: { code: 'invoice_changed', message: 'Reload the invoice before changing its status.' } });
      }
      if (from === 'paid' && to === 'sent' && current.paidPaise > 0 && current.paidPaise >= current.totalPaise) {
        throw new ConflictException({ error: { code: 'invoice_has_payments', message: 'Its payments cover this invoice. Remove a payment to make it owed again.' } });
      }
      // Before the amounts are compared: one that was written down may be put right.
      if (from !== to && to === 'void' && (await tx.select({ id: paymentRefunds.id }).from(paymentRefunds).innerJoin(payments, and(eq(payments.workspaceId, paymentRefunds.workspaceId), eq(payments.id, paymentRefunds.paymentId)))
        .where(and(eq(payments.invoiceId, id), isNotNull(paymentRefunds.providerId), eq(paymentRefunds.verified, false))).limit(1)).length) {
        throw new RefundUnconfirmed();
      }
      if (from !== to && to === 'void' && current.paidPaise > current.refundedPaise) {
        throw new ConflictException({ error: { code: 'invoice_has_payments', message: 'Money came in for this invoice. Refund or remove its payments before voiding it.' } });
      }
      if (from !== to && to === 'void') {
        const [live] = await tx.select({ state: paymentLinks.state }).from(paymentLinks).where(and(eq(paymentLinks.invoiceId, id), inArray(paymentLinks.state, ['making', 'open', 'cancelling', 'stuck']))).orderBy(sql`array_position(array['making', 'open', 'stuck', 'cancelling'], ${paymentLinks.state})`).limit(1);
        if (live) {
          throw new ConflictException({ error: { code: 'link_open', message: live.state === 'cancelling'
            ? 'Razorpay is still closing the payment link of this invoice. Void it once the link is closed, usually within a minute. If it takes long, look in Settings whether Razorpay still accepts your keys.'
            : live.state === 'stuck'
              ? 'Razorpay did not let us cancel a payment link of this invoice, so the client may still be able to pay it. Its card below says what to do.'
              : 'The client can still pay this invoice by its payment link. Cancel the link first, then void the invoice.' } });
        }
      }
      if (from !== 'draft' && CONTENT.some((k) => changes[k] !== undefined)) throw locked();
      if (changes.contactId) await lockContact(tx, changes.contactId);
      if (changes.projectId) await lockLiveProject(tx, changes.projectId);

      const { items, status: _s, ...rest } = edits;
      const set: Record<string, unknown> = { ...rest };
      if (items) Object.assign(set, { items }, (({ lines: _l, ...t }) => t)(quoteTotals(items)));
      if (to !== from) {
        set.status = to;
        if (to === 'sent' && from === 'draft') {
          const contactId = changes.contactId !== undefined ? changes.contactId : current.contactId;
          const count = (items ?? (current.items as InvoiceItem[])).length;
          if (!contactId || !count) {
            throw new ConflictException({ error: { code: 'invoice_incomplete', message: 'Add a client and at least one item before issuing' } });
          }
          // The client must still be live when the invoice is issued.
          if (!changes.contactId) await lockContact(tx, contactId);
          Object.assign(set, await this.nextNumber(tx, ctx.workspaceId), { issuedAt: sql`now()` });
        }
        if (to === 'paid') set.paidAt = sql`now()`;
        if (from === 'paid') set.paidAt = null;
        if (to === 'void') set.voidedAt = sql`now()`;
      }
      // Only the status it already has (a retry after a lost answer): nothing to write or audit.
      if (!Object.keys(set).length) return toInvoice(current);

      set.revision = sql`${invoices.revision} + 1`;
      const [row] = await this.mapErrors(() => tx.update(invoices).set(set as Partial<typeof invoices.$inferInsert>).where(eq(invoices.id, id)).returning(columns));
      const action = to === from ? 'invoice.updated' : from === 'paid' && to === 'sent' ? 'invoice.unpaid' : AUDIT[to];
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, action, meta, { type: 'invoice', id, diff: { fields: Object.keys(edits) } });
      return toInvoice(row!);
    });
    return change().catch(async (err: unknown) => {
      // Only that keeps it from being voided. Correcting refunds is not for an API key, which may change invoices alone.
      if (!(err instanceof RefundUnconfirmed) || ctx.keyId || !can(ctx.role, 'payments.write')) throw err;
      await this.payments.confirmRefunds(ctx, id);
      return change();
    });
  }

  /** Soft delete, drafts only; an issued invoice is voided instead. Deleting a deleted draft succeeds. */
  async remove(ctx: AuthContext, id: string, meta: RequestMeta): Promise<void> {
    assertCan(ctx.role, 'contacts.write');
    await this.inTenant(ctx, async (tx) => {
      const deleted = await tx.update(invoices).set({ deletedAt: sql`now()` })
        .where(and(eq(invoices.id, id), isNull(invoices.deletedAt), eq(invoices.status, 'draft'))).returning({ id: invoices.id });
      if (deleted.length) {
        await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'invoice.deleted', meta, { type: 'invoice', id });
        return;
      }
      const [exists] = await tx.select({ status: invoices.status, deletedAt: invoices.deletedAt }).from(invoices).where(eq(invoices.id, id));
      if (!exists) throw notFound();
      if (!exists.deletedAt) {
        throw new ConflictException({ error: { code: 'invoice_issued', message: 'An issued invoice cannot be deleted. Void it instead.' } });
      }
    });
  }

  /** The workspace's current financial year and the next number in it, holding that year's lock until commit. */
  private async nextNumber(tx: Tx, workspaceId: string): Promise<{ fy: number; seq: number }> {
    const [{ fy }] = await tx.select({
      fy: sql<number>`extract(year from (now() at time zone ${workspaces.timezone}) - interval '3 months')::int`,
    }).from(workspaces).where(eq(workspaces.id, workspaceId)) as [{ fy: number }];
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('invoice_number:' || ${workspaceId} || ':' || ${fy}, 0))`);
    const [{ next }] = await tx.select({ next: sql<number>`coalesce(max(${invoices.seq}), 0) + 1` })
      .from(invoices).where(eq(invoices.fy, fy)) as [{ next: number }];
    if (Number(next) > MAX_INVOICES_A_YEAR) {
      throw new ConflictException({ error: { code: 'invoice_numbers_full', message: `This financial year already has ${MAX_INVOICES_A_YEAR.toLocaleString('en-IN')} invoices, the most a GST number can hold. Contact support.` } });
    }
    return { fy: Number(fy), seq: Number(next) };
  }

  private inTenant<T>(ctx: AuthContext, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return withTenant(this.db, { workspaceId: ctx.workspaceId, actorId: ctx.userId }, fn);
  }

  private async replay(tx: Tx, id: string, hash: Buffer): Promise<Invoice | null> {
    const [existing] = await tx.select({ ...columns, deletedAt: invoices.deletedAt, createHash: invoices.createHash }).from(invoices).where(eq(invoices.id, id));
    if (!existing) return null;
    if (existing.deletedAt) throw new GoneException({ error: { code: 'invoice_deleted', message: 'This invoice was created and has since been deleted' } });
    if (existing.retainerId) throw idReused(); // made by us each month, never by a create
    assertSameCreate(existing.createHash, hash);
    const { deletedAt: _deleted, createHash: _hash, ...row } = existing;
    return toInvoice(row);
  }

  private async mapErrors<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (err) {
      const constraint = pgConstraint(err);
      if (pgCode(err) === '23503' && constraint === 'fk_invoices_contact') throw contactNotFound();
      if (pgCode(err) === '23503' && constraint === 'fk_invoices_project') throw projectNotFound();
      if (pgCode(err) === '23503' && constraint === 'fk_invoices_quote') throw quoteNotFound();
      if (pgCode(err) === '23505' && constraint === 'uq_invoices_ws_quote') throw quoteInvoiced(null);
      if (constraint === 'invoices_rebilled_in_rupees') throw new ConflictException({ error: { code: 'billed_in_rupees', message: 'This invoice bills a client workspace, so it stays in rupees' } });
      if (pgCode(err) === 'C2B02') throw locked();
      throw err;
    }
  }
}

function quoteInvoiced(invoiceId: string | null) {
  return new ConflictException({ error: { code: 'quote_invoiced', message: 'This proposal already has an invoice. Void it to bill again.', ...(invoiceId ? { invoiceId } : {}) } });
}
