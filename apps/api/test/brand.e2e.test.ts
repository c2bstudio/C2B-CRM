import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import type { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { newId } from '@c2b/db';
import type { AgencyBrand, Domain, HostPage, Me, SiteDomain } from '@c2b/schemas';
import { testApp } from './helpers.js';

// Brands and customers' domains over HTTP. The worker's side is tested in packages/db/test/domains.test.ts.

let app: NestFastifyApplication;
let pg: PGlite;
let ip = 0;
let owner = '';
let admin = '';
let member = '';
let other = '';
let workspaceId = '';
let elsewhere = '';
const PASSWORD = 'long enough pass';
const call = (method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, body?: object, token = owner, headers: Record<string, string> = {}) =>
  app.inject({ method, url, payload: body, remoteAddress: `10.64.0.${(++ip % 250) + 1}`, headers: { ...headers, ...(token && { authorization: `Bearer ${token}` }) } });
const signUp = async (name: string) => (await call('POST', '/v1/auth/sign-up', { name, email: `${name}@brand.test`, password: PASSWORD, workspaceName: `${name} Studio` }, '')).json().token as string;
const me = async (token = owner) => (await call('GET', '/v1/auth/me', undefined, token)).json() as Me;
const brand = { expectedRevision: 0, name: 'Nila Studio', color: '#0f766e', logo: null };
const add = (over: object, token = owner) => call('POST', '/v1/domains', { id: newId(), kind: 'app', host: 'app.nila.test', ...over }, token);
const invite = async (role: string) => (await call('POST', '/v1/invitations', { email: `${role}@brand.test`, role })).json().inviteUrl as string;
const open = async (q: string) => { const res = await call('GET', `/v1/hosts/open?${q}`, undefined, ''); return { status: res.statusCode, page: res.json() as HostPage }; };

beforeAll(async () => {
  ({ app, pg } = await testApp({ config: { CUSTOM_DOMAIN_TARGET: 'sites.ours-crm.test', EMAIL_FROM: 'crm@mail.ours-crm.test', INBOUND_EMAIL_DOMAIN: 'ours-crm.co.in' } }));
  owner = await signUp('host');
  other = await signUp('elsewhere');
  await pg.query('update users set email_verified_at = now()');
  const join = async (role: string) => (await call('POST', '/v1/invitations/accept-new', { token: (await invite(role)).split('#')[1], name: role, password: PASSWORD }, '')).json().token as string;
  admin = await join('admin');
  member = await join('member');
  workspaceId = (await me()).workspace.id;
  elsewhere = (await me(other)).workspace.id;
});
afterAll(() => app?.close());

it('keeps the brand for the agency’s owners, and shows it to everyone in its workspaces', async () => {
  expect((await call('GET', '/v1/brand')).json() as AgencyBrand).toEqual({ brand: null, allowed: true, webOn: true, mailOn: true, app: null, mail: null });
  for (const token of [admin, member]) expect((await call('PUT', '/v1/brand', brand, token)).statusCode).toBe(403);
  expect((await call('PUT', '/v1/brand', brand, '')).statusCode).toBe(401);
  for (const bad of [{ color: 'red' }, { name: ' ' }, { logo: 'data:image/svg+xml;base64,AAAA' }, { extra: 1 }]) expect((await call('PUT', '/v1/brand', { ...brand, ...bad })).statusCode).toBe(400);
  expect(((await call('PUT', '/v1/brand', brand)).json() as AgencyBrand).brand).toEqual({ name: 'Nila Studio', color: '#0f766e', logo: null, revision: 1 });
  expect((await call('PUT', '/v1/brand', brand)).json().error.code).toBe('stale');
  expect((await me(member)).brand).toEqual({ name: 'Nila Studio', color: '#0f766e', logo: false });
  expect((await me(other)).brand).toBeNull();
});

it('connects, checks and removes domains, each for who may', async () => {
  for (const host of ['app.ours-crm.test', 'ours-crm.test', 'x.mail.ours-crm.test', 'in.ours-crm.co.in', 'localhost', 'not a host', '127.0.0.1']) expect([host, (await add({ host })).statusCode]).toEqual([host, 400]);
  // Under the same ending as one of ours, but not ours.
  expect((await add({ kind: 'site', host: 'https://client.co.in:443/shop' }, other)).json()).toMatchObject({ host: 'client.co.in' });
  await pg.query('delete from domains');
  for (const bad of [{ kind: 'mail' }, { mailbox: 'x' }, { pageId: newId() }, { kind: 'other' }]) expect((await add(bad)).statusCode).toBe(400);
  expect((await add({}, admin)).statusCode).toBe(403);
  expect((await add({ kind: 'site' }, member)).statusCode).toBe(403);

  const id = newId();
  const made = await add({ id, host: 'https://App.Nila.test/sign-in' });
  expect([made.statusCode, made.json() as Domain]).toMatchObject([201, { host: 'app.nila.test', status: 'pending', records: [{ type: 'CNAME', name: 'app.nila.test', value: 'sites.ours-crm.test' }, { type: 'TXT', name: '_c2b-crm.app.nila.test', value: expect.stringMatching(/^c2b-crm=[0-9a-f]{64}$/) }] }]);
  expect(made.json()).not.toHaveProperty('owner');
  expect((await add({ id })).statusCode).toBe(200);
  expect((await add({ host: 'two.nila.test' })).json().error.code).toBe('have_one');
  expect((await add({ kind: 'site' }, other)).json().error.code).toBe('host_taken');
  expect((await add({ kind: 'mail', host: 'nila.test', mailbox: 'Hello' })).json()).toMatchObject({ mailbox: 'hello', records: [{ type: 'TXT', name: '_c2b-crm.nila.test' }] });

  for (const token of [other, admin]) {
    expect((await call('POST', `/v1/domains/${id}/check`, undefined, token)).statusCode).toBe(404);
    expect((await call('DELETE', `/v1/domains/${id}`, undefined, token)).statusCode).toBe(404);
  }
  expect((await call('POST', `/v1/domains/${id}/check`)).statusCode).toBe(200);
  expect((await pg.query("select from audit_logs where action = 'domain.rechecked' and entity_id = $1", [id])).rows.length).toBe(1);
  expect((await call('PATCH', `/v1/domains/${id}`, { pageId: null, was: null })).statusCode).toBe(400);

  const site = (await add({ kind: 'site', host: 'www.nila.test' }, admin)).json() as Domain;
  const page = newId();
  await call('POST', '/v1/landing-pages', { id: page, title: 'Home' });
  expect((await call('PATCH', `/v1/domains/${site.id}`, { pageId: newId(), was: null }, admin)).statusCode).toBe(404);
  expect((await call('PATCH', `/v1/domains/${site.id}`, { pageId: page, was: null }, admin)).json()).toMatchObject({ pageId: page });
  // From a page opened before that: refused, unless it asks for the same.
  expect((await call('PATCH', `/v1/domains/${site.id}`, { pageId: null, was: newId() }, admin)).json().error.code).toBe('stale');
  expect((await call('PATCH', `/v1/domains/${site.id}`, { pageId: page, was: null }, admin)).statusCode).toBe(200);
  expect((await call('GET', '/v1/domains/site', undefined, admin)).json() as SiteDomain).toMatchObject({ on: true, allowed: true, domain: { host: 'www.nila.test', pageId: page } });
  expect((await call('GET', '/v1/domains/site', undefined, member)).statusCode).toBe(403);
});

it('leads to the agency’s own address once that works, and shows nobody else’s there', async () => {
  expect(await invite('viewer')).toMatch(/^http:\/\/localhost/);
  expect((await open('host=app.nila.test')).status).toBe(404);
  await pg.exec("update domains set status = 'active'");
  const url = await invite('viewer');
  expect(url).toMatch(/^https:\/\/app\.nila\.test\/invite#/);
  const token = url.split('#')[1];
  const preview = (host?: string) => call('POST', '/v1/invitations/preview', { token }, '', host ? { 'x-crm-host': host } : {});
  expect((await preview()).statusCode).toBe(200);
  expect((await preview('app.nila.test')).statusCode).toBe(200);
  expect((await preview('www.stranger.test')).statusCode).toBeGreaterThanOrEqual(400);

  expect((await open('host=app.nila.test')).page).toMatchObject({ kind: 'app', shows: true, brand: { name: 'Nila Studio' } });
  expect((await open(`host=app.nila.test&page=${elsewhere}`)).page.shows).toBe(false);
  expect((await open(`page=${workspaceId}`)).page).toMatchObject({ kind: 'own', brand: { name: 'Nila Studio' } });
  expect((await open('host=www.nila.test')).page).toMatchObject({ kind: 'site', brand: { name: 'host Studio', color: null } });
  expect((await open('host=bad host')).status).toBe(400);
});

it('writes account mail in the agency’s name', async () => {
  await call('POST', '/v1/auth/forgot-password', { email: 'member@brand.test' }, '');
  const [mail] = (await pg.query<{ content: { lines: string[]; button: { url: string }; ours?: boolean } }>("select content from emails where kind = 'password_reset' order by created_at desc limit 1")).rows;
  expect(mail!.content.lines[0]).toContain('your Nila Studio account');
  expect(mail!.content.button.url).toMatch(/^https:\/\/app\.nila\.test\/reset-password#/);
  await call('POST', '/v1/auth/forgot-password', { email: 'elsewhere@brand.test' }, '');
  const [ours] = (await pg.query<{ content: { button: { url: string }; ours?: boolean } }>("select content from emails where kind = 'password_reset' and to_email = 'elsewhere@brand.test'")).rows;
  expect([ours!.content.ours, ours!.content.button.url.startsWith('http://localhost')]).toEqual([true, true]);
  // The link that confirms an address goes to the agency's domain only while they work with no other agency.
  const { id: person } = (await me(member)).user;
  await pg.query('update users set email_verified_at = null where id = $1', [person]);
  const confirm = async () => {
    await pg.query('delete from emails where kind = $1', ['verify_email']);
    expect((await call('POST', '/v1/auth/verify-email/send', undefined, member)).json()).toEqual({ status: 'sent' });
    const { content } = (await pg.query<{ content: { lines: string[]; button: { url: string }; ours?: boolean } }>("select content from emails where kind = 'verify_email'")).rows[0]!;
    return [content.button.url.split('/verify-email')[0], content.ours ?? false, content.lines[0]!.includes('Nila Studio')];
  };
  expect(await confirm()).toEqual(['https://app.nila.test', false, true]);
  await pg.query("insert into memberships (id, workspace_id, user_id, role) values ($1, $2, $3, 'viewer')", [newId(), elsewhere, person]);
  expect(await confirm()).toEqual([expect.stringContaining('http://localhost'), true, false]);
  await pg.query('delete from memberships where workspace_id = $1 and user_id = $2', [elsewhere, person]);
  await pg.query('update users set email_verified_at = now() where id = $1', [person]);
});

it('falls back to our own address and look when they are gone', async () => {
  const { app: domain } = (await call('GET', '/v1/brand')).json() as AgencyBrand;
  expect((await call('DELETE', `/v1/domains/${domain!.id}`)).statusCode).toBe(204);
  expect((await call('DELETE', `/v1/domains/${domain!.id}`)).statusCode).toBe(404);
  expect((await open('host=app.nila.test')).status).toBe(404);
  expect(await invite('viewer')).toMatch(/^http:\/\/localhost/);
  const { revision } = ((await call('GET', '/v1/brand')).json() as AgencyBrand).brand!;
  expect((await call('DELETE', `/v1/brand?expectedRevision=${revision}`, undefined, admin)).statusCode).toBe(403);
  expect((await call('DELETE', '/v1/brand')).statusCode).toBe(400);
  expect((await call('DELETE', `/v1/brand?expectedRevision=${revision + 1}`)).json().error.code).toBe('stale');
  for (let i = 0; i < 2; i++) expect((await call('DELETE', `/v1/brand?expectedRevision=${revision}`)).statusCode).toBe(204);
  expect((await me()).brand).toBeNull();
});
