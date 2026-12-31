import { BadRequestException, ConflictException, GoneException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, companies, contacts, contracts, desc, eq, ilike, inArray, invoices, isNull, leads, newId, or, portalUsers, projects, quotes, sql, withTenant, type Db, type SQL, type Tx } from '@c2b/db';
import type { Contact, ContactPage, CreateContactInput, CustomValue, ImportContactsInput, Journey, ListContactsQuery, ProjectStatus, QuoteStatus, RecordImportResult, UpdateContactInput } from '@c2b/schemas';
import { readContactRow, type ReadyContact } from './record-import.js';
import { readCells } from '../leads/lead-import.js';
import { savedRules, segmentWhere } from '../segments/segment-where.js';
import { hasAnyTag, tagsColumn } from '../tags/tag-links.js';
import { checkCustom, customFilter, customOnCreate, customOnUpdate, liveFields } from '../custom-fields/custom-values.js';
import { DB } from '../tokens.js';
import { AuthService, pgCode, pgConstraint, type AuthContext, type RequestMeta } from '../auth/auth.service.js';
import { assertCan } from '../permissions.js';
import { companyNotFound, decodeCursor, encodeCursor, likeLiteral, lockCompany, lockOwner, ownerNotMember, assertSameCreate, bodyHash } from '../paging.js';

const notFound = () => new NotFoundException({ error: { code: 'not_found', message: 'Contact not found' } });


/** What a contact looks like to the client. */
const columns = {
  id: contacts.id, name: contacts.name, email: contacts.email, phone: contacts.phone,
  instagram: contacts.instagram, linkedin: contacts.linkedin,
  companyId: contacts.companyId, ownerId: contacts.ownerId, source: contacts.source,
  createdAt: contacts.createdAt, updatedAt: contacts.updatedAt, custom: contacts.custom,
  tags: tagsColumn('contact'),
};
type Row = Pick<typeof contacts.$inferSelect, Exclude<keyof typeof columns, 'tags'>> & { tags: string[] };

const toContact = (r: Row): Contact => ({ ...r, custom: r.custom as Contact['custom'], createdAt: r.createdAt.toISOString(), updatedAt: r.updatedAt.toISOString() });

@Injectable()
export class ContactsService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly auth: AuthService,
  ) {}

  /** One query: the page plus one extra row to know whether there is a next page. */
  async list(ctx: AuthContext, query: ListContactsQuery): Promise<ContactPage> {
    assertCan(ctx.role, 'contacts.read');
    const where: SQL[] = [isNull(contacts.deletedAt)];
    if (query.q) {
      const term = likeLiteral(query.q);
      const match: SQL[] = [ilike(contacts.name, `%${term}%`), sql`${contacts.email}::text ilike ${`${term}%`}`];
      // Phones are stored without separators; a term that is only separators
      // (".", "-") would match every phone, so it does not search phones.
      const digits = likeLiteral(query.q.replace(/[\s().-]/g, ''));
      if (digits) match.push(sql`${contacts.phone} like ${`${digits}%`}`);
      where.push(or(...match)!);
    }
    if (query.tags) where.push(hasAnyTag('contact', query.tags));
    if (query.cursor) {
      const [at, id] = decodeCursor(query.cursor);
      where.push(sql`(${contacts.createdAt}, ${contacts.id}) < (${at}::timestamptz, ${id}::uuid)`);
    }
    const found = await this.inTenant(ctx, async (tx) => {
      const custom = await customFilter(tx, 'contact', contacts.custom, query.field, query.value);
      const rules = query.segment ? await savedRules(tx, query.segment) : null;
      if (rules) where.push(await segmentWhere(tx, rules));
      const page = await tx.select({ ...columns, at: sql<string>`to_char(${contacts.createdAt} at time zone 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') || '+00'` })
        .from(contacts)
        .where(and(...where, ...(custom ? [custom] : [])))
        .orderBy(desc(contacts.createdAt), desc(contacts.id))
        .limit(query.limit + 1);
      // A tag of the segment deleted just now would look like the end of the list.
      if (rules && page.length <= query.limit) await segmentWhere(tx, rules);
      return page;
    });
    const page = found.slice(0, query.limit);
    const last = page.at(-1);
    return {
      items: page.map(({ at: _at, ...r }) => toContact(r)),
      nextCursor: found.length > query.limit && last ? encodeCursor(last.at, last.id) : null,
      ...(query.field !== undefined && query.value !== undefined && { filter: { field: query.field, value: query.value } }),
    };
  }

  async get(ctx: AuthContext, id: string): Promise<Contact> {
    assertCan(ctx.role, 'contacts.read');
    const [row] = await this.inTenant(ctx, (tx) =>
      tx.select(columns).from(contacts).where(and(eq(contacts.id, id), isNull(contacts.deletedAt))));
    if (!row) throw notFound();
    return toContact(row);
  }

  /** The newest record of each step from enquiry to payment. */
  async journey(ctx: AuthContext, id: string): Promise<Journey> {
    assertCan(ctx.role, 'contacts.read');
    return this.inTenant(ctx, async (tx) => {
      const [found] = await tx.select({ id: contacts.id }).from(contacts).where(and(eq(contacts.id, id), isNull(contacts.deletedAt)));
      if (!found) throw notFound();
      const [lead] = await tx.select({ id: leads.id, createdAt: leads.createdAt }).from(leads)
        .where(and(eq(leads.contactId, id), isNull(leads.deletedAt))).orderBy(desc(leads.createdAt), desc(leads.id)).limit(1);
      const [quote] = await tx.select({ id: quotes.id, title: quotes.title, status: quotes.status }).from(quotes)
        .where(and(eq(quotes.contactId, id), isNull(quotes.deletedAt))).orderBy(desc(quotes.createdAt), desc(quotes.id)).limit(1);
      const [contract] = await tx.select({ id: contracts.id, title: contracts.title, status: contracts.status }).from(contracts)
        .where(and(eq(contracts.contactId, id), isNull(contracts.deletedAt))).orderBy(desc(contracts.createdAt), desc(contracts.id)).limit(1);
      const [project] = await tx.select({ id: projects.id, name: projects.name, status: projects.status, progress: projects.progress }).from(projects)
        .where(and(eq(projects.contactId, id), isNull(projects.deletedAt))).orderBy(desc(projects.createdAt), desc(projects.id)).limit(1);
      const [login] = await tx.select({ passwordSetAt: portalUsers.passwordSetAt, disabledAt: portalUsers.disabledAt }).from(portalUsers).where(eq(portalUsers.contactId, id));
      const [bills] = await tx.select({
        sent: sql<number>`count(*)::int`,
        paid: sql<number>`(count(*) filter (where ${invoices.status} = 'paid'))::int`,
        overdue: sql<number>`(count(*) filter (where ${invoices.status} = 'sent' and ${invoices.dueOn} < (now() at time zone (select w.timezone from workspaces w where w.id = app_workspace_id()))::date))::int`,
        nextId: sql<string | null>`(array_agg(${invoices.id} order by ${invoices.dueOn} nulls last, ${invoices.issuedAt}, ${invoices.id}) filter (where ${invoices.status} = 'sent'))[1]`,
      }).from(invoices).where(and(eq(invoices.contactId, id), isNull(invoices.deletedAt), inArray(invoices.status, ['sent', 'paid'])));
      return {
        lead: lead ? { id: lead.id, createdAt: lead.createdAt.toISOString() } : null,
        quote: quote ? { ...quote, status: quote.status as QuoteStatus } : null,
        contract: contract ?? null,
        project: project ? { ...project, status: project.status as ProjectStatus } : null,
        portal: { invited: !!login && !login.disabledAt, ready: !!login?.passwordSetAt && !login.disabledAt },
        invoices: bills!,
      };
    });
  }

  /**
   * Creates a contact. A client-made id makes retries safe: if the first
   * request succeeded but its response was lost, the retry returns the
   * contact that already exists instead of making a second one. If that
   * contact was deleted since, the retry gets 410 rather than its old data.
   */
  async create(ctx: AuthContext, input: CreateContactInput, meta: RequestMeta): Promise<{ contact: Contact; created: boolean }> {
    assertCan(ctx.role, 'contacts.write');
    const id = input.id ?? newId();
    const hash = bodyHash(input);
    return this.inTenant(ctx, async (tx) => {
      // A replay is answered before any lock is taken.
      if (input.id) {
        const earlier = await this.replay(tx, id, hash);
        if (earlier) return { contact: earlier, created: false };
      }
      if (input.ownerId) {
        try {
          await lockOwner(tx, input.ownerId);
        } catch (err) {
          // A concurrent create with this id may have committed since the
          // first look, and the owner been removed after it: then this is a
          // replay, not a bad owner. Look again before refusing.
          if (input.id && err instanceof BadRequestException) {
            const earlier = await this.replay(tx, id, hash);
            if (earlier) return { contact: earlier, created: false };
          }
          throw err;
        }
      }
      if (input.companyId) {
        try {
          await lockCompany(tx, input.companyId);
        } catch (err) {
          // As with the owner: a concurrent create with this id may have
          // committed, and the company been deleted after it. That is a replay.
          if (input.id && err instanceof BadRequestException) {
            const earlier = await this.replay(tx, id, hash);
            if (earlier) return { contact: earlier, created: false };
          }
          throw err;
        }
      }
      const custom = customOnCreate(await checkCustom(tx, 'contact', input.custom));
      const [row] = await this.mapErrors(() => tx.insert(contacts).values({
        id, workspaceId: ctx.workspaceId, createHash: hash, custom, name: input.name, email: input.email ?? null, phone: input.phone ?? null,
        instagram: input.instagram ?? null, linkedin: input.linkedin ?? null,
        companyId: input.companyId ?? null, ownerId: input.ownerId ?? null, source: input.source ?? null,
      }).onConflictDoNothing({ target: contacts.id }).returning(columns));
      if (!row) {
        // The id was taken meanwhile: by a concurrent retry here, or by another workspace.
        const earlier = await this.replay(tx, id, hash);
        if (!earlier) throw new ConflictException({ error: { code: 'id_taken', message: 'Use a new id for this contact' } });
        return { contact: earlier, created: false };
      }
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'contact.created', meta, { type: 'contact', id });
      return { contact: toContact(row), created: true };
    });
  }

  /** Changes the fields sent; the audit record names the fields, not their values. */
  async update(ctx: AuthContext, id: string, input: UpdateContactInput, meta: RequestMeta): Promise<Contact> {
    assertCan(ctx.role, 'contacts.write');
    const changes = Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined)) as UpdateContactInput;
    if (!Object.keys(changes).length) return this.get(ctx, id);
    return this.inTenant(ctx, async (tx) => {
      // Find the contact before taking any lock: an unknown id is a 404 at no cost to others.
      const [target] = await tx.select({ id: contacts.id }).from(contacts).where(and(eq(contacts.id, id), isNull(contacts.deletedAt)));
      if (!target) throw notFound();
      if (changes.ownerId) await lockOwner(tx, changes.ownerId);
      if (changes.companyId) await lockCompany(tx, changes.companyId);
      const { custom, ...rest } = changes;
      const set: Record<string, unknown> = rest;
      const checked = await checkCustom(tx, 'contact', custom);
      // Only an empty custom object was sent: a no-op write keeps the flow below unchanged.
      set.custom = checked ? customOnUpdate(contacts.custom, checked) : contacts.custom;
      const [row] = await this.mapErrors(() => tx.update(contacts).set(set as Partial<typeof contacts.$inferInsert>)
        .where(and(eq(contacts.id, id), isNull(contacts.deletedAt))).returning(columns));
      if (!row) throw notFound();
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'contact.updated', meta, { type: 'contact', id, diff: { fields: Object.keys(changes) } });
      return toContact(row);
    });
  }

  /**
   * Soft delete (restorable for 30 days; Document 6). Deleting a contact that
   * is already deleted succeeds, so a retry after a lost response is not an
   * error; only an id this workspace never had is a 404.
   */
  async remove(ctx: AuthContext, id: string, meta: RequestMeta): Promise<void> {
    assertCan(ctx.role, 'contacts.write');
    await this.inTenant(ctx, async (tx) => {
      const deleted = await tx.update(contacts).set({ deletedAt: sql`now()` })
        .where(and(eq(contacts.id, id), isNull(contacts.deletedAt))).returning({ id: contacts.id });
      if (deleted.length) {
        await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'contact.deleted', meta, { type: 'contact', id });
        return;
      }
      const [exists] = await tx.select({ id: contacts.id }).from(contacts).where(eq(contacts.id, id));
      if (!exists) throw notFound();
    });
  }

  /**
   * Adds a batch of sheet rows as contacts. A row whose email or phone belongs to a
   * live contact is a match: skipped, or with onMatch 'fill' it fills that contact's
   * empty fields. A row imported before is skipped, so a file can be sent again;
   * a row that cannot be read is reported and the rest still go in. A company
   * named in a row is linked by name, and made when the workspace has none.
   */
  async import(ctx: AuthContext, input: ImportContactsInput, meta: RequestMeta): Promise<RecordImportResult> {
    assertCan(ctx.role, 'records.import');
    return this.inTenant(ctx, async (tx) => {
      // One import per workspace at a time, so the company names and matches read below hold until commit.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('import:' || app_workspace_id()::text, 0))`);
      const fields = input.rows.some((r) => r.custom && Object.keys(r.custom).length) ? await liveFields(tx, 'contact') : new Map();
      const failed: RecordImportResult['failed'] = [];
      const ready: (ReadyContact & { index: number; custom: Record<string, CustomValue> })[] = [];
      const seen = new Set<string>();
      input.rows.forEach((row, index) => {
        const read = readContactRow(row);
        if ('reason' in read) return void failed.push({ index, reason: read.reason });
        const custom = readCells(fields, row.custom);
        if ('reason' in custom) return void failed.push({ index, reason: custom.reason });
        if (!seen.has(read.ref)) { seen.add(read.ref); ready.push({ ...read, index, custom: custom.values }); }
      });

      // A row imported before is skipped by its reference alone, whatever its email or phone now match.
      const known = ready.length
        ? new Set((await tx.select({ ref: contacts.importRef }).from(contacts)
          .where(and(isNull(contacts.deletedAt), inArray(contacts.importRef, ready.map((r) => r.ref))))).map((c) => c.ref))
        : new Set();
      const rows = ready.filter((r) => !known.has(r.ref));

      const emails = rows.flatMap((r) => (r.email ? [r.email] : []));
      const phones = rows.flatMap((r) => (r.phone ? [r.phone] : []));
      const existing = emails.length || phones.length
        ? await tx.select({ id: contacts.id, email: contacts.email, phone: contacts.phone, companyId: contacts.companyId, source: contacts.source, custom: contacts.custom })
          .from(contacts).where(and(isNull(contacts.deletedAt), or(
            emails.length ? inArray(contacts.email, emails) : undefined,
            phones.length ? inArray(contacts.phone, phones) : undefined,
          // Locked, so an edit cannot land between reading which fields are empty and filling them.
          ))).for('update')
        : [];
      const byEmail = new Map(existing.flatMap((c) => (c.email ? [[c.email.toLowerCase(), c] as const] : [])));
      const byPhone = new Map(existing.flatMap((c) => (c.phone ? [[c.phone, c] as const] : [])));
      const fresh: typeof rows = [];
      const fills: { r: (typeof rows)[number]; match: (typeof existing)[number] }[] = [];
      for (const r of rows) {
        const byE = r.email ? byEmail.get(r.email) : undefined;
        const byP = r.phone ? byPhone.get(r.phone) : undefined;
        // Email and phone naming two different contacts: the row fails rather than guess.
        if (byE && byP && byE.id !== byP.id) { failed.push({ index: r.index, reason: 'Its email and phone belong to two different contacts' }); continue; }
        const match = byE ?? byP;
        if (!match) fresh.push(r);
        else if (input.onMatch === 'fill') fills.push({ r, match });
      }

      // Companies only for rows that may link one; any made here that end up unlinked are removed below.
      const companyIds = new Map<string, string>();
      const ambiguous = new Set<string>();
      const names = [...new Set([...fresh, ...fills.filter((f) => !f.match.companyId).map((f) => f.r)]
        .flatMap((r) => (r.company ? [r.company.toLowerCase()] : [])))];
      let madeCompanies: string[] = [];
      if (names.length) {
        // Shared locks, so a company deleted meanwhile is not linked (as a single contact create does).
        const found = await tx.select({ id: companies.id, name: companies.name }).from(companies)
          .where(and(isNull(companies.deletedAt), inArray(sql`lower(${companies.name})`, names))).for('share');
        // A name two companies share is ambiguous: those rows fail rather than guess.
        for (const c of found) {
          const n = c.name.toLowerCase();
          if (companyIds.has(n)) ambiguous.add(n); else companyIds.set(n, c.id);
        }
        const made = names.filter((n) => !companyIds.has(n))
          .map((n) => ({ id: newId(), workspaceId: ctx.workspaceId, name: rows.find((r) => r.company?.toLowerCase() === n)!.company! }));
        if (made.length) await tx.insert(companies).values(made);
        for (const m of made) companyIds.set(m.name.toLowerCase(), m.id);
        madeCompanies = made.map((m) => m.id);
      }
      const companyOf = (r: ReadyContact) => (r.company ? companyIds.get(r.company.toLowerCase()) ?? null : null);

      const clear = (r: ReadyContact & { index: number }) => {
        if (!r.company || !ambiguous.has(r.company.toLowerCase())) return true;
        failed.push({ index: r.index, reason: `More than one company is named “${r.company}”` });
        return false;
      };
      let updated = 0;
      for (const { r, match } of fills.filter((f) => f.match.companyId || clear(f.r))) {
        // Fill only what the contact lacks; nothing it has is changed.
        const set: Partial<typeof contacts.$inferInsert> = {};
        if (!match.email && r.email) set.email = r.email;
        if (!match.phone && r.phone) set.phone = r.phone;
        if (!match.companyId && companyOf(r)) set.companyId = companyOf(r);
        if (!match.source && r.source) set.source = r.source;
        const had = match.custom as Record<string, unknown>;
        const extra = Object.fromEntries(Object.entries(r.custom).filter(([k]) => !Object.hasOwn(had, k)));
        if (!Object.keys(set).length && !Object.keys(extra).length) continue;
        try {
          // A savepoint, so an email or phone held by another contact fails this row only.
          await tx.transaction((sp) => sp.update(contacts).set({
            ...set, ...(Object.keys(extra).length && { custom: sql`${JSON.stringify(extra)}::jsonb || ${contacts.custom}` }),
          }).where(eq(contacts.id, match.id)));
          Object.assign(match, set, { custom: { ...extra, ...had } });
          updated += 1;
        } catch (err) {
          if (pgCode(err) !== '23505') throw err;
          failed.push({ index: r.index, reason: 'Its email or phone belongs to another contact' });
        }
      }

      const toMake = fresh.filter(clear);
      const made = toMake.length
        ? await tx.insert(contacts).values(toMake.map((r) => ({
          id: newId(), workspaceId: ctx.workspaceId, importRef: r.ref, name: r.name, email: r.email, phone: r.phone,
          companyId: companyOf(r), source: r.source, custom: r.custom,
        // Any clash (an email or phone repeated in the batch, or a concurrent write) skips the row.
        }))).onConflictDoNothing().returning({ id: contacts.id })
        : [];
      if (madeCompanies.length) {
        await tx.delete(companies).where(and(inArray(companies.id, madeCompanies),
          // Written out: Drizzle would leave these columns unqualified inside the subquery.
          sql`not exists (select 1 from contacts linked where linked.company_id = companies.id)`));
      }
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'contacts.imported', meta, { type: 'contact', id: null, diff: { created: made.length, updated, failed: failed.length } });
      failed.sort((a, b) => a.index - b.index);
      return { created: made.length, updated, skipped: input.rows.length - failed.length - made.length - updated, failed };
    });
  }

  private inTenant<T>(ctx: AuthContext, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return withTenant(this.db, { workspaceId: ctx.workspaceId, actorId: ctx.userId }, fn);
  }

  /**
   * The contact an earlier create with this id made, or null if this
   * workspace has no such contact (row-level security hides other
   * workspaces). A deleted one is a 410: the create worked, then it was deleted.
   */
  private async replay(tx: Tx, id: string, hash: Buffer): Promise<Contact | null> {
    const [existing] = await tx.select({ ...columns, deletedAt: contacts.deletedAt, createHash: contacts.createHash }).from(contacts).where(eq(contacts.id, id));
    if (!existing) return null;
    if (existing.deletedAt) throw new GoneException({ error: { code: 'contact_deleted', message: 'This contact was created and has since been deleted' } });
    assertSameCreate(existing.createHash, hash);
    const { deletedAt: _deleted, createHash: _hash, ...row } = existing;
    return toContact(row);
  }

  /** Database refusals that come from what the user typed become clear 4xx answers. */
  private async mapErrors<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (err) {
      const code = pgCode(err);
      const constraint = pgConstraint(err);
      if (code === '23505' && constraint === 'uq_contacts_ws_email') {
        throw new ConflictException({ error: { code: 'email_taken', message: 'Another contact already has this email' } });
      }
      if (code === '23505' && constraint === 'uq_contacts_ws_phone') {
        throw new ConflictException({ error: { code: 'phone_taken', message: 'Another contact already has this phone number' } });
      }
      if (code === '23503' && constraint === 'fk_contacts_company') {
        throw companyNotFound();
      }
      if (code === '23503' && constraint === 'fk_contacts_owner') throw ownerNotMember();
      throw err;
    }
  }
}
