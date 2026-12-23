import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, desc, eq, expenses, isNull, projects, sql, withTenant, type Db, type SQL, type Tx } from '@c2b/db';
import type { CreateExpenseInput, Expense, ExpenseCategory, ExpensePage, ListExpensesQuery, UpdateExpenseInput } from '@c2b/schemas';
import { DB } from '../tokens.js';
import { AuthService, type AuthContext, type RequestMeta } from '../auth/auth.service.js';
import { assertCan } from '../permissions.js';
import { bodyHash, decodeCursor, encodeCursor, lockLiveProject } from '../paging.js';

const notFound = () => new NotFoundException({ error: { code: 'not_found', message: 'Expense not found' } });
const idTaken = () => new ConflictException({ error: { code: 'id_taken', message: 'This expense was already saved. Reload to see it.' } });

const columns = {
  id: expenses.id, spentOn: expenses.spentOn, category: sql<ExpenseCategory>`${expenses.category}`, description: expenses.description, vendor: expenses.vendor,
  currency: expenses.currency, amountPaise: expenses.amountPaise, gstPaise: expenses.gstPaise, projectId: expenses.projectId, projectName: projects.name,
  notes: expenses.notes, revision: expenses.revision,
};

@Injectable()
export class ExpensesService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly auth: AuthService,
  ) {}

  /** Latest day first; the first page also carries the totals of everything that matches. */
  async list(ctx: AuthContext, q: ListExpensesQuery): Promise<ExpensePage> {
    assertCan(ctx.role, 'expenses.read');
    const after = q.cursor ? decodeCursor(q.cursor) : null;
    const match: SQL[] = [isNull(expenses.deletedAt)];
    if (q.from) match.push(sql`${expenses.spentOn} >= ${q.from}::date`);
    if (q.to) match.push(sql`${expenses.spentOn} <= ${q.to}::date`);
    if (q.category) match.push(eq(expenses.category, q.category));
    if (q.projectId) match.push(eq(expenses.projectId, q.projectId));
    return this.inTenant(ctx, async (tx) => {
      const found = await this.read(tx, and(...match, after ? sql`(${expenses.spentOn}, ${expenses.id}) < (left(${after[0]}, 10)::date, ${after[1]}::uuid)` : undefined), q.limit + 1);
      const totals = after ? null : await tx.select({
        currency: expenses.currency, expenses: sql<number>`count(*)::int`,
        amountPaise: sql`sum(${expenses.amountPaise})`.mapWith(Number), gstPaise: sql`sum(${expenses.gstPaise})`.mapWith(Number),
      }).from(expenses).where(and(...match)).groupBy(expenses.currency).orderBy(expenses.currency);
      const items = found.slice(0, q.limit);
      const last = items.at(-1);
      return { items, nextCursor: found.length > q.limit && last ? encodeCursor(`${last.spentOn} 00:00:00+00`, last.id) : null, totals };
    });
  }

  async create(ctx: AuthContext, input: CreateExpenseInput, meta: RequestMeta): Promise<{ expense: Expense; created: boolean }> {
    assertCan(ctx.role, 'expenses.write');
    const hash = bodyHash(input);
    return this.inTenant(ctx, async (tx) => {
      if (await this.earlier(tx, input.id, hash)) return { expense: await this.one(tx, input.id), created: false };
      if (input.projectId) await lockLiveProject(tx, input.projectId);
      const made = await tx.insert(expenses).values({ ...input, workspaceId: ctx.workspaceId, createdBy: ctx.userId, createHash: hash })
        .onConflictDoNothing({ target: expenses.id }).returning({ id: expenses.id });
      // Lost a race with the same request, or the id belongs to another workspace.
      if (!made.length && !(await this.earlier(tx, input.id, hash))) throw idTaken();
      if (made.length) await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'expense.created', meta, { type: 'expense', id: input.id });
      return { expense: await this.one(tx, input.id), created: made.length > 0 };
    });
  }

  async update(ctx: AuthContext, id: string, input: UpdateExpenseInput, meta: RequestMeta): Promise<Expense> {
    assertCan(ctx.role, 'expenses.write');
    const { expectedRevision, ...changes } = input;
    return this.inTenant(ctx, async (tx) => {
      const [now] = await tx.select().from(expenses).where(and(eq(expenses.id, id), isNull(expenses.deletedAt))).for('update');
      if (!now) throw notFound();
      if (now.revision !== expectedRevision) throw new ConflictException({ error: { code: 'stale', message: 'This expense changed since you opened it. Reload to see the latest.' } });
      if ((changes.gstPaise ?? now.gstPaise) > (changes.amountPaise ?? now.amountPaise)) {
        throw new BadRequestException({ error: { code: 'invalid_input', message: 'gstPaise: GST cannot be more than the amount paid' } });
      }
      if (changes.projectId && changes.projectId !== now.projectId) await lockLiveProject(tx, changes.projectId);
      await tx.update(expenses).set({ ...changes, revision: now.revision + 1 }).where(eq(expenses.id, id));
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'expense.updated', meta, { type: 'expense', id, diff: { fields: Object.keys(changes) } });
      return this.one(tx, id);
    });
  }

  async remove(ctx: AuthContext, id: string, meta: RequestMeta): Promise<void> {
    assertCan(ctx.role, 'expenses.write');
    await this.inTenant(ctx, async (tx) => {
      const [gone] = await tx.update(expenses).set({ deletedAt: new Date() }).where(and(eq(expenses.id, id), isNull(expenses.deletedAt))).returning({ id: expenses.id });
      if (!gone) throw notFound();
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'expense.deleted', meta, { type: 'expense', id });
    });
  }

  private read(tx: Tx, where: SQL | undefined, limit: number): Promise<Expense[]> {
    return tx.select(columns).from(expenses)
      .leftJoin(projects, and(eq(projects.workspaceId, expenses.workspaceId), eq(projects.id, expenses.projectId)))
      .where(where).orderBy(desc(expenses.spentOn), desc(expenses.id)).limit(limit);
  }

  private async one(tx: Tx, id: string): Promise<Expense> {
    const [row] = await this.read(tx, and(eq(expenses.id, id), isNull(expenses.deletedAt)), 1);
    if (!row) throw notFound();
    return row;
  }

  /** True when this very request already made it; a different or deleted one is a conflict. */
  private async earlier(tx: Tx, id: string, hash: Buffer): Promise<boolean> {
    const [had] = await tx.select({ createHash: expenses.createHash, deletedAt: expenses.deletedAt }).from(expenses).where(eq(expenses.id, id));
    if (!had) return false;
    if (had.deletedAt || !hash.equals(had.createHash)) throw idTaken();
    return true;
  }

  private inTenant<T>(ctx: AuthContext, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return withTenant(this.db, { workspaceId: ctx.workspaceId, actorId: ctx.userId }, fn);
  }
}
