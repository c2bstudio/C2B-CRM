import { BadRequestException, ConflictException, GoneException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, contacts, conversations, desc, eq, ilike, isNull, leads, newId, or, sql, withTenant, type Db, type SQL, type Tx } from '@c2b/db';
import type { CreateLeadInput, CustomValue, FollowUpInput, ImportLeadsInput, ImportResult, Lead, LeadConversion, LeadPage, ListLeadsQuery, UpdateLeadInput } from '@c2b/schemas';
import { readCells, readRow, type ReadyLead } from './lead-import.js';
import { hasAnyTag, tagsColumn } from '../tags/tag-links.js';
import { checkCustom, customFilter, customOnCreate, customOnUpdate, liveFields } from '../custom-fields/custom-values.js';
import { DB } from '../tokens.js';
import { AuthService, pgCode, pgConstraint, type AuthContext, type RequestMeta } from '../auth/auth.service.js';
import { assertCan } from '../permissions.js';
import { SheetSyncService } from '../sheet-sync/sheet-sync.service.js';
import { decodeCursor, encodeCursor, likeLiteral, lockOwner, ownerNotMember, assertSameCreate, bodyHash } from '../paging.js';

const notFound = () => new NotFoundException({ error: { code: 'not_found', message: 'Lead not found' } });
const alreadyConverted = () => new ConflictException({ error: { code: 'lead_converted', message: 'This lead is converted; its status no longer changes' } });

const columns = {
  id: leads.id, name: leads.name, email: leads.email, phone: leads.phone, companyName: leads.companyName,
  instagram: leads.instagram, linkedin: leads.linkedin, followedUpAt: leads.followedUpAt, followedUpVia: leads.followedUpVia,
  source: leads.source, status: leads.status, score: leads.score, notes: leads.notes, details: leads.details, utm: leads.utm,
  ownerId: leads.ownerId, contactId: leads.contactId, convertedAt: leads.convertedAt, custom: leads.custom,
  createdAt: leads.createdAt, updatedAt: leads.updatedAt, tags: tagsColumn('lead'),
};
type Row = Pick<typeof leads.$inferSelect, Exclude<keyof typeof columns, 'tags'>> & { tags: string[] };

const toLead = (r: Row): Lead => ({
  ...r,
  status: r.status as Lead['status'],
  details: r.details as Lead['details'],
  utm: r.utm as Lead['utm'],
  custom: r.custom as Lead['custom'],
  followedUpAt: r.followedUpAt?.toISOString() ?? null,
  followedUpVia: r.followedUpVia as Lead['followedUpVia'],
  convertedAt: r.convertedAt?.toISOString() ?? null,
  createdAt: r.createdAt.toISOString(),
  updatedAt: r.updatedAt.toISOString(),
});

/** Leads use the contact permissions: whoever may change contacts may work leads. */
@Injectable()
export class LeadsService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly auth: AuthService,
    private readonly sheet: SheetSyncService,
  ) {}

  async list(ctx: AuthContext, query: ListLeadsQuery): Promise<LeadPage> {
    assertCan(ctx.role, 'contacts.read');
    const where: SQL[] = [isNull(leads.deletedAt)];
    if (query.status) where.push(eq(leads.status, query.status));
    if (query.q) {
      const term = likeLiteral(query.q);
      const match: SQL[] = [ilike(leads.name, `%${term}%`), sql`${leads.email}::text ilike ${`${term}%`}`];
      const digits = likeLiteral(query.q.replace(/[\s().-]/g, ''));
      if (digits) match.push(sql`${leads.phone} like ${`${digits}%`}`);
      where.push(or(...match)!);
    }
    if (query.tags) where.push(hasAnyTag('lead', query.tags));
    if (query.cursor) {
      const [at, id] = decodeCursor(query.cursor);
      where.push(sql`(${leads.createdAt}, ${leads.id}) < (${at}::timestamptz, ${id}::uuid)`);
    }
    const found = await this.inTenant(ctx, async (tx) => {
      const custom = await customFilter(tx, 'lead', leads.custom, query.field, query.value);
      return tx.select({ ...columns, at: sql<string>`to_char(${leads.createdAt} at time zone 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') || '+00'` })
        .from(leads)
        .where(and(...where, ...(custom ? [custom] : [])))
        .orderBy(desc(leads.createdAt), desc(leads.id))
        .limit(query.limit + 1);
    });
    const page = found.slice(0, query.limit);
    const last = page.at(-1);
    return {
      items: page.map(({ at: _at, ...r }) => toLead(r)),
      nextCursor: found.length > query.limit && last ? encodeCursor(last.at, last.id) : null,
      ...(query.field !== undefined && query.value !== undefined && { filter: { field: query.field, value: query.value } }),
    };
  }

  async get(ctx: AuthContext, id: string): Promise<Lead> {
    assertCan(ctx.role, 'contacts.read');
    const [row] = await this.inTenant(ctx, (tx) =>
      tx.select(columns).from(leads).where(and(eq(leads.id, id), isNull(leads.deletedAt))));
    if (!row) throw notFound();
    return toLead(row);
  }

  /** Same retry rules as contacts: a client-made id makes a repeated create return the first one. */
  async create(ctx: AuthContext, input: CreateLeadInput, meta: RequestMeta): Promise<{ lead: Lead; created: boolean }> {
    assertCan(ctx.role, 'contacts.write');
    const id = input.id ?? newId();
    const hash = bodyHash(input);
    return this.inTenant(ctx, async (tx) => {
      if (input.id) {
        const earlier = await this.replay(tx, id, hash);
        if (earlier) return { lead: earlier, created: false };
      }
      if (input.ownerId) {
        try {
          await lockOwner(tx, input.ownerId);
        } catch (err) {
          if (input.id && err instanceof BadRequestException) {
            const earlier = await this.replay(tx, id, hash);
            if (earlier) return { lead: earlier, created: false };
          }
          throw err;
        }
      }
      const custom = customOnCreate(await checkCustom(tx, 'lead', input.custom));
      const [row] = await this.mapErrors(() => tx.insert(leads).values({
        id, workspaceId: ctx.workspaceId, createHash: hash, name: input.name, status: input.status ?? 'new', custom,
        email: input.email ?? null, phone: input.phone ?? null, companyName: input.companyName ?? null,
        instagram: input.instagram ?? null, linkedin: input.linkedin ?? null,
        source: input.source ?? null, notes: input.notes ?? null, score: input.score ?? null, ownerId: input.ownerId ?? null,
      }).onConflictDoNothing({ target: leads.id }).returning(columns));
      if (!row) {
        const earlier = await this.replay(tx, id, hash);
        if (!earlier) throw new ConflictException({ error: { code: 'id_taken', message: 'Use a new id for this lead' } });
        return { lead: earlier, created: false };
      }
      // The inbox makes a lead with the id of its conversation.
      if (input.id) await tx.update(conversations).set({ leadId: id }).where(and(eq(conversations.id, id), isNull(conversations.leadId), isNull(conversations.contactId)));
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'lead.created', meta, { type: 'lead', id });
      return { lead: toLead(row), created: true };
    });
  }

  /**
   * Adds a batch of spreadsheet rows as leads, keeping their dates. A row
   * whose ref was imported before is skipped, so a file can be sent again;
   * a row that cannot be read is reported and the rest still go in.
   */
  async import(ctx: AuthContext, input: ImportLeadsInput, meta: RequestMeta): Promise<ImportResult> {
    assertCan(ctx.role, 'leads.import');
    return this.inTenant(ctx, async (tx) => {
      const fields = input.rows.some((r) => r.custom && Object.keys(r.custom).length) ? await liveFields(tx, 'lead') : new Map();
      const failed: ImportResult['failed'] = [];
      const ready: (ReadyLead & { custom: Record<string, CustomValue> })[] = [];
      const seen = new Set<string>();
      input.rows.forEach((row, index) => {
        const read = readRow(row);
        if ('reason' in read) return void failed.push({ index, reason: read.reason });
        const custom = readCells(fields, row.custom);
        if ('reason' in custom) return void failed.push({ index, reason: custom.reason });
        if (!seen.has(read.ref)) { seen.add(read.ref); ready.push({ ...read, custom: custom.values }); }
      });
      if (!ready.length) return { created: 0, skipped: input.rows.length - failed.length, failed };
      const made = await tx.insert(leads).values(ready.map((r) => ({
        id: newId(), workspaceId: ctx.workspaceId, importRef: r.ref, name: r.name, email: r.email, phone: r.phone,
        companyName: r.companyName, source: r.source, status: r.status, score: r.score, utm: r.utm, details: r.details, custom: r.custom,
        ...(r.createdAt ? { createdAt: r.createdAt } : {}),
      }))).onConflictDoNothing({ target: [leads.workspaceId, leads.importRef], where: sql`import_ref is not null and deleted_at is null` }).returning({ id: leads.id });
      if (made.length) {
        await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'leads.imported', meta, { type: 'lead', id: null, diff: { created: made.length } });
      }
      return { created: made.length, skipped: input.rows.length - failed.length - made.length, failed };
    });
  }

  async update(ctx: AuthContext, id: string, input: UpdateLeadInput, meta: RequestMeta): Promise<Lead> {
    assertCan(ctx.role, 'contacts.write');
    const changes = Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined)) as UpdateLeadInput;
    if (!Object.keys(changes).length) return this.get(ctx, id);
    const lead = await this.inTenant(ctx, async (tx) => {
      const [target] = await tx.select({ status: leads.status }).from(leads).where(and(eq(leads.id, id), isNull(leads.deletedAt)));
      if (!target) throw notFound();
      if (changes.status && target.status === 'converted') throw alreadyConverted();
      if (changes.ownerId) await lockOwner(tx, changes.ownerId);
      const where = [eq(leads.id, id), isNull(leads.deletedAt)];
      // A conversion that committed since the first look keeps its status.
      if (changes.status) where.push(sql`${leads.status} <> 'converted'`);
      const { custom, ...rest } = changes;
      const set: Record<string, unknown> = rest;
      const checked = await checkCustom(tx, 'lead', custom);
      // Only an empty custom object was sent: a no-op write still checks the lead is live.
      set.custom = checked ? customOnUpdate(leads.custom, checked) : leads.custom;
      const [row] = await this.mapErrors(() => tx.update(leads).set(set as Partial<typeof leads.$inferInsert>).where(and(...where)).returning(columns));
      if (!row) {
        if (changes.status) throw alreadyConverted();
        throw notFound();
      }
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'lead.updated', meta, { type: 'lead', id, diff: { fields: Object.keys(changes) } });
      return toLead(row);
    });
    // A lead from the Google Sheet gets its new status written back there.
    if (changes.status) this.sheet.soon(ctx.workspaceId);
    return lead;
  }

  /**
   * Notes that someone wrote to or called the lead. A new lead becomes contacted.
   * The same channel again within a minute is the same follow-up, so a retry adds nothing.
   */
  async followUp(ctx: AuthContext, id: string, { channel }: FollowUpInput, meta: RequestMeta): Promise<Lead> {
    assertCan(ctx.role, 'contacts.write');
    const { lead, moved } = await this.inTenant(ctx, async (tx) => {
      const [had] = await tx.select({ status: leads.status, via: leads.followedUpVia, recent: sql<boolean>`coalesce(${leads.followedUpAt} > now() - interval '1 minute', false)` })
        .from(leads).where(and(eq(leads.id, id), isNull(leads.deletedAt))).for('update');
      if (!had) throw notFound();
      if (had.recent && had.via === channel) return { lead: await this.read(tx, id), moved: false };
      const moved = had.status === 'new';
      const [row] = await tx.update(leads).set({ followedUpAt: sql`now()`, followedUpVia: channel, ...(moved && { status: 'contacted' }) }).where(eq(leads.id, id)).returning(columns);
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'lead.followed_up', meta, { type: 'lead', id, diff: { fields: ['followedUpAt', 'followedUpVia', ...(moved ? ['status'] : [])] } });
      return { lead: toLead(row!), moved };
    });
    if (moved) this.sheet.soon(ctx.workspaceId);
    return lead;
  }

  /**
   * Turns the lead into a contact. If a contact already has the lead's email
   * (or, failing that, its phone), the lead links to it instead of making a
   * duplicate. Converting a converted lead returns it unchanged, so a retry
   * after a lost response is safe.
   */
  async convert(ctx: AuthContext, id: string, meta: RequestMeta): Promise<LeadConversion> {
    assertCan(ctx.role, 'contacts.write');
    const done = await this.convertLead(ctx, id, meta);
    this.sheet.soon(ctx.workspaceId);
    return done;
  }

  private convertLead(ctx: AuthContext, id: string, meta: RequestMeta): Promise<LeadConversion> {
    return this.inTenant(ctx, async (tx) => {
      const [first] = await tx.select({ ownerId: leads.ownerId, status: leads.status }).from(leads)
        .where(and(eq(leads.id, id), isNull(leads.deletedAt)));
      if (!first) throw notFound();
      if (first.status === 'converted') return { lead: await this.read(tx, id), contactCreated: false };
      // The owner's member lock comes before any contact or lead row lock,
      // the same order as removing a member (see lockOwner). An owner removed
      // meanwhile no longer owns the lead, and the new contact has no owner.
      let owner: string | null = null;
      if (first.ownerId) {
        try {
          await lockOwner(tx, first.ownerId);
          owner = first.ownerId;
        } catch (err) {
          if (!(err instanceof BadRequestException)) throw err;
        }
      }
      const [lead] = await tx.select(columns).from(leads).where(and(eq(leads.id, id), isNull(leads.deletedAt))).for('update');
      if (!lead) throw notFound();
      if (lead.status === 'converted') return { lead: toLead(lead), contactCreated: false };
      if (lead.ownerId !== owner && lead.ownerId !== null) {
        throw new ConflictException({ error: { code: 'lead_changed', message: 'The lead changed while converting. Try again.' } });
      }

      let contactId = await this.matchingContact(tx, lead.email, lead.phone);
      const contactCreated = !contactId;
      if (!contactId) {
        contactId = newId();
        await this.mapErrors(() => tx.insert(contacts).values({
          id: contactId!, workspaceId: ctx.workspaceId, name: lead.name, email: lead.email, phone: lead.phone,
          instagram: lead.instagram, linkedin: lead.linkedin, ownerId: lead.ownerId, source: lead.source ?? 'lead',
        }));
        await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'contact.created', meta, { type: 'contact', id: contactId, diff: { fromLead: id } });
      }
      const [row] = await tx.update(leads).set({ status: 'converted', contactId, convertedAt: sql`now()` })
        .where(eq(leads.id, id)).returning(columns);
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'lead.converted', meta, { type: 'lead', id, diff: { contactId, contactCreated } });
      return { lead: toLead(row!), contactCreated };
    });
  }

  /** Soft delete; deleting a deleted lead succeeds, so a retry is not an error. */
  async remove(ctx: AuthContext, id: string, meta: RequestMeta): Promise<void> {
    assertCan(ctx.role, 'contacts.write');
    await this.inTenant(ctx, async (tx) => {
      const deleted = await tx.update(leads).set({ deletedAt: sql`now()` })
        .where(and(eq(leads.id, id), isNull(leads.deletedAt))).returning({ id: leads.id });
      if (deleted.length) {
        await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'lead.deleted', meta, { type: 'lead', id });
        return;
      }
      const [exists] = await tx.select({ id: leads.id }).from(leads).where(eq(leads.id, id));
      if (!exists) throw notFound();
    });
  }

  /** A live contact with this email, else one with this phone; locked so it cannot be deleted mid-conversion. */
  private async matchingContact(tx: Tx, email: string | null, phone: string | null): Promise<string | null> {
    for (const [column, value] of [[contacts.email, email], [contacts.phone, phone]] as const) {
      if (!value) continue;
      const [found] = await tx.select({ id: contacts.id }).from(contacts)
        .where(and(eq(column, value), isNull(contacts.deletedAt))).for('share');
      if (found) return found.id;
    }
    return null;
  }

  private async read(tx: Tx, id: string): Promise<Lead> {
    const [row] = await tx.select(columns).from(leads).where(eq(leads.id, id));
    if (!row) throw notFound();
    return toLead(row);
  }

  private inTenant<T>(ctx: AuthContext, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return withTenant(this.db, { workspaceId: ctx.workspaceId, actorId: ctx.userId }, fn);
  }

  private async replay(tx: Tx, id: string, hash: Buffer): Promise<Lead | null> {
    const [existing] = await tx.select({ ...columns, deletedAt: leads.deletedAt, createHash: leads.createHash }).from(leads).where(eq(leads.id, id));
    if (!existing) return null;
    if (existing.deletedAt) throw new GoneException({ error: { code: 'lead_deleted', message: 'This lead was created and has since been deleted' } });
    assertSameCreate(existing.createHash, hash);
    const { deletedAt: _deleted, createHash: _hash, ...row } = existing;
    return toLead(row);
  }

  private async mapErrors<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (err) {
      const code = pgCode(err);
      const constraint = pgConstraint(err);
      if (code === '23505' && constraint === 'uq_contacts_ws_email') {
        throw new ConflictException({ error: { code: 'email_taken', message: 'A contact with this email was just added. Try again.' } });
      }
      if (code === '23505' && constraint === 'uq_contacts_ws_phone') {
        throw new ConflictException({ error: { code: 'phone_taken', message: 'A contact with this phone number was just added. Try again.' } });
      }
      if (code === '23503' && (constraint === 'fk_leads_owner' || constraint === 'fk_contacts_owner')) throw ownerNotMember();
      throw err;
    }
  }
}
