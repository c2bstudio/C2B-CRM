import { createHash } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { contacts, invitations, memberships, notifications, tasks, users } from '../src/schema.js';
import { newId } from '../src/ids.js';
import { asJobRunner, withoutTenant, withTenant, type Db } from '../src/tenant.js';
import { seedWorkspaceWithOwner, testDb } from './helpers.js';

// Rules from migration 0035: tasks stay in their workspace, viewers only read,
// and each due task reminds its person once, at the right time where they are.

let db: Db;
let pg: Awaited<ReturnType<typeof testDb>>['pg'];
let a: Awaited<ReturnType<typeof seedWorkspaceWithOwner>>;
let b: Awaited<ReturnType<typeof seedWorkspaceWithOwner>>;
const as = <T>(ws: string, actor: string, fn: Parameters<typeof withTenant<T>>[2]) => withTenant(db, { workspaceId: ws, actorId: actor }, fn);
const task = (over: Partial<typeof tasks.$inferInsert> = {}) =>
  ({ id: newId(), workspaceId: a.workspaceId, title: 'Call Asha', assigneeId: a.ownerId, createHash: Buffer.alloc(32), ...over });
const add = async (over: Partial<typeof tasks.$inferInsert> = {}) => {
  const row = task(over);
  await as(a.workspaceId, a.ownerId, (tx) => tx.insert(tasks).values(row));
  return row.id;
};
const remind = async (limit = 100) => (await asJobRunner(db, (tx) => tx.execute(sql`select send_task_reminders(${limit}) as n`)) as unknown as { rows: { n: number }[] }).rows[0]!.n;
const remindedOf = async (id: string) => (await as(a.workspaceId, a.ownerId, (tx) => tx.select().from(notifications).where(eq(notifications.taskId, id)))).length;
const past = () => new Date(Date.now() - 60_000);

async function expectDbError(work: Promise<unknown>, pattern: RegExp): Promise<void> {
  const err = await work.then(() => null, (e: unknown) => e as Error & { cause?: Error });
  expect(err, 'expected the query to fail').not.toBeNull();
  expect(`${err?.message} ${err?.cause?.message ?? ''}`).toMatch(pattern);
}

async function join(role: 'member' | 'viewer'): Promise<string> {
  const id = newId();
  const email = `${id}@tasks.test`;
  const hash = createHash('sha256').update(id).digest('hex');
  await withoutTenant(db, (tx) => tx.insert(users).values({ id, email, name: role }), { actorId: id });
  await as(a.workspaceId, a.ownerId, (tx) => tx.insert(invitations).values({
    id: newId(), workspaceId: a.workspaceId, email, role, tokenHash: hash, invitedBy: a.ownerId, expiresAt: new Date(Date.now() + 86_400_000),
  }));
  await withoutTenant(db, (tx) => tx.execute(sql`select status from auth_accept_invitation(${hash}, ${newId()})`), { actorId: id });
  return id;
}

beforeAll(async () => {
  ({ db, pg } = await testDb());
  a = await seedWorkspaceWithOwner(db, 'Alpha');
  b = await seedWorkspaceWithOwner(db, 'Beta');
});

describe('tasks', () => {
  it('stay in their workspace, and only viewers cannot write', async () => {
    const id = await add();
    expect(await as(b.workspaceId, b.ownerId, (tx) => tx.select().from(tasks))).toEqual([]);
    await as(b.workspaceId, b.ownerId, (tx) => tx.update(tasks).set({ title: 'Theirs' }).where(eq(tasks.id, id)));
    const viewer = await join('viewer');
    expect(await as(a.workspaceId, viewer, (tx) => tx.select({ title: tasks.title }).from(tasks).where(eq(tasks.id, id)))).toEqual([{ title: 'Call Asha' }]);
    await expectDbError(as(a.workspaceId, viewer, (tx) => tx.insert(tasks).values(task())), /row-level security/);
    expect(await as(a.workspaceId, viewer, (tx) => tx.update(tasks).set({ title: 'x' }).where(eq(tasks.id, id)).returning())).toEqual([]);
    await expectDbError(as(a.workspaceId, a.ownerId, (tx) => tx.insert(tasks).values(task({ workspaceId: b.workspaceId, assigneeId: null }))), /row-level security/);
  });

  it('refuse bad values and links to another workspace', async () => {
    const theirs = newId();
    await as(b.workspaceId, b.ownerId, (tx) => tx.insert(contacts).values({ id: theirs, workspaceId: b.workspaceId, name: 'Beta contact' }));
    const cases: [Partial<typeof tasks.$inferInsert>, RegExp][] = [
      [{ title: ' ' }, /tasks_title_check/], [{ title: ' padded' }, /tasks_title_check/], [{ title: 'x'.repeat(201) }, /tasks_title_check/],
      [{ priority: 'urgent' as 'high' }, /tasks_priority_check/], [{ createHash: Buffer.alloc(3) }, /tasks_create_hash_check/],
      [{ dueOn: '2026-01-01', dueAt: past() }, /ck_tasks_due/], [{ contactId: theirs, companyId: theirs }, /ck_tasks_link/],
      [{ contactId: theirs }, /fk_tasks_contact/], [{ companyId: theirs }, /fk_tasks_company/], [{ leadId: theirs }, /fk_tasks_lead/],
      [{ dealId: theirs }, /fk_tasks_deal/], [{ projectId: theirs }, /fk_tasks_project/], [{ quoteId: theirs }, /fk_tasks_quote/],
      [{ invoiceId: theirs }, /fk_tasks_invoice/], [{ assigneeId: b.ownerId }, /fk_tasks_assignee/],
    ];
    for (const [over, pattern] of cases) await expectDbError(add(over), pattern);
  });

  it('keep a removed member\'s tasks, with nobody on them', async () => {
    const member = await join('member');
    const id = await add({ assigneeId: member });
    await as(a.workspaceId, a.ownerId, (tx) => tx.delete(memberships).where(eq(memberships.userId, member)));
    expect(await as(a.workspaceId, a.ownerId, (tx) => tx.select({ who: tasks.assigneeId }).from(tasks).where(eq(tasks.id, id)))).toEqual([{ who: null }]);
  });
});

describe('reminders', () => {
  it('go out once each, only for open, live, assigned tasks that are due', async () => {
    const due = await add({ dueAt: past() });
    const skipped = [
      await add({ dueAt: new Date(Date.now() + 3600_000) }), await add({ dueAt: past(), doneAt: new Date() }),
      await add({ dueAt: past(), deletedAt: new Date() }), await add({ dueAt: past(), assigneeId: null }), await add(),
    ];
    expect(await remind()).toBe(1);
    expect(await remind()).toBe(0);
    expect(await remindedOf(due)).toBe(1);
    for (const id of skipped) expect(await remindedOf(id)).toBe(0);
  });

  it('are sent by the job role alone, which can read nothing itself', async () => {
    await expectDbError(as(a.workspaceId, a.ownerId, (tx) => tx.execute(sql`select send_task_reminders(1)`)), /permission denied/);
    await expectDbError(asJobRunner(db, (tx) => tx.select().from(tasks)), /permission denied/);
  });

  it('go out in batches of the size asked for', async () => {
    for (let i = 0; i < 3; i++) await add({ dueAt: past() });
    expect([await remind(2), await remind(2), await remind(2)]).toEqual([2, 1, 0]);
  });

  it('come at 9 in the morning for a whole-day task, on the person\'s own clock', async () => {
    const dayAt = async (zone: string | null, hour: string) => {
      await as(a.workspaceId, a.ownerId, (tx) => tx.update(users).set({ timezone: zone }).where(eq(users.id, a.ownerId)));
      // The local date on which 9:00 is just past or still to come is found from the zone's own clock.
      const r = await pg.query<{ d: string; due: boolean }>(
        `select d::text, (d + time '09:00') at time zone $1 <= now() as due from (select (now() at time zone $1)::date + $2::int as d) x`, [zone ?? 'Asia/Kolkata', hour]);
      return r.rows[0]!;
    };
    for (const zone of ['Pacific/Kiritimati', 'America/Los_Angeles', 'Pacific/Pago_Pago', null]) {
      for (const offset of ['-1', '0', '1']) {
        const { d, due } = await dayAt(zone, offset);
        const id = await add({ dueOn: d });
        await remind();
        expect([zone, offset, await remindedOf(id)]).toEqual([zone, offset, due ? 1 : 0]);
        await as(a.workspaceId, a.ownerId, (tx) => tx.update(tasks).set({ deletedAt: new Date() }).where(eq(tasks.id, id)));
      }
    }
  });

  it('a time zone Postgres does not know falls back to UTC instead of failing', async () => {
    const zones = await pg.query<{ z: string }>(`select known_time_zone('Mars/Base') as z union all select known_time_zone('Asia/Kolkata') union all select known_time_zone(null)`);
    expect(zones.rows.map((r) => r.z)).toEqual(['UTC', 'Asia/Kolkata', 'UTC']);
  });

  it('are seen and marked read only by their own person, and only the job makes them', async () => {
    const id = await add({ dueAt: past() });
    await remind();
    const member = await join('member');
    const mine = (actor: string, ws = a.workspaceId) => as(ws, actor, (tx) => tx.select().from(notifications).where(eq(notifications.taskId, id)));
    expect([(await mine(a.ownerId)).length, (await mine(member)).length, (await mine(b.ownerId, b.workspaceId)).length]).toEqual([1, 0, 0]);
    const read = (actor: string) => as(a.workspaceId, actor, (tx) => tx.update(notifications).set({ readAt: new Date() }).where(eq(notifications.taskId, id)).returning());
    expect([(await read(member)).length, (await read(a.ownerId)).length]).toEqual([0, 1]);
    await expectDbError(as(a.workspaceId, a.ownerId, (tx) => tx.insert(notifications).values({
      id: newId(), workspaceId: a.workspaceId, userId: a.ownerId, kind: 'task_due', taskId: id })), /permission denied/);
  });
});
