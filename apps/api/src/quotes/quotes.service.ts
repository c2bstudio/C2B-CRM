import { ConflictException, GoneException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, clientAnswers, desc, eq, ilike, isNull, newId, or, quotes, sql, withTenant, workspaces, type Db, type SQL, type Tx } from '@c2b/db';
import { quoteTotals, type CreateQuoteInput, type ListQuotesQuery, type Quote, type QuoteItem, type QuotePage, type QuoteStatus, type RemoveQuoteQuery, type UpdateQuoteInput } from '@c2b/schemas';
import { DB } from '../tokens.js';
import { AuthService, pgCode, pgConstraint, type AuthContext, type RequestMeta } from '../auth/auth.service.js';
import { assertCan } from '../permissions.js';
import { contactNotFound, decodeCursor, encodeCursor, likeLiteral, lockContact, assertSameCreate, bodyHash } from '../paging.js';

const notFound = () => new NotFoundException({ error: { code: 'not_found', message: 'Proposal not found' } });
const locked = () => new ConflictException({ error: { code: 'quote_locked', message: 'Move the proposal back to draft to change its contents' } });

const columns = {
  id: quotes.id, number: quotes.number, title: quotes.title, contactId: quotes.contactId, status: quotes.status,
  currency: quotes.currency, items: quotes.items, subtotalPaise: quotes.subtotalPaise, taxPaise: quotes.taxPaise,
  totalPaise: quotes.totalPaise, notes: quotes.notes, validUntil: quotes.validUntil, template: quotes.template,
  sentAt: quotes.sentAt, acceptedAt: quotes.acceptedAt, declinedAt: quotes.declinedAt,
  revision: quotes.revision, createdAt: quotes.createdAt, updatedAt: quotes.updatedAt,
};
type Row = Pick<typeof quotes.$inferSelect, keyof typeof columns>;
const iso = (d: Date | null) => d?.toISOString() ?? null;

const toQuote = (r: Row): Quote => ({
  ...r,
  status: r.status as QuoteStatus,
  items: r.items as QuoteItem[],
  sentAt: iso(r.sentAt), acceptedAt: iso(r.acceptedAt), declinedAt: iso(r.declinedAt),
  createdAt: r.createdAt.toISOString(), updatedAt: r.updatedAt.toISOString(),
});

/** Fields that make up the offer itself; they change only while the quote is a draft. */
const CONTENT = ['title', 'contactId', 'currency', 'items', 'validUntil'] as const;

const stale = () => new ConflictException({ error: { code: 'stale', message: 'This proposal changed since you opened it, maybe by the client. Look at the latest and try again.' } });

/** The time columns for a move to `to`: each outcome keeps its own time, and sending is remembered. */
function stepTimes(from: string, to: QuoteStatus) {
  const now = sql`now()`;
  return {
    // Each sending has its own time: a reopened proposal can go to someone else.
    sentAt: to === 'draft' ? undefined : from === 'draft' ? now : sql`coalesce(${quotes.sentAt}, now())`,
    acceptedAt: to === 'accepted' ? now : null,
    declinedAt: to === 'declined' ? now : null,
  };
}

/** Quotes use the contact permissions: whoever may change contacts may write proposals. */
@Injectable()
export class QuotesService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly auth: AuthService,
  ) {}

  async list(ctx: AuthContext, query: ListQuotesQuery): Promise<QuotePage> {
    assertCan(ctx.role, 'contacts.read');
    const where: SQL[] = [isNull(quotes.deletedAt)];
    if (query.status) where.push(eq(quotes.status, query.status));
    if (query.q) {
      const match: SQL[] = [ilike(quotes.title, `%${likeLiteral(query.q)}%`)];
      // "P-0012", "p12" or "12" finds proposal 12.
      const n = /^(?:p-?)?0*(\d{1,9})$/i.exec(query.q.trim());
      if (n) match.push(eq(quotes.number, Number(n[1])));
      where.push(or(...match)!);
    }
    if (query.cursor) {
      const [at, id] = decodeCursor(query.cursor);
      where.push(sql`(${quotes.createdAt}, ${quotes.id}) < (${at}::timestamptz, ${id}::uuid)`);
    }
    const found = await this.inTenant(ctx, (tx) =>
      tx.select({ ...columns, at: sql<string>`to_char(${quotes.createdAt} at time zone 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') || '+00'` })
        .from(quotes)
        .where(and(...where))
        .orderBy(desc(quotes.createdAt), desc(quotes.id))
        .limit(query.limit + 1));
    const page = found.slice(0, query.limit);
    const last = page.at(-1);
    return {
      items: page.map(({ at: _at, ...r }) => toQuote(r)),
      nextCursor: found.length > query.limit && last ? encodeCursor(last.at, last.id) : null,
    };
  }

  async get(ctx: AuthContext, id: string): Promise<Quote> {
    assertCan(ctx.role, 'contacts.read');
    const [row] = await this.inTenant(ctx, (tx) =>
      tx.select(columns).from(quotes).where(and(eq(quotes.id, id), isNull(quotes.deletedAt))));
    if (!row) throw notFound();
    return toQuote(row);
  }

  /**
   * Creates a draft with the next number in the workspace. A client-made id
   * makes a retry return the first one, as with contacts. The currency
   * defaults to the workspace's.
   */
  async create(ctx: AuthContext, input: CreateQuoteInput, meta: RequestMeta): Promise<{ quote: Quote; created: boolean }> {
    assertCan(ctx.role, 'contacts.write');
    return this.inTenant(ctx, (tx) => this.createInTx(tx, ctx, input, meta));
  }

  /** Same as create, inside a caller's transaction so deal conversion stays atomic. */
  async createInTx(tx: Tx, ctx: AuthContext, input: CreateQuoteInput, meta: RequestMeta): Promise<{ quote: Quote; created: boolean }> {
    assertCan(ctx.role, 'contacts.write');
    const id = input.id ?? newId();
    const hash = bodyHash(input);
    if (input.id) {
      const earlier = await this.replay(tx, id, hash);
      if (earlier) return { quote: earlier, created: false };
    }
    if (input.contactId) await lockContact(tx, input.contactId);
    // One number at a time per workspace; held until this transaction ends.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('quote_number:' || ${ctx.workspaceId}, 0))`);
    if (input.id) {
      // A concurrent retry may have committed while this one waited for the lock.
      const earlier = await this.replay(tx, id, hash);
      if (earlier) return { quote: earlier, created: false };
    }
    const [{ next }] = await tx.select({ next: sql<number>`coalesce(max(${quotes.number}), 0) + 1` }).from(quotes) as [{ next: number }];
    const currency = input.currency ?? (await tx.select({ c: workspaces.currency }).from(workspaces).where(eq(workspaces.id, ctx.workspaceId)))[0]?.c ?? 'INR';
    const items = input.items ?? [];
    const { subtotalPaise, taxPaise, totalPaise } = quoteTotals(items);
    const [row] = await this.mapErrors(() => tx.insert(quotes).values({
      id, workspaceId: ctx.workspaceId, createHash: hash, number: Number(next), title: input.title, contactId: input.contactId ?? null,
      currency, items, subtotalPaise, taxPaise, totalPaise, notes: input.notes ?? null, validUntil: input.validUntil ?? null,
    }).onConflictDoNothing({ target: quotes.id }).returning(columns));
    if (!row) throw new ConflictException({ error: { code: 'id_taken', message: 'Use a new id for this proposal' } });
    await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'quote.created', meta, { type: 'quote', id });
    return { quote: toQuote(row), created: true };
  }

  /** Returns a live proposal inside a caller's transaction, or null if absent or deleted. */
  async findInTx(tx: Tx, id: string): Promise<Quote | null> {
    const [row] = await tx.select(columns).from(quotes).where(and(eq(quotes.id, id), isNull(quotes.deletedAt)));
    return row ? toQuote(row) : null;
  }

  /**
   * Status and notes change at any time. The offer itself (title, contact,
   * currency, items, valid until) changes only in draft, or in the same
   * request that moves the quote back to draft.
   */
  async update(ctx: AuthContext, id: string, input: UpdateQuoteInput, meta: RequestMeta): Promise<Quote> {
    assertCan(ctx.role, 'contacts.write');
    const { expectedRevision, ...asked } = input;
    const changes = Object.fromEntries(Object.entries(asked).filter(([, v]) => v !== undefined)) as UpdateQuoteInput;
    if (!Object.keys(changes).length) return this.get(ctx, id);
    return this.inTenant(ctx, async (tx) => {
      if (changes.contactId) await lockContact(tx, changes.contactId);
      const [current] = await tx.select(columns).from(quotes)
        .where(and(eq(quotes.id, id), isNull(quotes.deletedAt))).for('update');
      if (!current) throw notFound();
      const status = changes.status ?? (current.status as QuoteStatus);
      // A status it already has is a retry, not a stale page.
      const moves = changes.status !== undefined && changes.status !== current.status;
      const unseen = expectedRevision !== undefined ? expectedRevision !== current.revision && (moves || changes.status === undefined || Object.keys(changes).length > 1)
        // What a client decided is only replaced by someone who shows they saw it.
        : moves && await this.answered(tx, id);
      if (unseen) throw stale();
      if (moves) await this.seen(tx, id);
      if (status !== 'draft' && CONTENT.some((k) => changes[k] !== undefined)) throw locked();

      const { items, status: _s, ...rest } = changes;
      const set: Partial<typeof quotes.$inferInsert> & Record<string, unknown> = { ...rest };
      if (items) Object.assign(set, { items }, (({ lines: _l, ...t }) => t)(quoteTotals(items)));
      if (changes.status && changes.status !== current.status) Object.assign(set, { status: changes.status }, stepTimes(current.status, changes.status));
      for (const k of Object.keys(set)) if (set[k] === undefined) delete set[k];
      // Only the status it already has (a retry after a lost answer): nothing to write or audit.
      if (!Object.keys(set).length) return toQuote(current);

      const [row] = await this.mapErrors(() => tx.update(quotes).set(set).where(eq(quotes.id, id)).returning(columns));
      const action = changes.status && changes.status !== current.status ? `quote.${changes.status === 'draft' ? 'reopened' : changes.status}` : 'quote.updated';
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, action, meta, { type: 'quote', id, diff: { fields: Object.keys(changes) } });
      return toQuote(row!);
    });
  }

  /** Soft delete; deleting a deleted quote succeeds, so a retry is not an error. Its number is not reused. */
  async remove(ctx: AuthContext, id: string, { expectedRevision }: RemoveQuoteQuery, meta: RequestMeta): Promise<void> {
    assertCan(ctx.role, 'contacts.write');
    await this.inTenant(ctx, async (tx) => {
      const [current] = await tx.select({ revision: quotes.revision }).from(quotes).where(and(eq(quotes.id, id), isNull(quotes.deletedAt))).for('update');
      if (current && (expectedRevision !== undefined ? expectedRevision !== current.revision : await this.answered(tx, id))) throw stale();
      await this.seen(tx, id);
      const deleted = await tx.update(quotes).set({ deletedAt: sql`now()` })
        .where(and(eq(quotes.id, id), isNull(quotes.deletedAt))).returning({ id: quotes.id });
      if (deleted.length) {
        await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'quote.deleted', meta, { type: 'quote', id });
        return;
      }
      const [exists] = await tx.select({ id: quotes.id }).from(quotes).where(eq(quotes.id, id));
      if (!exists) throw notFound();
    });
  }

  private async answered(tx: Tx, id: string): Promise<boolean> {
    return (await tx.select({ id: clientAnswers.id }).from(clientAnswers).where(eq(clientAnswers.quoteId, id)).limit(1)).length > 0;
  }

  /** Tells the database that whoever asks knows what the client said; without it a decision cannot be replaced. */
  private async seen(tx: Tx, id: string): Promise<void> {
    await tx.execute(sql`select set_config('app.seen_quote', ${id}, true)`);
  }

  private inTenant<T>(ctx: AuthContext, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return withTenant(this.db, { workspaceId: ctx.workspaceId, actorId: ctx.userId }, fn);
  }

  private async replay(tx: Tx, id: string, hash: Buffer): Promise<Quote | null> {
    const [existing] = await tx.select({ ...columns, deletedAt: quotes.deletedAt, createHash: quotes.createHash }).from(quotes).where(eq(quotes.id, id));
    if (!existing) return null;
    if (existing.deletedAt) throw new GoneException({ error: { code: 'quote_deleted', message: 'This proposal was created and has since been deleted' } });
    assertSameCreate(existing.createHash, hash);
    const { deletedAt: _deleted, createHash: _hash, ...row } = existing;
    return toQuote(row);
  }

  private async mapErrors<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (err) {
      if (pgCode(err) === '23503' && pgConstraint(err) === 'fk_quotes_contact') throw contactNotFound();
      throw err;
    }
  }
}
