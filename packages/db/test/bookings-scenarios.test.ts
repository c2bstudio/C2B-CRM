import { eq, sql } from 'drizzle-orm';
import { beforeAll, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { bookingPages, bookings } from '../src/schema.js';
import { newId } from '../src/ids.js';
import { withTenant, withoutTenant, type Db } from '../src/tenant.js';
import { seedWorkspaceWithOwner, testDb } from './helpers.js';

// A meeting after anything its visitor, the team or the people around it can do, in any order: whose it is, when
// it is, what became of its task, and whether its time is free again have to agree at every step.

const EVENTS = ['visitor moves', 'visitor cancels', 'team cancels', 'page changes hands', 'page closes or opens', 'second host is put out', 'second host gets busy', 'meetings get longer', 'task is ticked off', 'lead is deleted'] as const;
type Event = (typeof EVENTS)[number];
interface State {
  page: { owner: string | null; open: boolean; minutes: number };
  meeting: { status: string; start: string; minutes: number; owner: string | null };
  task: { owner: string | null; due: string; done: boolean; gone: boolean };
}

let db: Db;
let pg: PGlite;
let w: Awaited<ReturnType<typeof seedWorkspaceWithOwner>>;
const as = <T>(fn: Parameters<typeof withTenant<T>>[2]) => withTenant(db, { workspaceId: w.workspaceId, actorId: w.ownerId }, fn);
const visitor = async <T>(query: ReturnType<typeof sql>) => ((await withoutTenant(db, (tx) => tx.execute(query))) as unknown as { rows: T[] }).rows;
const day = new Date(Date.now() + 6 * 86_400_000).toISOString().slice(0, 10);
const TEN = `${day}T10:00:00.000Z`;
const TWO = `${day}T14:00:00.000Z`;
const newPage = async (ownerId: string) => {
  const id = newId();
  await as((tx) => tx.insert(bookingPages).values({ id, workspaceId: w.workspaceId, name: 'Call', ownerId, createdBy: w.ownerId, timeZone: 'UTC', hours: [1, 2, 3, 4, 5, 6, 7].map(() => [[540, 1080]]), noticeMin: 0 }));
  return id;
};
const book = async (page: string, at: string, id = newId()) => {
  const [r] = await visitor<{ said: string }>(sql`select booking_make(${page}::uuid, ${id}::uuid, ${at}::timestamptz, 'Vera', ${`${id}@x.test`}::citext, null, '[]'::jsonb, 'UTC', ${newId()}::uuid, ${newId()}::uuid, 'Call', '{}'::jsonb, '{}'::jsonb, null, sha256(convert_to(${id}, 'UTF8'))) as said`);
  expect(r!.said).toBe('ok');
  return id;
};
const isFree = async (page: string, at: string) => (await visitor<{ at: string }>(sql`select t.at from booking_times(${page}::uuid, ${day}::date, ${day}::date) t(at)`)).some((r) => new Date(r.at).toISOString() === at);

beforeAll(async () => {
  ({ db, pg } = await testDb());
  w = await seedWorkspaceWithOwner(db, 'Meetings');
});

const orders = (n: number): Event[][] => (n === 0 ? [[]] : orders(n - 1).flatMap((o) => (o.length < n - 1 ? [o] : [o, ...EVENTS.map((e) => [...o, e])])));

it('keeps the meeting, its task and the free times in step, whatever happens in whatever order', async () => {
  const wrong: string[] = [];
  for (const order of orders(Number(process.env.SCENARIO_DEPTH ?? 2))) {
    const second = newId();
    await pg.query(`insert into users (id, email, name) values ($1, $2, 'Second')`, [second, `${second}@s.test`]);
    await pg.query(`insert into memberships (id, workspace_id, user_id, role) values ($1, $2, $3, 'member')`, [newId(), w.workspaceId, second]);
    const [page, theirs] = [await newPage(w.ownerId), await newPage(second)];
    const id = await book(page, TEN);
    let secondIn = true;
    let busy: string | null = null; // who has the other meeting, at two
    const s: State = { page: { owner: w.ownerId, open: true, minutes: 30 }, meeting: { status: 'booked', start: TEN, minutes: 30, owner: w.ownerId }, task: { owner: w.ownerId, due: TEN, done: false, gone: false } };
    const cancelled = () => { s.meeting.status = 'cancelled'; if (!s.task.done) s.task.gone = true; };
    for (const e of order) {
      const say = (what: string) => wrong.push(`${order.join(', ')} [at: ${e}] ${what}`);
      const change = async (to: string | null) => (await visitor<{ said: string }>(sql`select booking_change(${id}::uuid, ${to}::timestamptz, null) as said`))[0]!.said;
      if (e === 'visitor moves') {
        const to = s.meeting.start === TEN ? TWO : TEN;
        const want = s.meeting.status !== 'booked' ? 'over' : !s.page.open || !s.page.owner || (s.page.owner === busy && to === TWO) ? 'taken' : 'ok';
        const said = await change(to);
        if (said !== want) say(`said ${said}, should be ${want}`);
        if (want === 'ok') {
          s.meeting = { ...s.meeting, start: to, minutes: s.page.minutes, owner: s.page.owner };
          s.task.owner = s.page.owner;
          if (!s.task.done) s.task.due = to;
        }
      } else if (e === 'visitor cancels') {
        const said = await change(null);
        if (said !== 'ok') say(`said ${said}`);
        if (s.meeting.status === 'booked') cancelled();
      } else if (e === 'team cancels') {
        await as((tx) => tx.update(bookings).set({ status: 'cancelled', cancelledBy: 'team', revision: sql`${bookings.revision} + 1` }).where(sql`${bookings.id} = ${id} and ${bookings.status} = 'booked'`));
        if (s.meeting.status === 'booked') cancelled();
      } else if (e === 'page changes hands') {
        s.page.owner = s.page.owner === w.ownerId && secondIn ? second : w.ownerId;
        await as((tx) => tx.update(bookingPages).set({ ownerId: s.page.owner }).where(eq(bookingPages.id, page)));
      } else if (e === 'page closes or opens') {
        s.page.open = !s.page.open;
        await as((tx) => tx.update(bookingPages).set({ archivedAt: s.page.open ? null : new Date() }).where(eq(bookingPages.id, page)));
      } else if (e === 'second host is put out') {
        await as((tx) => tx.execute(sql`delete from memberships where user_id = ${second}`));
        secondIn = false;
        // What is still to come goes to the owner who stays; the rest is nobody's.
        const coming = s.meeting.status === 'booked' && s.meeting.owner === second;
        if (s.page.owner === second) s.page.owner = null;
        if (s.task.owner === second) s.task.owner = coming && !s.task.done && !s.task.gone ? w.ownerId : null;
        if (s.meeting.owner === second) s.meeting.owner = coming ? w.ownerId : null;
        if (busy) busy = w.ownerId;
      } else if (e === 'second host gets busy') {
        // Only where that time is theirs to give.
        if (secondIn && !busy && !(s.meeting.owner === second && s.meeting.status === 'booked' && s.meeting.start === TWO)) { await book(theirs, TWO); busy = second; }
      } else if (e === 'meetings get longer') {
        s.page.minutes = 60;
        await as((tx) => tx.update(bookingPages).set({ durationMin: 60 }).where(eq(bookingPages.id, page)));
      } else if (e === 'task is ticked off') {
        if (!s.task.gone) s.task.done = true;
        await pg.query(`update tasks set done_at = now() where deleted_at is null and id = (select task_id from bookings where id = $1)`, [id]);
      } else {
        await as((tx) => tx.execute(sql`update leads set deleted_at = now() where id = (select lead_id from bookings where id = ${id}) and deleted_at is null`));
      }
      const { rows: [r] } = await pg.query<{ page: State['page']; meeting: State['meeting']; task: State['task'] }>(`select
          jsonb_build_object('owner', p.owner_id, 'open', p.archived_at is null, 'minutes', p.duration_min) as page,
          jsonb_build_object('status', b.status, 'start', to_char(b.starts_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), 'minutes', extract(epoch from b.ends_at - b.starts_at)::int / 60, 'owner', b.owner_id) as meeting,
          jsonb_build_object('owner', t.assignee_id, 'due', to_char(t.due_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), 'done', t.done_at is not null, 'gone', t.deleted_at is not null) as task
        from bookings b join booking_pages p on p.id = b.page_id join tasks t on t.id = b.task_id where b.id = $1`, [id]);
      for (const part of ['page', 'meeting', 'task'] as const) {
        for (const key of Object.keys(s[part])) {
          const [is, should] = [(r![part] as unknown as Record<string, unknown>)[key], (s[part] as unknown as Record<string, unknown>)[key]];
          if (is !== should) say(`${part} ${key} is ${String(is)}, should be ${String(should)}`);
        }
      }
      // A time is on offer when the page is open with someone behind it who has nothing then.
      for (const at of [TEN, TWO]) {
        const taken = (s.meeting.status === 'booked' && s.meeting.owner === s.page.owner && s.meeting.start === at) || (s.page.owner === busy && at === TWO);
        const want = s.page.open && s.page.owner !== null && !taken;
        if ((await isFree(page, at)) !== want) say(`${at} on offer should be ${want}`);
      }
    }
    await pg.query('delete from bookings');
    await pg.query('delete from memberships where user_id = $1', [second]);
  }
  expect(wrong).toEqual([]);
}, 600_000);
