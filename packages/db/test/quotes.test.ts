import { eq, sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { contacts, invitations, memberships, quotes, users } from '../src/schema.js';
import { newId } from '../src/ids.js';
import { withoutTenant, withTenant, type Db } from '../src/tenant.js';
import { createHash } from 'node:crypto';
import { seedWorkspaceWithOwner, testDb } from './helpers.js';

// Rules from migration 0016: quotes follow the contact rules, numbers are
// unique per workspace, and each status step records its time.

async function expectDbError(work: Promise<unknown>, pattern: RegExp): Promise<void> {
  const err = await work.then(() => null, (e: unknown) => e as Error & { cause?: Error });
  expect(err, 'expected the query to fail').not.toBeNull();
  expect(`${err?.message} ${err?.cause?.message ?? ''}`).toMatch(pattern);
}

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const rows = <T>(r: unknown): T[] => ((r as { rows?: T[] }).rows ?? (r as T[]));

let db: Db;
let pg: Awaited<ReturnType<typeof testDb>>['pg'];
type Seed = Awaited<ReturnType<typeof seedWorkspaceWithOwner>>;
let a: Seed;
let b: Seed;
let viewerA: string;
let memberA: string;

const as = <T>(ws: string, actor: string, fn: Parameters<typeof withTenant<T>>[2]) => withTenant(db, { workspaceId: ws, actorId: actor }, fn);

async function join(ws: string, by: string, role: 'admin' | 'member' | 'viewer'): Promise<string> {
  const id = newId();
  const email = `${role}-${id.slice(-8)}@team.test`;
  await withoutTenant(db, (tx) => tx.insert(users).values({ id, email, name: role }), { actorId: id });
  const token = `tok-${newId()}`;
  await as(ws, by, (tx) => tx.insert(invitations).values({
    id: newId(), workspaceId: ws, email, role, tokenHash: sha(token), invitedBy: by, expiresAt: new Date(Date.now() + 86_400_000),
  }));
  const [r] = await withoutTenant(db, async (tx) =>
    rows<{ status: string }>(await tx.execute(sql`select status from auth_accept_invitation(${sha(token)}, ${newId()})`)), { actorId: id });
  expect(r?.status).toBe('joined');
  return id;
}

const addContact = (ws: string, actor: string, values: Partial<typeof contacts.$inferInsert> = {}) => {
  const id = newId();
  return as(ws, actor, (tx) => tx.insert(contacts).values({ id, workspaceId: ws, name: 'Asha', ...values })).then(() => id);
};

beforeAll(async () => {
  ({ db, pg } = await testDb());
  a = await seedWorkspaceWithOwner(db, 'Alpha');
  b = await seedWorkspaceWithOwner(db, 'Beta');
  viewerA = await join(a.workspaceId, a.ownerId, 'viewer');
  memberA = await join(a.workspaceId, a.ownerId, 'member');
});

let seq = 1000;
const addQuote = (ws: string, actor: string, values: Partial<typeof quotes.$inferInsert> = {}) => {
  const id = newId();
  return as(ws, actor, (tx) => tx.insert(quotes).values({ id, workspaceId: ws, number: ++seq, title: 'Website redesign', ...values })).then(() => id);
};

describe('roles', () => {
  it('lets a member add and change quotes, and a viewer only read them', async () => {
    const quote = await addQuote(a.workspaceId, memberA);
    const changed = await as(a.workspaceId, memberA, (tx) =>
      tx.update(quotes).set({ title: 'Brand refresh' }).where(eq(quotes.id, quote)).returning({ id: quotes.id }));
    expect(changed).toHaveLength(1);
    expect(await as(a.workspaceId, viewerA, (tx) => tx.select().from(quotes).where(eq(quotes.id, quote)))).toHaveLength(1);
    await expectDbError(addQuote(a.workspaceId, viewerA), /row-level security/);
    await expectDbError(as(a.workspaceId, memberA, (tx) => tx.delete(quotes).where(eq(quotes.id, quote)).returning({ id: quotes.id })), /permission denied/);
    await expectDbError(as(a.workspaceId, a.ownerId, (tx) => tx.delete(quotes).where(eq(quotes.id, quote)).returning({ id: quotes.id })), /permission denied/);
  });

  it('hides quotes from other workspaces and keeps contacts inside one', async () => {
    const quoteB = await addQuote(b.workspaceId, b.ownerId);
    expect(await as(a.workspaceId, a.ownerId, (tx) => tx.select().from(quotes).where(eq(quotes.id, quoteB)))).toHaveLength(0);
    const contactB = await addContact(b.workspaceId, b.ownerId);
    await expectDbError(addQuote(a.workspaceId, a.ownerId, { contactId: contactB }), /fk_quotes_contact/);
  });
});

describe('values', () => {
  it('keeps numbers unique per workspace', async () => {
    await addQuote(a.workspaceId, a.ownerId, { number: 1 });
    await expectDbError(addQuote(a.workspaceId, a.ownerId, { number: 1 }), /uq_quotes_ws_number/);
    await addQuote(b.workspaceId, b.ownerId, { number: 1 });
  });

  it('keeps totals consistent and records each status step', async () => {
    await expectDbError(addQuote(a.workspaceId, a.ownerId, { subtotalPaise: 100, taxPaise: 18, totalPaise: 100 }), /ck_quotes_total/);
    await expectDbError(addQuote(a.workspaceId, a.ownerId, { status: 'sent' }), /ck_quotes_sent/);
    await expectDbError(addQuote(a.workspaceId, a.ownerId, { status: 'accepted', sentAt: new Date() }), /ck_quotes_accepted/);
    await expectDbError(addQuote(a.workspaceId, a.ownerId, { declinedAt: new Date() }), /ck_quotes_declined/);
    await expectDbError(addQuote(a.workspaceId, a.ownerId, { items: {} }), /quotes_items_check/);
    await addQuote(a.workspaceId, a.ownerId, { status: 'accepted', sentAt: new Date(), acceptedAt: new Date(), subtotalPaise: 100, taxPaise: 18, totalPaise: 118 });
  });

  it('clears the contact when it is removed, and keeps the quote', async () => {
    const contact = await addContact(a.workspaceId, a.ownerId);
    const quote = await addQuote(a.workspaceId, a.ownerId, { contactId: contact });
    await pg.query('delete from contacts where id = $1', [contact]);
    const [q] = await as(a.workspaceId, a.ownerId, (tx) => tx.select().from(quotes).where(eq(quotes.id, quote)));
    expect(q).toMatchObject({ contactId: null });
  });
});
