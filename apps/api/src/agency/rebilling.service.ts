import { ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, contacts, desc, eq, invoices, isNull, rebillCharges, rebillings, retainers, sql, withTenant, type Db, type Tx } from '@c2b/db';
import type { Rebilling, RebillingReport, RebillingReportQuery, StartRebillingInput, UpdateRebillingInput } from '@c2b/schemas';
import { DB } from '../tokens.js';
import { AuthService, rows, type AuthContext, type RequestMeta } from '../auth/auth.service.js';
import { assertCan } from '../permissions.js';
import { RetainersService } from '../retainers/retainers.service.js';
import { AgencyService } from './agency.service.js';

const notFound = (what: string) => new NotFoundException({ error: { code: 'not_found', message: `${what} not found` } });
const refused = (code: string, message: string) => new ConflictException({ error: { code, message } });

/** What an agency charges its clients: a retainer in the open workspace plus their usage with a markup (migration 0065). */
@Injectable()
export class RebillingService {
  constructor(@Inject(DB) private readonly db: Db, private readonly auth: AuthService, private readonly agency: AgencyService, private readonly retainers: RetainersService) {}

  async list(ctx: AuthContext): Promise<Rebilling[]> {
    assertCan(ctx.role, 'retainers.read');
    return this.inTenant(ctx, async (tx) => {
      await this.agency.mine(tx, ctx.userId);
      const names = new Map((await this.agency.accounts(tx)).map((a) => [a.id, a.name]));
      const found = await tx.select({
        retainerId: rebillings.retainerId, accountId: rebillings.accountId, contactName: contacts.name, currency: retainers.currency, pricePaise: retainers.subtotalPaise,
        everyMonths: retainers.everyMonths, nextOn: retainers.nextOn, endsOn: retainers.endsOn, pausedAt: retainers.pausedAt, failedAt: retainers.failedAt,
        markupBp: rebillings.markupBp, nextMarkupBp: rebillings.nextMarkupBp,
        cost: sql<string | number>`coalesce(used.cost, 0)`, price: sql<string | number>`coalesce(used.price, 0)`, said: sql<string>`coalesce(used.said, '')`,
      }).from(rebillings).innerJoin(retainers, and(eq(retainers.workspaceId, rebillings.workspaceId), eq(retainers.id, rebillings.retainerId)))
        .innerJoin(contacts, and(eq(contacts.workspaceId, retainers.workspaceId), eq(contacts.id, retainers.contactId)))
        .leftJoin(sql`rebill_so_far() as used`, sql`used.retainer_id = ${rebillings.retainerId}`)
        .where(isNull(rebillings.endedAt)).orderBy(desc(rebillings.createdAt), desc(rebillings.retainerId));
      return found.map(({ endsOn, pausedAt, failedAt, everyMonths, cost, price, said, ...r }) => {
        return {
          ...r, everyMonths: everyMonths as 1 | 3, accountName: names.get(r.accountId) ?? '', failing: failedAt !== null,
          status: endsOn !== null && r.nextOn > endsOn ? 'ended' : pausedAt ? 'paused' : 'active',
          // As bill_next_retainer(): with nothing to charge, or more given back than used, it waits.
          usage: Number(price) > 0 ? { costPaise: Number(cost), pricePaise: Number(price), about: said } : { costPaise: 0, pricePaise: 0, about: '' },
        };
      });
    });
  }

  /** The retainer's id comes from the client, so trying again finds what was made. */
  async start(ctx: AuthContext, input: StartRebillingInput, meta: RequestMeta): Promise<{ created: boolean }> {
    assertCan(ctx.role, 'retainers.write');
    return this.inTenant(ctx, async (tx) => {
      await this.agency.mine(tx, ctx.userId);
      const { retainer } = await this.retainers.createIn(tx, ctx, input.retainer, meta);
      const [row] = rows<{ said: string }>(await tx.execute(sql`select rebill_start(${retainer.id}::uuid, ${input.accountId}::uuid, ${input.markupBp}::int) as said`));
      if (row!.said === 'itself') throw refused('itself', 'This is the workspace the bills are made in. Pick a client’s workspace.');
      if (row!.said === 'taken') throw refused('already_billed', 'This client is billed already. Change that one, or delete its retainer first.');
      if (row!.said === 'other') throw refused('id_taken', 'This was started already with another client or markup. Reload the page to see it.');
      if (row!.said === 'too_many_items') throw refused('too_many_items', 'Remove one line item to leave room for the usage line.');
      if (row!.said !== 'done' && row!.said !== 'again') throw notFound('Workspace');
      // Also for a retainer that was there before: what is new is that a client is billed by it.
      const created = row!.said === 'done';
      if (created) await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'client_billing.started', meta, { type: 'retainer', id: retainer.id });
      return { created };
    });
  }

  /** What was used until the next bill still goes at the old markup. */
  async setMarkup(ctx: AuthContext, retainerId: string, { markupBp, wasBp }: UpdateRebillingInput, meta: RequestMeta): Promise<void> {
    assertCan(ctx.role, 'retainers.write');
    await this.inTenant(ctx, async (tx) => {
      await this.agency.mine(tx, ctx.userId);
      const live = and(eq(rebillings.retainerId, retainerId), isNull(rebillings.endedAt));
      const [had] = await tx.select({ bp: sql<number>`coalesce(${rebillings.nextMarkupBp}, ${rebillings.markupBp})` }).from(rebillings).where(live).for('update');
      if (!had) throw notFound('Client billing');
      if (had.bp === markupBp) return; // a save whose answer was lost
      if (had.bp !== wasBp) throw new ConflictException({ error: { code: 'stale', message: 'Someone changed this since you opened it. Reload to see the latest.' } });
      await tx.update(rebillings).set({ nextMarkupBp: sql`nullif(${markupBp}::int, markup_bp)` }).where(live);
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'client_billing.updated', meta, { type: 'retainer', id: retainerId, diff: { fields: ['markup'] } });
    });
  }

  /** Added up from the invoices themselves, so it always agrees with what clients were charged. */
  async report(ctx: AuthContext, q: RebillingReportQuery): Promise<RebillingReport> {
    assertCan(ctx.role, 'retainers.read');
    return this.inTenant(ctx, async (tx) => {
      await this.agency.mine(tx, ctx.userId);
      const names = new Map((await this.agency.accounts(tx)).map((a) => [a.id, a.name]));
      const live = sql`${invoices.deletedAt} is null and ${invoices.status} in ('sent', 'paid')`;
      const draft = sql`${invoices.deletedAt} is null and ${invoices.status} = 'draft'`;
      // A refund is of the whole price: the part of it that was GST was never the agency's.
      const net = sql`case when ${invoices.totalPaise} > 0 then round(${invoices.refundedPaise}::numeric * ${invoices.subtotalPaise} / ${invoices.totalPaise}) else 0 end`;
      const found = await tx.select({
        accountId: rebillCharges.accountId,
        bills: sql<number>`(count(*) filter (where ${live}))::int`, drafts: sql<number>`(count(*) filter (where ${draft}))::int`,
        charged: sql<string>`coalesce(sum(${invoices.subtotalPaise}) filter (where ${live}), 0)`,
        refunded: sql<string>`coalesce(sum(${net}) filter (where ${live}), 0)`,
        // What a voided or deleted bill was for has still been paid for.
        cost: sql<string>`coalesce(sum(${rebillCharges.costPaise}) filter (where not (${draft})), 0)`,
        due: sql<string>`coalesce(sum(greatest(${invoices.totalPaise} - ${invoices.paidPaise}, 0)) filter (where ${invoices.deletedAt} is null and ${invoices.status} = 'sent'), 0)`,
      }).from(rebillCharges).innerJoin(invoices, and(eq(invoices.workspaceId, rebillCharges.workspaceId), eq(invoices.id, rebillCharges.invoiceId)))
        .where(sql`${rebillCharges.day} between ${q.from}::date and ${q.to}::date`).groupBy(rebillCharges.accountId);
      return {
        rows: found.map((r) => {
          const [chargedPaise, refundedPaise, costPaise] = [Number(r.charged), Number(r.refunded), Number(r.cost)];
          return {
            accountId: r.accountId, accountName: names.get(r.accountId) ?? null, bills: r.bills, drafts: r.drafts,
            chargedPaise, refundedPaise, costPaise, marginPaise: chargedPaise - refundedPaise - costPaise, duePaise: Number(r.due),
          };
        }).sort((a, b) => b.chargedPaise - a.chargedPaise || a.accountId.localeCompare(b.accountId)),
      };
    });
  }

  private inTenant<T>(ctx: AuthContext, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return withTenant(this.db, { workspaceId: ctx.workspaceId, actorId: ctx.userId }, fn);
  }
}
