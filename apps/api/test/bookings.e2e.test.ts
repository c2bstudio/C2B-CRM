import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { newId } from '@c2b/db';
import type { Booking, BookingList, BookingPage, BookingReceipt, NotificationList, PublicBookingPage, TaskPage } from '@c2b/schemas';
import { testApp } from './helpers.js';

let app: NestFastifyApplication;
let ip = 0;
const call = (method: 'GET' | 'POST' | 'PATCH', url: string, body?: object, token = owner) =>
  app.inject({ method, url, payload: body, remoteAddress: `10.48.${Math.floor(++ip / 250)}.${(ip % 250) + 1}`, headers: token ? { authorization: `Bearer ${token}` } : {} });
const PASSWORD = 'long enough pass';
let owner = '';
let other = '';
let viewer = '';
let page: BookingPage;
const signUp = async (name: string) => (await call('POST', '/v1/auth/sign-up', { name, email: `${name}@meet.test`, password: PASSWORD, workspaceName: `${name} Studio` }, '')).json().token as string;
const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
const free = async () => (await call('GET', `/v1/public-bookings/pages/${page.id}/times?from=${day(2)}&to=${day(12)}`, undefined, '')).json().times as string[];
const open = async () => (await call('GET', `/v1/public-bookings/pages/${page.id}`, undefined, '')).json() as PublicBookingPage;
/** As a person would: a few seconds after the page opened. */
async function book(over: object = {}) {
  const { started } = await open();
  vi.setSystemTime(Date.now() + 3000);
  return call('POST', `/v1/public-bookings/pages/${page.id}`, { id: newId(), started, name: 'Vera Visitor', email: 'vera@client.test', phone: '+91 98765 43210', answers: ['A shop'], timeZone: 'Europe/London', ...over }, '');
}

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() - 60_000 });
  ({ app } = await testApp());
  owner = await signUp('host');
  other = await signUp('elsewhere');
  const { inviteUrl } = (await call('POST', '/v1/invitations', { email: 'viewer@meet.test', role: 'viewer' })).json();
  viewer = (await call('POST', '/v1/invitations/accept-new', { token: inviteUrl.split('#')[1], name: 'Viewer', password: PASSWORD }, '')).json().token;
  const id = newId();
  const made = await call('POST', '/v1/booking-pages', { id, name: 'Intro call' });
  expect(made.statusCode).toBe(201);
  expect((await call('POST', '/v1/booking-pages', { id, name: 'Intro call' })).statusCode).toBe(200);
  expect((await call('POST', '/v1/booking-pages', { id, name: 'Another' })).statusCode).toBe(409);
  page = made.json();
});
afterAll(async () => { vi.useRealTimers(); await app?.close(); });

it('is set up by owners and admins', async () => {
  const make = (body: object, token = owner) => call('POST', '/v1/booking-pages', body, token).then((r) => r.statusCode);
  expect([await make({ id: newId(), name: 'Mine' }, viewer), await make({ id: newId(), name: ' ' }), await make({ id: 'x', name: 'Bad id' }), await make({ id: newId(), name: 'Extra', ownerId: newId() })]).toEqual([403, 400, 400, 400]);
  const one = await call('GET', `/v1/booking-pages/${page.id}`, undefined, viewer);
  expect([one.statusCode, one.json()]).toEqual([200, page]);
  const change = { expectedRevision: page.revision, questions: [{ label: 'What do you do?', required: true }], location: 'https://meet.example.com/room', description: '' };
  expect((await call('PATCH', `/v1/booking-pages/${page.id}`, change, viewer)).statusCode).toBe(403);
  expect((await call('PATCH', `/v1/booking-pages/${page.id}`, change, other)).statusCode).toBe(404);
  expect((await call('GET', `/v1/booking-pages/${page.id}`, undefined, other)).statusCode).toBe(404);
  const res = await call('PATCH', `/v1/booking-pages/${page.id}`, change);
  expect([res.statusCode, res.json().description, res.json().revision]).toEqual([200, null, page.revision + 1]);
  expect((await call('PATCH', `/v1/booking-pages/${page.id}`, change)).json().error.code).toBe('stale');
  page = res.json();
  // Two people save what they both had open: one gets through, the other is told.
  const both = await Promise.all(['One', 'Two'].map((name) => call('PATCH', `/v1/booking-pages/${page.id}`, { expectedRevision: page.revision, name })));
  expect(both.map((r) => r.statusCode).sort()).toEqual([200, 409]);
  expect(both.find((r) => r.statusCode === 409)!.json().error.code).toBe('stale');
  page = (await call('PATCH', `/v1/booking-pages/${page.id}`, { expectedRevision: page.revision + 1, name: 'Intro call' })).json();
  // The same request again, after the page was renamed, is still the same page.
  const renamed = await call('PATCH', `/v1/booking-pages/${page.id}`, { expectedRevision: page.revision, name: 'First call' });
  expect((await call('POST', '/v1/booking-pages', { id: page.id, name: 'Intro call' })).json().name).toBe('First call');
  expect((await call('POST', '/v1/booking-pages', { id: page.id, name: 'First call' })).json().error.code).toBe('id_taken');
  page = (await call('PATCH', `/v1/booking-pages/${page.id}`, { expectedRevision: renamed.json().revision, name: 'Intro call' })).json();
  const bad = (part: object) => call('PATCH', `/v1/booking-pages/${page.id}`, { expectedRevision: page.revision, ...part }).then((r) => r.statusCode);
  expect([await bad({ hours: [[[600, 500]], [], [], [], [], [], []] }), await bad({ hours: [[[600, 700], [650, 800]], [], [], [], [], [], []] }), await bad({ timeZone: 'Mars/Base' }), await bad({ ownerId: newId() }), await bad({ durationMin: 2 })])
    .toEqual([400, 400, 400, 400, 400]);
  expect(((await call('GET', '/v1/booking-pages', undefined, viewer)).json() as BookingPage[]).map((p) => p.name)).toEqual(['Intro call']);
});

it('lets a visitor book, move and cancel', async () => {
  const [first, second] = await free();
  const id = newId();
  const res = await book({ id, startsAt: first });
  expect(res.statusCode).toBe(200);
  const receipt = res.json() as BookingReceipt;
  expect(receipt).toMatchObject({ id, startsAt: first, status: 'booked', location: 'https://meet.example.com/room', host: 'host' });
  expect((await book({ id, startsAt: first })).json().id).toBe(id);
  expect((await book({ id, startsAt: first, phone: '+91 90000 00000' })).json().error.code).toBe('id_taken');
  expect((await book({ id, startsAt: first, answers: ['Something else'] })).json().error.code).toBe('id_taken');
  expect((await book({ startsAt: first })).json().error.code).toBe('time_taken');
  expect(await free()).not.toContain(first);

  const list = (await call('GET', '/v1/bookings')).json() as BookingList;
  expect(list.items).toMatchObject([{ id, name: 'Vera Visitor', answers: [{ question: 'What do you do?', answer: 'A shop' }], link: { entity: 'lead' } }]);
  expect(((await call('GET', '/v1/tasks')).json() as TaskPage).items.map((t) => t.title)).toEqual(['Meeting with Vera Visitor']);
  expect(((await call('GET', '/v1/notifications?all=1')).json() as NotificationList).items).toMatchObject([{ kind: 'booking_new', booking: { id, name: 'Vera Visitor' } }]);

  const { token } = receipt;
  const act = (what: string, body: object) => call('POST', `/v1/public-bookings/${what}`, body, '');
  expect((await act('open', { id, token: 'wrong' })).statusCode).toBe(404);
  const bad = [['open', {}], ['open', { id: 'x', token }], ['open', { id, token, more: 1 }], ['move', { id, token }], ['move', { id, token, startsAt: 'soon' }], ['cancel', { id }], ['cancel', { id, token, startsAt: second }]] as const;
  for (const [what, body] of bad) expect((await act(what, body)).statusCode, `${what} ${JSON.stringify(body)}`).toBe(400);
  expect((await act('cancel', { id, token: `${token.slice(0, -2)}AA` })).statusCode).toBe(404);
  expect((await act('open', { id, token })).json().startsAt).toBe(first);
  expect((await act('move', { id, token, startsAt: second })).json().startsAt).toBe(second);
  expect(await free()).toContain(first);
  expect((await act('cancel', { id, token })).json().status).toBe('cancelled');
  expect((await act('move', { id, token, startsAt: first })).json().error.code).toBe('over');
  expect(((await call('GET', '/v1/bookings?when=past')).json() as BookingList).items).toMatchObject([{ id, status: 'cancelled', cancelledBy: 'visitor' }]);
  expect(((await call('GET', '/v1/tasks')).json() as TaskPage).items).toEqual([]);
});

it('refuses bots, missing answers and closed pages', async () => {
  const [first] = await free();
  expect((await book({ startsAt: first, homepage: 'spam' })).statusCode).toBe(400);
  expect((await book({ startsAt: first, started: '1700000000000.AAAA' })).json().error.code).toBe('form_stale');
  expect((await book({ startsAt: first, answers: [' '] })).json().error).toMatchObject({ code: 'invalid_answer', field: 'q0' });
  expect((await book({ startsAt: first, answers: [] })).json().error.code).toBe('form_stale');
  expect((await book({ startsAt: first, email: 'no' })).statusCode).toBe(400);
  expect((await book({ startsAt: 'soon' })).statusCode).toBe(400);
  expect((await call('GET', `/v1/public-bookings/pages/${newId()}`, undefined, '')).json().error.code).toBe('page_closed');
  expect((await call('GET', `/v1/public-bookings/pages/${page.id}/times?from=${day(1)}&to=x`, undefined, '')).statusCode).toBe(400);
});

it('gives a time to one of two visitors at once, and notices questions changed since', async () => {
  const [first] = await free();
  const { started } = await open();
  vi.setSystemTime(Date.now() + 3000);
  const both = await Promise.all(['one', 'two'].map((n) => book({ startsAt: first, email: `${n}@race.test` })));
  expect(both.map((r) => r.statusCode).sort()).toEqual([200, 409]);
  const change = await call('PATCH', `/v1/booking-pages/${page.id}`, { expectedRevision: page.revision, questions: [{ label: 'Your budget?', required: true }] });
  page = change.json();
  expect((await book({ started, startsAt: (await free())[0] })).json().error.code).toBe('form_stale');
  // The one that got through is still answered, though its questions are gone.
  const won = both.find((r) => r.statusCode === 200)!.json() as BookingReceipt;
  expect((await book({ id: won.id, started, startsAt: first, email: both[0]!.statusCode === 200 ? 'one@race.test' : 'two@race.test' })).json().id).toBe(won.id);
});

it('lets the team cancel, once and from what they see', async () => {
  const { id } = (await book({ startsAt: (await free())[0] })).json() as BookingReceipt;
  const set = (body: object, token = owner) => call('PATCH', `/v1/bookings/${id}`, body, token);
  expect((await set({ status: 'cancelled', expectedRevision: 0 }, viewer)).statusCode).toBe(403);
  expect((await set({ status: 'cancelled', expectedRevision: 0 }, other)).statusCode).toBe(404);
  expect((await set({ status: 'cancelled', expectedRevision: 5 })).json().error.code).toBe('stale');
  expect((await set({ status: 'no_show', expectedRevision: 0 })).json().error.code).toBe('wrong_state');
  expect((await set({ status: 'cancelled', expectedRevision: 0 })).json() as Booking).toMatchObject({ status: 'cancelled', cancelledBy: 'team' });
  expect((await set({ status: 'cancelled', expectedRevision: 0 })).statusCode).toBe(200);
  expect((await call('PATCH', `/v1/booking-pages/${page.id}`, { expectedRevision: page.revision, archived: true })).statusCode).toBe(200);
  expect((await call('GET', `/v1/public-bookings/pages/${page.id}`, undefined, '')).statusCode).toBe(404);
});
