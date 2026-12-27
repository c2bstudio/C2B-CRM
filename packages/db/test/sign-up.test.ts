import { sql } from 'drizzle-orm';
import { beforeAll, expect, it } from 'vitest';
import { newId } from '../src/ids.js';
import { asJobRunner, withoutTenant, withTenant, type Db } from '../src/tenant.js';
import { ownedDb, seedWorkspaceWithOwner, testDb } from './helpers.js';

// Migration 0057: a confirmed address, and one trial.

let db: Db;
let pg: Awaited<ReturnType<typeof testDb>>['pg'];
let a: Awaited<ReturnType<typeof seedWorkspaceWithOwner>>;
let b: typeof a;
const as = <T>(fn: Parameters<typeof withTenant<T>>[2], w = a) => withTenant(db, { workspaceId: w.workspaceId, actorId: w.ownerId }, fn);
const rows = <T>(r: unknown) => (r as { rows: T[] }).rows;
const start = async (hash: string, w = a) => rows<{ s: string }>(await as((tx) => tx.execute(sql`select verify_email_start(${hash}, ${newId()}::uuid, ${newId()}::uuid, 'Confirm', '{"heading":"Confirm","lines":["x"]}'::jsonb) as s`), w))[0]!.s;
const confirm = async (hash: string) => rows<{ ok: boolean }>(await withoutTenant(db, (tx) => tx.execute(sql`select verify_email(${hash}, null) as ok`)))[0]!.ok;
const agency = async (w = a) => (await pg.query<{ trial_plan: string | null; trial_done: boolean; days: number | null }>("select trial_plan, trial_done, round(extract(epoch from trial_ends_at - now()) / 86400)::int as days from agencies where id = $1", [w.agencyId])).rows[0]!;
const code = (p: Promise<unknown>) => p.then(() => 'ok', (e: { cause?: { code?: string } }) => e.cause?.code);

beforeAll(async () => {
  ({ db, pg } = await testDb());
  a = await seedWorkspaceWithOwner(db, 'Asha');
  b = await seedWorkspaceWithOwner(db, 'Bala');
});

it('confirms an address with a link that works once, and starts one trial', async () => {
  expect([await start('1'.repeat(64)), await start('2'.repeat(64)), await start('3'.repeat(64)), await start('4'.repeat(64))]).toEqual(['sent', 'sent', 'sent', 'wait']);
  expect(await confirm('9'.repeat(64))).toBe(false);
  await pg.query("update email_verifications set created_at = now() - interval '61 minutes', expires_at = now() - interval '1 minute' where token_hash = $1", ['1'.repeat(64)]);
  expect(await confirm('1'.repeat(64))).toBe(false);
  expect(await confirm('2'.repeat(64))).toBe(true);
  expect(await confirm('3'.repeat(64))).toBe(false);
  expect(await start('5'.repeat(64))).toBe('done');
  expect(await agency()).toEqual({ trial_plan: 'growth', trial_done: false, days: 14 });
  expect((await agency(b)).trial_plan).toBeNull();
});

it('lets nobody confirm themselves or read a link', async () => {
  expect(await code(as((tx) => tx.execute(sql`update users set email_verified_at = now()`), b))).toBe('42501');
  expect(await code(as((tx) => tx.execute(sql`select token_hash from email_verifications`), b))).toBe('42501');
  const id = newId();
  expect(await code(withoutTenant(db, (tx) => tx.execute(sql`insert into users (id, email, name, email_verified_at) values (${id}, 'x@y.test', 'X', now())`), { actorId: id }))).toBe('42501');
  expect(await code(as((tx) => tx.execute(sql`update agencies set trial_ends_at = now() + interval '9 years'`)))).toBe('42501');
});

it('writes to nobody from a workspace without a confirmed owner', async () => {
  const queue = (by: string | null, w: typeof a) => {
    const text = `insert into emails (id, workspace_id, kind, to_email, subject, content, created_by) values (gen_random_uuid(), '${w.workspaceId}', 'document', 'c@client.test', 'Hi', '{}'::jsonb, ${by ? `'${by}'` : 'null'}) returning status`;
    return pg.query<{ status: string }>(text).then((r) => r.rows[0]!.status, (e: { code?: string }) => e.code);
  };
  // Signed up through the version before this one, which sends no link: not held to one, also after asking for it.
  await start('6'.repeat(64), b);
  expect(await queue(b.ownerId, b)).toBe('pending');
  await pg.query('update users set must_confirm = true where id = $1', [b.ownerId]);
  expect(await queue(b.ownerId, b)).toBe('CP002');
  expect(await queue(null, b)).toBe('suppressed');
  expect(await queue(a.ownerId, a)).toBe('pending');
});

it('keeps what a visitor is told about their meeting until an owner has confirmed an address', async () => {
  const w = await seedWorkspaceWithOwner(db, 'Chitra');
  await pg.query('update users set must_confirm = true where id = $1', [w.ownerId]);
  const [page, lead] = [newId(), newId()];
  await pg.query(`insert into booking_pages (id, workspace_id, owner_id, name, time_zone, hours) values ($1, $2, $3, 'Call', 'UTC', '[[],[],[],[],[],[],[]]')`, [page, w.workspaceId, w.ownerId]);
  await pg.query(`insert into leads (id, workspace_id, name) values ($1, $2, 'Vera')`, [lead, w.workspaceId]);
  const book = async (hours: number, email = 'v@visitor.test') => {
    const id = newId();
    await pg.query(`insert into bookings (id, workspace_id, page_id, lead_id, name, email, starts_at, ends_at, time_zone, create_hash)
      values ($1, $2, $3, $4, 'Vera', $5, now() + make_interval(hours => $6), now() + make_interval(hours => $6, mins => 30), 'UTC', sha256('x'))`, [id, w.workspaceId, page, lead, email, hours]);
    await withoutTenant(db, (tx) => tx.execute(sql`select booking_email(${id}::uuid, 'Booked', '{}'::jsonb, 'Tomorrow', '{}'::jsonb)`));
    return id;
  };
  const mails = async (id: string) => (await pg.query<{ m: string }>(`select kind || ' ' || status || ' ' || case when status <> 'pending' then '' when next_at <= now() then 'now' else round(extract(epoch from next_at - now()) / 3600)::text end as m
    from emails where about_id = $1 order by kind`, [id])).rows.map((r) => r.m.trim());
  const [far, near, past] = [await book(100), await book(30), await book(40)];
  expect(await mails(far)).toEqual(['booking pending 124', 'booking_reminder pending 124']);
  await pg.query(`update bookings set starts_at = starts_at - interval '20 days', ends_at = ends_at - interval '20 days' where id = $1`, [past]);
  await pg.query(`update emails set status = 'pending', content = '{}', next_at = (select starts_at + interval '1 day' from bookings where id = $1) where about_id = $1`, [past]);
  await pg.query(`update bookings set starts_at = now() + interval '20 hours', ends_at = now() + interval '21 hours' where id = $1`, [near]);
  await pg.query(`update emails set status = 'pending', content = '{}', next_at = (select starts_at + interval '1 day' from bookings where id = $1) where about_id = $1`, [near]);
  // Over before anyone confirmed: nobody is told any more.
  await asJobRunner(db, (tx) => tx.execute(sql`select email_expire()`));
  expect(await mails(past)).toEqual(['booking cancelled', 'booking_reminder cancelled']);
  await start('7'.repeat(64), w);
  expect(await confirm('7'.repeat(64))).toBe(true);
  // A reminder within the day would say what the confirmation says.
  expect(await mails(near)).toEqual(['booking pending now', 'booking_reminder cancelled']);
  expect(await mails(far)).toEqual(['booking pending now', 'booking_reminder pending 76']);

  // Queued at the moment the owner confirmed, when neither saw the other: let go a minute later.
  const hold = (id: string) => pg.query(`update emails set status = 'pending', content = '{}', next_at = (select starts_at + interval '1 day' from bookings where id = $1) where about_id = $1`, [id]);
  await hold(far);
  await asJobRunner(db, (tx) => tx.execute(sql`select emails_catch_up()`));
  expect(await mails(far)).toEqual(['booking pending now', 'booking_reminder pending 76']);
  // Over while it waited, though it began less than an hour ago.
  await pg.query("update bookings set starts_at = now() - interval '40 minutes', ends_at = now() - interval '10 minutes' where id = $1", [near]);
  await hold(near);
  await asJobRunner(db, (tx) => tx.execute(sql`select emails_catch_up()`));
  expect(await mails(near)).toEqual(['booking cancelled', 'booking_reminder cancelled']);
  // No more confirmations at once than in a day without the wait. The rest wait for their turn.
  const later: string[] = [];
  for (let i = 0; i < 12; i++) {
    later.push(await book(300 + i, 'late@visitor.test'));
    await pg.query("update emails set created_at = now() - interval '2 days' where to_email = 'late@visitor.test'");
  }
  await pg.query("update emails set status = 'sent', content = null, sent_at = now() where to_email = 'late@visitor.test' and kind = 'booking' and about_id = any ($1)", [later.slice(0, 7)]);
  for (const id of later.slice(7)) await hold(id);
  const waiting = async () => (await Promise.all(later.slice(7).map(async (id) => (await mails(id))[0]))).filter((m) => m !== 'booking pending now').length;
  await asJobRunner(db, (tx) => tx.execute(sql`select emails_catch_up()`));
  expect(await waiting()).toBe(2);
  await pg.query("update emails set status = 'sent', content = null, sent_at = now() where to_email = 'late@visitor.test' and kind = 'booking' and next_at <= now() and status = 'pending'");
  await pg.query("update emails set sent_at = now() - interval '25 hours' where to_email = 'late@visitor.test' and status = 'sent'");
  await asJobRunner(db, (tx) => tx.execute(sql`select emails_catch_up()`));
  expect((await pg.query("select 1 from emails where to_email = 'late@visitor.test' and kind = 'booking' and status = 'pending' and next_at > now()")).rows).toEqual([]);
  // No more reminders to one address for a day than were allowed without the wait.
  const many: string[] = [];
  for (let i = 0; i < 12; i++) many.push(await book(200 + i, 'many@visitor.test'));
  await pg.query("update emails set status = 'sent', content = null, sent_at = now() where to_email = 'many@visitor.test' and kind = 'booking_reminder'");
  const last = await book(500, 'many@visitor.test');
  await pg.query("update bookings set starts_at = now() + interval '205 hours', ends_at = now() + interval '206 hours' where id = $1", [last]);
  await hold(last);
  await asJobRunner(db, (tx) => tx.execute(sql`select emails_catch_up()`));
  expect((await mails(last)).at(-1)).toBe('booking_reminder cancelled');
});

it('ends a trial once, when plans are enforced', async () => {
  const end = async () => rows<{ n: number }>(await asJobRunner(db, (tx) => tx.execute(sql`select trials_end() as n`)))[0]!.n;
  await pg.query("update agencies set trial_ends_at = now() - interval '1 minute' where id = $1", [a.agencyId]);
  expect(await end()).toBe(0);
  await asJobRunner(db, (tx) => tx.execute(sql`select billing_enforce(true)`));
  expect([await end(), await end()]).toEqual([1, 0]);
  expect((await pg.query("select subject from emails where kind = 'billing'")).rows).toEqual([{ subject: 'Your trial has ended' }]);
  await as((tx) => tx.execute(sql`select trial_begin()`));
  expect(await agency()).toMatchObject({ trial_done: true, days: 0 });
});

it('switches off what only the trial allowed, also for someone who pays for a smaller plan', async () => {
  await pg.query("update agencies set plan = 'starter', trial_plan = 'growth', trial_done = false, trial_ends_at = now() + interval '1 day' where id = $1", [b.agencyId]);
  for (let i = 0; i < 6; i++) {
    const id = newId();
    await pg.query(`insert into workflows (id, workspace_id, name, trigger, steps, create_hash) values ($1, $2, $3, '{"kind":"lead_created"}', '[]', sha256('x'))`, [id, b.workspaceId, `W${i}`]);
    await pg.query('update workflows set last_version = 1, live_version = 1 where id = $1', [id]);
  }
  await pg.query("update agencies set trial_ends_at = now() - interval '1 minute' where id = $1", [b.agencyId]);
  await asJobRunner(db, (tx) => tx.execute(sql`select billing_enforce(true)`));
  await asJobRunner(db, (tx) => tx.execute(sql`select trials_end()`));
  expect((await pg.query<{ n: number }>('select count(*)::int as n from workflows where workspace_id = $1 and live_version is not null', [b.workspaceId])).rows[0]!.n).toBe(5);
});

it('asks for a confirmed address from the first sign-up that can send a link', async () => {
  const { db: own, pg: fresh } = await testDb();
  const early = await seedWorkspaceWithOwner(own, 'Early');
  const mail = async (w: typeof a) => (await fresh.query<{ status: string }>(`insert into emails (id, workspace_id, kind, to_email, subject, content) values (gen_random_uuid(), $1, 'document', 'c@client.test', 'Hi', '{}') returning status`, [w.workspaceId])).rows[0]!.status;
  expect(await mail(early)).toBe('pending');
  // Signs up and gets the link in one go, as the API does it.
  const first = { agencyId: newId(), workspaceId: newId(), ownerId: newId() };
  await withTenant(own, { workspaceId: first.workspaceId, actorId: first.ownerId }, async (tx) => {
    await tx.execute(sql`insert into agencies (id, name) values (${first.agencyId}, 'First')`);
    await tx.execute(sql`insert into users (id, email, name) values (${first.ownerId}, 'first@new.test', 'First')`);
    await tx.execute(sql`insert into agency_members (id, agency_id, user_id, role) values (${newId()}, ${first.agencyId}, ${first.ownerId}, 'owner')`);
    await tx.execute(sql`insert into workspaces (id, agency_id, name, slug) values (${first.workspaceId}, ${first.agencyId}, 'First', 'first')`);
    await tx.execute(sql`insert into memberships (id, workspace_id, user_id, role) values (${newId()}, ${first.workspaceId}, ${first.ownerId}, 'owner')`);
    await tx.execute(sql`select verify_email_start(${'1'.repeat(64)}, ${newId()}::uuid, ${newId()}::uuid, 'Confirm', '{}'::jsonb)`);
  });
  const same = await seedWorkspaceWithOwner(own, 'Same');
  expect([await mail(early), await mail(first), await mail(same)]).toEqual(['pending', 'suppressed', 'pending']);
});

it('gives up a link to confirm an address once it no longer works', async () => {
  const add = async (minutes: number) => (await pg.query<{ id: string }>(`insert into emails (id, workspace_id, kind, to_email, subject, content, created_at, next_at) values (gen_random_uuid(), $1, 'verify_email', 'late@x.test', 'Confirm', '{}'::jsonb, now() - make_interval(mins => $2::int), now()) returning id`, [a.workspaceId, minutes])).rows[0]!.id;
  const [old, fresh] = [await add(61), await add(50)];
  await asJobRunner(db, (tx) => tx.execute(sql`select email_expire()`));
  const { rows } = await pg.query<{ id: string; status: string }>('select id, status from emails where id in ($1, $2)', [old, fresh]);
  expect(Object.fromEntries(rows.map((r) => [r.id, r.status]))).toEqual({ [old]: 'cancelled', [fresh]: 'pending' });
});

it('keeps a link within its hour, and a trial that is done tied to one', async () => {
  const insert = (hash: string, expires: string) => code(pg.query(`insert into email_verifications (id, workspace_id, user_id, token_hash, expires_at) values ($1, $2, $3, $4, now() + $5::interval)`, [newId(), b.workspaceId, b.ownerId, hash, expires]).catch((e: unknown) => { throw { cause: e }; }));
  expect([await insert('nohash', '1 hour'), await insert('e'.repeat(64), '61 minutes'), await insert('e'.repeat(64), '-1 minute'), await insert('e'.repeat(64), '1 hour'), await insert('e'.repeat(64), '1 hour')])
    .toEqual(['23514', '23514', '23514', 'ok', '23505']);
  expect(await code(pg.query('update agencies set trial_plan = null, trial_ends_at = null, trial_done = true where id = $1', [b.agencyId]).catch((e: unknown) => { throw { cause: e }; }))).toBe('23514');
});

it('counts the address of everyone from before as confirmed', async () => {
  const { pg: old, up } = await ownedDb('0057_');
  try {
    await old.query(`insert into users (id, email, name) values ($1, 'before@old.test', 'P')`, [newId()]);
    await up();
    expect((await old.query('select email_verified_at = created_at as ok from users')).rows).toEqual([{ ok: true }]);
  } finally {
    await old.close();
  }
});
