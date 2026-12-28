import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { beforeAll, expect, it, vi } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { bookingPages, googleAccounts } from '../src/schema.js';
import { newId } from '../src/ids.js';
import { withTenant, withoutTenant, type Db } from '../src/tenant.js';
import { sealCredential } from '../src/razorpay.js';
import { Disconnected } from '../src/connected.js';
import { eventId, googleBusy, googleCall, googleConsentUrl, googleExchange, googleOwner, GoogleRefused, googleSetup, runCalendar } from '../src/google.js';
import { seedWorkspaceWithOwner, testDb } from './helpers.js';

// Migration 0058, against a stand-in Google.

let db: Db;
let pg: PGlite;
let a: Awaited<ReturnType<typeof seedWorkspaceWithOwner>>;
let b: typeof a;
let account = '';
let page = '';
const KEY = Buffer.alloc(32, 3);
const setup = { clientId: 'client', clientSecret: 'secret' };
const as = <T>(w: typeof a, fn: Parameters<typeof withTenant<T>>[2]) => withTenant(db, { workspaceId: w.workspaceId, actorId: w.ownerId }, fn);
const visitor = async <T>(query: ReturnType<typeof sql>) => ((await withoutTenant(db, (tx) => tx.execute(query))) as unknown as { rows: T[] }).rows;
const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
const times = async (d: string, skip: string | null = null) => (await visitor<{ at: string }>(sql`select t.at from booking_times(${page}::uuid, ${d}::date, ${d}::date, ${skip}::uuid) t(at)`)).map((r) => new Date(r.at).toISOString().slice(11, 16));
const make = async (start: string) => {
  const id = newId();
  const [r] = await visitor<{ said: string }>(sql`select booking_make(${page}::uuid, ${id}::uuid, ${start}::timestamptz, 'Vera', 'v@x.test'::citext, '+919876543210', '[{"question":"Why?","answer":"Site"}]'::jsonb, 'UTC', ${newId()}::uuid, ${newId()}::uuid, 'Call', '{}'::jsonb, '{}'::jsonb, null, sha256(${id}::text::bytea)) as said`);
  expect(r!.said).toBe('ok');
  return id;
};
const read = async (busy: [string, string][], claim?: string, until = `${day(90)}T00:00:00Z`) => {
  if (!claim) await pg.query('update google_accounts set checking_at = now()');
  const now = claim ?? (await pg.query<{ at: string }>('select checking_at::text as at from google_accounts')).rows[0]!.at;
  await visitor(sql`select calendar_read(${account}::uuid, ${now}, ${until}::timestamptz, ${JSON.stringify(busy)}::jsonb)`);
};
const connect = async (w = a, email = 'me@g.test', refresh = 'refresh-1') => {
  const id = newId();
  await as(w, (tx) => tx.execute(sql`insert into google_accounts (id, workspace_id, user_id, email, refresh_token) values (${id}, ${w.workspaceId}, ${w.ownerId}, ${email}, ${sealCredential(KEY, googleOwner(id), refresh)})`));
  return id;
};
const json = (status: number, body?: object) => new Response(body && JSON.stringify(body), { status });

/** Google as its documents describe it, holding the events in memory. */
const first = new Map<string, Record<string, unknown>>();
const second: typeof first = new Map();
const events = first;
let trouble: 'revoked' | 'down' | null = null;
let pending = false;
const asked: string[] = [];
const google = (async (input: string, init: RequestInit) => {
  const url = new URL(input);
  if (url.host === 'oauth2.googleapis.com') return trouble === 'revoked' ? json(400, { error: 'invalid_grant' }) : json(200, { access_token: new URLSearchParams(String(init.body)).get('refresh_token') === 'refresh-1' ? 'at' : 'at2', expires_in: 3599 });
  if (trouble === 'down') return json(503, {});
  const auth = (init.headers as Record<string, string>).authorization;
  expect(auth).toMatch(/^Bearer at2?$/);
  // Each account has a calendar of its own.
  const events = auth === 'Bearer at' ? first : second;
  const body = init.body ? JSON.parse(init.body as string) : {};
  if (url.pathname.endsWith('/freeBusy')) return json(200, { calendars: { primary: { busy: [{ start: `${day(3)}T10:00:00Z`, end: `${day(3)}T11:00:00Z` }] } } });
  const id = url.pathname.split('/events/')[1];
  asked.push(`${init.method} ${id ? 'one' : 'new'}`);
  const link = body.conferenceData && { conferenceData: { createRequest: { status: { statusCode: pending ? 'pending' : 'success' } }, ...(!pending && { entryPoints: [{ entryPointType: 'video', uri: 'https://meet.google.com/abc-defg-hij' }] }) } };
  if (init.method === 'POST') {
    if (events.has(body.id)) return json(409, {});
    events.set(body.id, body);
    return json(200, { ...body, ...link });
  }
  const had = events.get(id!);
  if (init.method === 'GET') return had ? json(200, had) : json(404, {});
  if (!had) return json(404, {});
  if (init.method === 'DELETE') { if (had.status === 'cancelled') return json(410, {}); events.set(id!, { ...had, status: 'cancelled' }); return new Response(null, { status: 204 }); }
  events.set(id!, { ...had, ...body });
  return json(200, { ...had, ...body, ...link });
}) as typeof fetch;
const due = async () => pg.query("update calendar_events set next_at = now() - interval '1 second' where due");
const run = () => runCalendar(db, setup, KEY, google);
const one = async <T>(q: string) => (await pg.query<T>(q)).rows[0]!;

beforeAll(async () => {
  ({ db, pg } = await testDb());
  a = await seedWorkspaceWithOwner(db, 'Alpha');
  b = await seedWorkspaceWithOwner(db, 'Beta');
  page = newId();
  await as(a, (tx) => tx.insert(bookingPages).values({ id: page, workspaceId: a.workspaceId, name: 'Call', ownerId: a.ownerId, createdBy: a.ownerId, timeZone: 'UTC', hours: [1, 2, 3, 4, 5, 6, 7].map(() => [[600, 780]]), noticeMin: 0 }));
});

it('asks Google for no more than it needs, and takes only its own answers', async () => {
  expect(googleSetup({})).toBeNull();
  expect(() => googleSetup({ GOOGLE_CLIENT_ID: 'x' })).toThrow();
  const url = new URL(googleConsentUrl(setup, 'https://crm.test/settings/google', 'st', 'verifier', ['calendar']));
  expect(Object.fromEntries(url.searchParams)).toMatchObject({ access_type: 'offline', prompt: 'consent', state: 'st', code_challenge_method: 'S256', code_challenge: createHash('sha256').update('verifier').digest('base64url'),
    scope: 'openid email https://www.googleapis.com/auth/calendar.freebusy https://www.googleapis.com/auth/calendar.events.owned' });
  const token = (aud: string) => `h.${Buffer.from(JSON.stringify({ aud, email: 'me@g.test' })).toString('base64url')}.s`;
  const answer = (over: object) => (async () => json(200, { access_token: 'at', refresh_token: 'rt', id_token: token('client'), scope: url.searchParams.get('scope'), ...over })) as unknown as typeof fetch;
  expect(await googleExchange(setup, 'c', 'v', 'r', answer({}))).toEqual({ email: 'me@g.test', refreshToken: 'rt', accessToken: 'at', allowed: ['calendar'] });
  expect((await googleExchange(setup, 'c', 'v', 'r', answer({ scope: 'openid email' })))!.allowed).toEqual([]);
  expect(await googleExchange(setup, 'c', 'v', 'r', answer({ id_token: token('someone else') }))).toBeNull();
  expect(await googleExchange(setup, 'c', 'v', 'r', (async () => json(400, { error: 'invalid_grant' })) as unknown as typeof fetch)).toBeNull();
});

it('offers no times until a connected calendar was read, then leaves out its busy ones', async () => {
  const d = day(3);
  expect(await times(d)).toHaveLength(6);
  account = await connect();
  expect(await times(d)).toEqual([]);
  const dues = () => visitor<{ id: string; refresh_token: Uint8Array; until: string; claim: string }>(sql`select * from calendar_due(${page}::uuid, 60)`);
  const [found] = await dues();
  expect(found!.id).toBe(account);
  expect(await dues()).toEqual([]); // being read already
  const busy = await googleBusy(setup, KEY, { ...found!, still: async () => true }, new Date(found!.until), google);
  await read(busy);
  expect(await dues()).toEqual([]);
  expect(await times(d)).toEqual(['11:00', '11:30', '12:00', '12:30']);
  expect(await times(day(4))).toHaveLength(6);
  await pg.query("update google_accounts set busy_at = now() - interval '16 minutes'");
  expect(await times(d)).toEqual([]);
  const [slow] = await dues();
  // The first reading takes long, so another begins and ends before it.
  await pg.query("update google_accounts set checking_at = now() - interval '11 seconds'");
  const [quick] = await dues();
  await read([[`${d}T10:00:00Z`, `${d}T13:00:00Z`]], quick!.claim);
  await read([], slow!.claim);
  expect(await times(d)).toEqual([]);
  await read([]);
});

it('counts what is in the calendar when a meeting of someone who left looks for a person', async () => {
  const { rows: before } = await pg.query<{ s: string; e: string }>('select starts_at::text as s, ends_at::text as e from calendar_busy');
  await read([[`${day(5)}T10:00:00Z`, `${day(5)}T11:00:00Z`]]);
  const busy = async (from: string, to: string) => one<{ said: boolean }>(`select host_busy('${a.workspaceId}', '${a.ownerId}', '${day(5)}T${from}Z', '${day(5)}T${to}Z') as said`);
  expect([await busy('09:30:00', '10:30:00'), await busy('11:00:00', '11:30:00'), await busy('09:00:00', '10:00:00')].map((r) => r.said)).toEqual([true, false, false]);
  await read(before.map((r) => [r.s, r.e]));
});

it('keeps a calendar to the person it belongs to', async () => {
  expect(await as(b, (tx) => tx.select({ id: googleAccounts.id }).from(googleAccounts))).toEqual([]);
  await expect(as(a, (tx) => tx.execute(sql`select refresh_token from google_accounts`))).rejects.toThrow();
  await expect(as(a, (tx) => tx.execute(sql`select * from calendar_busy`))).rejects.toThrow();
  await expect(as(b, (tx) => tx.execute(sql`insert into google_accounts (id, workspace_id, user_id, email, refresh_token) values (${newId()}, ${b.workspaceId}, ${a.ownerId}, 'x@y.test', ${Buffer.alloc(40)})`))).rejects.toThrow();
  await expect(visitor(sql`select * from calendar_claim(1)`)).rejects.toThrow();
});

it('puts a meeting in the calendar with a link, moves it and takes it out', async () => {
  const d = day(5);
  const id = await make(`${d}T10:00:00Z`);
  const at = key(id);
  const open = async () => (await visitor<{ b: { location: string | null; meetSoon: boolean } }>(sql`select booking_open(${id}::uuid) as b`))[0]!.b;
  expect(await open()).toMatchObject({ location: null, meetSoon: true });
  pending = true;
  await pg.query(`update bookings set name = 'Vera https://evil.test' where id = $1`, [id]);
  expect(await run()).toBe(1);
  // Google sends this to an address a visitor typed: nothing they wrote but their name, and no link in that.
  expect(events.get(at)).not.toHaveProperty('description');
  expect(events.get(at)).toMatchObject({ summary: 'Call: Vera https: evil. test', attendees: [{ email: 'v@x.test', displayName: 'Vera https: evil. test' }], start: { dateTime: `${d}T10:00:00.000Z` } });
  expect((await open()).meetSoon).toBe(true);
  pending = false;
  await due();
  expect(await run()).toBe(1);
  expect(await open()).toMatchObject({ location: 'https://meet.google.com/abc-defg-hij', meetSoon: false });
  expect(await run()).toBe(0);

  // Its own time in the calendar does not stand in its way.
  await read([[`${d}T10:00:00Z`, `${d}T10:30:00Z`]]);
  expect(await times(d)).not.toContain('10:00');
  expect(await times(d, id)).toContain('10:00');
  const change = (start: string | null) => visitor<{ said: string }>(sql`select booking_change(${id}::uuid, ${start}::timestamptz, null) as said`);
  expect((await change(`${d}T12:00:00Z`))[0]!.said).toBe('ok');
  expect(await run()).toBe(1);
  expect(events.get(at)).toMatchObject({ start: { dateTime: `${d}T12:00:00.000Z` } });
  await change(null);
  expect(await run()).toBe(1);
  expect(events.get(at)!.status).toBe('cancelled');
  expect(await run()).toBe(0);
});

it('never makes a second event when an answer was lost', async () => {
  const id = await make(`${day(6)}T10:00:00Z`);
  events.set(key(id), { status: 'confirmed' });
  asked.length = 0;
  await run();
  expect(asked).toEqual(['POST new', 'PATCH one']);
  expect(await one('select count(*)::int as n from calendar_events where due')).toEqual({ n: 0 });
});

it('looks again when the meeting changed while it was being written', async () => {
  const id = await make(`${day(7)}T10:00:00Z`);
  const slow = (async (input: string, init: RequestInit) => {
    const res = await google(input, init);
    if (init.method === 'POST' && input.includes('/events')) await visitor(sql`select booking_change(${id}::uuid, null, null)`);
    return res;
  }) as typeof fetch;
  expect(await runCalendar(db, setup, KEY, slow)).toBe(1);
  expect(await run()).toBe(1);
  expect(events.get(key(id))!.status).toBe('cancelled');
});

it('looks once more when a slow try ends after a later one', async () => {
  const id = await make(`${day(7)}T11:00:00Z`);
  const at = key(id);
  const slow = (async (input: string, init: RequestInit) => {
    if (init.method === 'POST' && input.includes('/events')) {
      await visitor(sql`select booking_change(${id}::uuid, null, null)`);
      await run(); // finds nothing to take out
    }
    return google(input, init);
  }) as typeof fetch;
  await runCalendar(db, setup, KEY, slow);
  expect(events.get(at)!.status).toBe('confirmed');
  expect(await run()).toBe(1);
  expect(events.get(at)!.status).toBe('cancelled');
});

it('puts nothing in the calendar once its turn is over', async () => {
  const at = key(await make(`${day(7)}T12:00:00Z`));
  const clock = vi.spyOn(Date, 'now');
  const start = Date.now();
  let n = 0;
  clock.mockImplementation(() => start + n++ * 90_000);
  try { await run(); } finally { clock.mockRestore(); }
  expect(events.has(at)).toBe(false);
  await due();
  await run();
  expect(events.get(at)!.status).toBe('confirmed');
});

it('stops promising a link an account cannot make', async () => {
  const id = await make(`${day(6)}T12:00:00Z`);
  const none = (async (input: string, init: RequestInit) => {
    const res = await google(input, init);
    if (!input.includes('/events')) return res;
    return json(200, { ...(await res.json() as object), conferenceData: { createRequest: { status: { statusCode: 'failure' } } } });
  }) as typeof fetch;
  await runCalendar(db, setup, KEY, none);
  expect((await visitor<{ b: object }>(sql`select booking_open(${id}::uuid) as b`))[0]!.b).toMatchObject({ location: null, meetSoon: false });
});

it('tries again while Google is down, and says so once when it no longer lets us in', async () => {
  await make(`${day(8)}T10:00:00Z`);
  trouble = 'down';
  expect(await run()).toBe(1);
  expect(await one('select due, tries from calendar_events where due')).toEqual({ due: true, tries: 1 });
  trouble = 'revoked';
  // A new process has no access token left over.
  const again = newId();
  const sealed = { id: again, refresh_token: sealCredential(KEY, googleOwner(again), 'refresh-1') };
  await expect(googleBusy(setup, KEY, { ...sealed, still: async () => true }, new Date(Date.now() + 86_400_000), google)).rejects.toBeInstanceOf(GoogleRefused);
  // Sealed with a server key we no longer have: only connecting again helps.
  await expect(googleBusy(setup, Buffer.alloc(32, 9), { ...sealed, still: async () => true }, new Date(Date.now() + 86_400_000), google)).rejects.toBeInstanceOf(GoogleRefused);
  await visitor(sql`select google_refused(${account}::uuid, ${Buffer.alloc(40)})`); // a token from before
  expect(await one('select broken from google_accounts')).toEqual({ broken: false });
  const { refresh_token: token } = await one<{ refresh_token: Uint8Array }>('select refresh_token from google_accounts');
  for (let i = 0; i < 2; i++) await visitor(sql`select google_refused(${account}::uuid, ${Buffer.from(token)})`);
  expect(await one("select count(*)::int as n from notifications where kind = 'google_broken'")).toEqual({ n: 1 });
  expect(await times(day(9))).toEqual([]);
  trouble = null;
  await due();
  expect(await run()).toBe(0);

  // Connected again: the meetings to come are written to it.
  await as(a, (tx) => tx.delete(googleAccounts));
  expect((await times(day(9))).length).toBe(6);
  account = await connect();
  const { n } = await one<{ n: number }>("select count(*)::int as n from bookings where status = 'booked'");
  expect(await run()).toBe(n);
});

it('ends with the right to it, and stays quiet once the workspace is gone', async () => {
  const who = newId();
  await pg.query(`insert into users (id, email, name) values ($1, 'demoted@alpha.test', 'D')`, [who]);
  await pg.query(`insert into memberships (id, workspace_id, user_id, role) values ($1, $2, $3, 'member')`, [newId(), a.workspaceId, who]);
  const add = () => pg.query(`insert into google_accounts (id, workspace_id, user_id, email, refresh_token) values ($1, $2, $3, 'd@g.test', $4)`, [newId(), a.workspaceId, who, Buffer.alloc(40)]);
  const count = async () => (await one<{ n: number }>(`select count(*)::int as n from google_accounts where user_id = '${who}'`)).n;
  await add();
  await pg.query(`update memberships set role = 'admin' where user_id = $1`, [who]);
  expect(await count()).toBe(1);
  await pg.query(`update memberships set role = 'viewer' where user_id = $1`, [who]);
  expect(await count()).toBe(0);
  await expect(add()).rejects.toThrow(/connects no account/);

  await pg.query('delete from google_accounts');
  account = await connect();
  await make((await times(day(5)))[0] ?? `${day(5)}T10:00:00Z`).catch(() => null);
  await pg.query('update calendar_events set due = true');
  await due();
  await pg.query('update workspaces set deleted_at = now() where id = $1', [a.workspaceId]);
  expect(await run()).toBe(0);
  await pg.query('update workspaces set deleted_at = null where id = $1', [a.workspaceId]);
  expect(await run()).toBeGreaterThan(0);
});

/** Starts from one connected calendar, a page without limits and no meetings. */
const clean = async () => {
  trouble = null;
  await pg.query('delete from bookings');
  await pg.query('delete from google_accounts');
  await pg.query('delete from calendar_leftovers');
  first.clear();
  second.clear();
  account = await connect();
  await read([]);
};
const key = (id: string, host = a.ownerId) => eventId(id, host);
const leftovers = async () => (await one<{ n: number }>('select count(*)::int as n from calendar_leftovers')).n;
const cancel = (id: string) => visitor(sql`select booking_change(${id}::uuid, null, null)`);

it('offers nothing beyond the days it read, and reads again when the page looks further', async () => {
  await clean();
  await read([], undefined, `${day(6)}T10:45:00Z`);
  expect(await times(day(5))).toHaveLength(6);
  expect(await times(day(6))).toEqual(['10:00']); // the next one would end after what we know
  expect(await times(day(7))).toEqual([]);
  expect(await visitor(sql`select * from calendar_due(${page}::uuid, 60)`)).toHaveLength(1);
  await read([]);
  expect(await visitor(sql`select * from calendar_due(${page}::uuid, 60)`)).toHaveLength(0);
  // Too much to keep whole is not kept in part.
  await read([[`${day(5)}T10:00:00Z`, `${day(5)}T13:00:00Z`]]);
  await pg.query("update google_accounts set busy_at = now() - interval '14 minutes'");
  await pg.query('update google_accounts set checking_at = now()');
  await pg.query("select calendar_read(id, checking_at::text, now() + interval '90 days', (select jsonb_agg(jsonb_build_array(now(), now() + interval '1 hour')) from generate_series(1, 50001))) from google_accounts");
  expect(await one("select busy_at < now() - interval '13 minutes' as old, checking_at from google_accounts")).toEqual({ old: true, checking_at: null });
  expect(await times(day(5))).toEqual([]);
});

it('still takes out what was cancelled just before Google was disconnected, and then forgets the key', async () => {
  await clean();
  const [gone, stays] = [await make(`${day(5)}T10:00:00Z`), await make(`${day(5)}T11:00:00Z`)];
  await run();
  await cancel(gone);
  await as(a, (tx) => tx.delete(googleAccounts));
  trouble = 'down';
  await run();
  expect(await leftovers()).toBe(2);
  trouble = null;
  await pg.query('update calendar_leftovers set next_at = now()');
  await run();
  expect([first.get(key(gone))!.status, first.get(key(stays))!.status, await leftovers()]).toEqual(['cancelled', 'confirmed', 1]);
  // The other is still theirs, and is remembered: cancelled a day later it comes out as well.
  await pg.query("update calendar_leftovers set created_at = now() - interval '1 day'");
  await run();
  await cancel(stays);
  await run();
  expect([first.get(key(stays))!.status, await leftovers()]).toEqual(['cancelled', 0]);
});

it('takes a meeting out of the first calendar also when another is connected a while later, and forgets what is over', async () => {
  await clean();
  const [moves, over] = [await make(`${day(5)}T10:00:00Z`), await make(`${day(5)}T11:00:00Z`)];
  await run();
  await as(a, (tx) => tx.delete(googleAccounts));
  await run();
  await pg.query("update bookings set starts_at = now() - interval '2 hours', ends_at = now() - interval '1 hour' where id = $1", [over]);
  await connect(a, 'other@g.test', 'refresh-2');
  await run();
  await run();
  expect([first.get(key(moves))!.status, second.get(key(moves))!.status, first.get(key(over))!.status, await leftovers()]).toEqual(['cancelled', 'confirmed', 'confirmed', 0]);
});

it.each(['refused', 'expired'])('gives a meeting a link of its own when the old event cannot be taken out: %s', async (how) => {
  await clean();
  const id = await make(`${day(5)}T10:00:00Z`);
  await run();
  await as(a, (tx) => tx.delete(googleAccounts));
  const link = async () => (await one<{ meet_url: string | null }>(`select meet_url from bookings where id = '${id}'`)).meet_url;
  const old = await link();
  expect(old).not.toBeNull();
  await connect(a, 'other@g.test', 'refresh-2');
  if (how === 'expired') {
    await pg.query("update calendar_leftovers set created_at = now() - interval '49 hours'");
    await pg.query('select channel_event_sweep()'); // the worker does this also without Google
  } else {
    const [l] = (await pg.query<{ lease: number; account_id: string }>('select * from calendar_leftover_claim(10)')).rows;
    await pg.query("select calendar_leftover_done($1, $2, $3, 'refused')", [id, l!.account_id, l!.lease]);
  }
  expect([await link(), await leftovers()]).toEqual([null, 0]);
  await due();
  await run();
  expect([await link(), second.get(key(id))!.status]).toEqual(['https://meet.google.com/abc-defg-hij', 'confirmed']);
});

it('keeps the link of a meeting whose old event stays, and of one that is someone else’s', async () => {
  await clean();
  const [stays, passed] = [await make(`${day(5)}T10:00:00Z`), await make(`${day(5)}T11:00:00Z`)];
  await run();
  // Passed on and written by the new host while the old event still has to come out.
  await pg.query('update bookings set owner_id = null where id = $1', [passed]);
  await pg.query("update bookings set meet_url = 'https://meet.google.com/new-host' where id = $1", [passed]);
  await as(a, (tx) => tx.delete(googleAccounts));
  await run();
  await pg.query("update calendar_leftovers set created_at = now() - interval '49 hours'");
  await run();
  expect(await leftovers()).toBe(0);
  expect(await one<{ n: number }>('select count(*)::int as n from bookings where meet_url is not null')).toEqual({ n: 2 });
  expect(first.get(key(stays))!.status).toBe('confirmed');
});

it('asks before every request, and disconnecting hears of the one that is out', async () => {
  await clean();
  const id = await make(`${day(5)}T10:00:00Z`);
  await run();
  await pg.query("update calendar_events set due = true, next_at = now() - interval '1 second'");
  const out = () => as(a, async (tx) => ((await tx.execute(sql`select * from webhook_calls_out(null, null)`)) as unknown as { rows: unknown[] }).rows.length);
  // Google forgot the first token, and the calendar goes while a new one is fetched.
  const asked: string[] = [];
  const seen: number[] = [];
  const slow = (async (input: string, init: RequestInit) => {
    if (String(input).includes('/calendars/')) {
      asked.push(init.method!);
      await as(a, (tx) => tx.delete(googleAccounts));
      seen.push(await out());
      return new Response('{}', { status: 401 });
    }
    return google(input, init);
  }) as typeof fetch;
  await runCalendar(db, setup, KEY, slow);
  expect(asked).toEqual(['PATCH']); // not once more with the new token
  expect(seen).toEqual([1]);
  expect([await out(), first.get(key(id))!.status]).toEqual([0, 'confirmed']);
});

it('gives up what is left when Google refuses the key, and after two days', async () => {
  await clean();
  const ids = [await make(`${day(5)}T10:00:00Z`), await make(`${day(5)}T11:00:00Z`)];
  await run();
  for (const id of ids) await cancel(id);
  await as(a, (tx) => tx.delete(googleAccounts));
  expect(await leftovers()).toBe(2);
  await pg.query("update calendar_leftovers set next_at = now() + interval '1 hour', created_at = now() - interval '49 hours' where booking_id = $1", [ids[0]]);
  trouble = 'revoked';
  await run();
  expect(await leftovers()).toBe(0);
  trouble = null;
});

it('moves the meetings to another account, with a link of its own', async () => {
  await clean();
  const id = await make(`${day(5)}T10:00:00Z`);
  await run();
  const link = async () => (await one<{ meet_url: string | null }>(`select meet_url from bookings where id = '${id}'`)).meet_url;
  expect(await link()).not.toBeNull();
  await as(a, (tx) => tx.delete(googleAccounts));
  await connect(a, 'other@g.test', 'refresh-2');
  await run();
  expect(first.get(key(id))!.status).toBe('cancelled');
  // Written with the old link at first; that died with the old event, so it is written again.
  expect([await link(), await leftovers()]).toEqual([null, 0]);
  await run();
  expect(second.get(key(id))).toMatchObject({ status: 'confirmed', location: '' });
  expect(await link()).toBe('https://meet.google.com/abc-defg-hij');
});

it('writes a meeting again when the same account comes back while it was being taken out', async () => {
  await clean();
  const id = await make(`${day(5)}T10:00:00Z`);
  await run();
  await as(a, (tx) => tx.delete(googleAccounts));
  // Someone else's for a moment, and then theirs again, in the same calendar.
  await pg.query('update bookings set owner_id = null where id = $1', [id]);
  const slow = (async (input: string, init: RequestInit) => {
    if (init.method === 'DELETE') { await pg.query('update bookings set owner_id = $1 where id = $2', [a.ownerId, id]); await connect(); }
    return google(input, init);
  }) as typeof fetch;
  await runCalendar(db, setup, KEY, slow);
  expect(first.get(key(id))!.status).toBe('cancelled');
  await run();
  expect([first.get(key(id))!.status, await leftovers()]).toEqual(['confirmed', 0]);
});

it('takes meetings out of the calendar of someone who left', async () => {
  await clean();
  const who = newId();
  await pg.query("insert into users (id, email, name) values ($1, 'leaver@alpha.test', 'L')", [who]);
  await pg.query("insert into memberships (id, workspace_id, user_id, role) values ($1, $2, $3, 'member')", [newId(), a.workspaceId, who]);
  await connect({ ...a, ownerId: who }, 'leaver@g.test', 'refresh-2');
  const id = await make(`${day(5)}T10:00:00Z`);
  await pg.query('update bookings set owner_id = $1 where id = $2', [who, id]);
  await run();
  expect(second.get(key(id, who))!.status).toBe('confirmed');
  await pg.query('delete from memberships where user_id = $1', [who]);
  await run();
  expect([second.get(key(id, who))!.status, first.get(key(id))!.status, await leftovers()]).toEqual(['cancelled', 'confirmed', 0]);
});

it('leaves the meeting of the host of now alone when both share a calendar', async () => {
  await clean();
  const who = newId();
  await pg.query("insert into users (id, email, name) values ($1, 'shares@alpha.test', 'S')", [who]);
  await pg.query("insert into memberships (id, workspace_id, user_id, role) values ($1, $2, $3, 'member')", [newId(), a.workspaceId, who]);
  await connect({ ...a, ownerId: who }, 'me@g.test', 'refresh-1');
  const [gone, on] = [await make(`${day(5)}T10:00:00Z`), await make(`${day(5)}T11:00:00Z`)];
  await run();
  // One after its host disconnected, one while both are connected. The new host's is written first.
  await pg.query('update bookings set owner_id = $1 where id = $2', [who, on]);
  await run();
  expect([first.get(key(on))!.status, first.get(key(on, who))!.status]).toEqual(['cancelled', 'confirmed']);
  await as(a, (tx) => tx.delete(googleAccounts));
  await pg.query("update calendar_leftovers set next_at = now() + interval '1 hour'");
  await pg.query('update bookings set owner_id = $1 where id = $2', [who, gone]);
  await run();
  expect([first.get(key(gone))!.status, first.get(key(gone, who))!.status]).toEqual(['confirmed', 'confirmed']);
  await pg.query('update calendar_leftovers set next_at = now()');
  await run();
  expect([first.get(key(gone))!.status, first.get(key(gone, who))!.status, await leftovers()]).toEqual(['cancelled', 'confirmed', 0]);
  await pg.query('delete from memberships where user_id = $1', [who]);
});

it('asks before every request, and cuts off one that goes on when the account is gone', async () => {
  const sealed = { id: newId(), refresh_token: sealCredential(KEY, 'x', 'y') };
  const at = { ...sealed, refresh_token: sealCredential(KEY, googleOwner(sealed.id), 'refresh-1') };
  let calls = 0;
  const counting = ((input: string, init: RequestInit) => { calls++; return google(input, init); }) as typeof fetch;
  await expect(googleBusy(setup, KEY, { ...at, still: async () => false }, new Date(Date.now() + 86_400_000), counting)).rejects.toBeInstanceOf(Disconnected);
  expect(calls).toBe(0); // not even for a new token
  let there = true;
  const slow = ((input: string, init: RequestInit) => {
    if (input.includes('oauth2')) return google(input, init);
    there = false;
    return new Promise((_, no) => { init.signal!.addEventListener('abort', () => no(new Error('cut off'))); });
  }) as typeof fetch;
  const began = Date.now();
  await expect(googleCall(setup, KEY, { ...at, still: async () => there }, 'GET', 'https://gmail.googleapis.com/x', undefined, slow, 60_000)).rejects.toMatchObject({ unsure: true });
  expect(Date.now() - began).toBeLessThan(9_000);
}, 20_000);

it('notes a reading of busy times until it ends, and stops it when the calendar goes', async () => {
  await clean();
  await read([]);
  await pg.query("update google_accounts set busy_at = now() - interval '1 hour', checking_at = null");
  const due = async () => (await visitor<{ id: string; claim: string }>(sql`select * from calendar_due(${page}::uuid, 60)`))[0]!;
  const still = async (d: { id: string; claim: string }) => (await visitor<{ ok: boolean }>(sql`select calendar_due_still(${d.id}::uuid, ${d.claim}) as ok`))[0]!.ok;
  const out = async () => (await pg.query<{ claim: string }>("select claim from account_calls where kind = 'busy'")).rows.map((r) => r.claim);
  const slow = await due();
  expect([await still(slow), await still(slow), await out()]).toEqual([true, true, [slow.claim]]);
  await pg.query("update google_accounts set checking_at = now() - interval '11 seconds'");
  const quick = await due();
  expect([await still(slow), await still(quick)]).toEqual([false, true]);
  // The slow one ends without an answer, and leaves the note of the other.
  await visitor(sql`select calendar_read(${slow.id}::uuid, ${slow.claim}, now(), null)`);
  expect(await out()).toEqual([quick.claim]);
  await as(a, (tx) => tx.delete(googleAccounts));
  expect(await still(quick)).toBe(false);
  expect((await as(a, (tx) => tx.execute(sql`select * from webhook_calls_out(null, null)`)) as unknown as { rows: unknown[] }).rows).toHaveLength(1);
  await visitor(sql`select calendar_read(${quick.id}::uuid, ${quick.claim}, now(), null)`);
  expect(await out()).toEqual([]);
});

it('stops a write that was in hand when the calendar went, but still takes out what a turned off one holds', async () => {
  await clean();
  const [id, off] = [await make(`${day(5)}T10:00:00Z`), await make(`${day(5)}T11:00:00Z`)];
  const claim = async () => (await pg.query<{ booking_id: string; lease: number; wanted: boolean }>('select * from calendar_claim(10)')).rows;
  const still = async (l: { booking_id: string; lease: number; wanted: boolean }) => (await pg.query<{ ok: boolean }>('select calendar_still($1, $2, $3, $4) as ok', [l.booking_id, account, l.lease, l.wanted])).rows[0]!.ok;
  const taken = (await claim()).find((t) => t.booking_id === id)!;
  expect(await still(taken)).toBe(true);
  await pg.query('update google_accounts set mail = true, calendar = false');
  expect(await still(taken)).toBe(false);
  await pg.query('update google_accounts set calendar = true');
  await due();
  await run();
  await pg.query('update google_accounts set calendar = false');
  await cancel(off);
  await run();
  expect([first.get(key(off))!.status, first.get(key(id))!.status]).toEqual(['cancelled', 'confirmed']);
  await as(a, (tx) => tx.delete(googleAccounts));
  expect(await still(taken)).toBe(false);
});

it('refuses rows that cannot be right', async () => {
  await clean();
  const id = await make(`${day(5)}T10:00:00Z`);
  const no = (q: string, rule: string) => expect(pg.query(q), q).rejects.toMatchObject({ constraint: rule });
  await no("update google_accounts set email = 'ab'", 'google_accounts_email_check');
  await no(`update google_accounts set email = repeat('a', 255)`, 'google_accounts_email_check');
  for (const n of [28, 2101]) await no(`update google_accounts set refresh_token = decode(repeat('00', ${n}), 'hex')`, 'google_accounts_refresh_token_check');
  for (const n of [29, 2100]) await pg.query(`update google_accounts set refresh_token = decode(repeat('00', ${n}), 'hex')`);
  await no('insert into calendar_busy (workspace_id, account_id, starts_at, ends_at) select workspace_id, id, now(), now() from google_accounts', 'ck_calendar_busy_span');
  await no('update calendar_events set lease = -1', 'calendar_events_lease_check');
  await no('update calendar_events set tries = -1', 'calendar_events_tries_check');
  for (const url of ['http://meet.google.com/x', 'https://meet.google.com.evil.test/x', `https://meet.google.com/${'x'.repeat(300)}`]) await no(`update bookings set meet_url = '${url}' where id = '${id}'`, 'bookings_meet_url_check');
  await pg.query("update bookings set meet_url = 'https://meet.google.com/abc' where id = $1", [id]);
  const left = (over: string) => `insert into calendar_leftovers (workspace_id, booking_id, account_id, user_id, email, refresh_token, meet_url, lease) select x.workspace_id, x.booking_id, x.account_id, x.user_id, x.email, x.refresh_token, x.meet_url, x.lease
    from (select jsonb_populate_record(null::calendar_leftovers, jsonb_build_object('workspace_id', b.workspace_id, 'booking_id', b.id, 'account_id', g.id, 'user_id', g.user_id, 'email', 'a@b.c', 'refresh_token', '\\x' || repeat('00', 29), 'lease', 0) || '${over}'::jsonb) as r
      from bookings b, google_accounts g) s, lateral (select (s.r).*) x`;
  await no(left('{"email":"ab"}'), 'calendar_leftovers_email_check');
  await no(left('{"refresh_token":"\\\\x00"}'), 'calendar_leftovers_refresh_token_check');
  await no(left('{"meet_url":"https://x.test"}'), 'calendar_leftovers_meet_url_check');
  await no(left('{"lease":-1}'), 'calendar_leftovers_lease_check');
  await no(left(`{"workspace_id":"${b.workspaceId}"}`), 'fk_calendar_leftovers_booking');
  await pg.query(left('{}'));
  await expect(as(a, (tx) => tx.execute(sql`select 1 from calendar_leftovers`))).rejects.toThrow();
});
