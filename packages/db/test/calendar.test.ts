import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { beforeAll, expect, it, vi } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { bookingPages, googleAccounts } from '../src/schema.js';
import { newId } from '../src/ids.js';
import { withTenant, withoutTenant, type Db } from '../src/tenant.js';
import { sealCredential } from '../src/razorpay.js';
import { googleBusy, googleConsentUrl, googleExchange, googleOwner, GoogleRefused, googleSetup, runCalendar } from '../src/google.js';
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
const read = async (busy: [string, string][], claim?: string) => {
  if (!claim) await pg.query('update google_accounts set checking_at = now()');
  const now = claim ?? (await pg.query<{ at: string }>('select checking_at::text as at from google_accounts')).rows[0]!.at;
  await visitor(sql`select calendar_read(${account}::uuid, ${now}, ${JSON.stringify(busy)}::jsonb)`);
};
const connect = async (w = a) => {
  const id = newId();
  await as(w, (tx) => tx.execute(sql`insert into google_accounts (id, workspace_id, user_id, email, refresh_token) values (${id}, ${w.workspaceId}, ${w.ownerId}, 'me@g.test', ${sealCredential(KEY, googleOwner(id), 'refresh-1')})`));
  return id;
};
const json = (status: number, body?: object) => new Response(body && JSON.stringify(body), { status });

/** Google as its documents describe it, holding the events in memory. */
const events = new Map<string, Record<string, unknown>>();
let trouble: 'revoked' | 'down' | null = null;
let pending = false;
const asked: string[] = [];
const google = (async (input: string, init: RequestInit) => {
  const url = new URL(input);
  if (url.host === 'oauth2.googleapis.com') return trouble === 'revoked' ? json(400, { error: 'invalid_grant' }) : json(200, { access_token: 'at', expires_in: 3599 });
  if (trouble === 'down') return json(503, {});
  expect((init.headers as Record<string, string>).authorization).toBe('Bearer at');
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
  const busy = await googleBusy(setup, KEY, found!, new Date(found!.until), google);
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
  const key = id.replaceAll('-', '');
  const open = async () => (await visitor<{ b: { location: string | null; meetSoon: boolean } }>(sql`select booking_open(${id}::uuid) as b`))[0]!.b;
  expect(await open()).toMatchObject({ location: null, meetSoon: true });
  pending = true;
  await pg.query(`update bookings set name = 'Vera https://evil.test' where id = $1`, [id]);
  expect(await run()).toBe(1);
  // Google sends this to an address a visitor typed: nothing they wrote but their name, and no link in that.
  expect(events.get(key)).not.toHaveProperty('description');
  expect(events.get(key)).toMatchObject({ summary: 'Call: Vera https: evil. test', attendees: [{ email: 'v@x.test', displayName: 'Vera https: evil. test' }], start: { dateTime: `${d}T10:00:00.000Z` } });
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
  expect(events.get(key)).toMatchObject({ start: { dateTime: `${d}T12:00:00.000Z` } });
  await change(null);
  expect(await run()).toBe(1);
  expect(events.get(key)!.status).toBe('cancelled');
  expect(await run()).toBe(0);
});

it('never makes a second event when an answer was lost', async () => {
  const id = await make(`${day(6)}T10:00:00Z`);
  events.set(id.replaceAll('-', ''), { status: 'confirmed' });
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
  expect(events.get(id.replaceAll('-', ''))!.status).toBe('cancelled');
});

it('looks once more when a slow try ends after a later one', async () => {
  const id = await make(`${day(7)}T11:00:00Z`);
  const key = id.replaceAll('-', '');
  const slow = (async (input: string, init: RequestInit) => {
    if (init.method === 'POST' && input.includes('/events')) {
      await visitor(sql`select booking_change(${id}::uuid, null, null)`);
      await run(); // finds nothing to take out
    }
    return google(input, init);
  }) as typeof fetch;
  await runCalendar(db, setup, KEY, slow);
  expect(events.get(key)!.status).toBe('confirmed');
  expect(await run()).toBe(1);
  expect(events.get(key)!.status).toBe('cancelled');
});

it('puts nothing in the calendar once its turn is over', async () => {
  const key = (await make(`${day(7)}T12:00:00Z`)).replaceAll('-', '');
  const clock = vi.spyOn(Date, 'now');
  const start = Date.now();
  let n = 0;
  clock.mockImplementation(() => start + n++ * 90_000);
  try { await run(); } finally { clock.mockRestore(); }
  expect(events.has(key)).toBe(false);
  await due();
  await run();
  expect(events.get(key)!.status).toBe('confirmed');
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
  await expect(googleBusy(setup, KEY, sealed, new Date(Date.now() + 86_400_000), google)).rejects.toBeInstanceOf(GoogleRefused);
  // Sealed with a server key we no longer have: only connecting again helps.
  await expect(googleBusy(setup, Buffer.alloc(32, 9), sealed, new Date(Date.now() + 86_400_000), google)).rejects.toBeInstanceOf(GoogleRefused);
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
