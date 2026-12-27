import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { newId } from '@c2b/db';
import type { BookingPage, NotificationList } from '@c2b/schemas';
import { testApp } from './helpers.js';

let pg: PGlite;
let app: NestFastifyApplication;
let ip = 0;
const call = (method: 'GET' | 'POST' | 'DELETE', url: string, body?: object, token = owner) =>
  app.inject({ method, url, payload: body, remoteAddress: `10.58.0.${(++ip % 250) + 1}`, headers: token ? { authorization: `Bearer ${token}` } : {} });
const PASSWORD = 'long enough pass';
let owner = '';
let other = '';
let viewer = '';
const signUp = async (name: string) => (await call('POST', '/v1/auth/sign-up', { name, email: `${name}@cal.test`, password: PASSWORD, workspaceName: `${name} Studio` }, '')).json().token as string;
const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);

let scope = 'openid email https://www.googleapis.com/auth/calendar.freebusy https://www.googleapis.com/auth/calendar.events.owned';
let revoked = false;
let busyAsked = 0;
const forms: Record<string, string>[] = [];
const google = async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input);
  const form = Object.fromEntries(new URLSearchParams(String(init?.body ?? '')));
  const json = (status: number, body: object) => new Response(JSON.stringify(body), { status });
  if (url.endsWith('/revoke')) { forms.push({ revoke: form.token! }); return json(200, {}); }
  if (url.endsWith('/token')) {
    forms.push(form);
    if (form.grant_type === 'refresh_token') return revoked ? json(400, { error: 'invalid_grant' }) : json(200, { access_token: 'at', expires_in: 0 });
    return json(200, { access_token: 'at', refresh_token: 'rt', scope, id_token: `h.${Buffer.from(JSON.stringify({ aud: 'client', email: 'host@g.test' })).toString('base64url')}.s` });
  }
  busyAsked++;
  return json(200, { calendars: { primary: { busy: [{ start: `${day(3)}T00:00:00Z`, end: `${day(4)}T00:00:00Z` }] } } });
};
const start = async (token = owner) => new URL((await call('POST', '/v1/google/start', { calendar: true, mail: false }, token)).json().url).searchParams;

beforeAll(async () => {
  vi.stubEnv('GOOGLE_CLIENT_ID', 'client');
  vi.stubEnv('GOOGLE_CLIENT_SECRET', 'secret');
  vi.stubGlobal('fetch', google);
  ({ app, pg } = await testApp());
  owner = await signUp('host');
  other = await signUp('elsewhere');
  const { inviteUrl } = (await call('POST', '/v1/invitations', { email: 'viewer@cal.test', role: 'viewer' })).json();
  viewer = (await call('POST', '/v1/invitations/accept-new', { token: inviteUrl.split('#')[1], name: 'Viewer', password: PASSWORD }, '')).json().token;
});
afterAll(async () => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); await app?.close(); });

it('connects only in the session that started it', async () => {
  expect((await call('POST', '/v1/google/start', { calendar: true, mail: false }, '')).statusCode).toBe(401);
  expect((await call('POST', '/v1/google/start', { calendar: true, mail: false }, viewer)).statusCode).toBe(403);
  const asked = await start();
  expect(asked.get('redirect_uri')).toBe('http://localhost:3000/settings/google');
  const state = asked.get('state')!;
  const finish = (body: object, token = owner) => call('POST', '/v1/google/finish', body, token);
  expect((await finish({ code: 'c', state }, other)).json().error.code).toBe('google_stale');
  expect((await finish({ code: 'c', state: 'x' })).statusCode).toBe(400);
  expect((await finish({ code: 'c', state, role: 'owner' })).statusCode).toBe(400);
  const all = scope;
  scope = 'openid email';
  expect((await finish({ code: 'c', state })).json().error.code).toBe('google_scopes');
  // Revoking one ends all this person allowed us, also from another workspace.
  expect(forms.filter((f) => 'revoke' in f)).toEqual([]);
  scope = all;
  const res = await finish({ code: 'c', state });
  expect([res.statusCode, res.json().account]).toEqual([200, { email: 'host@g.test', broken: false, connectedAt: expect.any(String), calendar: true, mail: false, mailAll: false, mailAt: null, reading: false }]);
  expect(forms.at(-1)).toMatchObject({ grant_type: 'authorization_code', code: 'c', code_verifier: expect.stringMatching(/^[\w-]{43}$/) });
  expect(res.body).not.toContain('rt"');
  expect((await call('GET', '/v1/google', undefined, other)).json()).toEqual({ account: null });
  expect((await call('GET', '/v1/google', undefined, viewer)).statusCode).toBe(403);
  expect((await call('POST', '/v1/google/finish', { code: 'c', state }, viewer)).statusCode).toBe(403);
  expect((await call('DELETE', '/v1/google', undefined, viewer)).statusCode).toBe(403);
  expect((await call('GET', '/v1/features', undefined, '')).json().google).toBe(true);
});

it('closes booking pages when the calendar is busy or cannot be read', async () => {
  const page = (await call('POST', '/v1/booking-pages', { id: newId(), name: 'Call' })).json() as BookingPage;
  const times = async (from = 1, to = 20) => ((await call('GET', `/v1/public-bookings/pages/${page.id}/times?from=${day(from)}&to=${day(to)}`, undefined, '')).json() as { times: string[] }).times;
  const free = await times();
  expect(free.length).toBeGreaterThan(20);
  expect(free.some((t) => t.startsWith(day(3)))).toBe(false);
  await times();
  expect(busyAsked).toBe(1); // known well enough for a minute
});

it('says when Google no longer lets us in, and goes on without it once disconnected', async () => {
  // A second workspace, so its calendar is read for the first time.
  revoked = false;
  const state = (await start(other)).get('state')!;
  await call('POST', '/v1/google/finish', { code: 'c', state }, other);
  revoked = true;
  const page = (await call('POST', '/v1/booking-pages', { id: newId(), name: 'Call' }, other)).json() as BookingPage;
  const times = async () => (await call('GET', `/v1/public-bookings/pages/${page.id}/times?from=${day(1)}&to=${day(12)}`, undefined, '')).json().times as string[];
  expect(await times()).toEqual([]);
  expect((await call('GET', '/v1/google', undefined, other)).json().account.broken).toBe(true);
  expect(((await call('GET', '/v1/notifications?all=1', undefined, other)).json() as NotificationList).items).toMatchObject([{ kind: 'google_broken' }]);
  // A call to Google that is out at that moment is waited for before the answer.
  const [g] = (await pg.query<{ id: string; workspace_id: string }>('select id, workspace_id from google_accounts where broken')).rows;
  await pg.query("insert into account_calls (workspace_id, account_id, item_id, kind, claim, until) values ($1, $2, gen_random_uuid(), 'calendar', '1', now() + interval '20 seconds')", [g!.workspace_id, g!.id]);
  let answered = false;
  const gone = call('DELETE', '/v1/google', undefined, other).then((r) => { answered = true; return r.statusCode; });
  await new Promise((done) => setTimeout(done, 1200));
  expect(answered).toBe(false);
  await pg.query('delete from account_calls');
  expect(await gone).toBe(204);
  expect((await times()).length).toBeGreaterThan(20);
});
