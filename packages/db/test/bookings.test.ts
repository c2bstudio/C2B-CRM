import { createHash } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { bookingPages, bookings, workflowRuns, workflows, workflowVersions } from '../src/schema.js';
import { newId } from '../src/ids.js';
import { withTenant, withoutTenant, type Db } from '../src/tenant.js';
import { seedWorkspaceWithOwner, testDb } from './helpers.js';

// Migration 0048: free times, and one visitor per time.

let db: Db;
let pg: PGlite;
let a: Awaited<ReturnType<typeof seedWorkspaceWithOwner>>;
let b: typeof a;
const as = <T>(w: typeof a, fn: Parameters<typeof withTenant<T>>[2], actorId = w.ownerId) => withTenant(db, { workspaceId: w.workspaceId, actorId }, fn);
const visitor = async <T>(query: ReturnType<typeof sql>) => ((await withoutTenant(db, (tx) => tx.execute(query))) as unknown as { rows: T[] }).rows;
const ALL_DAY = [1, 2, 3, 4, 5, 6, 7].map(() => [[0, 1440]]);
const page = async (over: Partial<typeof bookingPages.$inferInsert> = {}, w = a) => {
  const id = newId();
  await as(w, (tx) => tx.insert(bookingPages).values({ id, workspaceId: w.workspaceId, name: 'Call', ownerId: w.ownerId, createdBy: w.ownerId, timeZone: 'UTC', hours: ALL_DAY, noticeMin: 0, ...over }));
  return id;
};
const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
const times = async (id: string, from: string, to = from) => (await visitor<{ at: string }>(sql`select t.at from booking_times(${id}::uuid, ${from}::date, ${to}::date) t(at)`)).map((r) => new Date(r.at).toISOString());
const hashOf = (...parts: string[]) => createHash('sha256').update(parts.join()).digest();
const make = async (id: string, start: string, email = 'v@x.test', booking = newId(), name = 'Vera') =>
  ({ id: booking, said: (await visitor<{ said: string }>(sql`select booking_make(${id}::uuid, ${booking}::uuid, ${start}::timestamptz, ${name}, ${email}::citext, null, '[]'::jsonb, 'UTC', ${newId()}::uuid, ${newId()}::uuid, 'Call', '{}'::jsonb, '{}'::jsonb, null, ${hashOf(id, start, email, name)}) as said`))[0]!.said });
const change = async (id: string, start: string | null) => (await visitor<{ said: string }>(sql`select booking_change(${id}::uuid, ${start}::timestamptz, null) as said`))[0]!.said;
const clear = () => pg.query('delete from bookings');

beforeAll(async () => {
  ({ db, pg } = await testDb());
  a = await seedWorkspaceWithOwner(db, 'Alpha');
  b = await seedWorkspaceWithOwner(db, 'Beta');
});

describe('free times', () => {
  it('follow the hours of each day on the page’s own clock, notice and range', async () => {
    const d = day(3);
    const hours = ALL_DAY.map(() => [[600, 720], [840, 900]]);
    expect(await times(await page({ hours, timeZone: 'Asia/Kolkata' }), d)).toEqual(['04:30', '05:00', '05:30', '06:00', '08:30', '09:00'].map((t) => `${d}T${t}:00.000Z`));
    expect(await times(await page({ hours: [[], [], [], [], [], [], []] }), day(0), day(20))).toEqual([]);
    expect(await times(await page({ hours, daysAhead: 2 }), d)).toEqual([]);
    expect((await times(await page({ noticeMin: 2880 }), day(0), day(3)))[0]! >= new Date(Date.now() + 2 * 86_400_000).toISOString()).toBe(true);
    expect(await times(await page({ hours, durationMin: 90 }), d)).toHaveLength(2); // 10:00 and 10:30; an hour is too short
    expect(await times(await page({ hours, archivedAt: new Date() }), d)).toEqual([]);
  });

  it('leave out an hour the clocks skip', async () => {
    // The next time clocks go forward somewhere, and a quarter past the first hour that is not there.
    const [gap] = (await pg.query<{ zone: string; day: string; at: number }>(`select z as zone, d::date::text as day, m as at
      from unnest(array['America/New_York', 'Europe/London', 'Africa/Cairo', 'Australia/Sydney']) z cross join generate_series(current_date + 2, current_date + 178, '1 day') d cross join unnest(array[0, 60, 120]) m
      where ((d::date + make_interval(mins => m)) at time zone z) at time zone z <> d::date + make_interval(mins => m) order by d limit 1`)).rows;
    expect(gap).toBeDefined();
    const id = await page({ timeZone: gap!.zone, daysAhead: 180, hours: ALL_DAY.map(() => [[gap!.at, gap!.at + 60]]) });
    expect(await times(id, gap!.day)).toEqual([]);
    const next = new Date(Date.parse(gap!.day) + 86_400_000).toISOString().slice(0, 10);
    expect(await times(id, next)).toHaveLength(2);
  });

  it('leave out what is booked with the same person, the gap around it, and full days', async () => {
    await clear();
    const d = day(4);
    const id = await page({ bufferMin: 30, hours: ALL_DAY.map(() => [[600, 840]]) });
    const other = await page({ hours: ALL_DAY.map(() => [[600, 840]]) });
    expect((await make(id, `${d}T11:00:00Z`)).said).toBe('ok');
    expect(await times(id, d)).toEqual(['10:00', '12:00', '12:30', '13:00', '13:30'].map((t) => `${d}T${t}:00.000Z`));
    expect(await times(other, d)).toHaveLength(7);
    const single = await page({ maxPerDay: 1 });
    expect((await make(single, `${d}T20:00:00Z`)).said).toBe('ok');
    expect(await times(single, d)).toEqual([]);
    expect((await times(single, day(5))).length).toBeGreaterThan(40);
  });
});

describe('booking', () => {
  it('gives a time to one visitor only, and a retry the same meeting', async () => {
    await clear();
    const id = await page();
    const at = `${day(5)}T10:00:00Z`;
    const said = await Promise.all([make(id, at, 'one@x.test'), make(id, at, 'two@x.test')]);
    expect(said.map((s) => s.said).sort()).toEqual(['ok', 'taken']);
    const first = said.find((s) => s.said === 'ok')!;
    const who = first === said[0] ? 'one@x.test' : 'two@x.test';
    expect((await make(id, at, who, first.id)).said).toBe('ok');
    expect((await make(id, at, 'other@x.test', first.id)).said).toBe('id_taken');
    expect((await make(id, at, who, first.id, 'Someone else')).said).toBe('id_taken');
    // A page closed since does not turn a booking that was made into a refusal.
    await pg.query('update booking_pages set archived_at = now() where id = $1', [id]);
    expect((await make(id, at, who, first.id)).said).toBe('ok');
    expect((await make(id, `${day(5)}T12:00:00Z`)).said).toBe('closed');
    await pg.query('update booking_pages set archived_at = null where id = $1', [id]);
    expect((await make(id, `${day(5)}T10:07:00Z`)).said).toBe('taken');
    expect((await make(newId(), at)).said).toBe('closed');
    expect((await pg.query('select 1 from bookings')).rows).toHaveLength(1);
  });

  it('is one meeting for one id, also when two pages are asked at once', async () => {
    await clear();
    const mate = newId();
    await pg.query(`insert into users (id, email, name) values ($1, 'second@book.test', 'S')`, [mate]);
    await pg.query(`insert into memberships (id, workspace_id, user_id, role) values ($1, $2, $3, 'member')`, [newId(), a.workspaceId, mate]);
    const [mine, theirs, id, at] = [await page(), await page({ ownerId: mate }), newId(), `${day(5)}T10:00:00Z`];
    expect((await Promise.all([make(mine, at, 'v@x.test', id), make(theirs, at, 'v@x.test', id)])).map((r) => r.said).sort()).toEqual(['id_taken', 'ok']);
  });

  it('is refused when the page is not the one the answers were checked against', async () => {
    await clear();
    const id = await page();
    const at = `${day(5)}T10:00:00Z`;
    const book = async (revision: number) => (await visitor<{ said: string }>(sql`select booking_make(${id}::uuid, ${newId()}::uuid, ${at}::timestamptz, 'Vera', 'v@x.test'::citext, null, '[]'::jsonb, 'UTC', ${newId()}::uuid, ${newId()}::uuid, 'Call', '{}'::jsonb, '{}'::jsonb, null, ${hashOf(id, at)}, ${revision}) as said`))[0]!.said;
    await pg.query('update booking_pages set revision = 3 where id = $1', [id]);
    expect([await book(2), await book(3)]).toEqual(['changed', 'ok']);
  });

  it('finds the contact or lead by email, else adds a lead, with a task and one notice', async () => {
    await clear();
    const id = await page();
    const contact = newId();
    await pg.query(`insert into contacts (id, workspace_id, name, email) values ($1, $2, 'Cara', 'cara@x.test')`, [contact, a.workspaceId]);
    await pg.query('delete from notifications');
    const one = await make(id, `${day(6)}T10:00:00Z`, 'Cara@x.test');
    const two = await make(id, `${day(6)}T11:00:00Z`, 'new@x.test');
    const three = await make(id, `${day(6)}T12:00:00Z`, 'new@x.test');
    const rows = (await pg.query<{ id: string; contact_id: string; lead_id: string; task_id: string }>('select id, contact_id, lead_id, task_id from bookings order by starts_at')).rows;
    expect(rows.map((r) => r.id)).toEqual([one.id, two.id, three.id]);
    expect(rows[0]!.contact_id).toBe(contact);
    expect(rows[1]!.lead_id).toBe(rows[2]!.lead_id);
    expect((await pg.query(`select kind from notifications order by created_at`)).rows).toEqual([{ kind: 'booking_new' }, { kind: 'booking_new' }, { kind: 'booking_new' }]);

    expect(await change(one.id, `${day(7)}T09:00:00Z`)).toBe('ok');
    expect(await change(one.id, `${day(7)}T09:00:00Z`)).toBe('ok');
    expect(await change(one.id, `${day(6)}T11:00:00Z`)).toBe('taken');
    const task = async (n: number) => (await pg.query<{ due_at: Date; deleted_at: Date | null }>('select due_at, deleted_at from tasks where id = $1', [rows[n]!.task_id])).rows[0]!;
    expect((await task(0)).due_at.toISOString()).toBe(`${day(7)}T09:00:00.000Z`);
    expect(await change(two.id, null)).toBe('ok');
    expect(await change(two.id, null)).toBe('ok');
    expect(await change(two.id, `${day(7)}T10:00:00Z`)).toBe('over');
    expect((await task(1)).deleted_at).not.toBeNull();
    expect(await times(id, day(6))).toContain(`${day(6)}T11:00:00.000Z`);
    expect((await pg.query(`select kind from notifications where booking_id in ($1, $2) and kind <> 'booking_new' order by kind`, [one.id, two.id])).rows).toEqual([{ kind: 'booking_cancelled' }, { kind: 'booking_moved' }]);
    expect(await change(newId(), null)).toBe('not_found');
  });
});

it('tells both people when a meeting moves to someone else', async () => {
  await clear();
  const id = await page();
  const { id: meeting } = await make(id, `${day(9)}T10:00:00Z`);
  const mate = newId();
  await pg.query(`insert into users (id, email, name) values ($1, 'mate@book.test', 'M')`, [mate]);
  await pg.query(`insert into memberships (id, workspace_id, user_id, role) values ($1, $2, $3, 'member')`, [newId(), a.workspaceId, mate]);
  await pg.query('update booking_pages set owner_id = $1 where id = $2', [mate, id]);
  expect(await change(meeting, `${day(9)}T11:00:00Z`)).toBe('ok');
  expect((await pg.query<{ user_id: string }>(`select user_id from notifications where booking_id = $1 and kind = 'booking_moved'`, [meeting])).rows.map((r) => r.user_id).sort()).toEqual([a.ownerId, mate].sort());
});

it('gives the meetings to come of someone who leaves to an owner, who hears of it', async () => {
  await clear();
  const mate = newId();
  await pg.query(`insert into users (id, email, name) values ($1, 'leaver@book.test', 'L')`, [mate]);
  await pg.query(`insert into memberships (id, workspace_id, user_id, role) values ($1, $2, $3, 'member')`, [newId(), a.workspaceId, mate]);
  const id = await page({ ownerId: mate });
  const [coming, off, over] = [await make(id, `${day(9)}T10:00:00Z`), await make(id, `${day(9)}T11:00:00Z`), await make(id, `${day(9)}T12:00:00Z`)];
  expect(await change(off.id, null)).toBe('ok');
  await pg.query(`update bookings set starts_at = now() - interval '2 hours', ends_at = now() - interval '1 hour' where id = $1`, [over.id]);
  // The owner removes them, and still hears that the meeting is theirs now.
  await as(a, (tx) => tx.execute(sql`delete from memberships where user_id = ${mate}`));
  const of = async (b: string) => (await pg.query<object>(`select b.owner_id, t.assignee_id, b.status from bookings b join tasks t on t.id = b.task_id where b.id = $1`, [b])).rows[0];
  expect(await of(coming.id)).toEqual({ owner_id: a.ownerId, assignee_id: a.ownerId, status: 'booked' });
  expect(await of(off.id)).toEqual({ owner_id: null, assignee_id: null, status: 'cancelled' });
  expect(await of(over.id)).toMatchObject({ owner_id: null });
  expect((await pg.query(`select user_id, kind from notifications where booking_id = any ($1)`, [[coming.id, off.id, over.id]])).rows).toEqual([{ user_id: a.ownerId, kind: 'booking_new' }]);
  // The visitor can still cancel it, but not move it: nobody's times are offered on that page now.
  expect(await change(coming.id, `${day(9)}T15:00:00Z`)).toBe('taken');
  expect(await change(coming.id, null)).toBe('ok');
});

it('gives each meeting of someone who leaves to a person who is free then', async () => {
  const w = await seedWorkspaceWithOwner(db, 'Gamma');
  const join = async (role: string, email: string) => {
    const id = newId();
    await pg.query(`insert into users (id, email, name) values ($1, $2, 'X')`, [id, email]);
    await pg.query(`insert into memberships (id, workspace_id, user_id, role) values ($1, $2, $3, $4)`, [newId(), w.workspaceId, id, role]);
    return id;
  };
  const [viewer, leaver, admin, host] = [await join('viewer', 'v@free.test'), await join('member', 'l@free.test'), await join('admin', 'ad@free.test'), await join('member', 'h@free.test')];
  const at = (h: number) => `${day(9)}T${h}:00:00Z`;
  const [theirs, passed] = [await page({ ownerId: leaver }, w), await page({ ownerId: leaver }, w)];
  const [ten, eleven, twelve] = [await make(theirs, at(10)), await make(theirs, at(11)), await make(theirs, at(12))];
  const thirteen = await make(passed, at(13));
  await pg.query('update booking_pages set owner_id = $1 where id = $2', [host, passed]);
  // At eleven the owner has a meeting; at twelve everyone who may host has one.
  const busy = async (who: string, h: number) => expect((await make(await page({ ownerId: who }, w), at(h))).said).toBe('ok');
  await busy(w.ownerId, 11);
  for (const who of [w.ownerId, admin, host]) await busy(who, 12);
  await pg.query(`delete from memberships where user_id = $1`, [leaver]);
  const who = async (b: { id: string }) => (await pg.query<{ owner_id: string }>('select owner_id from bookings where id = $1', [b.id])).rows[0]!.owner_id;
  expect(await Promise.all([ten, eleven, twelve, thirteen].map(who))).toEqual([w.ownerId, admin, w.ownerId, host]);
  // With only someone who looks on left beside the owner, it is still somebody's: they may be made owner at that moment.
  await pg.query(`delete from memberships where user_id = any ($1)`, [[admin, host]]);
  await expect(pg.query('delete from memberships where user_id = $1', [w.ownerId])).rejects.toMatchObject({ code: 'C2B01' });
  await pg.query(`update memberships set role = 'owner' where user_id = $1`, [viewer]);
  await pg.query('delete from memberships where user_id = $1', [w.ownerId]);
  expect(await Promise.all([ten, eleven, twelve, thirteen].map(who))).toEqual([viewer, viewer, viewer, viewer]);
  await expect(pg.query('delete from memberships where user_id = $1', [viewer])).rejects.toMatchObject({ code: 'C2B01' });
});

it('changes nothing for a visitor once the workspace is deleted', async () => {
  await clear();
  const { id } = await make(await page(), `${day(9)}T10:00:00Z`);
  await pg.query('update workspaces set deleted_at = now() where id = $1', [a.workspaceId]);
  expect(await change(id, null)).toBe('not_found');
  expect((await pg.query(`select status from bookings where id = $1`, [id])).rows).toEqual([{ status: 'booked' }]);
  await pg.query('update workspaces set deleted_at = null where id = $1', [a.workspaceId]);
});

it('keeps the longest meeting free of others', async () => {
  await clear();
  const long = await page({ durationMin: 480, bufferMin: 240 });
  const short = await page({ durationMin: 30 });
  expect((await make(long, `${day(10)}T00:00:00Z`)).said).toBe('ok');
  expect((await times(short, day(10)))[0]).toBe(`${day(10)}T08:00:00.000Z`);
  expect((await times(long, day(10)))[0]).toBe(`${day(10)}T12:00:00.000Z`);
});

it('refuses rows that break a rule', async () => {
  await clear();
  const id = await page();
  const { id: meeting } = await make(id, `${day(11)}T10:00:00Z`);
  const refused = async (table: string, set: string, rule: string, row: string) =>
    expect(pg.query(`update ${table} set ${set} where id = $1`, [row]), set).rejects.toThrow(rule);
  for (const [set, rule] of [["ends_at = starts_at + interval '9 hours'", 'ck_bookings_span'], ['ends_at = starts_at', 'ck_bookings_span'], ["status = 'cancelled'", 'ck_bookings_cancelled'], ["phone = ' '", 'bookings_phone_check'],
    ["time_zone = ''", 'bookings_time_zone_check'], ["create_hash = 'x'", 'bookings_create_hash_check'], ['revision = -1', 'bookings_revision_check'], ["name = ' '", 'bookings_name_check'],
    ['lead_id = null', 'ck_bookings_who'], ["status = 'maybe'", 'bookings_status_check'], ["status = 'cancelled', cancelled_by = 'nobody'", 'bookings_cancelled_by_check'], ["cancelled_by = 'team'", 'ck_bookings_cancelled'],
    ["email = 'x'", 'bookings_email_check'], ["answers = '{}'", 'bookings_answers_check'], [`owner_id = '${b.ownerId}'`, 'fk_bookings_owner']] as const) await refused('bookings', set, rule, meeting);
  for (const [set, rule] of [["time_zone = ' '", 'booking_pages_time_zone_check'], ["questions = '{}'", 'booking_pages_questions_check'], ['days_ahead = 0', 'booking_pages_days_ahead_check'], ['max_per_day = 0', 'booking_pages_max_per_day_check'],
    ['notice_min = -1', 'booking_pages_notice_min_check'], ["name = ' x'", 'booking_pages_name_check'], ["description = ' '", 'booking_pages_description_check'], ['buffer_min = 241', 'booking_pages_buffer_min_check'],
    ["location = ' '", 'booking_pages_location_check'], ['revision = -1', 'booking_pages_revision_check'], ["create_hash = 'x'", 'booking_pages_create_hash_check'], ['duration_min = 4', 'booking_pages_duration_min_check'], [`created_by = '${b.ownerId}'`, 'fk_booking_pages_creator']] as const) await refused('booking_pages', set, rule, id);
});

it('keeps each workspace to its own, and times to the functions', async () => {
  await clear();
  const id = await page();
  const { id: meeting } = await make(id, `${day(8)}T10:00:00Z`);
  const viewer = newId();
  await pg.query(`insert into users (id, email, name) values ($1, 'viewer@book.test', 'V')`, [viewer]);
  await pg.query(`insert into memberships (id, workspace_id, user_id, role) values ($1, $2, $3, 'viewer')`, [newId(), a.workspaceId, viewer]);
  expect(await as(b, (tx) => tx.select().from(bookings))).toEqual([]);
  expect((await as(b, (tx) => tx.select().from(bookingPages))).map((p) => p.id)).not.toContain(id);
  expect(await as(a, (tx) => tx.select().from(bookings), viewer)).toHaveLength(1);
  expect(await as(a, (tx) => tx.update(bookings).set({ status: 'cancelled', cancelledBy: 'team' }).where(eq(bookings.id, meeting)).returning(), viewer)).toEqual([]);
  await expect(as(a, (tx) => tx.update(bookings).set({ startsAt: new Date() }))).rejects.toThrow();
  await expect(as(a, (tx) => tx.update(bookings).set({ status: 'cancelled' }))).rejects.toThrow();
  await expect(page({ ownerId: b.ownerId })).rejects.toThrow();
  await expect(page({ durationMin: 1 })).rejects.toThrow();
  await expect(page({ hours: [] })).rejects.toThrow();
});

it('starts the workflows of its page, once, and only about a lead the booking itself made', async () => {
  await clear();
  const id = await page();
  const listen = async (kind: string, match: string | null) => {
    const w = newId();
    const steps = [{ id: 's', kind: 'tell_webhooks' }];
    await as(a, async (tx) => {
      await tx.insert(workflows).values({ id: w, workspaceId: a.workspaceId, name: kind, trigger: { kind, match }, steps, createHash: Buffer.alloc(32) });
      await tx.insert(workflowVersions).values({ id: newId(), workspaceId: a.workspaceId, workflowId: w, version: 1, triggerKind: kind, triggerMatch: match, steps, publishedBy: a.ownerId });
      await tx.update(workflows).set({ liveVersion: 1, lastVersion: 1 }).where(eq(workflows.id, w));
    });
    return w;
  };
  const [any, here, elsewhere] = [await listen('lead_booked', null), await listen('lead_booked', id), await listen('lead_booked', newId())];
  const who = newId();
  await pg.query(`insert into contacts (id, workspace_id, name, email) values ($1, $2, 'Known', 'known@x.test')`, [who, a.workspaceId]);
  const first = await make(id, `${day(9)}T10:00:00Z`, 'fresh@x.test');
  expect((await make(id, `${day(9)}T10:00:00Z`, 'fresh@x.test', first.id)).said).toBe('ok'); // a retry
  expect(await change(first.id, `${day(9)}T12:00:00Z`)).toBe('ok');
  // Anyone can type the address of someone known: those get a meeting, and no workflow.
  expect((await make(id, `${day(9)}T14:00:00Z`, 'known@x.test')).said).toBe('ok');
  expect((await make(id, `${day(9)}T16:00:00Z`, 'fresh@x.test')).said).toBe('ok');
  const runs = async (w: string) => (await as(a, (tx) => tx.select().from(workflowRuns).where(eq(workflowRuns.workflowId, w)))).map((r) => [r.subjectType, r.subjectId]);
  const lead = (await pg.query<{ lead_id: string }>('select lead_id from bookings where id = $1', [first.id])).rows[0]!.lead_id;
  expect([await runs(any), await runs(here), await runs(elsewhere)]).toEqual([[['lead', lead]], [['lead', lead]], []]);
});
