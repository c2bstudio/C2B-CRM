import { BadRequestException, ConflictException, GoneException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, companies, contacts, desc, eq, ilike, inArray, isNull, newId, or, sql, withTenant, type Db, type SQL, type Tx } from '@c2b/db';
import type { Company, CompanyPage, CreateCompanyInput, CustomValue, ImportCompaniesInput, ListCompaniesQuery, RecordImportResult, UpdateCompanyInput } from '@c2b/schemas';
import { readCompanyRow, type ReadyCompany } from '../contacts/record-import.js';
import { readCells } from '../leads/lead-import.js';
import { hasAnyTag, tagsColumn } from '../tags/tag-links.js';
import { checkCustom, customFilter, customOnCreate, customOnUpdate, liveFields } from '../custom-fields/custom-values.js';
import { DB } from '../tokens.js';
import { AuthService, pgCode, pgConstraint, type AuthContext, type RequestMeta } from '../auth/auth.service.js';
import { assertCan } from '../permissions.js';
import { decodeCursor, encodeCursor, likeLiteral, lockOwner, ownerNotMember, assertSameCreate, bodyHash } from '../paging.js';

const notFound = () => new NotFoundException({ error: { code: 'not_found', message: 'Company not found' } });

const columns = {
  id: companies.id, name: companies.name, domain: companies.domain, phone: companies.phone, gstin: companies.gstin,
  address: companies.address, ownerId: companies.ownerId, createdAt: companies.createdAt, updatedAt: companies.updatedAt,
  custom: companies.custom,
  // Row-level security limits this to the workspace's own contacts.
  contactCount: sql<number>`(select count(*)::int from contacts c where c.company_id = companies.id and c.deleted_at is null)`,
  tags: tagsColumn('company'),
};
type Row = Omit<Company, 'createdAt' | 'updatedAt' | 'address' | 'custom'> & { address: unknown; custom: unknown; createdAt: Date; updatedAt: Date };

const toCompany = (r: Row): Company => ({
  ...r, address: r.address as Record<string, string>, custom: r.custom as Company['custom'], createdAt: r.createdAt.toISOString(), updatedAt: r.updatedAt.toISOString(),
});

/** Companies: same reading and writing rules as contacts (migration 0010). */
@Injectable()
export class CompaniesService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly auth: AuthService,
  ) {}

  /** Newest first, keyset paging; a search matches the name anywhere or the start of the domain. */
  async list(ctx: AuthContext, query: ListCompaniesQuery): Promise<CompanyPage> {
    assertCan(ctx.role, 'contacts.read');
    const where: SQL[] = [isNull(companies.deletedAt)];
    if (query.q) {
      const term = likeLiteral(query.q);
      where.push(or(ilike(companies.name, `%${term}%`), sql`${companies.domain}::text ilike ${`${term}%`}`)!);
    }
    if (query.ids) where.push(inArray(companies.id, query.ids));
    if (query.tags) where.push(hasAnyTag('company', query.tags));
    if (query.cursor) {
      const [at, id] = decodeCursor(query.cursor);
      where.push(sql`(${companies.createdAt}, ${companies.id}) < (${at}::timestamptz, ${id}::uuid)`);
    }
    const found = await this.inTenant(ctx, async (tx) => {
      const custom = await customFilter(tx, 'company', companies.custom, query.field, query.value);
      return tx.select({ ...columns, at: sql<string>`to_char(${companies.createdAt} at time zone 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') || '+00'` })
        .from(companies)
        .where(and(...where, ...(custom ? [custom] : [])))
        .orderBy(desc(companies.createdAt), desc(companies.id))
        .limit(query.limit + 1);
    });
    const page = found.slice(0, query.limit);
    const last = page.at(-1);
    return {
      items: page.map(({ at: _at, ...r }) => toCompany(r)),
      nextCursor: found.length > query.limit && last ? encodeCursor(last.at, last.id) : null,
      ...(query.field !== undefined && query.value !== undefined && { filter: { field: query.field, value: query.value } }),
    };
  }

  async get(ctx: AuthContext, id: string): Promise<Company> {
    assertCan(ctx.role, 'contacts.read');
    const [row] = await this.inTenant(ctx, (tx) =>
      tx.select(columns).from(companies).where(and(eq(companies.id, id), isNull(companies.deletedAt))));
    if (!row) throw notFound();
    return toCompany(row);
  }

  /** A client-made id makes retries safe, as for contacts. */
  async create(ctx: AuthContext, input: CreateCompanyInput, meta: RequestMeta): Promise<{ company: Company; created: boolean }> {
    assertCan(ctx.role, 'contacts.write');
    const id = input.id ?? newId();
    const hash = bodyHash(input);
    return this.inTenant(ctx, async (tx) => {
      if (input.id) {
        const earlier = await this.replay(tx, id, hash);
        if (earlier) return { company: earlier, created: false };
      }
      if (input.ownerId) {
        try {
          await lockOwner(tx, input.ownerId);
        } catch (err) {
          // A concurrent create with this id may have committed, then the owner left: a replay, not a bad owner.
          if (input.id && err instanceof BadRequestException) {
            const earlier = await this.replay(tx, id, hash);
            if (earlier) return { company: earlier, created: false };
          }
          throw err;
        }
      }
      const custom = customOnCreate(await checkCustom(tx, 'company', input.custom));
      const inserted = await this.mapErrors(() => tx.insert(companies).values({
        id, workspaceId: ctx.workspaceId, createHash: hash, custom, name: input.name, domain: input.domain ?? null, phone: input.phone ?? null,
        gstin: input.gstin ?? null, address: input.address ?? {}, ownerId: input.ownerId ?? null,
      }).onConflictDoNothing({ target: companies.id }).returning({ id: companies.id }));
      if (!inserted.length) {
        const earlier = await this.replay(tx, id, hash);
        if (!earlier) throw new ConflictException({ error: { code: 'id_taken', message: 'Use a new id for this company' } });
        return { company: earlier, created: false };
      }
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'company.created', meta, { type: 'company', id });
      return { company: (await this.replay(tx, id, hash))!, created: true };
    });
  }

  /** Changes the fields sent; the audit record names the fields, not their values. */
  async update(ctx: AuthContext, id: string, input: UpdateCompanyInput, meta: RequestMeta): Promise<Company> {
    assertCan(ctx.role, 'contacts.write');
    const changes = Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined)) as UpdateCompanyInput;
    if (!Object.keys(changes).length) return this.get(ctx, id);
    return this.inTenant(ctx, async (tx) => {
      const [target] = await tx.select({ id: companies.id }).from(companies).where(and(eq(companies.id, id), isNull(companies.deletedAt)));
      if (!target) throw notFound();
      if (changes.ownerId) await lockOwner(tx, changes.ownerId);
      const { custom, ...rest } = changes;
      const set: Record<string, unknown> = rest;
      const checked = await checkCustom(tx, 'company', custom);
      // Only an empty custom object was sent: a no-op write keeps the flow below unchanged.
      set.custom = checked ? customOnUpdate(companies.custom, checked) : companies.custom;
      const updated = await this.mapErrors(() => tx.update(companies).set(set as Partial<typeof companies.$inferInsert>)
        .where(and(eq(companies.id, id), isNull(companies.deletedAt))).returning({ id: companies.id }));
      if (!updated.length) throw notFound();
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'company.updated', meta, { type: 'company', id, diff: { fields: Object.keys(changes) } });
      const [row] = await tx.select(columns).from(companies).where(eq(companies.id, id));
      return toCompany(row!);
    });
  }

  /**
   * Soft delete. Its contacts keep working and simply lose the link, so a
   * deleted company never hides people. Deleting again succeeds (safe retry).
   */
  async remove(ctx: AuthContext, id: string, meta: RequestMeta): Promise<void> {
    assertCan(ctx.role, 'contacts.write');
    await this.inTenant(ctx, async (tx) => {
      const deleted = await tx.update(companies).set({ deletedAt: sql`now()` })
        .where(and(eq(companies.id, id), isNull(companies.deletedAt))).returning({ id: companies.id });
      if (!deleted.length) {
        const [exists] = await tx.select({ id: companies.id }).from(companies).where(eq(companies.id, id));
        if (!exists) throw notFound();
      }
      // Also on a repeat: clears any link that slipped in, so a retry repairs it.
      await tx.update(contacts).set({ companyId: null }).where(eq(contacts.companyId, id));
      if (deleted.length) await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'company.deleted', meta, { type: 'company', id });
    });
  }

  /**
   * Adds a batch of sheet rows as companies. A row whose name (any case) or domain
   * belongs to a live company is a match: skipped, or with onMatch 'fill' it fills
   * that company's empty fields. A row imported before, or a name repeated in the
   * batch, is skipped; a row that cannot be read is reported and the rest go in.
   */
  async import(ctx: AuthContext, input: ImportCompaniesInput, meta: RequestMeta): Promise<RecordImportResult> {
    assertCan(ctx.role, 'records.import');
    return this.inTenant(ctx, async (tx) => {
      // One import per workspace at a time: companies have no unique name, so the match below must hold until commit.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('import:' || app_workspace_id()::text, 0))`);
      const fields = input.rows.some((r) => r.custom && Object.keys(r.custom).length) ? await liveFields(tx, 'company') : new Map();
      const failed: RecordImportResult['failed'] = [];
      const ready: (ReadyCompany & { index: number; custom: Record<string, CustomValue> })[] = [];
      const seen = new Set<string>();
      input.rows.forEach((row, index) => {
        const read = readCompanyRow(row);
        if ('reason' in read) return void failed.push({ index, reason: read.reason });
        const custom = readCells(fields, row.custom);
        if ('reason' in custom) return void failed.push({ index, reason: custom.reason });
        // A reference, name or domain repeated in the batch is the same company: the first row wins.
        const keys = [read.ref, `n:${read.name.toLowerCase()}`, ...(read.domain ? [`d:${read.domain}`] : [])];
        if (keys.some((k) => seen.has(k))) return;
        for (const k of keys) seen.add(k);
        ready.push({ ...read, index, custom: custom.values });
      });

      const names = ready.map((r) => r.name.toLowerCase());
      const domains = ready.flatMap((r) => (r.domain ? [r.domain] : []));
      const existing = ready.length
        ? await tx.select({ id: companies.id, name: companies.name, domain: companies.domain, phone: companies.phone, gstin: companies.gstin, importRef: companies.importRef, custom: companies.custom })
          .from(companies).where(and(isNull(companies.deletedAt), or(
            inArray(sql`lower(${companies.name})`, names),
            domains.length ? inArray(companies.domain, domains) : undefined,
            inArray(companies.importRef, ready.map((r) => r.ref)),
          // Locked, so an edit cannot land between reading which fields are empty and filling them.
          ))).for('update')
        : [];
      const group = (pairs: [string, (typeof existing)[number]][]) => {
        const m = new Map<string, (typeof existing)[number][]>();
        for (const [k, c] of pairs) m.set(k, [...(m.get(k) ?? []), c]);
        return m;
      };
      const byName = group(existing.map((c) => [c.name.toLowerCase(), c]));
      const byDomain = group(existing.flatMap((c) => (c.domain ? [[c.domain.toLowerCase(), c] as [string, (typeof existing)[number]]] : [])));
      const refs = new Set(existing.flatMap((c) => (c.importRef ? [c.importRef] : [])));

      let updated = 0;
      const fresh: typeof ready = [];
      for (const r of ready) {
        if (refs.has(r.ref)) continue;
        // Every company the name or domain points at; more than one is ambiguous, and the row fails rather than guess.
        const hits = new Set([...(byName.get(r.name.toLowerCase()) ?? []), ...(r.domain ? byDomain.get(r.domain) ?? [] : [])]);
        if (hits.size > 1) { failed.push({ index: r.index, reason: 'Its name and domain match more than one company' }); continue; }
        const [match] = hits;
        if (!match) { fresh.push(r); continue; }
        if (input.onMatch === 'skip') continue;
        // Fill only what the company lacks; nothing it has is changed.
        const set: Partial<typeof companies.$inferInsert> = {};
        if (!match.domain && r.domain) set.domain = r.domain;
        if (!match.phone && r.phone) set.phone = r.phone;
        if (!match.gstin && r.gstin) set.gstin = r.gstin;
        const had = match.custom as Record<string, unknown>;
        const extra = Object.fromEntries(Object.entries(r.custom).filter(([k]) => !Object.hasOwn(had, k)));
        if (!Object.keys(set).length && !Object.keys(extra).length) continue;
        await tx.update(companies).set({
          ...set, ...(Object.keys(extra).length && { custom: sql`${JSON.stringify(extra)}::jsonb || ${companies.custom}` }),
        }).where(eq(companies.id, match.id));
        Object.assign(match, set, { custom: { ...extra, ...had } });
        updated += 1;
      }

      const made = fresh.length
        ? await tx.insert(companies).values(fresh.map((r) => ({
          id: newId(), workspaceId: ctx.workspaceId, importRef: r.ref, name: r.name, domain: r.domain, phone: r.phone, gstin: r.gstin, custom: r.custom,
        }))).onConflictDoNothing().returning({ id: companies.id })
        : [];
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'companies.imported', meta, { type: 'company', id: null, diff: { created: made.length, updated, failed: failed.length } });
      failed.sort((a, b) => a.index - b.index);
      return { created: made.length, updated, skipped: input.rows.length - failed.length - made.length - updated, failed };
    });
  }

  private inTenant<T>(ctx: AuthContext, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return withTenant(this.db, { workspaceId: ctx.workspaceId, actorId: ctx.userId }, fn);
  }

  /** The company an earlier create with this id made; 410 if it was deleted since. */
  private async replay(tx: Tx, id: string, hash: Buffer): Promise<Company | null> {
    const [existing] = await tx.select({ ...columns, deletedAt: companies.deletedAt, createHash: companies.createHash }).from(companies).where(eq(companies.id, id));
    if (!existing) return null;
    if (existing.deletedAt) throw new GoneException({ error: { code: 'company_deleted', message: 'This company was created and has since been deleted' } });
    assertSameCreate(existing.createHash, hash);
    const { deletedAt: _deleted, createHash: _hash, ...row } = existing;
    return toCompany(row);
  }

  private async mapErrors<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (err) {
      if (pgCode(err) === '23503' && pgConstraint(err) === 'fk_companies_owner') throw ownerNotMember();
      throw err;
    }
  }
}
