import { createHash } from 'node:crypto';
import { BadRequestException, ConflictException } from '@nestjs/common';
import { and, companies, contacts, eq, isNull, memberships, projects, sql, type SQLWrapper, type Tx } from '@c2b/db';

// Shared by the contacts and companies lists.
export { likeLiteral } from '@c2b/db';

/**
 * Keyset paging on (created_at, id), newest first. The cursor carries
 * created_at as UTC text with microseconds, written by the query itself, so
 * nothing is lost on the round trip (a JS Date would round to milliseconds
 * and skip or repeat rows) and the session's time zone does not matter.
 */
export const encodeCursor = (createdAt: string, id: string) => Buffer.from(JSON.stringify([createdAt, id])).toString('base64url');
/** The time of a row as the cursor carries it. Name the column with its table inside a subquery. */
export const cursorAt = (column: SQLWrapper) => sql<string>`to_char(${column} at time zone 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') || '+00'`;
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
export function decodeCursor(cursor: string): [string, string] {
  try {
    const v: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (Array.isArray(v) && v.length === 2 && typeof v[0] === 'string' && typeof v[1] === 'string'
      && validTimestamp(v[0]) && UUID.test(v[1])) return [v[0], v[1]];
  } catch { /* falls through */ }
  throw new BadRequestException({ error: { code: 'invalid_input', message: 'cursor: This page link is not valid. Start from the first page.' } });
}

export const companyNotFound = () => new BadRequestException({ error: { code: 'company_not_found', message: 'That company is not in this workspace' } });

/**
 * A contact may only link to a live company. The foreign key alone accepts a
 * deleted one (the row stays for restoring), so check here, holding a share
 * lock: a company delete in progress waits for this transaction, then clears
 * the link it made; one that committed first makes this check fail.
 */
export async function lockCompany(tx: Tx, companyId: string): Promise<void> {
  const [live] = await tx.select({ id: companies.id }).from(companies)
    .where(and(eq(companies.id, companyId), isNull(companies.deletedAt))).for('share');
  if (!live) throw companyNotFound();
}

export const contactNotFound = () => new BadRequestException({ error: { code: 'contact_not_found', message: 'That contact is not in this workspace' } });

/** Like lockCompany, for links to a live contact. */
export async function lockContact(tx: Tx, contactId: string, missing: () => Error = contactNotFound): Promise<void> {
  const [live] = await tx.select({ id: contacts.id }).from(contacts)
    .where(and(eq(contacts.id, contactId), isNull(contacts.deletedAt))).for('share');
  if (!live) throw missing();
}

export const projectNotFound = () => new BadRequestException({ error: { code: 'project_not_found', message: 'That project is not in this workspace' } });

/** Like lockCompany, for links to a live project. */
export async function lockLiveProject(tx: Tx, projectId: string): Promise<void> {
  const [live] = await tx.select({ id: projects.id }).from(projects)
    .where(and(eq(projects.id, projectId), isNull(projects.deletedAt))).for('share');
  if (!live) throw projectNotFound();
}

export const ownerNotMember = () => new BadRequestException({ error: { code: 'owner_not_member', message: 'The owner must be a member of this workspace' } });

/**
 * Removing a member takes member_lock(member), then clears owner_id on their
 * contacts and companies. Assigning an owner takes the same lock first, so
 * the two wait for each other instead of deadlocking; the foreign key then
 * sees whether the owner is still a member.
 *
 * Only for someone who is a member of this workspace now: checking first
 * (row-level security limits memberships to this workspace) means nobody
 * can hold the lock of a user from another workspace.
 */
export async function lockOwner(tx: Tx, ownerId: string): Promise<void> {
  const [member] = await tx.select({ id: memberships.id }).from(memberships).where(eq(memberships.userId, ownerId));
  if (!member) throw ownerNotMember();
  await tx.execute(sql`select member_lock(${ownerId})`);
  // Removed while this waited for the lock.
  if (!(await tx.select({ id: memberships.id }).from(memberships).where(eq(memberships.userId, ownerId))).length) throw ownerNotMember();
}

/** SHA-256 of a body with object keys sorted at every depth, so equal values hash equal whatever their key order. */
export function bodyHash(input: object): Buffer {
  const sorted = (v: unknown): unknown => v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.entries(v).filter(([, x]) => x !== undefined).sort(([a], [b]) => a.localeCompare(b)).map(([k, x]) => [k, sorted(x)]))
    : Array.isArray(v) ? v.map(sorted) : v;
  return createHash('sha256').update(JSON.stringify(sorted(input))).digest();
}

export const idReused = () => new ConflictException({ error: { code: 'id_reused', message: 'This id was already used for a different request' } });

/** A stored hash that differs from this request's means the id is being reused; rows from before 0023 have none. */
export function assertSameCreate(stored: Uint8Array | null, hash: Buffer): void {
  if (stored && !hash.equals(stored)) throw idReused();
}
