import { BadRequestException, ConflictException, GoneException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, contacts, desc, eq, ilike, isNull, memberships, newId, or, sql, withTenant, type Db, type SQL, type Tx } from '@c2b/db';
import type { Contact, ContactPage, CreateContactInput, ListContactsQuery, UpdateContactInput } from '@c2b/schemas';
import { DB } from '../tokens.js';
import { AuthService, pgCode, pgConstraint, type AuthContext, type RequestMeta } from '../auth/auth.service.js';
import { assertCan } from '../permissions.js';

const notFound = () => new NotFoundException({ error: { code: 'not_found', message: 'Contact not found' } });
const ownerNotMember = () => new BadRequestException({ error: { code: 'owner_not_member', message: 'The owner must be a member of this workspace' } });

/** What a contact looks like to the client: no custom fields or consent yet (later sprint parts). */
const columns = {
  id: contacts.id, name: contacts.name, email: contacts.email, phone: contacts.phone,
  companyId: contacts.companyId, ownerId: contacts.ownerId, source: contacts.source,
  createdAt: contacts.createdAt, updatedAt: contacts.updatedAt,
};
type Row = Pick<typeof contacts.$inferSelect, keyof typeof columns>;

const toContact = (r: Row): Contact => ({ ...r, createdAt: r.createdAt.toISOString(), updatedAt: r.updatedAt.toISOString() });

/** Escapes LIKE wildcards, so a search for "50%" means those characters. */
const likeLiteral = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

/**
 * Keyset paging on (created_at, id), newest first. The cursor carries
 * created_at as UTC text with microseconds, written by the query itself, so
 * nothing is lost on the round trip (a JS Date would round to milliseconds
 * and skip or repeat rows) and the session's time zone does not matter.
 */
const encodeCursor = (createdAt: string, id: string) => Buffer.from(JSON.stringify([createdAt, id])).toString('base64url');
/** Postgres's text form of a timestamptz in UTC, e.g. 2026-12-06 18:21:14.305123+00. */
const PG_TIMESTAMP = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})(\.\d{1,6})?\+00$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** True only for a real date and time, so the cast in the query cannot fail. */
function validTimestamp(text: string): boolean {
  const m = PG_TIMESTAMP.exec(text);
  if (!m) return false;
  const [y, mo, d, h, mi, se] = m.slice(1, 7).map(Number) as [number, number, number, number, number, number];
  const t = new Date(Date.UTC(y, mo - 1, d, h, mi, se));
  return t.getUTCFullYear() === y && t.getUTCMonth() === mo - 1 && t.getUTCDate() === d
    && t.getUTCHours() === h && t.getUTCMinutes() === mi && t.getUTCSeconds() === se;
}
function decodeCursor(cursor: string): [string, string] {
  try {
    const v: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (Array.isArray(v) && v.length === 2 && typeof v[0] === 'string' && typeof v[1] === 'string'
      && validTimestamp(v[0]) && UUID.test(v[1])) return [v[0], v[1]];
  } catch { /* falls through */ }
  throw new BadRequestException({ error: { code: 'invalid_input', message: 'cursor: This page link is not valid. Start from the first page.' } });
}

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
    if (query.cursor) {
      const [at, id] = decodeCursor(query.cursor);
      where.push(sql`(${contacts.createdAt}, ${contacts.id}) < (${at}::timestamptz, ${id}::uuid)`);
    }
    const found = await this.inTenant(ctx, (tx) =>
      tx.select({ ...columns, at: sql<string>`to_char(${contacts.createdAt} at time zone 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') || '+00'` })
        .from(contacts)
        .where(and(...where))
        .orderBy(desc(contacts.createdAt), desc(contacts.id))
        .limit(query.limit + 1));
    const page = found.slice(0, query.limit);
    const last = page.at(-1);
    return {
      items: page.map(({ at: _at, ...r }) => toContact(r)),
      nextCursor: found.length > query.limit && last ? encodeCursor(last.at, last.id) : null,
    };
  }

  async get(ctx: AuthContext, id: string): Promise<Contact> {
    assertCan(ctx.role, 'contacts.read');
    const [row] = await this.inTenant(ctx, (tx) =>
      tx.select(columns).from(contacts).where(and(eq(contacts.id, id), isNull(contacts.deletedAt))));
    if (!row) throw notFound();
    return toContact(row);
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
    return this.inTenant(ctx, async (tx) => {
      // A replay is answered before any lock is taken.
      if (input.id) {
        const earlier = await this.replay(tx, id);
        if (earlier) return { contact: earlier, created: false };
      }
      if (input.ownerId) {
        try {
          await this.lockOwner(tx, input.ownerId);
        } catch (err) {
          // A concurrent create with this id may have committed since the
          // first look, and the owner been removed after it: then this is a
          // replay, not a bad owner. Look again before refusing.
          if (input.id && err instanceof BadRequestException) {
            const earlier = await this.replay(tx, id);
            if (earlier) return { contact: earlier, created: false };
          }
          throw err;
        }
      }
      const [row] = await this.mapErrors(() => tx.insert(contacts).values({
        id, workspaceId: ctx.workspaceId, name: input.name, email: input.email ?? null, phone: input.phone ?? null,
        companyId: input.companyId ?? null, ownerId: input.ownerId ?? null, source: input.source ?? null,
      }).onConflictDoNothing({ target: contacts.id }).returning(columns));
      if (!row) {
        // The id was taken meanwhile: by a concurrent retry here, or by another workspace.
        const earlier = await this.replay(tx, id);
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
      if (changes.ownerId) await this.lockOwner(tx, changes.ownerId);
      const [row] = await this.mapErrors(() => tx.update(contacts).set(changes)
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

  private inTenant<T>(ctx: AuthContext, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return withTenant(this.db, { workspaceId: ctx.workspaceId, actorId: ctx.userId }, fn);
  }

  /**
   * The contact an earlier create with this id made, or null if this
   * workspace has no such contact (row-level security hides other
   * workspaces). A deleted one is a 410: the create worked, then it was deleted.
   */
  private async replay(tx: Tx, id: string): Promise<Contact | null> {
    const [existing] = await tx.select({ ...columns, deletedAt: contacts.deletedAt }).from(contacts).where(eq(contacts.id, id));
    if (!existing) return null;
    if (existing.deletedAt) throw new GoneException({ error: { code: 'contact_deleted', message: 'This contact was created and has since been deleted' } });
    const { deletedAt: _deleted, ...row } = existing;
    return toContact(row);
  }

  /**
   * Removing a member takes member_lock(member), then clears owner_id on their
   * contacts. Assigning an owner takes the same lock first, so the two wait
   * for each other instead of deadlocking; the foreign key then sees whether
   * the owner is still a member.
   *
   * Only for someone who is a member of this workspace now: checking first
   * (row-level security limits memberships to this workspace) means nobody
   * can hold the lock of a user from another workspace.
   */
  private async lockOwner(tx: Tx, ownerId: string): Promise<void> {
    const [member] = await tx.select({ id: memberships.id }).from(memberships).where(eq(memberships.userId, ownerId));
    if (!member) throw ownerNotMember();
    await tx.execute(sql`select member_lock(${ownerId})`);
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
        throw new BadRequestException({ error: { code: 'company_not_found', message: 'That company is not in this workspace' } });
      }
      if (code === '23503' && constraint === 'fk_contacts_owner') throw ownerNotMember();
      throw err;
    }
  }
}
