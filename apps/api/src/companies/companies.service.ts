import { BadRequestException, ConflictException, GoneException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, companies, contacts, desc, eq, ilike, inArray, isNull, newId, or, sql, withTenant, type Db, type SQL, type Tx } from '@c2b/db';
import type { Company, CompanyPage, CreateCompanyInput, ListCompaniesQuery, UpdateCompanyInput } from '@c2b/schemas';
import { hasAnyTag, tagsColumn } from '../tags/tag-links.js';
import { checkCustom, customFilter, customOnCreate, customOnUpdate } from '../custom-fields/custom-values.js';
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
