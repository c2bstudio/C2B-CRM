import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { newId } from '@c2b/db';
import type { Form, LandingPage, LandingPageSummary, PublicForm, PublicLandingPage } from '@c2b/schemas';
import { testApp } from './helpers.js';

let app: NestFastifyApplication;
let ip = 0;
const call = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, body?: object, token = owner) =>
  app.inject({ method, url, payload: body, remoteAddress: `10.50.0.${++ip}`, headers: token ? { authorization: `Bearer ${token}` } : {} });
const PASSWORD = 'long enough pass';
let owner = '';
let other = '';
let member = '';
const signUp = async (name: string) => (await call('POST', '/v1/auth/sign-up', { name, email: `${name}@land.test`, password: PASSWORD, workspaceName: `${name} Studio` }, '')).json().token as string;
const make = async (title: string, token = owner) => (await call('POST', '/v1/landing-pages', { id: newId(), title }, token)).json() as LandingPage;

beforeAll(async () => {
  ({ app } = await testApp());
  owner = await signUp('sara');
  other = await signUp('elsewhere');
  const { inviteUrl } = (await call('POST', '/v1/invitations', { email: 'member@land.test', role: 'member' })).json();
  member = (await call('POST', '/v1/invitations/accept-new', { token: inviteUrl.split('#')[1], name: 'Member', password: PASSWORD }, '')).json().token;
});
afterAll(() => app?.close());

it('is built by owners and admins, safely retried, and never by another workspace', async () => {
  const body = { id: newId(), title: 'Free check' };
  expect((await call('POST', '/v1/landing-pages', body, member)).statusCode).toBe(403);
  expect((await call('POST', '/v1/landing-pages', body)).statusCode).toBe(201);
  expect((await call('POST', '/v1/landing-pages', body)).statusCode).toBe(200);
  expect((await call('POST', '/v1/landing-pages', { ...body, title: 'Else' })).json().error.code).toBe('id_taken');
  expect((await call('POST', '/v1/landing-pages', body, other)).json().error.code).toBe('id_taken');
  const url = `/v1/landing-pages/${body.id}`;
  expect((await call('GET', url, undefined, member)).json()).toMatchObject({ title: 'Free check', blocks: [{ kind: 'heading', text: 'Free check' }], publishedAt: null, changed: false });
  for (const [method, b] of [['GET', undefined], ['PATCH', { expectedRevision: 0, title: 'Mine' }], ['DELETE', undefined]] as const) expect((await call(method, method === 'DELETE' ? `${url}?expectedRevision=0` : url, b, other)).statusCode).toBe(404);
  expect((await call('PATCH', url, { expectedRevision: 0, title: 'Mine' }, member)).statusCode).toBe(403);
  expect((await call('DELETE', `${url}?expectedRevision=0`, undefined, member)).statusCode).toBe(403);
  expect((await call('GET', '/v1/landing-pages', undefined, other)).json()).toEqual([]);
});

it('refuses blocks that lead nowhere, to an unsafe address or into another workspace', async () => {
  const page = await make('Links');
  const theirs = (await call('POST', '/v1/forms', { id: newId(), name: 'Theirs' }, other)).json() as Form;
  const foreign = await make('Foreign', other);
  const tried = async (block: object) => (await call('PATCH', `/v1/landing-pages/${page.id}`, { expectedRevision: 0, blocks: [block] })).statusCode;
  expect(await tried({ kind: 'button', label: 'Go', url: 'javascript:alert(1)', pageId: null })).toBe(400);
  expect(await tried({ kind: 'button', label: 'Go', url: null, pageId: null })).toBe(400);
  expect(await tried({ kind: 'button', label: 'Go', url: null, pageId: foreign.id })).toBe(400);
  expect(await tried({ kind: 'form', formId: theirs.id, nextPageId: null })).toBe(400);
  expect(await tried({ kind: 'booking', bookingPageId: newId() })).toBe(400);
  expect(await tried({ kind: 'html', text: '<script>' })).toBe(400);
  expect(await tried({ kind: 'button', label: 'Go', url: 'https:example.com', pageId: null })).toBe(400);
  expect(await tried({ kind: 'button', label: 'Go', url: 'https://example.com', pageId: null })).toBe(200);
  expect((await call('PATCH', `/v1/landing-pages/${page.id}`, { expectedRevision: 0, title: 'Late' })).json().error.code).toBe('stale');
});

it('is not published with a booking page that is closed', async () => {
  const page = await make('Closed');
  const meet = (await call('POST', '/v1/booking-pages', { id: newId(), name: 'Call' })).json();
  const save = (expectedRevision: number, over: object) => call('PATCH', `/v1/landing-pages/${page.id}`, { expectedRevision, ...over });
  expect((await save(0, { blocks: [{ kind: 'booking', bookingPageId: meet.id }] })).statusCode).toBe(200);
  expect((await call('PATCH', `/v1/booking-pages/${meet.id}`, { expectedRevision: 0, archived: true })).statusCode).toBe(200);
  expect((await save(1, { published: true })).statusCode).toBe(400);
  expect((await call('PATCH', `/v1/booking-pages/${meet.id}`, { expectedRevision: 1, archived: false })).statusCode).toBe(200);
  expect((await save(1, { published: true })).statusCode).toBe(200);
});

it('shows visitors the published copy, and counts visits and the leads a funnel brings', async () => {
  const form = (await call('POST', '/v1/forms', { id: newId(), name: 'Ask us' })).json() as Form;
  const thanks = await make('Thanks');
  expect((await call('PATCH', `/v1/landing-pages/${thanks.id}`, { expectedRevision: 0, published: true })).statusCode).toBe(200);
  const page = await make('Offer');
  const url = `/v1/landing-pages/${page.id}`;
  const seen = async () => call('GET', `/v1/public-pages/${page.id}`, undefined, '');
  expect((await seen()).statusCode).toBe(404);
  const blocks = [{ kind: 'heading', text: 'Get more clients' }, { kind: 'form', formId: form.id, nextPageId: thanks.id }];
  expect((await call('PATCH', url, { expectedRevision: 0, blocks: [], published: true })).statusCode).toBe(400);
  expect((await call('PATCH', url, { expectedRevision: 0, description: 'Free', blocks, published: true })).json()).toMatchObject({ changed: false, publishedAt: expect.any(String) });
  expect((await seen()).json()).toEqual({ id: page.id, businessName: 'sara Studio', title: 'Offer', description: 'Free', blocks });
  // A draft change stays out of sight until it is published.
  expect((await call('PATCH', url, { expectedRevision: 1, title: 'New offer' })).json()).toMatchObject({ title: 'New offer', changed: true });
  expect(((await seen()).json() as PublicLandingPage).title).toBe('Offer');

  for (let i = 0; i < 2; i++) expect((await call('POST', `/v1/public-pages/${page.id}/visits`, undefined, '')).statusCode).toBe(204);
  const now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now - 10_000);
  const { started } = (await call('GET', `/v1/public-forms/${form.id}`, undefined, '')).json() as PublicForm;
  clock.mockRestore();
  expect((await call('POST', `/v1/public-forms/${form.id}/submissions`, { id: newId(), started, values: { name: 'Vera', email: 'vera@x.test' }, attribution: { landingPage: `https://app.test/p/${page.id}` } }, '')).statusCode).toBe(200);
  expect(((await call('GET', '/v1/landing-pages')).json() as LandingPageSummary[]).find((p) => p.id === page.id)).toMatchObject({ visits: 2, leads: 1 });
  expect((await call('GET', url)).json()).toMatchObject({ visits: 2, leads: 1 });

  expect((await call('PATCH', url, { expectedRevision: 2, published: false })).json()).toMatchObject({ publishedAt: null, changed: false });
  expect((await seen()).statusCode).toBe(404);
  await call('PATCH', url, { expectedRevision: 3, published: true });
  // A deleted next page must be replaced before the next publish.
  expect((await call('DELETE', `/v1/landing-pages/${thanks.id}?expectedRevision=1`)).statusCode).toBe(204);
  expect((await call('PATCH', url, { expectedRevision: 4, published: true })).statusCode).toBe(400);
  expect((await call('DELETE', url)).statusCode).toBe(400);
  expect((await call('DELETE', `${url}?expectedRevision=3`)).json().error.code).toBe('stale');
  expect((await call('DELETE', `${url}?expectedRevision=4`)).statusCode).toBe(204);
  expect((await seen()).statusCode).toBe(404);
  expect((await call('GET', url)).statusCode).toBe(404);
});
