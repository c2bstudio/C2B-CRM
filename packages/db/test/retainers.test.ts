import { createHash } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { contacts, expenses, invitations, invoices, projects, retainers, users } from '../src/schema.js';
import { newId } from '../src/ids.js';
import { asJobRunner, withoutTenant, withTenant, type Db } from '../src/tenant.js';
import { seedWorkspaceWithOwner, testDb } from './helpers.js';

// Rules from migration 0039: one invoice for each day a retainer bills, on the
// workspace's own calendar, and both tables stay in their workspace.

let db: Db;
let pg: Awaited<ReturnType<typeof testDb>>['pg'];
let a: Awaited<ReturnType<typeof seedWorkspaceWithOwner>>;
let b: Awaited<ReturnType<typeof seedWorkspaceWithOwner>>;
let client = '';
let otherClient = '';
let otherProject = '';
const as = <T>(ws: string, actor: string, fn: Parameters<typeof withTenant<T>>[2]) => withTenant(db, { workspaceId: ws, actorId: actor }, fn);
const inA = <T>(fn: Parameters<typeof withTenant<T>>[2]) => as(a.workspaceId, a.ownerId, fn);

const retainer = (over: Partial<typeof retainers.$inferInsert> = {}) => ({
  id: newId(), workspaceId: a.workspaceId, title: 'Monthly care', contactId: client, items: [{ description: 'Care', qty: 1, unitPaise: 100_00, taxRateBp: 1800 }],
  subtotalPaise: 100_00, taxPaise: 18_00, totalPaise: 118_00, everyMonths: 1, startsOn: day(0), nextOn: over.startsOn ?? day(0), createHash: Buffer.alloc(32), ...over,
});
const expense = (over: Partial<typeof expenses.$inferInsert> = {}) => ({
  id: newId(), workspaceId: a.workspaceId, spentOn: '2026-12-01', category: 'software', description: 'Hosting', amountPaise: 118_00, gstPaise: 18_00, createdBy: a.ownerId, createHash: Buffer.alloc(32), ...over,
});
/** The workspace's (Asia/Kolkata) date, `days` from now. */
const day = (days: number) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(Date.now() + days * 86_400_000);
const add = async (over: Partial<typeof retainers.$inferInsert> = {}) => {
  const row = retainer(over);
  await inA((tx) => tx.insert(retainers).values(row));
  return row.id;
};
const bill = async () => (await asJobRunner(db, (tx) => tx.execute(sql`select bill_next_retainer(${newId()}) as id`)) as unknown as { rows: { id: string | null }[] }).rows[0]!.id;
const billAll = async () => { let n = 0; while (await bill()) n++; return n; };
const madeBy = (id: string) => inA((tx) => tx.select().from(invoices).where(eq(invoices.retainerId, id)).orderBy(invoices.retainerDay));
const one = async (id: string) => (await inA((tx) => tx.select().from(retainers).where(eq(retainers.id, id))))[0]!;

async function expectDbError(work: Promise<unknown>, pattern: RegExp): Promise<void> {
  const err = await work.then(() => null, (e: unknown) => e as Error & { cause?: Error });
  expect(err, 'expected the query to fail').not.toBeNull();
  expect(`${err!.message} ${err!.cause?.message ?? ''}`).toMatch(pattern);
}

beforeAll(async () => {
  ({ db, pg } = await testDb());
  a = await seedWorkspaceWithOwner(db, 'Alpha');
  b = await seedWorkspaceWithOwner(db, 'Beta');
  await pg.query(`update workspaces set timezone = 'Asia/Kolkata'`);
  client = newId(); otherClient = newId(); otherProject = newId();
  await inA((tx) => tx.insert(contacts).values({ id: client, workspaceId: a.workspaceId, name: 'Asha' }));
  await as(b.workspaceId, b.ownerId, async (tx) => {
    await tx.insert(contacts).values({ id: otherClient, workspaceId: b.workspaceId, name: 'Other' });
    await tx.insert(projects).values({ id: otherProject, workspaceId: b.workspaceId, name: 'Other' });
  });
});

describe('retainers and expenses', () => {
  it('stay in their workspace, and only viewers cannot write', async () => {
    const viewer = newId();
    await withoutTenant(db, (tx) => tx.insert(users).values({ id: viewer, email: 'viewer@alpha.test', name: 'Viewer' }), { actorId: viewer });
    const tokenHash = createHash('sha256').update(viewer).digest('hex');
    await inA((tx) => tx.insert(invitations).values({ id: newId(), workspaceId: a.workspaceId, email: 'viewer@alpha.test', role: 'viewer', tokenHash,
      invitedBy: a.ownerId, expiresAt: new Date(Date.now() + 86_400_000) }));
    await withoutTenant(db, (tx) => tx.execute(sql`select status from auth_accept_invitation(${tokenHash}, ${newId()})`), { actorId: viewer });
    const id = await add({ pausedAt: new Date() });
    await inA((tx) => tx.insert(expenses).values(expense()));
    for (const t of [retainers, expenses]) {
      expect(await as(b.workspaceId, b.ownerId, (tx) => tx.select().from(t))).toHaveLength(0);
      expect(await as(a.workspaceId, viewer, (tx) => tx.select().from(t))).toHaveLength(1);
      expect(await as(a.workspaceId, viewer, (tx) => tx.update(t).set({ revision: 5 }).returning())).toHaveLength(0);
      await expectDbError(inA((tx) => tx.delete(t)), /permission denied/);
    }
    await expectDbError(as(a.workspaceId, viewer, (tx) => tx.insert(retainers).values(retainer())), /row-level security/);
    await expectDbError(as(a.workspaceId, viewer, (tx) => tx.insert(expenses).values(expense({ createdBy: viewer }))), /row-level security/);
    await expectDbError(inA((tx) => tx.insert(expenses).values(expense({ createdBy: viewer }))), /row-level security/);
    expect((await one(id)).revision).toBe(0);
  });

  it('refuse bad values and links to another workspace', async () => {
    const bad: [Partial<typeof retainers.$inferInsert>, RegExp][] = [
      [{ title: ' ' }, /title_check/], [{ items: [] }, /items_check/], [{ everyMonths: 2 }, /every_months/], [{ dueDays: 400 }, /due_days/],
      [{ totalPaise: 1 }, /ck_retainers_total/], [{ nextOn: '2020-01-02' }, /ck_retainers_next/], [{ placeOfSupply: '99' }, /ck_retainers_place/],
      [{ contactId: otherClient }, /fk_retainers_contact/], [{ projectId: otherProject }, /fk_retainers_project/],
    ];
    for (const [over, why] of bad) await expectDbError(inA((tx) => tx.insert(retainers).values(retainer(over))), why);
    const spent: [Partial<typeof expenses.$inferInsert>, RegExp][] = [
      [{ amountPaise: 0, gstPaise: 0 }, /amount_paise/], [{ gstPaise: 200_00 }, /ck_expenses_gst/], [{ gstPaise: -1 }, /ck_expenses_gst/], [{ category: 'lunch' }, /category/],
      [{ description: ' ' }, /description/], [{ spentOn: '1999-12-31' }, /spent_on/], [{ projectId: otherProject }, /fk_expenses_project/],
    ];
    for (const [over, why] of spent) await expectDbError(inA((tx) => tx.insert(expenses).values(expense(over))), why);
  });
});

describe('billing', () => {
  it('makes one invoice a day it bills, catches up after downtime, and stops at the end', async () => {
    const id = await add({ startsOn: day(-70), nextOn: day(-70), endsOn: day(-1), dueDays: 7 });
    await expectDbError(inA((tx) => tx.execute(sql`select bill_next_retainer(${newId()})`)), /permission denied/);
    expect(await billAll()).toBe(3);
    expect(await billAll()).toBe(0);
    const made = await madeBy(id);
    expect(made).toHaveLength(3);
    expect(made[0]).toMatchObject({ status: 'draft', title: 'Monthly care', contactId: client, totalPaise: 118_00, retainerDay: day(-70), dueOn: day(7), seq: null });
    expect(await one(id)).toMatchObject({ nextN: 3, revision: 3, failedAt: null });
  });

  it('never bills the same day twice, even when its draft was deleted', async () => {
    const id = await add();
    expect(await billAll()).toBe(1);
    await inA((tx) => tx.update(invoices).set({ deletedAt: new Date() }).where(eq(invoices.retainerId, id)));
    // As if the step to the next day had been lost.
    await inA((tx) => tx.update(retainers).set({ nextN: 0, nextOn: day(0) }).where(eq(retainers.id, id)));
    expect(await billAll()).toBe(1);
    expect(await madeBy(id)).toHaveLength(1);
    expect((await one(id)).nextN).toBe(1);
  });

  it('issues by itself with the next number, and leaves a draft when the client is gone', async () => {
    const gone = newId();
    await inA((tx) => tx.insert(contacts).values({ id: gone, workspaceId: a.workspaceId, name: 'Gone', deletedAt: new Date() }));
    const [first, second, orphan] = [await add({ autoIssue: true }), await add({ autoIssue: true }), await add({ autoIssue: true, contactId: gone })];
    expect(await billAll()).toBe(3);
    const seqs = [(await madeBy(first))[0]!, (await madeBy(second))[0]!];
    expect(seqs.map((i) => i.status)).toEqual(['sent', 'sent']);
    expect(seqs.map((i) => i.seq).sort()).toEqual([1, 2]);
    expect(seqs[0]!.parties).toMatchObject({ buyer: { name: 'Asha' } });
    expect((await madeBy(orphan))[0]).toMatchObject({ status: 'draft', seq: null });
  });

  it('keeps the 31st through short months, and leaves later, paused, ended and deleted ones alone', async () => {
    const id = await add({ startsOn: '2026-01-31', nextOn: '2026-01-31', endsOn: '2026-04-30' });
    await add({ startsOn: day(1), nextOn: day(1) });
    await add({ pausedAt: new Date() });
    await add({ deletedAt: new Date() });
    await add({ endsOn: day(-1) });
    expect(await billAll()).toBe(4);
    expect((await madeBy(id)).map((i) => i.retainerDay)).toEqual(['2026-01-31', '2026-02-28', '2026-03-31', '2026-04-30']);
  });

  it('one that fails is marked, tried again an hour later, and holds up nobody', async () => {
    const bad = await add({ title: 'Fails' });
    const good = await add();
    await pg.query(`create function fail_it() returns trigger language plpgsql as $f$ begin if new.title = 'Fails' then raise exception 'no'; end if; return new; end $f$;`);
    await pg.query('create trigger trg_fail_it before insert on invoices for each row execute function fail_it()');
    expect(await billAll()).toBe(2);
    expect(await madeBy(good)).toHaveLength(1);
    expect(await one(bad)).toMatchObject({ nextN: 0, failedAt: expect.any(Date) });
    await pg.query('drop trigger trg_fail_it on invoices');
    expect(await billAll()).toBe(0);
    await pg.query(`update retainers set failed_at = now() - interval '61 minutes' where id = $1`, [bad]);
    expect(await billAll()).toBe(1);
    expect(await one(bad)).toMatchObject({ nextN: 1, failedAt: null });
  });
});
