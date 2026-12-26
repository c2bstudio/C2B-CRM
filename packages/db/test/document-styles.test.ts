import { eq, sql } from 'drizzle-orm';
import { beforeAll, expect, it } from 'vitest';
import { newId } from '../src/ids.js';
import { contacts, documentSettings, invoices, quotes } from '../src/schema.js';
import { withTenant, type Db } from '../src/tenant.js';
import { seedWorkspaceWithOwner, testDb } from './helpers.js';

// Migration 0054: looks may change at any time, words stay as they were when issued or sent.

let db: Db;
let pg: Awaited<ReturnType<typeof testDb>>['pg'];
let a: Awaited<ReturnType<typeof seedWorkspaceWithOwner>>;
let b: typeof a;
const as = <T>(actorId: string, fn: Parameters<typeof withTenant<T>>[2], w = a) => withTenant(db, { workspaceId: w.workspaceId, actorId }, fn);
const doc = async (invoice: string | null, quote: string | null) => as(a.ownerId, async (tx) =>
  ((await tx.execute(sql`select document_json(${a.workspaceId}::uuid, ${invoice}::uuid, ${quote}::uuid) as doc`)) as unknown as { rows: { doc: Record<string, unknown> }[] }).rows[0]!.doc);
async function refused(work: Promise<unknown>, pattern: RegExp) {
  const err = await work.then(() => null, (e: unknown) => e as Error & { cause?: Error });
  expect(`${err?.message} ${err?.cause?.message}`).toMatch(pattern);
}

beforeAll(async () => {
  ({ db, pg } = await testDb());
  a = await seedWorkspaceWithOwner(db, 'Alpha');
  b = await seedWorkspaceWithOwner(db, 'Beta');
});

it('lets owners and admins of the workspace set it, within bounds', async () => {
  const [member, viewer] = [newId(), newId()];
  await pg.query(`insert into users (id, email, name) values ($1, 'm@alpha.test', 'M')`, [member]);
  await pg.query(`insert into memberships (id, workspace_id, user_id, role) values ($1, $2, $3, 'member')`, [newId(), a.workspaceId, member]);
  await pg.query(`insert into users (id, email, name) values ($1, 'v@alpha.test', 'V')`, [viewer]);
  await pg.query(`insert into memberships (id, workspace_id, user_id, role) values ($1, $2, $3, 'viewer')`, [newId(), a.workspaceId, viewer]);
  await refused(as(viewer, (tx) => tx.insert(documentSettings).values({ workspaceId: a.workspaceId })), /row-level security/);
  await refused(as(member, (tx) => tx.insert(documentSettings).values({ workspaceId: a.workspaceId })), /row-level security/);
  await refused(as(b.ownerId, (tx) => tx.insert(documentSettings).values({ workspaceId: a.workspaceId }), b), /row-level security/);
  await as(a.ownerId, (tx) => tx.insert(documentSettings).values({ workspaceId: a.workspaceId, invoiceTerms: 'Old terms', proposalTerms: 'Old offer terms', bankDetails: 'Bank 1' }));
  expect(await as(b.ownerId, (tx) => tx.select().from(documentSettings), b)).toEqual([]);
  for (const who of [member, viewer]) expect(await as(who, (tx) => tx.update(documentSettings).set({ color: '#ffffff' }).returning())).toEqual([]);
  for (const [set, name] of [[{ color: 'red' }, /color_check/], [{ logo: 'https://x.test/a.png' }, /logo_check/], [{ logo: 'data:image/svg+xml;base64,AAAA' }, /logo_check/], [{ invoiceTerms: ' ' }, /invoice_terms_check/], [{ proposalTerms: 'x'.repeat(5001) }, /proposal_terms_check/], [{ bankDetails: 'x'.repeat(1001) }, /bank_details_check/], [{ template: 'fancy' as 'bold' }, /template_check/]] as const) {
    await refused(as(a.ownerId, (tx) => tx.update(documentSettings).set(set)), name);
  }
});

it('keeps the words of what was issued or sent, and changes only its looks', async () => {
  const [client, invoice, quote] = [newId(), newId(), newId()];
  const items = [{ description: 'Design', qty: 1, unitPaise: 1000, taxRateBp: 0 }];
  await as(a.ownerId, async (tx) => {
    await tx.insert(contacts).values({ id: client, workspaceId: a.workspaceId, name: 'Asha' });
    await tx.insert(invoices).values({ id: invoice, workspaceId: a.workspaceId, title: 'Bill', contactId: client, items, subtotalPaise: 1000, totalPaise: 1000 });
    await tx.insert(quotes).values({ id: quote, workspaceId: a.workspaceId, number: 1, title: 'Offer', contactId: client, items, subtotalPaise: 1000, totalPaise: 1000 });
  });
  await refused(pg.query(`update invoices set template = 'other' where id = $1`, [invoice]), /invoices_template_check/);
  await refused(pg.query(`update quotes set template = 'other' where id = $1`, [quote]), /quotes_template_check/);
  await refused(pg.query(`insert into quotes (id, workspace_id, number, title, contact_id, items, subtotal_paise, total_paise, terms) select gen_random_uuid(), workspace_id, 2, title, contact_id, items, subtotal_paise, total_paise, repeat('x', 5001) from quotes where id = $1`, [quote]), /quotes_terms_check/);
  expect(await doc(invoice, null)).toMatchObject({ terms: 'Old terms', bank: 'Bank 1', template: 'classic' });
  expect(await doc(null, quote)).toMatchObject({ terms: 'Old offer terms', bank: null });
  await as(a.ownerId, async (tx) => {
    await tx.execute(sql`update invoices set status = 'sent', seq = 1, issued_at = now(), fy = extract(year from (now() at time zone 'Asia/Kolkata') - interval '3 months')::int where id = ${invoice}`);
    await tx.update(quotes).set({ status: 'sent', sentAt: new Date() }).where(eq(quotes.id, quote));
    await tx.update(documentSettings).set({ invoiceTerms: 'New terms', proposalTerms: 'New offer terms', bankDetails: null, template: 'bold', color: '#0a7d5a' });
  });
  expect(await doc(invoice, null)).toMatchObject({ terms: 'Old terms', bank: 'Bank 1', template: 'bold', color: '#0a7d5a', logo: null });
  expect(await doc(null, quote)).toMatchObject({ terms: 'Old offer terms', template: 'bold' });
  await as(a.ownerId, async (tx) => {
    await tx.update(invoices).set({ template: 'compact' }).where(eq(invoices.id, invoice));
    await tx.update(quotes).set({ template: 'minimal', terms: 'Slipped in' }).where(eq(quotes.id, quote));
  });
  expect(await doc(invoice, null)).toMatchObject({ template: 'compact', terms: 'Old terms' });
  expect(await doc(null, quote)).toMatchObject({ template: 'minimal', terms: 'Old offer terms' });
  await refused(as(a.ownerId, (tx) => tx.update(invoices).set({ title: 'Other' }).where(eq(invoices.id, invoice))), /cannot be changed/);
  // Back to draft, the proposal follows the settings again, and keeps the new words when sent.
  await as(a.ownerId, (tx) => tx.update(quotes).set({ status: 'draft' }).where(eq(quotes.id, quote)));
  expect(await doc(null, quote)).toMatchObject({ terms: 'New offer terms' });
  // A new layout alone leaves the revision; together with other words it counts as a change.
  const revisionAfter = async (set: Partial<typeof quotes.$inferInsert>) => (await as(a.ownerId, (tx) => tx.update(quotes).set(set).where(eq(quotes.id, quote)).returning({ r: quotes.revision })))[0]!.r;
  const at = await revisionAfter({ template: 'bold' });
  expect(await revisionAfter({ template: 'classic' })).toBe(at);
  expect(await revisionAfter({ template: 'bold', title: 'Offer 2' })).toBe(at + 1);
});
