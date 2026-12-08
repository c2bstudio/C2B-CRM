import { eq, inArray, sql, type SQL } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { contacts, invitations, invoices, quotes, users } from '../src/schema.js';
import { newId } from '../src/ids.js';
import { withoutTenant, withTenant, type Db } from '../src/tenant.js';
import { createHash } from 'node:crypto';
import { seedWorkspaceWithOwner, testDb } from './helpers.js';

// Rules from migration 0018: invoices follow the quote rules, take a number
// per financial year when issued, and cannot change or go once issued.

async function expectDbError(work: Promise<unknown>, pattern: RegExp): Promise<void> {
  const err = await work.then(() => null, (e: unknown) => e as Error & { cause?: Error });
  expect(err, 'expected the query to fail').not.toBeNull();
  expect(`${err?.message} ${err?.cause?.message ?? ''}`).toMatch(pattern);
}

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const rows = <T>(r: unknown): T[] => ((r as { rows?: T[] }).rows ?? (r as T[]));

let db: Db;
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

const addContact = (ws: string, actor: string) => {
  const id = newId();
  return as(ws, actor, (tx) => tx.insert(contacts).values({ id, workspaceId: ws, name: 'Asha' })).then(() => id);
};

const item = { description: 'Design', qty: 1, unitPaise: 10000, taxRateBp: 1800 };
let contactA: string;

beforeAll(async () => {
  ({ db } = await testDb());
  a = await seedWorkspaceWithOwner(db, 'Alpha');
  b = await seedWorkspaceWithOwner(db, 'Beta');
  viewerA = await join(a.workspaceId, a.ownerId, 'viewer');
  memberA = await join(a.workspaceId, a.ownerId, 'member');
  contactA = await addContact(a.workspaceId, a.ownerId);
});

const addInvoice = (ws: string, actor: string, values: Partial<typeof invoices.$inferInsert> = {}) => {
  const id = newId();
  return as(ws, actor, (tx) => tx.insert(invoices).values({ id, workspaceId: ws, title: 'Website build', ...values })).then(() => id);
};
/** Column values may be SQL, such as the next number worked out in the same statement. */
type Values = { [K in keyof typeof invoices.$inferInsert]?: (typeof invoices.$inferInsert)[K] | SQL };
const set = (id: string, values: Values, actor = a.ownerId) =>
  as(a.workspaceId, actor, (tx) => tx.update(invoices).set(values as Partial<typeof invoices.$inferInsert>).where(eq(invoices.id, id)).returning({ id: invoices.id }));
/** Workspace A's financial year now (workspaces default to Asia/Kolkata), and the next number in it. */
const fyNow = sql<number>`(select extract(year from (now() at time zone timezone) - interval '3 months')::int from workspaces where id = workspace_id)`;
const nextSeq = sql<number>`(select coalesce(max(i.seq), 0) + 1 from invoices i where i.workspace_id = invoices.workspace_id and i.fy = ${fyNow})`;
/** A draft for contact A, then issued the way the API issues it; `issue` overrides the issuing write. */
async function issued(values: Partial<typeof invoices.$inferInsert> = {}, issue: Values = {}) {
  const id = await addInvoice(a.workspaceId, a.ownerId, {
    contactId: contactA, items: [item], subtotalPaise: 10000, taxPaise: 1800, totalPaise: 11800, ...values,
  });
  await set(id, { status: 'sent', fy: fyNow, seq: nextSeq, issuedAt: new Date(), ...issue });
  return id;
}
describe('roles', () => {
  it('lets a member add and change invoices, and a viewer only read them', async () => {
    const inv = await addInvoice(a.workspaceId, memberA);
    expect(await set(inv, { title: 'Brand refresh' }, memberA)).toHaveLength(1);
    expect(await as(a.workspaceId, viewerA, (tx) => tx.select().from(invoices).where(eq(invoices.id, inv)))).toHaveLength(1);
    await expectDbError(addInvoice(a.workspaceId, viewerA), /row-level security/);
    expect(await as(a.workspaceId, memberA, (tx) => tx.delete(invoices).where(eq(invoices.id, inv)).returning({ id: invoices.id }))).toHaveLength(0);
    expect(await as(a.workspaceId, a.ownerId, (tx) => tx.delete(invoices).where(eq(invoices.id, inv)).returning({ id: invoices.id }))).toHaveLength(1);
  });

  it('hides invoices from other workspaces and keeps links inside one', async () => {
    const invB = await addInvoice(b.workspaceId, b.ownerId);
    expect(await as(a.workspaceId, a.ownerId, (tx) => tx.select().from(invoices).where(eq(invoices.id, invB)))).toHaveLength(0);
    const contactB = await addContact(b.workspaceId, b.ownerId);
    await expectDbError(addInvoice(a.workspaceId, a.ownerId, { contactId: contactB }), /fk_invoices_contact/);
    const quoteB = newId();
    await as(b.workspaceId, b.ownerId, (tx) => tx.insert(quotes).values({ id: quoteB, workspaceId: b.workspaceId, number: 1, title: 'Q' }));
    await expectDbError(addInvoice(a.workspaceId, a.ownerId, { quoteId: quoteB }), /fk_invoices_quote/);
  });
});

describe('numbers and steps', () => {
  it('gives a number only to issued invoices, unique per workspace and year', async () => {
    await expectDbError(addInvoice(a.workspaceId, a.ownerId, { fy: 2026, seq: 900 }), /ck_invoices_number/);
    await expectDbError(issued({}, { fy: null }), /ck_invoices_fy|current financial year/);
    await expectDbError(issued({}, { issuedAt: null }), /ck_invoices_issued/);
    const first = await issued();
    const [{ fy, seq }] = await as(a.workspaceId, a.ownerId, (tx) => tx.select({ fy: invoices.fy, seq: invoices.seq }).from(invoices).where(eq(invoices.id, first))) as [{ fy: number; seq: number }];
    expect(seq).toBeGreaterThan(0);
    // Not the next number: a repeat, a gap, or another year.
    await expectDbError(issued({}, { seq }), /the next number/);
    await expectDbError(issued({}, { seq: seq + 2 }), /the next number/);
    await expectDbError(issued({}, { fy: fy + 1, seq: 1 }), /current financial year/);
  });

  it('starts every invoice as a draft', async () => {
    await expectDbError(addInvoice(a.workspaceId, a.ownerId, {
      status: 'sent', fy: 2026, seq: 1, issuedAt: new Date(), contactId: contactA, items: [item], subtotalPaise: 10000, taxPaise: 1800, totalPaise: 11800,
    }), /must start as a draft/);
  });

  it('issues only a draft with a client and items', async () => {
    await expectDbError(issued({ contactId: null }), /ck_invoices_ready/);
    await expectDbError(issued({ items: [] }), /ck_invoices_ready/);
    await expectDbError(issued({ subtotalPaise: 1 }), /ck_invoices_total/);
  });

  it('allows draft to sent to paid, back to sent, and void; nothing else', async () => {
    const inv = await issued();
    expect(await set(inv, { status: 'paid', paidAt: new Date() })).toHaveLength(1);
    await expectDbError(set(inv, { status: 'void', paidAt: null, voidedAt: new Date() }), /cannot move from paid to void/);
    expect(await set(inv, { status: 'sent', paidAt: null })).toHaveLength(1);
    expect(await set(inv, { status: 'void', voidedAt: new Date() })).toHaveLength(1);
    await expectDbError(set(inv, { status: 'sent', voidedAt: null }), /cannot move from void to sent/);
    const draft = await addInvoice(a.workspaceId, a.ownerId, { contactId: contactA, items: [item], subtotalPaise: 10000, taxPaise: 1800, totalPaise: 11800 });
    await expectDbError(set(draft, { status: 'paid', paidAt: new Date(), fy: fyNow, seq: nextSeq, issuedAt: new Date() }), /cannot move from draft to paid/);
    await expectDbError(set(inv, { status: 'draft' }), /invoices_issued|cannot move/);
  });

  it('freezes what an issued invoice says, but not its notes or project', async () => {
    const inv = await issued();
    await expectDbError(set(inv, { title: 'Changed' }), /cannot be changed/);
    await expectDbError(set(inv, { items: [item, item], subtotalPaise: 20000, taxPaise: 3600, totalPaise: 23600 }), /cannot be changed/);
    await expectDbError(set(inv, { dueOn: '2027-01-31' }), /cannot be changed/);
    await expectDbError(set(inv, { seq: 5000 }), /cannot be changed/);
    expect(await set(inv, { notes: 'Chased on the phone' })).toHaveLength(1);
  });

  it('never deletes an issued invoice, outright or softly', async () => {
    const inv = await issued();
    await expectDbError(as(a.workspaceId, a.ownerId, (tx) => tx.delete(invoices).where(eq(invoices.id, inv))), /cannot be deleted/);
    await expectDbError(set(inv, { deletedAt: new Date() }), /cannot be changed|ck_invoices_deleted/);
    const draft = await addInvoice(a.workspaceId, a.ownerId);
    expect(await set(draft, { deletedAt: new Date() })).toHaveLength(1);
  });
});

describe('links', () => {
  it('keeps one live invoice per quote; voiding frees the quote', async () => {
    const quote = newId();
    await as(a.workspaceId, a.ownerId, (tx) => tx.insert(quotes).values({ id: quote, workspaceId: a.workspaceId, number: 1, title: 'Q' }));
    const inv = await issued({ quoteId: quote });
    await expectDbError(addInvoice(a.workspaceId, a.ownerId, { quoteId: quote }), /uq_invoices_ws_quote/);
    await set(inv, { status: 'void', voidedAt: new Date() });
    const again = await addInvoice(a.workspaceId, a.ownerId, { quoteId: quote });
    // Removing the quote outright clears the link, even on the void one, and keeps both invoices.
    await as(a.workspaceId, a.ownerId, (tx) => tx.delete(quotes).where(eq(quotes.id, quote)));
    const left = await as(a.workspaceId, a.ownerId, (tx) =>
      tx.select({ id: invoices.id, quoteId: invoices.quoteId }).from(invoices).where(inArray(invoices.id, [inv, again])));
    expect(left).toHaveLength(2);
    expect(left.every((r) => r.quoteId === null)).toBe(true);
  });

  it('keeps the client: a contact with invoices cannot be removed outright', async () => {
    const contact = await addContact(a.workspaceId, a.ownerId);
    await addInvoice(a.workspaceId, a.ownerId, { contactId: contact });
    await expectDbError(as(a.workspaceId, a.ownerId, (tx) => tx.delete(contacts).where(eq(contacts.id, contact))), /fk_invoices_contact/);
  });
});
