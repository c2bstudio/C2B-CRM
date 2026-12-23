import { eq, sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { companies, contacts, documentLinks, invoices, quotes } from '../src/schema.js';
import { newId } from '../src/ids.js';
import { withoutTenant, withTenant, type Db } from '../src/tenant.js';
import { seedWorkspaceWithOwner, testDb } from './helpers.js';

// Rules from migration 0036: links stay in their workspace, their secret is
// never readable, and only a live one shows a document.

let db: Db;
let pg: Awaited<ReturnType<typeof testDb>>['pg'];
let a: Awaited<ReturnType<typeof seedWorkspaceWithOwner>>;
let b: Awaited<ReturnType<typeof seedWorkspaceWithOwner>>;
let invoiceId = '';
const as = <T>(w: typeof a, fn: Parameters<typeof withTenant<T>>[2]) => withTenant(db, { workspaceId: w.workspaceId, actorId: w.ownerId }, fn);
const link = (over: Partial<typeof documentLinks.$inferInsert> = {}) => ({
  id: newId(), workspaceId: a.workspaceId, invoiceId, tokenHash: Buffer.from(newId().replaceAll('-', '') + newId().replaceAll('-', ''), 'hex'),
  createdBy: a.ownerId, expiresAt: new Date(Date.now() + 86_400_000), ...over,
});
async function expectDbError(work: Promise<unknown>, pattern: RegExp): Promise<void> {
  const err = await work.then(() => null, (e: unknown) => e as Error & { cause?: Error });
  expect(err, 'expected the query to fail').not.toBeNull();
  expect(`${err?.message} ${err?.cause?.message ?? ''}`).toMatch(pattern);
}

beforeAll(async () => {
  ({ db, pg } = await testDb());
  a = await seedWorkspaceWithOwner(db, 'Alpha');
  b = await seedWorkspaceWithOwner(db, 'Beta');
  invoiceId = newId();
  const contactId = newId();
  await as(a, async (tx) => {
    await tx.insert(contacts).values({ id: contactId, workspaceId: a.workspaceId, name: 'Asha' });
    await tx.insert(invoices).values({ id: invoiceId, workspaceId: a.workspaceId, title: 'Site', contactId, items: [{ description: 'x', qty: 1, unitPaise: 100, taxRateBp: 0 }], subtotalPaise: 100, totalPaise: 100 });
  });
});

describe('document links', () => {
  it('hold every rule, and never cross workspaces', async () => {
    const add = (over: Partial<typeof documentLinks.$inferInsert>, w = a) => as(w, (tx) => tx.insert(documentLinks).values(link(over)));
    await expectDbError(add({ invoiceId: null }), /ck_document_links_one/);
    await expectDbError(add({ tokenHash: Buffer.alloc(3) }), /document_links_token_hash_check/);
    await expectDbError(add({ expiresAt: new Date(Date.now() - 1000) }), /ck_document_links_expiry/);
    await expectDbError(add({ expiresAt: new Date(Date.now() + 400 * 86_400_000) }), /ck_document_links_expiry/);
    await expectDbError(add({ createdBy: b.ownerId }), /row-level security/);
    await expectDbError(add({ workspaceId: b.workspaceId, createdBy: b.ownerId }, b), /fk_document_links_invoice/);
    await expectDbError(add({ workspaceId: b.workspaceId }), /row-level security/);
  });

  it('show an issued invoice only while live, and keep their secret unreadable', async () => {
    const l = link();
    await as(a, (tx) => tx.insert(documentLinks).values(l));
    const open = async () => ((await withoutTenant(db, (tx) => tx.execute(sql`select shared_document(${l.tokenHash}) as doc`)) as unknown as { rows: { doc: { title: string } | null }[] }).rows[0]?.doc?.title ?? null);
    expect(await open()).toBeNull();                       // still a draft
    await pg.query(`update invoices set status = 'sent', issued_at = now(), seq = 1,
      fy = extract(year from (now() at time zone 'Asia/Kolkata') - interval '3 months') where id = $1`, [invoiceId]);
    expect(await open()).toBe('Site');
    // The printed date stays put when the workspace moves to another time zone.
    const date = async () => (await pg.query<{ d: string }>(`select shared_document($1) ->> 'date' as d`, [l.tokenHash])).rows[0]!.d;
    const before = await date();
    expect(before).toMatch(/^\d{4}-\d\d-\d\d$/);
    for (const zone of ['Pacific/Kiritimati', 'Pacific/Pago_Pago']) { // 25 hours apart, so one of them is on another day
      await pg.query('update workspaces set timezone = $2 where id = $1', [a.workspaceId, zone]);
      expect(await date()).toBe(before);
    }
    await expectDbError(as(a, (tx) => tx.select({ h: documentLinks.tokenHash }).from(documentLinks)), /permission denied/);
    expect(await as(b, (tx) => tx.select({ id: documentLinks.id }).from(documentLinks))).toEqual([]);
    await pg.query(`update document_links set created_at = now() - interval '2 days', expires_at = now() - interval '1 day' where id = $1`, [l.id]);
    expect(await open()).toBeNull();                       // expired
    await pg.query(`update document_links set expires_at = now() + interval '1 day' where id = $1`, [l.id]);
    await as(a, (tx) => tx.update(documentLinks).set({ revokedAt: new Date() }).where(eq(documentLinks.id, l.id)));
    expect(await open()).toBeNull();                       // turned off
  });

  it('end for good when a proposal goes back to draft', async () => {
    const quoteId = newId();
    await as(a, async (tx) => tx.insert(quotes).values({ id: quoteId, workspaceId: a.workspaceId, number: 1, title: 'Offer', status: 'sent', sentAt: new Date(), items: [{ description: 'x', qty: 1, unitPaise: 100, taxRateBp: 0 }], subtotalPaise: 100, totalPaise: 100 }));
    const l = link({ invoiceId: null, quoteId });
    await as(a, (tx) => tx.insert(documentLinks).values(l));
    const open = async () => (await pg.query<{ d: unknown }>('select shared_document($1) as d', [l.tokenHash])).rows[0]!.d;
    expect(await open()).not.toBeNull();
    await as(a, (tx) => tx.update(quotes).set({ status: 'draft', sentAt: null }).where(eq(quotes.id, quoteId)));
    await as(a, (tx) => tx.update(quotes).set({ status: 'sent', sentAt: new Date() }).where(eq(quotes.id, quoteId)));
    expect(await open()).toBeNull();
  });

  it('keep showing who a sent proposal was for', async () => {
    const [quoteId, contactId, first, second] = [newId(), newId(), newId(), newId()];
    await as(a, async (tx) => {
      await tx.insert(companies).values([{ id: first, workspaceId: a.workspaceId, name: 'First Co' }, { id: second, workspaceId: a.workspaceId, name: 'Second Co' }]);
      await tx.insert(contacts).values({ id: contactId, workspaceId: a.workspaceId, name: 'Ravi', companyId: first });
      await tx.insert(quotes).values({ id: quoteId, workspaceId: a.workspaceId, number: 2, title: 'Offer', contactId });
      await tx.update(quotes).set({ status: 'sent', sentAt: new Date() }).where(eq(quotes.id, quoteId));
    });
    const l = link({ invoiceId: null, quoteId });
    await as(a, (tx) => tx.insert(documentLinks).values(l));
    const buyer = async () => (await pg.query<{ b: string }>(`select shared_document($1) #>> '{buyer,name}' as b`, [l.tokenHash])).rows[0]!.b;
    await as(a, (tx) => tx.update(contacts).set({ companyId: second }).where(eq(contacts.id, contactId)));
    await as(a, (tx) => tx.update(quotes).set({ notes: 'x', parties: { buyer: { name: 'Forged' } } }).where(eq(quotes.id, quoteId)));
    expect(await buyer()).toBe('First Co');
    // Sent again after a change, it is for whoever the contact works for now.
    await as(a, (tx) => tx.update(quotes).set({ status: 'draft', sentAt: null }).where(eq(quotes.id, quoteId)));
    await as(a, (tx) => tx.update(quotes).set({ status: 'sent', sentAt: new Date() }).where(eq(quotes.id, quoteId)));
    expect((await pg.query<{ b: string }>(`select parties #>> '{buyer,name}' as b from quotes where id = $1`, [quoteId])).rows[0]!.b).toBe('Second Co');
  });

  it('are for members to see, and for no viewer to make or end', async () => {
    const l = link();
    await as(a, (tx) => tx.insert(documentLinks).values(l));
    const [viewer, stranger] = [newId(), newId()];
    for (const id of [viewer, stranger]) await pg.query(`insert into users (id, email, name) values ($1, $2, 'V')`, [id, `${id}@docs.test`]);
    await pg.query(`insert into memberships (id, workspace_id, user_id, role) values ($1, $2, $3, 'viewer')`, [newId(), a.workspaceId, viewer]);
    const by = <T>(id: string, fn: Parameters<typeof withTenant<T>>[2]) => withTenant(db, { workspaceId: a.workspaceId, actorId: id }, fn);
    const read = (id: string) => by(id, (tx) => tx.select({ id: documentLinks.id }).from(documentLinks).where(eq(documentLinks.id, l.id)));
    expect([(await read(viewer)).length, (await read(stranger)).length]).toEqual([1, 0]);
    await expectDbError(by(viewer, (tx) => tx.insert(documentLinks).values(link({ createdBy: viewer }))), /row-level security/);
    expect(await by(viewer, (tx) => tx.update(documentLinks).set({ revokedAt: new Date() }).where(eq(documentLinks.id, l.id)).returning({ id: documentLinks.id }))).toEqual([]);
  });

  it('an issued invoice\'s parties are frozen for every writer', async () => {
    await expectDbError(as(a, (tx) => tx.update(invoices).set({ parties: { seller: { name: 'Other' } } }).where(eq(invoices.id, invoiceId))), /cannot be changed/);
    await expectDbError(as(a, (tx) => tx.update(invoices).set({ placeOfSupply: '29' }).where(eq(invoices.id, invoiceId))), /cannot be changed/);
  });

  it('places come from the GSTIN, then the address', async () => {
    const { rows } = await pg.query<{ p: string | null }>(`select gst_place(g, a::jsonb) as p from (values
      (1, '29ABCDE1234F1Z5', '{"state":"Kerala"}'), (2, null, '{"state":" tamil  NADU "}'), (3, null, '{"state":"Jammu & Kashmir"}'),
      (4, null, '{"country":"Singapore"}'), (5, null, '{"state":"Kerala","country":"India"}'), (6, null, '{"state":"Nowhere"}'), (7, null, '{}')) v (n, g, a) order by n`);
    expect(rows.map((r) => r.p)).toEqual(['29', '33', '01', '96', '32', null, null]);
  });
});
