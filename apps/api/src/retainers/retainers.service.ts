import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, contacts, desc, eq, isNull, retainers, sql, withTenant, type Db, type SQL, type Tx } from '@c2b/db';
import {
  quoteTotals,
  type CreateRetainerInput, type InvoiceItem, type ListRetainersQuery, type Retainer, type RetainerPage, type UpdateRetainerInput,
} from '@c2b/schemas';
import { DB } from '../tokens.js';
import { AuthService, pgCode, rows, type AuthContext, type RequestMeta } from '../auth/auth.service.js';
import { assertCan } from '../permissions.js';
import { bodyHash, decodeCursor, encodeCursor, lockContact, lockLiveProject } from '../paging.js';

const notFound = () => new NotFoundException({ error: { code: 'not_found', message: 'Retainer not found' } });
const idTaken = () => new ConflictException({ error: { code: 'id_taken', message: 'This retainer was already saved. Reload to see it.' } });
const stale = () => new ConflictException({ error: { code: 'stale', message: 'This retainer changed since you opened it. Reload to see the latest.' } });
const dayPassed = () => new BadRequestException({ error: { code: 'day_passed', message: 'Pick today or a later day for the next invoice' } });
const endsTooSoon = () => new BadRequestException({ error: { code: 'ends_too_soon', message: 'The last day must not be before the next invoice' } });

const columns = {
  id: retainers.id, title: retainers.title, contactId: retainers.contactId, contactName: contacts.name, projectId: retainers.projectId,
  currency: retainers.currency, items: retainers.items, subtotalPaise: retainers.subtotalPaise, taxPaise: retainers.taxPaise, totalPaise: retainers.totalPaise,
  placeOfSupply: retainers.placeOfSupply, notes: retainers.notes, everyMonths: retainers.everyMonths, nextOn: retainers.nextOn, endsOn: retainers.endsOn,
  dueDays: retainers.dueDays, autoIssue: retainers.autoIssue, pausedAt: retainers.pausedAt, failedAt: retainers.failedAt,
  createdAt: retainers.createdAt, revision: retainers.revision,
  at: sql<string>`to_char(${retainers.createdAt} at time zone 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') || '+00'`,
};
type Row = Pick<typeof retainers.$inferSelect, Exclude<keyof typeof columns, 'contactName' | 'at'>> & { contactName: string; at: string };

const ended = (r: { nextOn: string; endsOn: string | null }) => r.endsOn !== null && r.nextOn > r.endsOn;
const toRetainer = ({ at: _at, pausedAt, failedAt, createdAt, ...r }: Row): Retainer => ({
  ...r, items: r.items as InvoiceItem[], everyMonths: r.everyMonths as 1 | 3,
  status: ended(r) ? 'ended' : pausedAt ? 'paused' : 'active', failing: failedAt !== null, createdAt: createdAt.toISOString(),
});
const totalsOf = (items: InvoiceItem[]) => (({ lines: _lines, ...t }) => t)(quoteTotals(items));

/** Retainers; the worker makes their invoices through bill_next_retainer() (migration 0039). */
@Injectable()
export class RetainersService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly auth: AuthService,
  ) {}

  async list(ctx: AuthContext, q: ListRetainersQuery): Promise<RetainerPage> {
    assertCan(ctx.role, 'retainers.read');
    const after = q.cursor ? decodeCursor(q.cursor) : null;
    const found = await this.inTenant(ctx, (tx) => this.read(tx, after ? sql`(${retainers.createdAt}, ${retainers.id}) < (${after[0]}::timestamptz, ${after[1]}::uuid)` : undefined, q.limit + 1));
    const page = found.slice(0, q.limit);
    const last = page.at(-1);
    return { items: page.map(toRetainer), nextCursor: found.length > q.limit && last ? encodeCursor(last.at, last.id) : null };
  }

  async get(ctx: AuthContext, id: string): Promise<Retainer> {
    assertCan(ctx.role, 'retainers.read');
    return this.inTenant(ctx, (tx) => this.one(tx, id));
  }

  async create(ctx: AuthContext, input: CreateRetainerInput, meta: RequestMeta): Promise<{ retainer: Retainer; created: boolean }> {
    assertCan(ctx.role, 'retainers.write');
    return this.inTenant(ctx, (tx) => this.createIn(tx, ctx, input, meta));
  }

  /** As part of a larger change. */
  async createIn(tx: Tx, ctx: AuthContext, input: CreateRetainerInput, meta: RequestMeta): Promise<{ retainer: Retainer; created: boolean }> {
    const hash = bodyHash(input);
    if (await this.earlier(tx, input.id, hash)) return { retainer: await this.one(tx, input.id), created: false };
    if (input.nextOn < await this.today(tx)) throw dayPassed();
    await lockContact(tx, input.contactId);
    if (input.projectId) await lockLiveProject(tx, input.projectId);
    const made = await tx.insert(retainers).values({
      ...input, ...totalsOf(input.items), workspaceId: ctx.workspaceId, startsOn: input.nextOn, createHash: hash,
    }).onConflictDoNothing({ target: retainers.id }).returning({ id: retainers.id });
    // Lost a race with the same request, or the id belongs to another workspace.
    if (!made.length && !(await this.earlier(tx, input.id, hash))) throw idTaken();
    if (made.length) await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'retainer.created', meta, { type: 'retainer', id: input.id });
    return { retainer: await this.one(tx, input.id), created: made.length > 0 };
  }

  /** A new next day or interval starts the count again from that day. Resuming skips the days that passed meanwhile. */
  async update(ctx: AuthContext, id: string, input: UpdateRetainerInput, meta: RequestMeta): Promise<Retainer> {
    assertCan(ctx.role, 'retainers.write');
    const { expectedRevision, paused, nextOn, everyMonths, ...content } = input;
    return this.inTenant(ctx, async (tx) => {
      const now = await this.lock(tx, id, expectedRevision);
      if (content.contactId && content.contactId !== now.contactId) await lockContact(tx, content.contactId);
      if (content.projectId && content.projectId !== now.projectId) await lockLiveProject(tx, content.projectId);
      const today = await this.today(tx);

      const next = { on: nextOn ?? now.nextOn, every: everyMonths ?? now.everyMonths };
      let schedule: Partial<typeof retainers.$inferInsert> = {};
      if (next.on !== now.nextOn || next.every !== now.everyMonths) {
        if (next.on < today) throw dayPassed();
        schedule = { startsOn: next.on, nextOn: next.on, everyMonths: next.every, nextN: 0 };
      } else if (paused === false && now.pausedAt) {
        schedule = await this.firstFrom(tx, now, today);
      }
      const endsOn = content.endsOn === undefined ? now.endsOn : content.endsOn;
      // An ended retainer may be renamed; a day that is being set must make sense.
      if ((content.endsOn || nextOn) && ended({ nextOn: schedule.nextOn ?? now.nextOn, endsOn }) && endsOn !== now.endsOn) throw endsTooSoon();
      if (nextOn && nextOn !== now.nextOn && ended({ nextOn, endsOn })) throw endsTooSoon();

      await tx.update(retainers).set({
        ...content, ...(content.items && totalsOf(content.items)), ...schedule,
        ...(paused !== undefined && { pausedAt: paused ? (now.pausedAt ?? new Date()) : null }),
        // What stopped its last invoice may be what was just fixed.
        failedAt: null, revision: now.revision + 1,
      }).where(eq(retainers.id, id)).catch((err: unknown) => {
        if (pgCode(err) === 'C2B02') throw new ConflictException({ error: { code: 'billed_in_rupees', message: 'This retainer bills a client workspace, so it stays in rupees' } });
        if (pgCode(err) === 'C2B03') throw new ConflictException({ error: { code: 'too_many_items', message: 'This retainer bills a client workspace, so keep at most 99 items to leave room for usage.' } });
        throw err;
      });
      const action = paused === undefined || paused === (now.pausedAt !== null) ? 'retainer.updated' : paused ? 'retainer.paused' : 'retainer.resumed';
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, action, meta, { type: 'retainer', id, diff: { fields: Object.keys(input).filter((k) => k !== 'expectedRevision') } });
      return this.one(tx, id);
    });
  }

  async skip(ctx: AuthContext, id: string, expectedRevision: number, meta: RequestMeta): Promise<Retainer> {
    assertCan(ctx.role, 'retainers.write');
    return this.inTenant(ctx, async (tx) => {
      const now = await this.lock(tx, id, expectedRevision);
      if (ended(now)) throw new ConflictException({ error: { code: 'retainer_ended', message: 'This retainer has no more invoices to skip' } });
      await tx.update(retainers).set({
        nextN: now.nextN + 1, nextOn: sql`(${retainers.startsOn} + ${now.nextN + 1} * ${retainers.everyMonths} * interval '1 month')::date`,
        failedAt: null, revision: now.revision + 1,
      }).where(eq(retainers.id, id));
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'retainer.skipped', meta, { type: 'retainer', id });
      return this.one(tx, id);
    });
  }

  /** Its invoices stay. */
  async remove(ctx: AuthContext, id: string, meta: RequestMeta): Promise<void> {
    assertCan(ctx.role, 'retainers.write');
    await this.inTenant(ctx, async (tx) => {
      const [gone] = await tx.update(retainers).set({ deletedAt: new Date() }).where(and(eq(retainers.id, id), isNull(retainers.deletedAt))).returning({ id: retainers.id });
      if (!gone) throw notFound();
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'retainer.deleted', meta, { type: 'retainer', id });
    });
  }

  private async lock(tx: Tx, id: string, expectedRevision: number) {
    const [now] = await tx.select().from(retainers).where(and(eq(retainers.id, id), isNull(retainers.deletedAt))).for('update');
    if (!now) throw notFound();
    if (now.revision !== expectedRevision) throw stale();
    return now;
  }

  /** The workspace's own date. */
  private async today(tx: Tx): Promise<string> {
    const [row] = rows<{ today: string }>(await tx.execute(sql`select (now() at time zone known_time_zone(w.timezone))::date::text as today from workspaces w where w.id = app_workspace_id()`));
    return row!.today;
  }

  /** Its first day from `today` on, counting as before. */
  private async firstFrom(tx: Tx, now: typeof retainers.$inferSelect, today: string): Promise<{ nextN: number; nextOn: string }> {
    // 2,400 steps are 200 years of months: more than any pause.
    const [row] = rows<{ n: number; day: string }>(await tx.execute(sql`
      select n, d.day::text as day from generate_series(${now.nextN}::int, ${now.nextN + 2400}::int) n
        cross join lateral (select (${now.startsOn}::date + n * ${now.everyMonths}::int * interval '1 month')::date as day) d
        where d.day >= ${today}::date order by n limit 1`));
    return { nextN: row!.n, nextOn: row!.day };
  }

  private async read(tx: Tx, where: SQL | undefined, limit: number): Promise<Row[]> {
    return tx.select(columns).from(retainers)
      .innerJoin(contacts, and(eq(contacts.workspaceId, retainers.workspaceId), eq(contacts.id, retainers.contactId)))
      .where(and(isNull(retainers.deletedAt), where)).orderBy(desc(retainers.createdAt), desc(retainers.id)).limit(limit);
  }

  private async one(tx: Tx, id: string): Promise<Retainer> {
    const [row] = await this.read(tx, eq(retainers.id, id), 1);
    if (!row) throw notFound();
    return toRetainer(row);
  }

  /** True when this very request already made it; a different or deleted one is a conflict. */
  private async earlier(tx: Tx, id: string, hash: Buffer): Promise<boolean> {
    const [had] = await tx.select({ createHash: retainers.createHash, deletedAt: retainers.deletedAt }).from(retainers).where(eq(retainers.id, id));
    if (!had) return false;
    if (had.deletedAt || !hash.equals(had.createHash)) throw idTaken();
    return true;
  }

  private inTenant<T>(ctx: AuthContext, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return withTenant(this.db, { workspaceId: ctx.workspaceId, actorId: ctx.userId }, fn);
  }
}
